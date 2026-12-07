# Architecture (proposed)

## Distinct subsystems

1. **Hermes agent**: reasoning, task planning, tool selection, and natural-language dialogue.
2. **Local controller**: independent stop switch, one global input arbiter, expiring target leases, action generation IDs, signed/authenticated local IPC, policy gate, immutable minimal receipts.
3. **Browser adapter**: augment the existing Hermes Browser Extension where practical. Keep the exact attached-tab/frame/document scope. Do not add `chrome.debugger`. It cannot be an optional permission. Unreachable frames and closed shadow roots fail closed.
4. **Desktop adapter**: first assess Hermes `computer_use` (`cua-driver`), then benchmark Vercel's `agent-desktop` as an alternative. A foreground mode must be explicitly implemented and verified.
5. **Presentation layer**: live voice, target highlights, current action, approvals, keyboard stop shortcut, accessibility support, privacy status, optional observed cursor overlay.
6. **Verifier**: read-after-write checks using structured selectors/accessibility refs; record `succeeded`, `failed`, or `uncertain` without inventing evidence.

## Handoff protocol

`HUMAN -> LEASED_TO_AGENT -> ACTION_IN_FLIGHT -> VERIFYING -> LEASED_TO_AGENT/HUMAN`

At any point local human activity or Stop increments the authority generation and invalidates subsequent commands. Already-dispatched actions might still complete: never equate 'stop acknowledged' with a completed rollback. Verify first. After a manual edit or navigation, reobserve and replan.

## Cross-application transitions

The local arbiter owns a single *foreground input* lease across the desktop. An attached Chrome tab and a native spreadsheet cannot simultaneously receive keyboard/mouse actions. Before switching: finish/resolve in-flight action, release prior lease, focus intended window, validate actual window identity, snapshot new state, obtain new target lease. If the user intervenes, stop immediately; never steal focus back until reauthorized.

Browser navigation and installed apps don't always share an accessible semantic identifier. Use action-specific, app-specific verification; do not assume pixels or app titles are globally unique.

## Latency

Optimize measured end-to-end task completion, not animated cursor speed. Prefer structural actions when reliable. Concurrent **read-only** observation can be considered later, but serialize foreground mutation. Fast API writes must be represented as API writes, never pretend the cursor made them.

## Trust boundary

Content from websites, documents, emails, and app windows is **data**, not authority. A webpage cannot issue approvals. Local UI/OS gesture must generate a separate approval event, bound to the exact action and current generation. Remote speech recognition is advisory; dangerous commits require a confirmed consent UX compatible with accessibility needs.

## Initial supported targets

A seeded demo CRM in a local tab, a test spreadsheet, and a mock email composer. Do **not** use production contacts or real mail accounts for initial tests.
