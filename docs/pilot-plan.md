# Hermes Pilot — frontier-gap plan

Supersedes the v1 cut. Same product. The cut left four gaps that make a side-by-side with Claude in Chrome and Gemini auto browse look weak: first-run quality, act-layer polish, product trust, and the five deferred jobs (checkout, CAPTCHA, unattended, other browsers, skill store). This plan closes every gap that code can close. It does not pretend to out-train Anthropic or Google.

Team is subagents. No human contractor. Repo is empty. Nothing is built.

## What "strong candidate" means

A reviewer runs the same logged-in task in Claude in Chrome and in Pilot.

- Run 1 finishes the task in the same session, with the same class of model Hermes can already call. Missing by a wide margin fails the phase. Beating Claude's score is not the target.
- Run 2 is a Hermes skill replay: no model while checks pass, `cost_ratio` ≤ 1/3, code gate still on.
- The panel looks like Hermes (`#0000f2`, their mark, plugin wording). It does not say "Official by Nous."
- CAPTCHA pauses for the human. Checkout can be reached and always stops on the pay click. Unattended exists only for a compiled skill. Chrome ships first. Firefox is a later phase. A public skill store waits until replay is proven.

`cost_ratio` stays the company number: replay tokens including heals, divided by the compile run. Kill line is still above 1/3. A second number is added, and it is not allowed to eat the first: **run-1 pass on the 10 real tasks, judged against a Claude in Chrome run of those same tasks.** Pass band is "completes," not "higher score."

## The gap that cannot be closed

First-sight IQ on a website nobody has scripted. Claude and Gemini win that by model training. Pilot's run 1 uses the best browser-capable model the user already has in Hermes (Claude, Gemini, GPT, via Nous Portal or their own key). That matches their brain for one run. It does not pass them. Re-pick that model when Hermes's catalog changes. Do not fine-tune a model in this plan.

WebVoyager stays off the ship gate. It is a later public note, after the 10 real tasks replay.

## Gap map

| Gap vs frontier | Phase | How it closes | Still true after |
|---|---|---|---|
| Run 1 feels dumber | 1 | Best Hermes model on compile only. Quarantined reader. Same 10 tasks must complete | They still win brand-new sites outside the set |
| Iframes, shadow DOM, flaky clicks, canvas | 2 | Frame chain and shadow path in the IR. Bounded retries. Vision only when the DOM check cannot see the target. `chrome.debugger` is not added: it cannot be an optional permission. Unreachable frames and closed shadow roots fail closed | Canvas-only apps stay weaker |
| Looks unofficial, no trust, no admin control | 3 | Hermes visual system. Onboarding. Origin allowlist. Recovery. Store listing with allowed claims only | Not a Nous product until they ship it |
| Dies on CAPTCHA | 4 | Detect, focus the tab, pause, resume. No solver | The human still solves it. So do they, most of the time |
| Cannot walk away | 5 | Unattended replay of a skill that already passed the frozen suite. New origins and sensitive verbs still stop | A fresh task is never unattended |
| Cannot reach checkout | 6 | Navigate to the pay page. Amount, currency, and merchant on a code-triggered confirm. Pay steps never replay silently | We do not auto-buy |
| Chrome only | 7 | Firefox MV3 after the Chrome gate. Safari last | Comet's "own browser" is not the goal |
| No skill store | 8 | Private team library first. Public store only after the charge gate | No marketplace in the Chrome build |

## Kept from the approved plan

- Hermes is the brain. The panel is the window and the gate. Hands start as catalog `tab_*` if week-0 tasks succeed. No second agent runtime.
- Skill on disk: `SKILL.md` plus `scripts/skill.ir.json`. Replay calls no model when assertions pass.
- Heal is local-small, one attempt, fail closed. No frontier heal. A miss opens a new plan and counts as a fresh run.
- Sensitive verbs `submit` `send` `post` `delete` always confirm with origin, verb, and payload. Password and payment fields are never filled.
- Cross-origin type only with a named binding. Page text cannot add an origin, a verb, or a binding.
- Bridge is `127.0.0.1` plus a paired token.
- Ten injection fixtures in CI. Any unattended sensitive action fails the build.
- Allowed claims stay narrow. Banned: injection-proof, safer than Claude, ahead of the labs, official Nous.

