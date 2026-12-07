"""Hermes Together native plugin — tools, CLI subcommands, and /together slash command."""

from __future__ import annotations

import json
from typing import Any, Dict

from .runtime import (
    bridge_status,
    get_operator_token,
    get_tabs,
    launch_browser,
    queue_batch,
    queue_browser_action,
    resolve_repo_path,
    run_doctor,
    run_tests,
    start_bridge,
    stop_bridge,
)

_TOOLSET = "hermes_together"

TOGETHER_STATUS_SCHEMA: Dict[str, Any] = {
    "name": "together_status",
    "description": (
        "Check Hermes Together local bridge status, armed browser tab or desktop app, "
        "lease expiration, pending/current action, last receipt, and Chrome extension path."
    ),
    "parameters": {
        "type": "object",
        "properties": {},
    },
}

TOGETHER_DOCTOR_SCHEMA: Dict[str, Any] = {
    "name": "together_doctor",
    "description": (
        "Run Hermes Together diagnostics: verify Node.js, tool-free Hermes planner profile "
        "readiness, optional agent-desktop driver status, and local bridge health."
    ),
    "parameters": {
        "type": "object",
        "properties": {},
    },
}

TOGETHER_START_SCHEMA: Dict[str, Any] = {
    "name": "together_start",
    "description": (
        "Start the Hermes Together local loopback bridge (127.0.0.1) in the background if not "
        "already running. Does not expose pairing tokens to model context; operator retrieves "
        "the pairing token via `hermes together token`."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "port": {
                "type": "integer",
                "description": "Loopback port to listen on (default 8787).",
            },
            "allow_agent_queue": {
                "type": "boolean",
                "description": "Allow Hermes tools to queue browser actions (default false; clicks/navigation still require one-use operator approval).",
            },
            "desktop_allowed_apps": {
                "type": "string",
                "description": "Optional comma-separated allowlist of native desktop apps (e.g. 'notepad,calc').",
            },
        },
    },
}

TOGETHER_STOP_SCHEMA: Dict[str, Any] = {
    "name": "together_stop",
    "description": (
        "Immediately revoke any active Hermes Together browser/desktop lease and abort in-flight "
        "planning. Set shutdown=true to also terminate the local bridge server."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "reason": {
                "type": "string",
                "description": "Short reason recorded in the bridge stop receipt.",
            },
            "shutdown": {
                "type": "boolean",
                "description": "If true, stop the bridge background process as well (default false).",
            },
        },
    },
}

TOGETHER_QUEUE_ACTION_SCHEMA: Dict[str, Any] = {
    "name": "together_queue_action",
    "description": (
        "Queue a single bounded browser action on the armed tab via the local bridge's agent role. "
        "Requires the bridge to be started with allow_agent_queue=true and a tab enabled by the "
        "human operator in the Chrome extension. Clicks and navigation always require one-use human approval."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "kind": {
                "type": "string",
                "enum": ["observe", "highlight", "type", "click", "navigate"],
                "description": "Bounded browser action kind.",
            },
            "tab_id": {
                "type": "integer",
                "description": "Optional Chrome tab ID; defaults to the currently armed tab.",
            },
            "selector": {
                "type": "string",
                "description": "CSS selector for highlight, type, or click actions.",
            },
            "text": {
                "type": "string",
                "description": "Text to enter for type actions.",
            },
            "url": {
                "type": "string",
                "description": "Target http(s) URL for navigate actions.",
            },
        },
        "required": ["kind"],
    },
}


def _handle_status(args: dict, **kwargs) -> str:
    return json.dumps(bridge_status(), indent=2)


def _handle_doctor(args: dict, **kwargs) -> str:
    return json.dumps(run_doctor(), indent=2)


def _handle_start(args: dict, **kwargs) -> str:
    port = int(args.get("port") or 8787)
    allow_queue = bool(args.get("allow_agent_queue", False))
    apps = str(args.get("desktop_allowed_apps") or "").strip()
    return json.dumps(
        start_bridge(port=port, allow_agent_queue=allow_queue, desktop_allowed_apps=apps),
        indent=2,
    )


