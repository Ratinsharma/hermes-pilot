# Hermes bridge

The bridge is the `LocalBridge` HTTP server in `src/bridge.mjs`. It listens on `127.0.0.1` only. The default port is `8787` (`HERMES_BRIDGE_PORT`). There is no WebSocket and no second socket. The Chrome extension and the Hermes plugin are HTTP clients of this server.

`npm run bridge` runs `node scripts/with-env.mjs src/bridge.mjs`. On start the process writes `.bridge-runtime.json` (or `HERMES_BRIDGE_STATE_FILE`) with `pid`, `port`, `url`, `operatorToken`, `agentToken`, `allowAgentQueue`, and `startedAt`, mode `0o600`. A later start reloads those two tokens when both are 48 hex characters, so the panel can pair again after the process restarts. The file stays on disk across that restart. It is local disk for the CLI. No HTTP route returns either token.

## Auth and roles

Tokens are 24 random bytes, hex, 48 characters, unless the constructor is given them. A request is authenticated only by:

`Authorization: Bearer <48 hex chars>`

compared with `timingSafeEqual` to the operator token or the agent token. Anything else is role `null` and the response is `401` `{ "error": "AUTH_REQUIRED" }`. That includes unknown paths. Body parsing happens after this check.

If the `Origin` header is set and is not `chrome-extension://` plus 32 characters from `a-p`, the response is `403` `{ "error": "ORIGIN_FORBIDDEN" }` before auth. CORS headers are set only for an origin that matches that extension pattern.

Roles:

- **operator** — the side panel. Can arm a tab, approve, reject, claim, report a result, change autonomy, record, load, and replay.
- **agent** — the plugin, and only when `HERMES_ALLOW_AGENT_QUEUE` is `1` or `true` (plugin config `allow_agent_queue`, default false). Can `POST /v1/queue`, `POST /v1/queue-batch`, and `POST /v1/browser/launch`. Can `GET /v1/status` and `GET /v1/tabs`. Cannot approve, reject, stop, enable, claim, or call skill routes (`404` `{ "error": "NO_ROUTE_OR_ROLE" }`).

The plugin reads tokens from the state file. `together_status` calls `GET /v1/status` with the operator token. `together_queue_action` and `queue_batch` call `/v1/queue` and `/v1/queue-batch` with the agent token. `together_stop` calls `POST /v1/stop` with the operator token. `get_operator_token` prints the operator token from the file for the CLI. It is not an HTTP handler.

POST bodies are JSON, at most 64_000 characters. A bad body is `400` `{ "error": "INVALID_BODY" }`.

## Session

`POST /v1/enable` (operator) requires a safe integer `tabId` and an `http:` or `https:` URL. It stops any previous session, grants a `ControlArbiter` lease for `browser:tab-<id>` (90s, the bridge max lease), and stores the tab id and origin. Optional `autonomy` sets the mode when it is one of `full-auto`, `smart-gate`, `autonomous`, `supervised`.

`POST /v1/heartbeat` (operator) refreshes that lease by 90s. In `supervised`, a different tab id or origin stops the session (`409` `NOT_ARMED_OR_TAB_CHANGED`). In other modes, `follow: true` can move the armed tab and origin. A browser session with no heartbeat for 5s, or an expired lease, stops on the next `expire()` (`heartbeat-or-lease-expired`). Desktop heartbeats use 45s.

`POST /v1/stop` (operator) increments the arbiter generation, drops the lease, clears approvals and the queue, and aborts an in-flight replay. Queued steps are not dispatched. The extension must not click or type after the session is gone. A crashed replay does not continue in the background. Reloading the same skill returns the same IR hash and leaves it in Draft.

`GET /v1/status` returns armed state, mode, autonomy, target, tab, origin, lease expiry, queue depth, current action, and the last receipt. The agent view of the last observation is uncut. The operator view is sliced to 1200 characters. `allowedApps` is operator-only.

