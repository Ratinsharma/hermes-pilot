"""Runtime controller for the Hermes Together local bridge plugin.

Stdlib-only so it runs cleanly inside Hermes's embedded Python runtime without
extra pip dependencies. Never leaks operator/agent tokens into LLM tool output.
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

_PLUGIN_DIR = Path(__file__).resolve().parent
_DEFAULT_PORT = 8787


def _load_install_config() -> Dict[str, Any]:
    cfg_path = _PLUGIN_DIR / "install-config.json"
    if cfg_path.is_file():
        try:
            data = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


def resolve_repo_path(override: Optional[str] = None) -> Path:
    if override:
        return Path(override).expanduser().resolve()
    env_repo = os.environ.get("HERMES_TOGETHER_REPO")
    if env_repo:
        return Path(env_repo).expanduser().resolve()
    cfg = _load_install_config()
    if cfg.get("repo_path"):
        return Path(str(cfg["repo_path"])).expanduser().resolve()
    # Fallback when running directly from the repository tree (repo/plugin/hermes-together)
    candidate = _PLUGIN_DIR.parent.parent
    if (candidate / "src" / "bridge.mjs").is_file():
        return candidate
    raise FileNotFoundError(
        "Could not locate hermes-together repository. Re-run `npm run plugin:install` "
        "from the hermes-together folder or set HERMES_TOGETHER_REPO."
    )


def state_file_path(repo_path: Optional[Path] = None) -> Path:
    repo = repo_path or resolve_repo_path()
    return repo / ".bridge-runtime.json"


def read_bridge_state(repo_path: Optional[Path] = None) -> Optional[Dict[str, Any]]:
    sf = state_file_path(repo_path)
    if not sf.is_file():
        return None
    try:
        data = json.loads(sf.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _http_json(
    url: str,
    token: str,
    method: str = "GET",
    body: Optional[Dict[str, Any]] = None,
    timeout: float = 5.0,
) -> Tuple[int, Dict[str, Any]]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw or "{}")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw or "{}")
        except Exception:
            payload = {"error": raw[:200] or f"HTTP_{exc.code}"}
        return exc.code, payload


def bridge_status(repo_override: Optional[str] = None) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    ext_dir = repo / "extension"
    state = read_bridge_state(repo)
    base: Dict[str, Any] = {
        "repoPath": str(repo),
        "extensionPath": str(ext_dir),
        "running": False,
        "port": _DEFAULT_PORT,
        "allowAgentQueue": False,
    }
    if not state:
        return base

    port = int(state.get("port") or _DEFAULT_PORT)
    url = str(state.get("url") or f"http://127.0.0.1:{port}")
    token = str(state.get("operatorToken") or "")
    pid = state.get("pid")
    base.update(
        {
            "pid": pid,
            "port": port,
            "url": url,
            "allowAgentQueue": bool(state.get("allowAgentQueue")),
            "startedAt": state.get("startedAt"),
        }
    )

    if not token:
        base["error"] = "Bridge runtime state missing operator token."
        return base

    try:
        code, payload = _http_json(f"{url}/v1/status", token, method="GET", timeout=3.0)
        if code == 200:
            base["running"] = True
            base["bridge"] = payload
            return base
        base["error"] = payload.get("error") or f"HTTP_{code}"
        return base
    except Exception as exc:
        if pid and not _is_pid_alive(int(pid)):
            try:
                state_file_path(repo).unlink(missing_ok=True)
            except Exception:
                pass
            base["staleStateCleaned"] = True
        else:
            base["error"] = str(exc)[:160]
        return base


def start_bridge(
    *,
    port: int = _DEFAULT_PORT,
    allow_agent_queue: bool = True,
    autonomy_mode: str = "supervised",
    desktop_allowed_apps: str = "",
    repo_override: Optional[str] = None,
    foreground: bool = False,
) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    current = bridge_status(str(repo))
    if current.get("running") and not foreground:
        return {
            "ok": True,
            "alreadyRunning": True,
            "port": current.get("port"),
            "url": current.get("url"),
            "pid": current.get("pid"),
            "allowAgentQueue": current.get("allowAgentQueue"),
            "extensionPath": current.get("extensionPath"),
            "nextStep": "Bridge is running. Pair the side panel with the operator token.",
        }

    env = os.environ.copy()
    env["HERMES_BRIDGE_PORT"] = str(port)
    env["HERMES_AUTONOMY_MODE"] = autonomy_mode
    if allow_agent_queue:
        env["HERMES_ALLOW_AGENT_QUEUE"] = "1"
    if desktop_allowed_apps:
        env["DESKTOP_ALLOWED_APPS"] = desktop_allowed_apps

    cmd = ["node", "scripts/with-env.mjs", "src/bridge.mjs"]

    if foreground:
        proc = subprocess.run(cmd, cwd=str(repo), env=env)
        return {"ok": proc.returncode == 0, "exitCode": proc.returncode}

    log_path = repo / ".bridge.log"
    creationflags = 0
    popen_kwargs: Dict[str, Any] = {}
    if os.name == "nt":
        creationflags = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
        popen_kwargs["creationflags"] = creationflags
    else:
        popen_kwargs["start_new_session"] = True

    # Remove stale state file before spawning so we wait for the fresh process.
    try:
        state_file_path(repo).unlink(missing_ok=True)
    except Exception:
        pass

    with open(log_path, "ab") as log_file:
        subprocess.Popen(
            cmd,
            cwd=str(repo),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_file,
            stderr=log_file,
            close_fds=(os.name != "nt"),
            **popen_kwargs,
        )

    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline:
        st = bridge_status(str(repo))
        if st.get("running"):
            return {
                "ok": True,
                "alreadyRunning": False,
                "pid": st.get("pid"),
                "port": st.get("port"),
                "url": st.get("url"),
                "allowAgentQueue": st.get("allowAgentQueue"),
                "extensionPath": st.get("extensionPath"),
                "nextStep": "Run `hermes together token` to copy the operator pairing token into the Chrome extension side panel.",
            }
        time.sleep(0.25)

    return {
        "ok": False,
        "error": f"Bridge did not become ready on 127.0.0.1:{port} within 8s. Check {log_path}.",
    }


def stop_bridge(
    *,
    reason: str = "hermes-plugin-stop",
    shutdown: bool = False,
    repo_override: Optional[str] = None,
) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    state = read_bridge_state(repo)
    if not state:
        return {"ok": True, "running": False, "message": "Bridge is not running."}

    url = str(state.get("url") or f"http://127.0.0.1:{state.get('port', _DEFAULT_PORT)}")
    token = str(state.get("operatorToken") or "")
    pid = state.get("pid")
    result: Dict[str, Any] = {"ok": True, "stopSent": False, "shutdown": False}

    if token:
        try:
            code, payload = _http_json(
                f"{url}/v1/stop",
                token,
                method="POST",
                body={"reason": reason},
                timeout=3.0,
            )
            result["stopSent"] = code == 200
            result["stopResponse"] = payload
        except Exception as exc:
            result["stopError"] = str(exc)[:160]

    if shutdown and pid:
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(int(pid)), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                )
            else:
                os.kill(int(pid), signal.SIGTERM)
            result["shutdown"] = True
        except Exception as exc:
            result["shutdownError"] = str(exc)[:160]
        try:
            state_file_path(repo).unlink(missing_ok=True)
        except Exception:
            pass

    return result


def get_operator_token(repo_override: Optional[str] = None) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    st = bridge_status(str(repo))
    if not st.get("running"):
        return {"ok": False, "error": "Bridge is not running. Start it with `hermes together start`."}
    state = read_bridge_state(repo) or {}
    tok = state.get("operatorToken")
    if not tok:
        return {"ok": False, "error": "Operator token unavailable."}
    return {
        "ok": True,
        "url": st.get("url"),
        "operatorToken": tok,
        "extensionPath": st.get("extensionPath"),
    }


def queue_browser_action(
    *,
    kind: str,
    tab_id: Optional[int] = None,
    selector: Optional[str] = None,
    text: Optional[str] = None,
    url: Optional[str] = None,
    repo_override: Optional[str] = None,
) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    state = read_bridge_state(repo)
    if not state:
        return {"ok": False, "error": "Bridge is not running. Start it with `hermes together start --allow-agent-queue`."}
    if not state.get("allowAgentQueue"):
        return {
            "ok": False,
            "error": "Direct agent queue is disabled on the running bridge. Restart with `hermes together start --allow-agent-queue`.",
        }

    base_url = str(state.get("url") or f"http://127.0.0.1:{state.get('port', _DEFAULT_PORT)}")
    agent_token = str(state.get("agentToken") or "")
    if not agent_token:
        return {"ok": False, "error": "Agent token unavailable in bridge state."}

    resolved_tab = tab_id
    if resolved_tab is None:
        code, st_payload = _http_json(f"{base_url}/v1/status", agent_token, method="GET", timeout=3.0)
        if code == 200 and st_payload.get("tabId"):
            resolved_tab = int(st_payload["tabId"])
        else:
            return {"ok": False, "error": "No armed browser tab found. Enable a tab in the Chrome extension side panel first."}

    payload: Dict[str, Any] = {"kind": kind, "tabId": resolved_tab}
    if selector is not None:
        payload["selector"] = selector
    if text is not None:
        payload["text"] = text
    if url is not None:
        payload["url"] = url

    code, resp = _http_json(f"{base_url}/v1/queue", agent_token, method="POST", body=payload, timeout=5.0)
    if code == 200:
        return resp
    return {"ok": False, "httpStatus": code, "error": resp.get("error") or resp}


def launch_browser(url: Optional[str] = None, repo_override: Optional[str] = None) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    state = read_bridge_state(repo)
    if not state:
        started = start_bridge(allow_agent_queue=True, repo_override=str(repo))
        if not started.get("ok"):
            return started
        state = read_bridge_state(repo) or {}
    base_url = str(state.get("url") or f"http://127.0.0.1:{state.get('port', _DEFAULT_PORT)}")
    agent_token = str(state.get("agentToken") or "")
    body = {"url": url} if url else {}
    code, resp = _http_json(f"{base_url}/v1/browser/launch", agent_token, method="POST", body=body, timeout=10.0)
    return resp if code == 200 else {"ok": False, "httpStatus": code, "error": resp.get("error") or resp}


def get_tabs(repo_override: Optional[str] = None) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    state = read_bridge_state(repo)
    if not state:
        return {"ok": False, "error": "Bridge is not running."}
    base_url = str(state.get("url") or f"http://127.0.0.1:{state.get('port', _DEFAULT_PORT)}")
    agent_token = str(state.get("agentToken") or "")
    code, resp = _http_json(f"{base_url}/v1/tabs", agent_token, method="GET", timeout=5.0)
    return resp if code == 200 else {"ok": False, "httpStatus": code, "error": resp.get("error") or resp}


def queue_batch(actions: list, repo_override: Optional[str] = None) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    state = read_bridge_state(repo)
    if not state:
        return {"ok": False, "error": "Bridge is not running."}
    base_url = str(state.get("url") or f"http://127.0.0.1:{state.get('port', _DEFAULT_PORT)}")
    agent_token = str(state.get("agentToken") or "")
    code, resp = _http_json(f"{base_url}/v1/queue-batch", agent_token, method="POST", body={"actions": actions}, timeout=8.0)
    return resp if code == 200 else {"ok": False, "httpStatus": code, "error": resp.get("error") or resp}


def run_doctor(repo_override: Optional[str] = None) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    proc = subprocess.run(
        ["node", "scripts/with-env.mjs", "scripts/doctor.mjs"],
        cwd=str(repo),
        capture_output=True,
        text=True,
        timeout=20,
    )
    stdout = proc.stdout or ""
    parsed: Dict[str, Any] = {}
    start = stdout.find("{")
    end = stdout.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(stdout[start : end + 1])
        except Exception:
            parsed = {"rawOutput": stdout.strip()}
    else:
        parsed = {"rawOutput": stdout.strip()}
    if proc.stderr.strip():
        parsed["stderr"] = proc.stderr.strip()[:400]
    parsed["bridge"] = bridge_status(str(repo))
    parsed["exitCode"] = proc.returncode
    return parsed


def run_tests(repo_override: Optional[str] = None) -> Dict[str, Any]:
    repo = resolve_repo_path(repo_override)
    check = subprocess.run(
        ["npm", "run", "check"],
        cwd=str(repo),
        capture_output=True,
        text=True,
        shell=(os.name == "nt"),
        timeout=30,
    )
    if check.returncode != 0:
        return {"ok": False, "stage": "check", "output": (check.stdout + "\n" + check.stderr).strip()}
    tests = subprocess.run(
        ["npm", "test"],
        cwd=str(repo),
        capture_output=True,
        text=True,
        shell=(os.name == "nt"),
        timeout=60,
    )
    return {
        "ok": tests.returncode == 0,
        "stage": "test",
        "exitCode": tests.returncode,
        "output": (tests.stdout + "\n" + tests.stderr).strip(),
    }
