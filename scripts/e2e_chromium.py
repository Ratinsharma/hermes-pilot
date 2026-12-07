"""Integration test: REAL Chromium extension, local bridge, mock Hermes API, local page.
Requires playwright and /usr/bin/chromium. Never sends messages or reaches external sites.
"""
import json, os, re, shutil, subprocess, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parent.parent

class MockHermes(BaseHTTPRequestHandler):
    calls=0
    def log_message(self,*args): pass
    def respond(self, obj):
        buf=json.dumps(obj).encode()
        self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(buf)));self.end_headers();self.wfile.write(buf)
    def do_GET(self):
        if self.path=='/v1/models':return self.respond({'data':[{'id':'hermes-agent'}]})
        if self.path=='/v1/toolsets':return self.respond({'data':[]})
        self.send_error(404)
    def do_POST(self):
        _=self.rfile.read(int(self.headers.get('Content-Length','0')))
        MockHermes.calls+=1
        step={'kind':'type','selector':'#draft','text':'Draft prepared for your review.'} if MockHermes.calls==1 else {'kind':'done','message':'Draft saved locally. No email was sent.'}
        self.respond({'choices':[{'message':{'content':json.dumps(step)}}]})

class TestPage(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_GET(self):
        body=b'<!doctype html><title>Hermes safe test form</title><h1>Draft review</h1><textarea id="draft" aria-label="Draft email"></textarea><button id="send">Send (not connected)</button>'
        self.send_response(200);self.send_header('Content-Type','text/html');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)

def server(handler,port):
    s=ThreadingHTTPServer(('127.0.0.1',port),handler)
    threading.Thread(target=s.serve_forever,daemon=True).start()
    return s

if __name__=='__main__':
    a=server(MockHermes,8642); b=server(TestPage,8951)
    env={**os.environ,'HERMES_API_TOKEN':'fake-test-only','HERMES_API_URL':'http://127.0.0.1:8642'}
    bridge=subprocess.Popen(['node','src/bridge.mjs'],cwd=ROOT,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,bufsize=1)
    try:
        output=''
        for _ in range(4):
            output+=bridge.stdout.readline()
            if 'Operator pairing token' in output:break
        operator=re.search(r'Operator pairing token \(enter in extension side panel\): ([a-f0-9]{48})',output)
        assert operator, output
        print('Bridge started; initializing browser...',flush=True)
        with tempfile.TemporaryDirectory(prefix='hermes-e2e-') as temp, sync_playwright() as p:
            ctx=p.chromium.launch_persistent_context(temp,headless=False,executable_path='/usr/bin/chromium',ignore_default_args=['--disable-extensions','--load-extension'],args=['--no-sandbox',f'--disable-extensions-except={ROOT / "extension"}',f'--load-extension={ROOT / "extension"}'])
            try:
                print('Browser launched',flush=True)
                for _ in range(15):
                    if ctx.service_workers:break
                    time.sleep(.1)
                print('Workers:',[x.url for x in ctx.service_workers],flush=True)
                assert ctx.service_workers,'Extension worker failed to load'
                eid=ctx.service_workers[0].url.split('/')[2]
                page=ctx.new_page();page.goto('http://127.0.0.1:8951/')
                panel=ctx.new_page();panel.goto(f'chrome-extension://{eid}/panel.html')
                panel.locator('#token').fill(operator.group(1))
                panel.locator('#connect').click()
                panel.locator('#connection').get_by_text('Paired').wait_for(timeout=7000)
                panel.locator('#refresh-tabs').click()
                print('Tabs:',panel.locator('#target-tab').inner_text())
                panel.locator('#enable').click()
                panel.wait_for_timeout(900)
                print('Tab mode:',panel.locator('#mode').inner_text())
                if panel.locator('#mode').inner_text() != 'Enabled':
                    print('Extension log:',panel.locator('#log').inner_text())
                    raise RuntimeError('Browser permission or tab attach failed')
                panel.locator('#goal').fill('Draft the response, do not send')
                panel.locator('#run').click()
                panel.get_by_text('Draft saved locally. No email was sent.').wait_for(timeout=18000)
                assert page.locator('#draft').input_value()=='Draft prepared for your review.'
                print('PASS: actual Chrome extension edited real local tab; Hermes mock returned done; no send.')
            finally:ctx.close()
    finally:
        bridge.terminate()
        try:bridge.wait(timeout=3)
        except subprocess.TimeoutExpired:bridge.kill()
        a.shutdown();b.shutdown()