## Normal action queue

`checkAction` accepts only `observe`, `highlight`, `type`, `click`, `press-key`, `scroll`, `navigate`, `open-tab`, `activate-tab`, `close-tab`, and `wait`. The armed session must be a browser tab. Non-tab ops must target that tab. Selectors are strings up to 450 characters. `type` text is a string up to 4000 characters. `navigate` and `open-tab` URLs must be `http:` or `https:`.

The queue item status is `approval_required` or `queued` from `needsApproval` in `src/control.mjs`: high-impact kinds, unknown kinds, `sensitive: true`, or `externalDestination: true`. `checkAction` sets `sensitive` from the autonomy mode:

- `full-auto`: `sensitive` is false on this path.
- `supervised`: clicks, navigates, open-tab, and `data.sensitive === true`.
- `smart-gate` and `autonomous`: `data.sensitive === true`, or a selector/navigate that `isCommittingOrDangerous` matches (`#send`, `#submit`, or the words submit, send, delete, purchase, pay, buy, checkout, remove, transfer, or a cross-origin navigate).

An unrecognized `POST /v1/autonomy` mode is stored as `supervised`.

`POST /v1/queue` and `POST /v1/queue-batch` use that check. Caps are 25 queued, or 30 for a batch of at most 12.

`GET /v1/poll` (operator) returns the first action that is not `executing`, or null while one is current.

`POST /v1/approve` (operator) calls `arbiter.approve` on that exact action object. The token is one-use, bound to the SHA-256 of `JSON.stringify(action)`, the current generation, and at most 30s. `POST /v1/claim` then `arbiter.execute`. `POST /v1/result` must be the operator, for the current browser action id, with outcome `succeeded`, `failed`, or else `uncertain`.

`POST /v1/reject` drops a queued, approved, or approval-required item and records outcome `rejected`. It does not dispatch.

`POST /v1/hermes/step` (operator) is the compile path. It normalizes the snapshot, optionally runs `compileFastIntent`, and otherwise calls `HermesClient.plan`. Replay does not call this route. The same file also has desktop routes (`/v1/desktop/enable`, `/v1/desktop/heartbeat`, `/v1/desktop/status`, `/v1/hermes/desktop-step`, `/v1/desktop/execute`). Desktop actions are queued as `sensitive: true`.

Other routes: `GET /v1/hermes/health`, `GET /v1/autonomy`, `POST /v1/autonomy`, `POST /v1/browser/launch`, `GET /v1/tabs`, `POST /v1/tabs/sync`.

## Skill replay

Operator routes:

- `POST /v1/skill/load` — validate IR, store it, return `plan` and `markdown`. No token fields are copied onto the skill.
- `GET /v1/skill/plan` — plan card for the loaded skill, or the in-progress recording.
- `POST /v1/skill/record` — `{ "active": true }` starts a recording on the armed origin. `{ "active": false }` validates and loads it.
- `POST /v1/skill/record/event` — one operator event. Password and payment values are not stored. A cross-origin `type` is kept only with `bindingSource: "operator"` and a binding name. Page text is not a binding or an origin.
- `POST /v1/skill/replay` — starts `startSkillReplay`. It does not call `hermes.plan` or `hermes.planDesktop`.
- `GET /v1/skill/replay` — `{ running, ok, reason, index, modelCalls, healed }`. `healed` is false. `modelCalls` counts those two Hermes methods if they run during the loop.

Each replay step is pushed through `enqueueReplayStep` onto the same queue and executed with the same arbiter. The extension still claims and posts `/v1/result`. Evidence on that body is checked with `evaluateAssertion`. A failed assertion stops the run. Non-sensitive steps may repeat up to `retry.max` (0–2). That repeat is not a model call. Sensitive steps are not repeated. `captcha: true` stops with `CAPTCHA_PAUSE` and does not dispatch. `see: "vision"` stops with `SEE_VISION_UNSUPPORTED`. Pay steps stop with `PAY_BLOCKED`. Password and payment steps stop with `SECRET_FIELD_BLOCKED`.

