# Contributing

Pilot for Hermes is a community project. It is not affiliated with Nous Research.

## Setup

```bash
npm test            # unit and bridge tests, no browser or model needed
npm run check       # syntax check of every shipped file
npm run package     # builds dist/ zips for Chrome and Firefox
```

Node.js 20+ runs the bridge. Agent mode needs Node.js 22+.

`extension/` is the source. `extension-firefox/` is generated: edit `extension/`, then run `node scripts/assemble-firefox.mjs` and commit both.

## Rules for changes

- Safety decisions live in code, never in model output or page content. A model, a page or a skill file must not be able to lower a gate.
- Every new action kind or gate needs a test that shows the refusal, not only the happy path.
- Keep the panel free of the word that would suggest Nous Research endorses the project. `test/phase3-trust.test.mjs` enforces this.
- No new network destinations. The extension talks only to the bridge on `127.0.0.1`, and the bridge only to a loopback Hermes.
- Report security problems privately through a GitHub security advisory on this repository, not a public issue.

## Pull requests

One topic per pull request. Say what you tested, including any live run against Hermes and which model you used.
