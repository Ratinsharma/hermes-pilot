# Pilot for Hermes (beta)

> **Unofficial. Not Nous Research software. Beta, not a security sandbox. Do not use it on accounts you cannot afford to lose.**

A visible browser co-pilot for a Hermes you run yourself. A side panel pairs with a small bridge on your computer, you enable one tab, and you watch each step. You can record a skill and replay it.

## What you need

- Node.js 20 or newer.
- Chrome or Edge 116+, or Firefox 140+.
- For new tasks: your own [Hermes](https://hermes-agent.nousresearch.com/) with its API on loopback and a profile with **every toolset disabled**. Replaying the sample skill needs no model.

The extension does nothing on its own. The bridge in this repository does the work.

## Try it

```bash
git clone https://github.com/Ratinsharma/hermes-pilot.git
cd hermes-pilot
node src/bridge.mjs
```

The terminal prints an operator pairing token. Load the extension (`chrome://extensions` or `edge://extensions`, Developer mode, Load unpacked, choose the `extension` folder), open the side panel, paste the token, open https://www.wikipedia.org, enable that tab, click **Replay sample skill**, and approve the step. It types "hermes pilot" into the search box and calls no model.

Full steps, including Firefox and the Hermes settings, are in [docs/install.md](docs/install.md).

## Agent mode (beta)

![Agent mode: Hermes asks before each step, the person approves, Hermes reads back the result](docs/media/agent-mode-demo.gif)


Optional and off by default: Hermes drives the one enabled tab, and you approve every click, typed text, key press and page change. It needs Node.js 22+ and a separate Hermes profile. See [docs/install.md](docs/install.md#agent-mode-beta-optional).

## How it behaves

- The bridge listens on `127.0.0.1` only. Operator and agent tokens are separate. Approvals are one-use.
- Replay calls no model while its checks pass, and asks before steps it detects as submit, send, post or delete.
- New tasks ask before acting, unless you choose Full Auto. Full Auto does not ask.
- Controls it recognises as payment are not clicked. A detected CAPTCHA hands back to you.
- Password and payment values are not recorded.

## Limits

- Detection of sensitive and payment controls depends on page wording (mainly English) and can miss.
- If your Hermes model is a cloud model, page text goes to that provider.
- Tested with a live Hermes on local test pages only, not on real websites. Edge and Firefox are not yet tested.
- Optional native desktop control uses [agent-desktop](https://github.com/vercel-labs/agent-desktop) (not bundled) and an app allowlist.

See [PRIVACY.md](PRIVACY.md) and [docs/policy-and-threat-model.md](docs/policy-and-threat-model.md), which includes the agent mode attack test. To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md). Report problems in [issues](https://github.com/Ratinsharma/hermes-pilot/issues).

## Checks

```bash
npm run check
npm test
npm run package
```