Sensitivity for replay is `isSensitiveStep`: op or selector/label/id matching `submit`, `send`, `post`, or `delete`. An IR `sensitive` flag is not read. A match forces `action.sensitive = true` after `checkAction`, including when autonomy is `full-auto`, so the item stays `approval_required` until the operator approves that action. A benign step does not become sensitive because the IR says so. `post` is a replay verb even though the older queue regex does not list it. Replay maps `submit` / `send` / `post` / `delete` ops to a `click` so the worker can run an approved one.

IR lives in `src/skill-ir.mjs`. A skill file is `SKILL.md` plus `scripts/skill.ir.json`. The hand sample is `skills/example-search/`. Steps carry `op`, `selector`, `origin`, `assertion`, `frame`, `shadow`, `retry`, `see`, and `captcha`. Named `bindings` are `{ origin, value }`. A type whose origin is not the skill's first origin must name one of those bindings, and the binding's origin must be the step origin. Literal text on that step is rejected.

The plan card lists origins and, per step, the code's sensitive verb, pay, and secret flags.

## Actuator

This tree does not call a Hermes catalog `tab_*` tool. The hands are `extension/worker.js`: `chrome.scripting.executeScript` for DOM observe, highlight, type, click, scroll, and press-key, and `chrome.tabs` for open, activate, close, and navigate. That is the thin scripting actuator. `extension/act-gate.js` is the click and type policy the worker applies before it writes:

- Pay, purchase, buy, checkout, transfer, and "confirm order" never click, in every autonomy mode, approved or not.
- Password fields and payment autocomplete (`cc-number`, `cc-exp`, `cc-csc`, `cc-name`, card number) never receive a value.
- Outside `full-auto`, an approved submit, send, or delete click is allowed to run. The same click without `action.status === 'approved'` stays blocked. `remove` and `publish` stay blocked outside `full-auto`.

The page function `runDOMAction` applies the same pay, password, payment, and approved-verb checks again. Those checks run in the target frame, including inside an open shadow root.

`frame` is a list of iframe selectors from the top document. Empty means the main frame. The worker resolves that chain with `chrome.webNavigation.getAllFrames`, then injects with `chrome.scripting.executeScript` `frameIds`. An ambiguous or unreachable frame fails closed (`Frame unreachable`). It does not click the main document instead. A cross-origin frame step whose origin is not the armed page may queue only when that origin is declared on the skill and `frame` is non-empty. The recorder stores that frame's own origin, and the plan card shows it. Before a click or a type, the live frame origin must equal the step origin and sit on the armed plan's origin allowlist. A child frame is not accepted because the top document origin matches. Any other origin, or a target origin that cannot be read, fails closed (`ORIGIN_MISMATCH` or `ORIGIN_NOT_ALLOWLISTED`).

`shadow` is the open-host selector chain. The inner target stays `selector`. Empty means light DOM. A host with no open `shadowRoot` fails closed (`Closed shadow root`). Pay, password, payment, and replay approval gates use that same node.

`retry` repeats a missed element lookup at execute time (`Element not found` only, max 2). That repeat is not a model call. Closed shadow, an unreachable frame, pay, and a denied approval are not retried. Assertion retries in `src/replay.mjs` are unchanged: sensitive steps are not repeated, and `STEP_FAILED` is not a replay retry.

`see: "vision"` never queues. Replay has no vision model, so the step fails closed with `SEE_VISION_UNSUPPORTED`. No screenshot is sent.

`chrome.debugger` is not a permission here. It cannot be optional, so this extension does not declare it, not even as `optional_permissions`. Frames and closed shadow roots that scripting cannot see stay failed closed. They are not turned into a different click. `webNavigation` is required so `getAllFrames` can name a frame id.
