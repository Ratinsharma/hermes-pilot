# Install Pilot for Hermes

Synthetic pages only. Do not use a bank, a production account, or a real card.

You need Node.js 20 or newer, and Chrome or Edge 116+, or Firefox 140+. The bridge runs on your machine. The extension talks only to `127.0.0.1`.

## A. Store

Not published yet. These links stay TODO until a build is in the stores.

- Chrome Web Store: TODO
- Firefox Add-ons: TODO

Submitting to the Chrome Web Store or to Firefox AMO requires the owner's developer accounts. This repository does not submit the listing and does not publish the package.

## B. Chrome: Load unpacked from the zip

Chrome does not load a zip by itself. Unzip first.

1. Clone this repository: `git clone https://github.com/Ratinsharma/hermes-pilot.git`
2. From the repository root, build the zips:

```bash
npm run package
```

3. Unzip `dist/pilot-for-hermes-chrome-0.9.0.zip` (the version matches `package.json`) to a folder.
4. Open `chrome://extensions`.
5. Turn on Developer mode.
6. Load unpacked and choose the unzipped folder. Its root file is `manifest.json`.

## C. Firefox: temporary add-on

1. Run the same `npm run package` step.
2. Open `about:debugging`.
3. Choose This Firefox.
4. Load Temporary Add-on.
5. Select `dist/pilot-for-hermes-firefox-0.9.0.zip`, or `manifest.json` inside the unzipped folder.

Firefox drops a temporary add-on when the browser exits. A copy that stays installed has to go through AMO, which needs the owner's developer account.

## Bridge

`npx` is not available yet. The package name `hermes-pilot` is private and is not published, so `npx hermes-pilot-bridge` will not run. From a clone:

```bash
node src/bridge.mjs
```

Hermes is required only when you run a new task. Replaying the sample skill does not call a model. Bind the Hermes API to loopback and set a strong key. Example: `API_SERVER_HOST=127.0.0.1`, `API_SERVER_PORT=8642`, `API_SERVER_KEY` a long random value. Disable every toolset on that profile. If the profile's toolsets are unknown, this bridge refuses to plan.

For a tool-free Hermes profile at `/p/<profile>`, set `HERMES_API_URL` and `HERMES_API_TOKEN` to that profile, then start the bridge.

macOS or Linux:

```bash
export HERMES_API_URL='http://127.0.0.1:8642/p/<profile>'
export HERMES_API_TOKEN='<that profile API_SERVER_KEY>'
node src/bridge.mjs
```

Windows PowerShell:

```powershell
$env:HERMES_API_URL='http://127.0.0.1:8642/p/<profile>'
$env:HERMES_API_TOKEN='<that profile API_SERVER_KEY>'
node src/bridge.mjs
```

Put the key in the shell for this terminal, not in a committed file.

`npm run doctor` and `npm run bridge` still work in a clone. `npm run bridge` loads a local `.env` when one exists. `node src/bridge.mjs` does not.

The terminal prints an operator pairing token. Leave that process running. Do not paste the token into a web page. A restart of this process keeps the same token in `.bridge-runtime.json` so the panel can reconnect. No HTTP route returns the token.

## Agent mode (beta, optional)

In agent mode Hermes reads the enabled tab and chooses the steps itself. It is off unless you set it up, and needs Node.js 22 or newer. Tested with Hermes 0.21.4.

Use a separate Hermes profile for it, for example `pilot`. Do not use your everyday profile. In that profile's `config.yaml`:

```yaml
toolsets: []
platform_toolsets:
  api_server: [browser]
agent:
  max_turns: 8
browser:
  backend: "off"
  cloud_provider: browserbase   # leave without credentials, so vault, console and vision tools stay hidden
  use_real_profile: false
  allow_private_urls: false
  extension_control:
    enabled: true
    developer_mode: false
mcp_servers: {}
```

Then set both values before starting the bridge:

```powershell
$env:HERMES_AGENT_URL='http://127.0.0.1:8642/p/pilot'
$env:HERMES_AGENT_TOKEN='<that profile API_SERVER_KEY>'
```

An **Agent mode** box then appears under Ask Hermes.

- Every click, typed text, key press and page change waits for your approval, in every execution policy. Reading and scrolling do not.
- You have 25 seconds to answer. After that the step is dropped.
- Hermes stays on the site of the enabled tab. It cannot open another site.
- Pilot refuses a profile with any other toolset enabled, and stops the run if Hermes reports a tool outside its seven browser tools. That stop happens after the report, so the profile settings above are what keep other tools away.

## Pairing

1. Open the side panel in Chrome, or the sidebar in Firefox. The wordmark is **Pilot for Hermes**.
2. Paste the operator token from the bridge terminal.
3. Click **Pair local bridge**.

The panel stores that token in session storage on this browser. It sends the token only to `127.0.0.1`.

## Three beats

1. **Pair** the local Hermes socket. Paste the operator token. Click **Pair local bridge**.
2. **Attach one tab.** For the sample skill, open `https://www.wikipedia.org`. For anything else, use a synthetic page. Click **Enable this tab**.
3. **Replay the sample skill.** Click **Replay sample skill**. The skill loads into Draft. The IR hash (under Technical details) stays the same if you load that file again.

Replay does not call a model while checks pass. In replay, a detected sensitive step stays on **Approve one action** in every execution policy, including Full Auto. New tasks in Full Auto do not ask. Recognised pay buttons are not clicked. Password and payment fields are not recorded and are not filled.

If the bridge process restarts or the socket drops, the panel reconnects or asks you to pair again. The run stops. It does not continue in the background. Load the skill again into Draft; the IR hash matches.

**Stop Hermes** aborts the current step before the next click or type.