def _handle_stop(args: dict, **kwargs) -> str:
    reason = str(args.get("reason") or "hermes-agent-stop")[:80]
    shutdown = bool(args.get("shutdown", False))
    return json.dumps(stop_bridge(reason=reason, shutdown=shutdown), indent=2)


def _handle_queue_action(args: dict, **kwargs) -> str:
    return json.dumps(
        queue_browser_action(
            kind=str(args.get("kind") or ""),
            tab_id=args.get("tab_id"),
            selector=args.get("selector"),
            text=args.get("text"),
            url=args.get("url"),
        ),
        indent=2,
    )


def _setup_cli(parser) -> None:
    sub = parser.add_subparsers(dest="together_cmd")

    p_start = sub.add_parser("start", help="Start the Hermes Together local bridge")
    p_start.add_argument("--port", type=int, default=8787, help="Loopback port (default: 8787)")
    p_start.add_argument(
        "--allow-agent-queue",
        action="store_true",
        help="Allow Hermes tools to queue browser actions (approval gates remain active)",
    )
    p_start.add_argument(
        "--desktop-apps",
        default="",
        help="Comma-separated allowlist of native desktop apps (e.g. notepad,calc)",
    )
    p_start.add_argument(
        "--foreground",
        action="store_true",
        help="Run bridge in foreground instead of background",
    )

    p_stop = sub.add_parser("stop", help="Revoke active lease (and optionally shut down bridge)")
    p_stop.add_argument("--shutdown", action="store_true", help="Also terminate the bridge process")
    p_stop.add_argument("--reason", default="cli-stop", help="Reason for stop receipt")

    sub.add_parser("status", help="Show live bridge and armed session status")
    sub.add_parser("token", help="Print the operator pairing token for the Chrome extension")
    sub.add_parser("doctor", help="Run Hermes Together readiness diagnostics")
    sub.add_parser("extension", help="Show unpacked Chrome extension path and load instructions")
    sub.add_parser("test", help="Run syntax checks and deterministic contract test suite")


def _run_cli(args) -> None:
    cmd = getattr(args, "together_cmd", None) or "status"
    if cmd == "start":
        res = start_bridge(
            port=args.port,
            allow_agent_queue=args.allow_agent_queue,
            desktop_allowed_apps=args.desktop_apps,
            foreground=args.foreground,
        )
        print(json.dumps(res, indent=2))
        if res.get("ok") and not args.foreground:
            tok = get_operator_token()
            if tok.get("ok"):
                print(f"\nOperator pairing token: {tok['operatorToken']}")
                print(f"Load unpacked Chrome extension from: {tok['extensionPath']}")
    elif cmd == "stop":
        print(json.dumps(stop_bridge(reason=args.reason, shutdown=args.shutdown), indent=2))
    elif cmd == "status":
        print(json.dumps(bridge_status(), indent=2))
    elif cmd == "token":
        tok = get_operator_token()
        if tok.get("ok"):
            print(tok["operatorToken"])
        else:
            print(tok.get("error", "Unavailable"))
            raise SystemExit(1)
    elif cmd == "doctor":
        print(json.dumps(run_doctor(), indent=2))
    elif cmd == "extension":
        ext = resolve_repo_path() / "extension"
        print(f"Chrome extension folder: {ext}")
        print("1. Open chrome://extensions")
        print("2. Enable Developer mode")
        print(f"3. Click 'Load unpacked' and select: {ext}")
        print("4. Run `hermes together start` and paste the operator token into the side panel")
    elif cmd == "test":
        res = run_tests()
        print(res.get("output", ""))
        if not res.get("ok"):
            raise SystemExit(int(res.get("exitCode") or 1))