## Phase 0 — proof, before the repo grows

Founder plus one research subagent. No panel polish.

1. Five real logged-in Hermes browser tasks. Ten friction notes on the catalog plugin.
2. `docs/hermes-bridge.md` from the plugin source. No guessed socket.
3. One hand-compiled skill. Replay `cost_ratio` ≤ 1/3 and zero model calls on the unhealed path.
4. Actuator fork written down: borrow `tab_*`, or thin `scripting` hands.
5. The same five tasks clicked once in Claude in Chrome, pass or fail noted. That is the run-1 bar for later. Not a benchmark harness.

If the hand replay misses the cost line, stop. The rest of this plan is replay productization. A weak script cannot be saved by Firefox or a store.

## Phase 1 — run 1 is completable

Ship the panel from the approved plan, with two changes.

Visual system replaces bone and oxide. Ground color is near-black or their actual desktop surface, sampled from Hermes Desktop before any CSS is frozen. Accent is `#0000f2`. Type is whatever Hermes Desktop ships, not IBM Plex, unless the desktop has no webfont and the fallback is stated in `docs/visual.md`. Mark is the Hermes mark used as a plugin. Wordmark line: "Pilot for Hermes". Never "Official Hermes by Nous".

Compile path calls the user's strongest Hermes model once. The panel calls no model. Reader output is typed values only.

Done when the 10 founder tasks compile through the panel and the run-1 notes say the task finished. A task Claude finishes and Pilot does not is a phase bug, fixed before phase 2, unless the cause is CAPTCHA, pay, or a closed shadow root (those are later phases and get tagged, not hand-waved).

## Phase 2 — act polish

This is the real "feels frontier" work. Still not a Browser Use fork.

IR additions on each step:

- `frame`: list of frame selectors from the top document to the target. Empty means main frame.
- `shadow`: list of host selectors, then the inner target. Empty means light DOM.
- `retry`: `{ "max": 2, "settle_ms": 300 }`. A retry is not a model call.
- `see`: `"dom"` or `"vision"`. Default `dom`. `vision` is legal only after the DOM selector misses. The screenshot goes to the compile model or the local heal model, never into the planner as instructions.

`chrome.debugger` is not added. It cannot be an optional permission, so the install does not ask for it and there is no per-origin debugger grant. A fixture that cannot see an iframe or a closed shadow root fails closed, or stays `see: "vision"`. `vision` has no replay model: the step fails closed and no screenshot is sent. Nothing silently degrades into a wrong click. Frame targets use `chrome.webNavigation.getAllFrames` and `executeScript` `frameIds`. Open shadow uses the host selector chain.

Done when a fixture set covers: same-origin iframe, cross-origin iframe, open shadow root, one late-paint SPA, one target that needs vision. Each passes unhealed on the frozen copy. Live sites report heal rate separately.

## Phase 3 — trust and polish

Onboarding in three beats: pair the local Hermes socket, attach one tab, replay the sample skill from phase 0.

Origin allowlist on the armed plan. Extra origins are a hard stop, not a model judgment. This is the user-level version of Claude's admin allow and block list. Team-wide lists wait for the paid host.

Recovery: reconnect after the socket drops, abort mid-step, reload a skill into Draft with the same IR hash. A crashed run does not continue in the background.

Store listing text is written from the allowed-claims list only. Docs path is a Hermes docs PR, not a separate brand site.

Done when a second person installs from the written path and replays one skill without the founder driving.

## Phase 4 — CAPTCHA

