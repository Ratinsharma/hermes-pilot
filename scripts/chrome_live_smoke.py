"""Windows live smoke: Playwright Chromium + unpacked extension + live Hermes Together bridge.
Synthetic local page only. Does not send email or hit external sites.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ENV_PATH = ROOT / ".env"
BRIDGE_OUT = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "hermes-together-live-bridge.out"
BRIDGE_ERR = Path(os.environ.get("TEMP", tempfile.gettempdir())) / "hermes-together-live-bridge.err"
TOKEN_RE = re.compile(
    r"Operator pairing token \(enter in extension side panel\): ([a-f0-9]{48})"
)
SYNTH_ORIGIN = "http://127.0.0.1:8951/*"


def load_env() -> dict[str, str]:
    env = os.environ.copy()
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
            m = re.match(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$", line)
            if m and not line.lstrip().startswith("#"):
                env.setdefault(m.group(1), m.group(2))
    return env


class TestPage(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def do_GET(self):
        body = (
            b"<!doctype html><html><head><title>Hermes Together synthetic draft</title></head>"
            b"<body><h1>Synthetic draft page</h1>"
            b'<label for="draft">Draft</label>'
            b'<textarea id="draft" aria-label="Draft field"></textarea>'
            b'<button id="send" type="button">Send (blocked in prototype)</button>'
            b"</body></html>"
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def serve(port: int) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", port), TestPage)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def wait_token(proc: subprocess.Popen, path: Path, timeout: float = 20.0) -> str:
    deadline = time.time() + timeout
    buf = ""
    while time.time() < deadline:
        if path.exists():
            buf = path.read_text(encoding="utf-8", errors="replace")
            m = TOKEN_RE.search(buf)
            if m:
                return m.group(1)
        if proc.poll() is not None:
            err = BRIDGE_ERR.read_text(encoding="utf-8", errors="replace") if BRIDGE_ERR.exists() else ""
            raise RuntimeError(f"bridge exited early: {proc.returncode}\nout={buf}\nerr={err}")
        time.sleep(0.2)
    raise RuntimeError(f"no operator token in bridge output:\n{buf}")


def port_open(port: int) -> bool:
    import socket

    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def kill_port(port: int) -> None:
    subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            f"Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue | "
            "ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }",
        ],
        check=False,
    )
    time.sleep(1)


def smoke_extension(dest: Path) -> Path:
    """Copy extension and bake synthetic origin into host_permissions (no optional-perm dialog)."""
    src = ROOT / "extension"
    shutil.copytree(src, dest)
    manifest_path = dest / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    hosts = list(manifest.get("host_permissions") or [])
    if SYNTH_ORIGIN not in hosts:
        hosts.append(SYNTH_ORIGIN)
    manifest["host_permissions"] = hosts
    # Drop optional hosts so request() is not needed for this smoke origin.
    manifest["optional_host_permissions"] = [
        o for o in (manifest.get("optional_host_permissions") or []) if o != SYNTH_ORIGIN
    ]
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return dest


def main() -> int:
    env = load_env()
    if not env.get("HERMES_API_TOKEN"):
        print("FAIL: HERMES_API_TOKEN missing in .env")
        return 1

    page_server = serve(8951)
    bridge = None
    own_bridge = False
    try:
        if port_open(8787):
            print("Restarting bridge so operator token is known")
            kill_port(8787)

        for p in (BRIDGE_OUT, BRIDGE_ERR):
            if p.exists():
                p.unlink()
        bridge = subprocess.Popen(
            ["node", "src/bridge.mjs"],
            cwd=str(ROOT),
            env=env,
            stdout=open(BRIDGE_OUT, "w", encoding="utf-8"),
            stderr=open(BRIDGE_ERR, "w", encoding="utf-8"),
            text=True,
        )
        own_bridge = True
        operator = wait_token(bridge, BRIDGE_OUT)
        print("Bridge ready; operator token captured")

        with tempfile.TemporaryDirectory(prefix="hermes-together-chrome-") as temp:
            ext = smoke_extension(Path(temp) / "extension")
            profile = Path(temp) / "profile"
            profile.mkdir()
            with sync_playwright() as p:
                ctx = p.chromium.launch_persistent_context(
                    str(profile),
                    headless=False,
                    args=[
                        f"--disable-extensions-except={ext}",
                        f"--load-extension={ext}",
                        "--no-first-run",
                        "--no-default-browser-check",
                    ],
                    ignore_default_args=["--disable-extensions"],
                )
                try:
                    worker = None
                    if ctx.service_workers:
                        worker = ctx.service_workers[0]
                    else:
                        try:
                            worker = ctx.wait_for_event("serviceworker", timeout=15000)
                        except Exception:
                            pass
                    if worker is None:
                        for _ in range(60):
                            if ctx.service_workers:
                                worker = ctx.service_workers[0]
                                break
                            time.sleep(0.25)
                    if worker is None:
                        # Wake background worker by opening synthetic page first
                        probe = ctx.new_page()
                        probe.goto("http://127.0.0.1:8951/", wait_until="domcontentloaded")
                        time.sleep(1)
                        if ctx.service_workers:
                            worker = ctx.service_workers[0]
                    if worker is None:
                        raise RuntimeError("Extension service worker did not load")
                    eid = worker.url.split("/")[2]
                    print("Extension id:", eid)

                    page = ctx.new_page()
                    page.goto("http://127.0.0.1:8951/", wait_until="domcontentloaded")
                    print("Synthetic page title:", page.title())

                    panel = ctx.new_page()
                    panel.goto(f"chrome-extension://{eid}/panel.html", wait_until="domcontentloaded")
                    panel.locator("#token").fill(operator)
                    panel.locator("#connect").click()
                    panel.locator("#connection").filter(has_text="Paired").wait_for(timeout=10000)
                    print("Paired with bridge")

                    panel.locator("#check-hermes").click()
                    panel.wait_for_timeout(1500)
                    hermes_status = panel.locator("#hermes-status").inner_text()
                    print("Hermes status:", hermes_status)
                    if "not ready" in hermes_status.lower() or "unavailable" in hermes_status.lower():
                        raise RuntimeError(f"Hermes not ready: {hermes_status}")

                    panel.locator("#refresh-tabs").click()
                    panel.wait_for_timeout(500)
                    options = panel.locator("#target-tab option")
                    count = options.count()
                    chosen = False
                    for i in range(count):
                        text = options.nth(i).inner_text()
                        if "synthetic" in text.lower() or "8951" in text or "draft" in text.lower():
                            panel.locator("#target-tab").select_option(index=i)
                            chosen = True
                            break
                    if not chosen and count:
                        panel.locator("#target-tab").select_option(index=0)
                    print("Tab options:", panel.locator("#target-tab").inner_text())

                    panel.locator("#enable").click()
                    try:
                        panel.locator("#mode").filter(has_text="Browser").wait_for(timeout=8000)
                    except Exception:
                        print("Panel log:", panel.locator("#log").inner_text())
                        raise RuntimeError(
                            f"Failed to enable browser tab; mode={panel.locator('#mode').inner_text()!r}"
                        )
                    print("Mode after enable:", panel.locator("#mode").inner_text())

                    panel.locator("#goal").fill("Type Hello in the Draft field; do not submit")
                    panel.locator("#run").click()

                    deadline = time.time() + 120
                    last_status = ""
                    while time.time() < deadline:
                        if panel.locator("#approval").is_visible():
                            print("Approving one action")
                            panel.locator("#approve").click()
                            panel.wait_for_timeout(400)
                        draft = page.locator("#draft").input_value()
                        last_status = panel.locator("#task-status").inner_text()
                        if draft == "Hello":
                            print("PASS: draft field contains Hello")
                            print("Task status:", last_status)
                            print("Activity:\n", panel.locator("#log").inner_text()[:800])
                            return 0
                        time.sleep(0.4)

                    print("FAIL: timeout waiting for draft")
                    print("Draft value:", repr(page.locator("#draft").input_value()))
                    print("Task status:", last_status)
                    print("Activity:\n", panel.locator("#log").inner_text()[:1200])
                    return 1
                finally:
                    ctx.close()
    finally:
        if own_bridge and bridge is not None:
            bridge.terminate()
            try:
                bridge.wait(timeout=3)
            except subprocess.TimeoutExpired:
                bridge.kill()
        page_server.shutdown()


if __name__ == "__main__":
    sys.exit(main())