def _slash_together(raw_args: str) -> str:
    parts = (raw_args or "").strip().split()
    sub = parts[0].lower() if parts else "status"
    if sub == "status":
        return json.dumps(bridge_status(), indent=2)
    if sub == "start":
        allow = "--allow-agent-queue" in parts
        return json.dumps(start_bridge(allow_agent_queue=allow), indent=2)
    if sub == "stop":
        shutdown = "--shutdown" in parts
        return json.dumps(stop_bridge(reason="slash-stop", shutdown=shutdown), indent=2)
    if sub == "doctor":
        return json.dumps(run_doctor(), indent=2)
    if sub == "token":
        tok = get_operator_token()
        if tok.get("ok"):
            return f"Operator pairing token: `{tok['operatorToken']}`\nExtension path: `{tok['extensionPath']}`"
        return str(tok.get("error") or "Bridge not running.")
    return "Usage: /together [status|start [--allow-agent-queue]|stop [--shutdown]|doctor|token]"


def register(ctx) -> None:
    """Register Hermes Together tools, CLI subcommand, and /together slash command."""
    if not hasattr(ctx, "register_tool"):
        return

    ctx.register_tool(
        "together_status",
        _TOOLSET,
        TOGETHER_STATUS_SCHEMA,
        _handle_status,
        description=TOGETHER_STATUS_SCHEMA["description"],
    )
    ctx.register_tool(
        "together_doctor",
        _TOOLSET,
        TOGETHER_DOCTOR_SCHEMA,
        _handle_doctor,
        description=TOGETHER_DOCTOR_SCHEMA["description"],
    )
    ctx.register_tool(
        "together_start",
        _TOOLSET,
        TOGETHER_START_SCHEMA,
        _handle_start,
        description=TOGETHER_START_SCHEMA["description"],
    )
    ctx.register_tool(
        "together_stop",
        _TOOLSET,
        TOGETHER_STOP_SCHEMA,
        _handle_stop,
        description=TOGETHER_STOP_SCHEMA["description"],
    )
    ctx.register_tool(
        "together_queue_action",
        _TOOLSET,
        TOGETHER_QUEUE_ACTION_SCHEMA,
        _handle_queue_action,
        description=TOGETHER_QUEUE_ACTION_SCHEMA["description"],
    )
    ctx.register_tool(
        "together_launch_browser",
        _TOOLSET,
        {
            "name": "together_launch_browser",
            "description": "Launch Google Chrome or bring the existing Chrome window to the foreground, optionally opening a URL.",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "Optional http(s) URL to open in Chrome."}
                },
            },
        },
        lambda args, **kw: json.dumps(launch_browser(url=args.get("url")), indent=2),
        description="Launch Google Chrome or bring the existing Chrome window to the foreground.",
    )
    ctx.register_tool(
        "together_tabs",
        _TOOLSET,
        {
            "name": "together_tabs",
            "description": "List all open Chrome tabs and the latest active page snapshot/controls.",
            "parameters": {"type": "object", "properties": {}},
        },
        lambda args, **kw: json.dumps(get_tabs(), indent=2),
        description="List all open Chrome tabs and active page snapshot.",
    )
    ctx.register_tool(
        "together_queue_batch",
        _TOOLSET,
        {
            "name": "together_queue_batch",
            "description": "Queue a high-speed batch of browser actions (open-tab, activate-tab, close-tab, navigate, highlight, type, click, press-key, scroll, wait) on the armed Chrome session.",
            "parameters": {
                "type": "object",
                "properties": {
                    "actions": {
                        "type": "array",
                        "description": "Ordered list of browser action objects.",
                        "items": {"type": "object"},
                    }
                },
                "required": ["actions"],
            },
        },
        lambda args, **kw: json.dumps(queue_batch(actions=list(args.get("actions") or [])), indent=2),
        description="Queue a high-speed batch of browser actions.",
    )

    if hasattr(ctx, "register_cli_command"):
        ctx.register_cli_command(
            "together",
            "Manage the Hermes Together local bridge and Chrome extension",
            _setup_cli,
            _run_cli,
        )

    if hasattr(ctx, "register_command"):
        ctx.register_command(
            "together",
            _slash_together,
            description="Control Hermes Together bridge (status|start|stop|doctor|token)",
            args_hint="[status|start|stop|doctor|token]",
        )