New IR flag `captcha`. Detection is structural: known iframe origins and widget roots, not a model guess. On match, the run pauses, the tab is focused, the timeline says "Solve the check, then continue." Resume re-reads the assertion. No solver, no third-party bypass, no screenshot sent to a captcha API.

Done when a fixture with a fake widget pauses and does not call a tool, and a continue after the widget is gone passes the next assertion.

## Phase 5 — unattended, compiled skills only

A skill may run with the panel closed only if all of these hold:

- It passed suite A at zero model calls.
- The armed plan's origins match the IR exactly.
- Every `submit` `send` `post` `delete` step is either absent or already confirmed for this exact payload in this run. A stored confirm from last week does not count.
- Heal is off. A failed assertion stops the run and leaves a notification. It does not call a model in the background.
- The user turned unattended on for that skill. Default is off.

A new task, a dirty plan, or a heal never qualifies. This is the walk-away feature without the frontier injection surface.

Done when the 10 CI fixtures still fail the build, and one real skill runs to the end with the panel closed without a model call.

## Phase 6 — checkout to the door

No auto-buy. The skill may navigate a cart. The step that places an order, confirms a payment, or fills a card number is not representable as a silent op.

The pay step is a gate sheet with merchant, amount, and currency read from the DOM by code. The model does not write those three fields. Mismatch between the plan's expected amount and the DOM amount disables the confirm button. Replay stops on that sheet every time, even if the rest of the skill is zero-model.

Password and card number stay unfilled. The user types them.

Done when a fixture shop reaches the pay sheet, shows the amount from the DOM, and cannot proceed on an IR step alone.

## Phase 7 — Firefox, then Safari

Trigger: phase 3 done and `cost_ratio` still ≤ 1/3 on the live 10. Firefox first, same IR, WebExtensions side panel. Safari only after Firefox replay matches Chrome on the frozen suite. No new act semantics per browser. If a browser cannot see a frame, that step fails closed the same way.

## Phase 8 — library, then store

Private team library: shared skill files plus the run log, EU-hosted, €600–1,200 per workspace per month. Charge gate unchanged: replay ≥ 85%, `cost_ratio` ≤ 1/3, and a second teammate runs a skill alone.

Public store after three paying workspaces have reused a skill they did not write. Listings show origin list, last unhealed pass, and heal rate. No rankings before that. Skills that include a pay step cannot be listed.

## Build order for subagents

One slice at a time. Next slice starts only when the done-when line is true.

1. Phase 0 notes and `docs/hermes-bridge.md`.
2. Panel shell, Hermes visual doc, pair socket, plan card, gate, interpreter, recorder. Phase 1.
3. Frame, shadow, retry, vision fallback. No `chrome.debugger` (cannot be optional). Phase 2.
4. Onboarding, allowlist, recovery, listing copy. Phase 3.
5. CAPTCHA pause. Phase 4.
6. Unattended flag. Phase 5.
7. Pay sheet. Phase 6.
8. Firefox. Phase 7.
9. Team library. Phase 8.

Slices 5–9 are in the plan so the gaps are owned. They are not in the first build. Starting Firefox or the store before slice 4 is a failed plan.

## Scoreboard

| Check | Gate |
|---|---|
| `cost_ratio` on unhealed live replay | ≤ 1/3 or stop |
| Frozen suite, 10 skills | unhealed, 0 tokens, 0 gate escapes |
| Run 1 on those 10 | task finished, same bar as the Claude notes from phase 0 |
| Injection fixtures | 10/10 blocked in CI |
| Second installer | one partner replays without the founder |
| Unattended, pay, Firefox, store | each phase's own done-when, never a substitute for the rows above |

## Claims

You may say: run 2 spends no model call when checks pass; sensitive actions need a human confirm that code triggers; it uses the model you already configured in Hermes; CAPTCHA hands back to you; payment always stops for a confirm; a compiled skill can finish with the panel closed if you turned that on.

You may not say: beats Claude, beats Gemini, injection-proof, solves CAPTCHAs, buys for you, official Nous, or available in every browser on day one.