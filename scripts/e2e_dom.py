"""Actual Chromium DOM action smoke test (NOT an extension UI test)."""
from pathlib import Path
import os
from playwright.sync_api import sync_playwright
root=Path(__file__).resolve().parent.parent
panel=(root/'extension/panel.js').read_text()
fn=panel.split('function DOMAction(op,payload){',1)[1].split('async function execute(action)',1)[0]
function='function DOMAction(op,payload){'+fn
with sync_playwright() as p:
    browser=p.chromium.launch(headless=True, executable_path=os.environ.get('CHROME_BIN') or ('/usr/bin/chromium' if Path('/usr/bin/chromium').exists() else p.chromium.executable_path), args=['--no-sandbox'])
    try:
        pg=browser.new_page()
        pg.set_content('<title>Draft page</title><h1>Draft</h1><textarea id="draft" aria-label="Draft email"></textarea><input type="password" id="secret"><button id="send">Send</button>')
        pg.add_script_tag(path=str(root/'extension/snapshot.js'))
        pg.evaluate('window.DOMAction = '+function)
        snap=pg.evaluate('captureHermesPage()')
        assert '#draft' in [x['selector'] for x in snap['controls']]
        assert '#secret' not in [x['selector'] for x in snap['controls']]
        result=pg.evaluate("DOMAction('type',{selector:'#draft',text:'Draft only'})")
        assert result['outcome']=='succeeded',result
        assert pg.locator('#draft').input_value()=='Draft only'
        assert pg.evaluate("DOMAction('type',{selector:'#secret',text:'NO'})")['outcome']=='failed'
        assert pg.locator('#secret').input_value()==''
        assert pg.evaluate("DOMAction('type',{selector:'#draft',text:'STALE',contextUrl:'https://different.example/'})")['outcome']=='failed'
        assert pg.locator('#draft').input_value()=='Draft only'
        result=pg.evaluate("DOMAction('click',{selector:'#send'})")
        assert result['outcome']=='failed',result
        assert 'blocked' in result['observation'].lower()
        print('PASS: real Chromium DOM tests: draft typing; password refusal; blocked send; safe selector snapshot')
    finally:browser.close()
