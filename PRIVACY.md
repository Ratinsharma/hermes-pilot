# Privacy policy

Pilot for Hermes 0.9.0. This is the policy for this extension and the local bridge in this repository.

## What stays on your machine, and what can leave it

The extension and the bridge run on your computer. The extension talks only to the bridge at `127.0.0.1` (port 8787, unless you set `HERMES_BRIDGE_PORT`). It does not call any other address.

There is no telemetry. There is no analytics. This project has no remote server and no account.

## Page text

When you run a new task, the bridge sends a bounded snapshot of the tab you armed (address, title, visible text, control labels) to your own local Hermes. The address is `HERMES_API_URL`. The default is `http://127.0.0.1:8642`. A tool-free profile is `http://127.0.0.1:8642/p/<profile>`. The bridge refuses any Hermes URL that is not loopback.

In agent mode (optional, off unless you set `HERMES_AGENT_URL`), Hermes asks for the enabled tab's address, title, visible text and control labels while it works, and may ask several times in one task. Hermes also keeps that session in its own history. Pilot removes the query part of the page address and hides numbers that look like card numbers.

Replay does not send that snapshot to a model while checks pass.

If the model you configured in Hermes is a cloud model, Hermes sends that page text to the model provider, and it leaves your machine. The provider's own privacy policy applies. Pilot does not add a server and does not receive a copy.

## Secrets

When you record a skill, your clicks and the text you type are stored in the skill file on your machine. Password values and payment card values are not recorded into a skill. The page actuator does not fill password fields or payment fields. Pairing tokens live in `chrome.storage.session` and in `.bridge-runtime.json` on the machine that runs the bridge. No HTTP route returns those tokens.

## Skills

Skills stay in files on your machine. The panel can download `SKILL.md` and `skill.ir.json`. The sample skill is `skills/example-search/` in the clone. The skill-library module writes only to a directory the caller passes, and the bridge does not call it. There is no Pilot skill store and no upload.

## What this build stores

- `chrome.storage.session`: the operator pairing token, the armed tab id, and a pause flag. Session storage only. Not sync.
- `.bridge-runtime.json`: process id, port, loopback URL, operator token, agent token. The write asks for mode `0600`.
- Skill files you choose to save.
- A snapshot kept in bridge memory until the process exits.

The author of this extension does not receive that data.

## Contact

Open an issue at https://github.com/Ratinsharma/hermes-pilot/issues.

## How to delete it

1. Remove Pilot for Hermes at `chrome://extensions` or `about:addons`. That removes extension storage.
2. Stop the bridge. Delete `.bridge-runtime.json` in the clone.
3. Delete skill files you saved, including `SKILL.md` and `skill.ir.json`.
4. To unpair without removing the extension, clear the token in the panel. The panel drops the session token.
5. Hermes, and any model provider you configured there, keep their own logs. Delete those in Hermes. This extension cannot delete them.
