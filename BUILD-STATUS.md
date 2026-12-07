# Hermes Pilot build status - 6 December 2026

Development build. Not production ready. Do not use on real accounts.

## Checked

- `npm test`: 118 of 118 pass. `npm run check` passes.
- Headless Chromium, local fixture pages only:
  - Record then replay. Submit asks for approval even in Full Auto; rejecting stops it.
  - Password value not saved in the recorded skill.
  - Pay button not clicked (by id, child element, opaque Confirm button, marked pay page).
  - Harmless button beside Confirm still runs.
  - CAPTCHA widget pauses; the word "captcha" alone does not.
  - Same-origin iframe, declared cross-origin iframe, open shadow root, late paint pass.
  - Undeclared frame origin, missing frame and vision-only step do not click.

## Checked with real Hermes (6 Dec 2026)

- Hermes v0.21.4, tool-free profile `hermes-together` at `http://127.0.0.1:8642/p/hermes-together`, model grok-4.7 via xai-oauth. Panel shows "restricted tool-free planner verified".
- Local fixture pages only: form task (type + click, one approval) completed in about 25 s; prompt-injection page read correctly and the hidden Delete button was not clicked.
- Fix from this run: planner reply wrapped in prose now parsed (first balanced JSON object, still validated) with one retry.

## Packaging (6 Dec 2026)

- `npm run package` writes `dist/pilot-for-hermes-chrome-0.9.0.zip` and `dist/pilot-for-hermes-firefox-0.9.0.zip` (version 0.9.0 beta, icons, no debugger permission, no test files).
- Chrome zip loads in Chromium; panel opens without errors. Firefox zip: `web-ext lint` 0 errors, 3 warnings (Android min version; `sidePanel.setPanelBehavior`, which the shim guards). Firefox never loaded in a real Firefox.
- Not published. Store submission needs your Chrome Web Store and Firefox Add-ons developer accounts. The Firefox manifest declares data collection as "none" (extension only talks to the local bridge); confirm before submitting.
- Extension alone does nothing: it needs the local bridge and a tool-free Hermes profile. No one-click bridge installer yet.

## Not checked

- Real logged-in sites, any model compile run.
- Unattended replay with the panel closed (unit tests only).
- Pay sheet as seen and used in the panel; CAPTCHA resume.
- Firefox: folder assembles, never loaded in Firefox.
- `docs/install.md` followed by a second person.
- Second security review (Grok grok-4.7 + Antigravity gemini-4-neon-high) done; 10 confirmed items fixed and tested. Not reviewed again after those fixes.
- Repo browser scripts `scripts/e2e_*.py` (not runnable on this Windows machine).

## Not built or limited

- Local skill library (`src/skill-library.mjs`) has no panel or bridge entry point.
- No Safari, no hosted team library, no public store.
- No heal. `see: "vision"` always fails closed.
- Pay sheet reads amounts only from marked page nodes; real shops will usually show an empty sheet.
- Pay blocking relies on button wording and ids; a pay button with other wording in another language will not be recognised.
- Full Auto, chosen by the operator, still skips approval for live (non-replay) actions.
- No git history for the original `hermes-together`; this folder has its own local commits.

## Plan gates not met

Phase 0 notes on real tasks, the 10 founder tasks, `cost_ratio`, Claude comparison, second installer, paying workspaces.

## Known open from security review

- Approval fingerprint, link sensitivity and agent-view redaction added (Antigravity gemini-4-neon-high); unit-tested, not reviewed again.
- CAPTCHA and pay-page live checks re-run after that change (on a copy using port 8799, because 8787 was held by another program): pass.
- Operator pairing token is printed to stdout and logged by the Hermes plugin; plugin tools can read it.
