# Store listing

Name: Pilot for Hermes

Version: 0.9.0 (beta)

## Short description

Beta browser co-pilot for your local Hermes bridge. Watch each step, approve actions, replay recorded skills.

108 characters. Limit 132.

## Detailed description

Pilot for Hermes is a visible browser co-pilot for a Hermes bridge you run on this computer. You pair the side panel, enable one tab, and review steps before they run.

This is a beta. Do not use it on accounts you cannot afford to lose. It is a community project, not affiliated with Nous Research.

Replaying a recorded skill makes no model call when checks pass, and replay asks you before steps it detects as submit, send, post or delete. Buttons it recognises as payment are not clicked. Detection relies on page wording and structure (mainly English) and can miss things, so watch the screen. If you choose Full Auto, new (non-replay) tasks run without asking. It uses the model you already configured in Hermes, which may be a cloud model: page text for a task then goes to that model provider. A detected CAPTCHA pauses and hands back to you.

A compiled skill can finish with the panel closed if you turned that on. Default is off.

The extension fetches only `http://127.0.0.1:8787`. Page text for a new task goes to your local Hermes at `HERMES_API_URL` (loopback, including `/p/<profile>` for a tool-free profile). There is no telemetry and no analytics. Password and payment values are not recorded.

You need the local bridge process. Without it the panel cannot pair and cannot run a task.

## Single purpose

Pilot for Hermes pairs a side panel with a bridge on this computer, attaches one browser tab you choose, and runs or replays visible steps on that tab. Replay needs a human confirm for steps it detects as sensitive. New tasks ask too, unless you choose Full Auto.

## Permission justifications

### sidePanel

Chrome package only. The panel is the product surface: pairing, the tab you enable, approve or reject, and replay. `sidePanel` opens that panel from the toolbar. The Firefox package does not declare `sidePanel`. It uses `sidebar_action` for the same panel.

### scripting

The worker injects the visible actuator into the tab you armed: observe, highlight, type, click, scroll, and press-key, including one iframe the step names. `activeTab` ends when the click that opened the panel ends. Replay, alarm wakeups, and navigation happen later, with no new click, so the worker must inject again. There is no remote code. Scripts are files inside the package.

### tabs

The panel lists tabs in the current window so you can enable one. The worker reads that tab's URL, opens, activates, closes, or navigates only when a step asks, and notices when the armed tab closes. It does not read tabs you did not attach except to show the picker in the window you already have open.

### storage

`chrome.storage.session` holds the operator pairing token, the armed tab id, and a pause flag. Session only, not sync, and not sent to the author. The token is how the panel authenticates to the loopback bridge. Removing the extension clears it.

### alarms

Manifest V3 kills the service worker. `alarms` wakes it on a short period so the local poll and tab sync resume. Without that wake the panel can look paired while the worker is asleep and stops claiming steps. The alarm does not leave the machine.

### webNavigation

A step can name an iframe. `webNavigation.getAllFrames` is how the worker learns that frame's id and then injects only there. It is not a history log and it is not `webRequest`. A frame the API cannot see fails closed. The package does not declare the `debugger` permission, not even as an optional permission, because that permission cannot be optional and this product must not attach a debugger.

### Host access `http://127.0.0.1:8787/*`

The extension's only network client is the bridge on loopback port 8787 (`HERMES_BRIDGE_PORT` can move the port the bridge binds; the manifest allows the default). Chrome and Firefox both need a host permission before an extension page may fetch loopback. No other host is contacted by the extension.

### All-sites host access (`http://*/*` and `https://*/*`)

The user enables one http or https tab at runtime, and a local skill may name an extra iframe origin on that page. Those origins are not known when the extension is installed, so a fixed host list written for the store would reject the next page the user picks. `activeTab` lasts only for the gesture that opened the panel. This worker keeps polling from a service worker, wakes on an alarm, and must still script the same tab after navigation, which is outside that gesture. Optional per-site grants still cannot name a tab the user has not opened yet, and they do not cover the service worker after the click. `http://*/*` and `https://*/*` are the host pattern that lets scripting run on the page the user chose. The bridge and the worker then refuse any origin that is not the armed tab or an origin the loaded skill already declared. There is no narrower host pattern that still lets the user attach an arbitrary page. The package does not ask for `file://` or for the `debugger` permission.

## Data-use disclosure

Suggested answers for the Chrome Web Store privacy form and the Firefox AMO data form. The author receives nothing.

- Collecting or transmitting user data to the developer: No.
- Selling or transferring user data: No.
- Using data for creditworthiness or lending: No.
- Using data for a purpose unrelated to the single purpose above: No.
- Personally identifiable information: No.
- Health information: No.
- Financial and payment information: No. Payment fields are not stored.
- Authentication information: the pairing token stays in `chrome.storage.session` on the device and in `.bridge-runtime.json` next to the bridge. It is not sent to the author.
- Personal communications: No.
- Location: No.
- Web history: No. `webNavigation` names frames in the armed tab. It does not build a history.
- User activity: Yes (tick this). The skill recorder stores clicks and typed text, except password and payment values, in files on this machine. No analytics.
- Website content: Yes (tick this in the Chrome form). Read on the tab you enable, sent only to `127.0.0.1` for a task you start, then to your local Hermes if that task needs a plan, and from there to your model provider if that model is a cloud one. Not sold. Not used for ads. Not sent to the author.

## Requires a local bridge

Honest requirement: the extension does nothing useful until you run the bridge on this computer (`node src/bridge.mjs` from a clone). `npx` is not available yet. The package is private and is not published. Tasks also need your own Hermes on loopback, with a tool-free profile at `/p/<profile>` when you use profiles. Replay of a skill that already passes checks does not call that model.

## Known limits

- 0.9.0 beta. Not a sandbox. Not a certified security boundary.
- Store links are TODO until the owner publishes. Submitting to the Chrome Web Store or to Firefox AMO requires that owner's developer accounts.
- Firefox load from this repo is a temporary add-on and goes away when Firefox exits, unless the owner later ships it on AMO. The Firefox id in the package is `pilot-for-hermes@hermes.local`.
- Tried against a live Hermes server on local test pages only, not on real websites.
- Iframes the worker cannot see, and closed shadow roots, fail closed. There is no `debugger` permission to reach them.
- CAPTCHA hands back to you. It is not solved for you.
- Payment detection is wording-based and can miss a pay button.
- Replay asks before detected sensitive steps even in Full Auto. New (non-replay) tasks in Full Auto do not ask.
- Desktop control, if you turn it on, is the local bridge and is not a permission in this browser package.
