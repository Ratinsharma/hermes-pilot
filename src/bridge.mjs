#!/usr/bin/env node
/** Local prototype gateway. No network interface is exposed beyond loopback. */
import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ControlArbiter, needsApproval, normalizeTargetFingerprint, targetFingerprintsMatch } from './control.mjs';
import { HermesClient, normalizeSnapshot } from './hermes-client.mjs';
import { DesktopAdapter, validateDesktopRequest } from './desktop-adapter.mjs';
import { compileFastIntent } from './fast-intent.mjs';
import { launchBrowser } from './os-launcher.mjs';
import { SkillRecorder } from './recorder.mjs';
import { continueSkillReplay, settleReplayDecision, settleReplayReceipt, startSkillReplay } from './replay.mjs';
import {
  isCredentialStep, isPayStep, isSensitiveStep, planCard, renderSkillMarkdown,
  replayText, sanitizeEvidence, sensitiveVerb, skillIrHash, validateSkillIR
} from './skill-ir.mjs';
import { extractSelectorHref, isPayText, sensitiveLinkReason } from '../extension/act-gate.js';
import { captchaPauseView, detectCaptcha, normalizeScan, parsePageHtml, paySheetFromScan, blocksOnCheckout } from '../extension/page-scan.js';
import { makeNotification, payloadDigest, sensitiveConfirmed } from './unattended.mjs';
import { buildSnapshot, COMMAND_DEADLINE_MS, HermesAgent, planCommand, publicUrl } from './hermes-agent.mjs';

const MAX_BODY = 64_000;
const SAFE_KINDS = new Set(['observe', 'highlight', 'type', 'click', 'press-key', 'scroll', 'navigate', 'open-tab', 'activate-tab', 'close-tab', 'wait']);
const TAB_OPS = new Set(['open-tab', 'activate-tab', 'close-tab', 'wait']);
const makeSecret = () => randomBytes(24).toString('hex');
const equal = (a,b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const validTab = id => Number.isSafeInteger(id) && id > 0;
const webUrl = value => { try { const u = new URL(value); return u.protocol === 'http:' || u.protocol === 'https:' ? u : null; } catch { return null; } };

export function stripUrlQueryAndHash(value) {
  if (typeof value !== 'string') return value;
  try {
    const u = new URL(value);
    if (u.protocol === 'http:' || u.protocol === 'https:') return `${u.origin}${u.pathname}`;
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return value.split(/[?#]/)[0];
  }
}

function redactUrlsInText(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => stripUrlQueryAndHash(match));
}

function redactPayloadForAgent(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const out = {};
  for (const [key, val] of Object.entries(payload)) {
    if (key === 'text') continue;
    if ((key === 'url' || key === 'contextUrl' || key === 'href') && typeof val === 'string') {
      out[key] = stripUrlQueryAndHash(val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function redactReviewForAgent(review) {
  if (!review || typeof review !== 'object') return review || null;
  const out = { ...review };
  if (typeof out.url === 'string') out.url = stripUrlQueryAndHash(out.url);
  if (typeof out.href === 'string') out.href = stripUrlQueryAndHash(out.href);
  return out;
}

// The word the panel warns about. null means nothing was detected, not that the step is safe.
function flaggedVerb(item) {
  const { kind, payload = {} } = item.action;
  if (kind.startsWith('desktop-')) return 'desktop';
  return payload.verb || sensitiveVerb({ op: kind, selector: payload.selector, label: item.review?.targetLabel, key: payload.key, href: payload.href });
}

export class LocalBridge {
  constructor({agentToken=makeSecret(), operatorToken=makeSecret(), now=()=>Date.now(), hermes=null, desktop=null, allowAgentQueue=false, agent=null, agentDeadlineMs=COMMAND_DEADLINE_MS, autonomyMode=process.env.HERMES_AUTONOMY_MODE||'supervised'}={}) {
    this.agentToken=agentToken; this.operatorToken=operatorToken;this.allowAgentQueue=allowAgentQueue;
    this.autonomyMode=autonomyMode;
    this.now=now;
    this.arbiter=new ControlArbiter({now, maxLeaseMs:90_000});
    this.active=null; this.queue=[]; this.current=null; this.last=null;
    this.tabs=[]; this.lastSnapshot=null;
    this.hermes=hermes || new HermesClient({token:process.env.HERMES_API_TOKEN,baseURL:process.env.HERMES_API_URL||'http://127.0.0.1:8642'});
    this.planning=null;this.desktopExecution=null;
    this.agent=agent||new HermesAgent({url:process.env.HERMES_AGENT_URL,token:process.env.HERMES_AGENT_TOKEN});
    this.agentDeadlineMs=agentDeadlineMs;
    this.agentRun=null;
    this.agentState={running:false,message:'',error:null,steps:0};
    this.desktop=desktop||new DesktopAdapter({allowedApps:(process.env.DESKTOP_ALLOWED_APPS||'').split(',').map(x=>x.trim()).filter(Boolean)});
    this.recorder=new SkillRecorder();
    this.loadedSkill=null;
    this.replayTask=null;
    this.replayState=null;
    this.replayHalted=false;
    this.planArmed=false;
    this.pageScan=null;
    this.captchaHold=null;
    this.notifications=[];
    this.suiteA=new Map();
    this.unattendedByName=new Map();
    this.replayUnattended=false;
    this.runConfirms=new Map();
    this.confirmRunId=null;
    this.server=http.createServer(this.route.bind(this));
  }
  async listen(port=8787) {
    await new Promise((resolve,reject) => { this.server.once('error',reject); this.server.listen(port,'127.0.0.1',resolve); });
    return this.server.address().port;
  }
  async close() { this.stop('server-close'); await new Promise((resolve,reject)=>this.server.close(e=>e?reject(e):resolve())); }
  stop(source='user') {
    const pending=this.queue.slice();
    const running=this.current;
    this.replayHalted=true;
    this.planArmed=false;
    this.captchaHold=null;
    this.pageScan=null;
    this.endAgent('STOPPED');
    this.arbiter.stop(source); this.active=null; this.queue=[]; this.current=null;
    for (const item of pending) {
      item.aborted=true;
      settleReplayDecision(item, 'stopped');
      settleReplayReceipt(item);
    }
    if (running) {
      running.item.aborted=true;
      if (!running.item.observed) running.item.observed='failed';
      running.item.observation='aborted';
      settleReplayDecision(running.item, 'stopped');
      settleReplayReceipt(running.item);
      try { running.release(); } catch { /* receipt already settled */ }
    }
    if (this.replayState?.running) {
      this.replayState={ ...this.replayState, running:false, ok:false, reason:'STOPPED' };
    }
    if(this.planning){this.planning.abort();this.planning=null;}
    if(this.desktopExecution){this.desktopExecution.abort();this.desktopExecution=null;}
    return {ok:true, aborted:true, inFlightMayComplete:false};
  }
  endAgent(reason) {
    const run=this.agentRun;
    if(!run) return;
    this.agentRun=null;
    this.agentState={running:false,message:'',error:reason,steps:run.steps};
    run.abort.abort(new Error(reason));
    for(const item of this.queue.filter(x=>x.action.payload?.agent && x!==this.current?.item)) {
      this.queue=this.queue.filter(x=>x!==item);
      this.arbiter.approvals.delete(item.approvalToken);
      settleReplayDecision(item,'stopped');
      settleReplayReceipt(item);
    }
  }
  startAgent(task) {
    const run={abort:new AbortController(),tabId:this.active.tabId,origin:this.active.origin,refs:new Map(),lastRef:null,steps:0,busy:false,pending:new Map()};
    this.agentRun=run;
    this.agentState={running:true,message:'',error:null,steps:0};
    const finish=state=>{
      if(this.agentRun!==run) return;
      this.endAgent('RUN_OVER');
      this.agentState={running:false,steps:run.steps,...state};
    };
    this.agent.run({task,signal:run.abort.signal,
      onCommand:params=>this.agentCommand(run,params),
      onCancel:id=>run.pending.get(id)?.('CANCELLED: Hermes gave up on this step.')
    }).then(
      result=>finish({message:result?.message||'',error:null}),
      e=>finish({message:'',error:String(e?.message||e).slice(0,120)})
    );
  }
  async agentCommand(run, params={}) {
    const refuse=error=>({ok:false,error});
    this.expire();
    if(this.agentRun!==run) return refuse('STOPPED: the person stopped this task.');
    if(this.active?.mode!=='browser' || this.active.tabId!==run.tabId || this.active.origin!==run.origin) {
      this.endAgent('TAB_CHANGED');
      return refuse('TAB_CHANGED: the enabled tab changed. Stop.');
    }
    if(run.busy || this.current || this.queue.length) return refuse('BUSY: send one step at a time.');
    if(run.steps>=30) return refuse('STEP_LIMIT: stop and tell the person.');
    run.steps+=1;
    this.agentState={...this.agentState,steps:run.steps};
    const planned=planCommand(params.action, params.arguments||{}, {origin:run.origin,refs:run.refs,lastRef:run.lastRef});
    if(planned.error) return refuse(planned.error);
    const action={id:randomUUID(),target:this.active.target,kind:planned.kind,sensitive:planned.approval,
      payload:{...planned.payload,tabId:run.tabId,agent:true,frameOrigin:run.origin,frameAllowlist:[run.origin]}};
    const item={action,status:needsApproval(action)?'approval_required':'queued',approvalToken:null,review:planned.review,
      expiresAt:this.now()+this.agentDeadlineMs};
    run.busy=true;
    return new Promise(resolve=>{
      let done=false;
      const answer=reply=>{
        if(done) return;
        done=true;
        clearTimeout(timer);
        run.pending.delete(params.command_id);
        run.busy=false;
        resolve(reply);
      };
      // Revoke before answering, so a late click on Approve can never run the step.
      const giveUp=error=>{
        item.cancelled=true;
        if(this.current?.item===item) return answer(refuse('OUTCOME_UNKNOWN: the step may have happened. Stop and tell the person.'));
        this.queue=this.queue.filter(x=>x!==item);
        this.arbiter.approvals.delete(item.approvalToken);
        answer(refuse(error));
      };
      const timer=setTimeout(()=>giveUp('APPROVAL_TIMEOUT: the person did not answer in time. Stop and tell them.'),this.agentDeadlineMs);
      run.pending.set(params.command_id,giveUp);
      item.resolveDecision=decision=>{ item.decision=decision; };
      item.resolveReceipt=()=>answer(this.agentReply(run,item,planned));
      this.queue.push(item);
    });
  }
  agentReply(run, item, planned) {
    const refuse=error=>({ok:false,error});
    if(item.decision==='rejected') return refuse('USER_REJECTED: the person declined this step. Stop and tell them.');
    if(this.agentRun!==run) return refuse('STOPPED: the person stopped this task.');
    if(item.gateReason==='CAPTCHA_PAUSE') return refuse('CAPTCHA: the person must solve the check. Stop and tell them.');
    if(item.gateReason==='PAY_BLOCKED') return refuse('PAYMENT_BLOCKED: Pilot never presses pay or buy controls.');
    if(item.reason==='SECRET_FORM_BLOCKED') return refuse('SECRET_FORM_BLOCKED: this form has a password or card field. Do not retry. Tell the person to do it.');
    if(item.reason==='OTHER_SITE_BLOCKED') return refuse('OTHER_SITE_BLOCKED: this leads to another site. Do not retry. Tell the person.');
    if(item.observed!=='succeeded') return refuse(String(item.reason||item.observation||'STEP_FAILED').replace(/https?:\/\/[^\s"'<>]+/gi,publicUrl).slice(0,200));
    const result={success:true};
    if(['observe','navigate','back'].includes(item.action.kind)) {
      let origin='';
      try { origin=new URL(item.page?.url).origin; } catch { /* no page came back */ }
      if(origin!==run.origin) return refuse('PAGE_UNREADABLE: Pilot could not read the enabled site.');
      const page=buildSnapshot(item.page);
      run.refs=page.refs;
      run.lastRef=null;
      Object.assign(result,{url:publicUrl(item.page.url),title:String(item.page.title||'').slice(0,180),snapshot:page.text,element_count:page.refs.size});
    }
    if(item.action.kind==='click') { result.clicked=planned.ref; run.lastRef=planned.ref; }
    if(item.action.kind==='type') { Object.assign(result,{typed:item.action.payload.text,element:planned.ref}); run.lastRef=planned.ref; }
    if(item.action.kind==='press-key') result.pressed=item.action.payload.key;
    if(item.action.kind==='scroll') result.scrolled=item.action.payload.direction;
    return {ok:true,result};
  }
  expire() {
    if (this.active && (this.now()-this.active.heartbeatAt>(this.active.mode==='desktop'?45_000:5_000) || this.arbiter.lease?.expiresAt<=this.now())) this.stop('heartbeat-or-lease-expired');
  }
  role(req) {
    const bearer=req.headers.authorization?.match(/^Bearer ([a-f0-9]{48})$/)?.[1];
    if (bearer && equal(bearer,this.operatorToken)) return 'operator';
    if (bearer && equal(bearer,this.agentToken)) return 'agent';
    return null;
  }
  checkAction(data) {
    if (!this.active || this.active.mode!=='browser') return {error:'NOT_ARMED'};
    const kind=data?.kind;
    if (!SAFE_KINDS.has(kind)) return {error:'UNSUPPORTED_ACTION'};
    const targetTabId = data.tabId ?? this.active.tabId;
    if (!TAB_OPS.has(kind) && targetTabId !== this.active.tabId) return {error:'WRONG_TAB'};
    if (typeof data.selector!=='undefined' && (typeof data.selector!=='string'||data.selector.length>450)) return {error:'BAD_SELECTOR'};
    if (['type','click','highlight'].includes(kind) && !data.selector?.trim()) return {error:'SELECTOR_REQUIRED'};
    if (kind==='type' && (typeof data.text!=='string'||data.text.length>4000)) return {error:'INVALID_TEXT'};
    if (['navigate','open-tab'].includes(kind) && !webUrl(data.url)) return {error:'INVALID_URL'};
    if (this.planArmed && this.loadedSkill && ['navigate','open-tab'].includes(kind)) {
      const nav=webUrl(data.url);
      if (!nav || !this.loadedSkill.origins.includes(nav.origin)) return {error:'ORIGIN_NOT_ALLOWLISTED'};
    }
    if (kind==='press-key' && (typeof data.key!=='string' || !data.key.trim() || data.key.length>32)) return {error:'INVALID_KEY'};
    const isCommittingOrDangerous = (selector, k) => {
      if (k === 'navigate') {
        if (data.url && this.active?.origin) {
          try {
            const u = new URL(data.url);
            if (u.origin !== this.active.origin) return true;
          } catch { return true; }
        }
        return false;
      }
      if (k === 'click') {
        const linkHref = (typeof data.href === 'string' && data.href.trim()) ? data.href.trim() : extractSelectorHref(selector);
        if (linkHref && sensitiveLinkReason(linkHref, this.active?.origin || '') !== null) return true;
      }
      if (!selector) return false;
      const s = selector.toLowerCase();
      return /#(send|submit|post|delete)\b|\b(submit|send|post|delete|purchase|pay|buy|checkout|remove|transfer)\b/i.test(s);
    };
    let requiresApproval = false;
    if (this.autonomyMode === 'full-auto') {
      requiresApproval = false;
    } else if (this.autonomyMode === 'supervised') {
      requiresApproval = kind === 'click' || kind === 'navigate' || kind === 'open-tab' || data.sensitive === true;
    } else {
      requiresApproval = data.sensitive === true || isCommittingOrDangerous(data.selector, kind);
    }
    const action={id:randomUUID(), target:this.active.target, kind,
      sensitive: requiresApproval,
      payload:{
        tabId: targetTabId,
        selector: data.selector,
        text: data.text,
        pressEnter: Boolean(data.pressEnter),
        key: data.key,
        direction: data.direction,
        amount: data.amount,
        titleMatch: data.titleMatch,
        ms: data.ms,
        url: data.url,
        contextUrl: data.contextUrl,
        ...(typeof data.href === 'string' && data.href.trim() ? { href: data.href.trim().slice(0, 2000) } : {})
      }
    };
    return {action};
  }
  releaseQueued() {
    const pending = this.queue.splice(0);
    for (const item of pending) {
      item.aborted = true;
      if (!item.observed) item.observed = 'failed';
      item.observation = 'aborted';
      settleReplayDecision(item, 'stopped');
      settleReplayReceipt(item);
    }
    return pending.length;
  }
  gateReplayClaim(item, input) {
    const payload = item?.action?.payload || {};
    if (payload.replay !== true && payload.agent !== true) return null;
    const allow = Array.isArray(payload.frameAllowlist) ? payload.frameAllowlist : [];
    if (allow.length) {
      const reported = input && Object.prototype.hasOwnProperty.call(input, 'topOrigin') ? String(input.topOrigin || '') : null;
      const topBad = !allow.includes(this.active?.origin) || (reported !== null && !allow.includes(reported));
      if (topBad) {
        item.gateReason = 'ORIGIN_NOT_ALLOWLISTED';
        this.pageScan = null;
        this.stop('origin-not-allowlisted');
        return { error: 'ORIGIN_NOT_ALLOWLISTED', dispatch: false };
      }
      if (reported && reported !== this.active.origin) {
        item.gateReason = 'ORIGIN_NOT_ALLOWLISTED';
        this.pageScan = null;
        this.releaseQueued();
        return { error: 'ORIGIN_NOT_ALLOWLISTED', dispatch: false };
      }
    }
    if (detectCaptcha(this.pageScan)) {
      item.gateReason = 'CAPTCHA_PAUSE';
      this.queue = this.queue.filter(entry => entry !== item);
      settleReplayReceipt(item);
      return { error: 'CAPTCHA_PAUSE', ...captchaPauseView(this.active.tabId), dispatch: false };
    }
    const kind = item.action.kind;
    const actuating = kind === 'click' || kind === 'press-key' || kind === 'type';
    const selector = typeof payload.selector === 'string' ? payload.selector : '';
    const blob = `${kind} ${selector} ${item.review?.targetLabel || ''}`;
    if (actuating && (blocksOnCheckout(this.pageScan, selector) || isPayText(blob))) {
      const sheet = paySheetFromScan(this.pageScan, payload.expect);
      item.gateReason = 'PAY_BLOCKED';
      item.gateSheet = sheet;
      this.queue = this.queue.filter(entry => entry !== item);
      settleReplayReceipt(item);
      return { error: 'PAY_BLOCKED', paySheet: sheet, clicked: false, focusTab: false, dispatch: false, screenshot: null, solver: false };
    }
    return null;
  }
  loadSkill(ir) {
    const validated = validateSkillIR(ir);
    if (!validated.ok) return { error: 'INVALID_IR', errors: validated.errors };
    this.loadedSkill = validated.skill;
    const hash = skillIrHash(validated.skill);
    return { ok: true, skill: validated.skill, hash, plan: planCard(validated.skill), markdown: renderSkillMarkdown(validated.skill) };
  }
  enqueueReplayStep(step, skill) {
    // Replay sensitivity is computed here. Full-auto checkAction must not clear a sensitive verb.
    if (!this.active || this.active.mode !== 'browser') return { error: 'NOT_ARMED' };
    if (step.captcha === true) return { error: 'CAPTCHA_PAUSE', ...captchaPauseView(this.active.tabId), dispatch: false };
    if (step.see === 'vision') return { error: 'SEE_VISION_UNSUPPORTED' };
    const kind = ['submit', 'send', 'post', 'delete'].includes(step.op) ? 'click' : step.op;
    const framed = Array.isArray(step.frame) && step.frame.length > 0;
    const allow = Array.isArray(skill?.origins) ? skill.origins : [];
    if (!allow.includes(this.active.origin)) return { error: 'ORIGIN_NOT_ALLOWLISTED' };
    if (!allow.includes(step.origin)) return { error: 'ORIGIN_MISMATCH' };
    if (kind === 'navigate' || kind === 'open-tab') {
      const nav = webUrl(step.url);
      if (!nav || !allow.includes(nav.origin)) return { error: 'ORIGIN_MISMATCH' };
    }
    if (kind !== 'navigate' && kind !== 'open-tab' && step.origin !== this.active.origin) {
      const declared = allow.includes(step.origin);
      if (!framed || !declared) return { error: 'ORIGIN_MISMATCH' };
    }
    if (detectCaptcha(this.pageScan)) return { error: 'CAPTCHA_PAUSE', ...captchaPauseView(this.active.tabId), dispatch: false };
    if (isCredentialStep(step)) return { error: 'SECRET_FIELD_BLOCKED' };
    const actuating = ['click', 'press-key', 'type', 'submit', 'send', 'post', 'delete'].includes(step.op);
    if (isPayStep(step) || (actuating && blocksOnCheckout(this.pageScan, step.selector || ''))) {
      return {
        error: 'PAY_BLOCKED',
        paySheet: paySheetFromScan(this.pageScan, step.expect),
        focusTab: false,
        dispatch: false,
        clicked: false,
        screenshot: null,
        solver: false
      };
    }
    const textResult = replayText(step, skill);
    if (textResult.error) return { error: textResult.error };
    const result = this.checkAction({
      kind, selector: step.selector, text: textResult.text, url: step.url, href: step.href, key: step.key,
      direction: step.direction, amount: step.amount, ms: step.ms, pressEnter: step.pressEnter,
      tabId: this.active.tabId
    });
    if (result.error) return result;
    if (isSensitiveStep(step)) {
      result.action.sensitive = true;
      const digest = payloadDigest(step);
      result.action.payload.confirmDigest = digest;
      if (this.replayUnattended && !sensitiveConfirmed(step, this.runConfirms, this.confirmRunId)) {
        const entry = makeNotification('SENSITIVE_UNCONFIRMED', skill?.name, this.now());
        this.notifications.push(entry);
        if (this.replayState) this.replayState.notification = entry;
      }
    }
    const verb = sensitiveVerb(step);
    if (verb) result.action.payload.verb = verb;
    result.action.payload.replay = true;
    if (typeof step.label === 'string' && step.label.trim()) {
      result.action.payload.expectedLabel = step.label.trim().slice(0, 80);
    }
    result.action.payload.frame = Array.isArray(step.frame) ? step.frame.slice(0, 6) : [];
    result.action.payload.shadow = Array.isArray(step.shadow) ? step.shadow.slice(0, 6) : [];
    result.action.payload.retry = {
      max: Number.isInteger(step.retry?.max) ? step.retry.max : 0,
      settle_ms: Number.isInteger(step.retry?.settle_ms) ? step.retry.settle_ms : 300
    };
    result.action.payload.frameOrigin = step.origin;
    result.action.payload.frameAllowlist = allow.slice(0, 16);
    if (step.expect && typeof step.expect === 'object') result.action.payload.expect = step.expect;
    if (step.assertion && (step.assertion.type === 'selector' || step.assertion.type === 'selector-absent')) {
      result.action.payload.assertSelector = step.assertion.selector;
    }
    if (this.queue.length >= 25) return { error: 'QUEUE_FULL' };
    const item = {
      action: result.action,
      status: needsApproval(result.action) ? 'approval_required' : 'queued',
      approvalToken: null,
      review: { origin: step.origin, verb: verb || kind, targetLabel: step.label || step.selector || '', replay: true }
    };
    this.queue.push(item);
    return { ok: true, item, action: this.view(item) };
  }
  setUnattended(on) {
    if (!this.loadedSkill) return { error: 'NO_SKILL' };
    const hash = skillIrHash(this.loadedSkill);
    const suite = this.suiteA.get(hash);
    if (on === true) {
      if (!suite || suite.passed !== true || suite.modelCalls !== 0 || suite.hash !== hash) return { error: 'SUITE_A_REQUIRED' };
      this.unattendedByName.set(this.loadedSkill.name, { on: true, hash, origins: [...this.loadedSkill.origins] });
      return { ok: true, on: true, hash };
    }
    this.unattendedByName.set(this.loadedSkill.name, {
      on: false,
      hash,
      origins: [...(this.loadedSkill.origins || [])]
    });
    return { ok: true, on: false, hash };
  }
  confirmPay() {
    const sheet = this.replayState?.paySheet;
    if (!sheet || this.replayState?.reason !== 'PAY_BLOCKED') return { error: 'NO_PAY_SHEET' };
    if (sheet.confirmEnabled !== true) return { error: 'CONFIRM_DISABLED' };
    if (this.queue.length || this.current) return { error: 'PAY_BLOCKED' };
    const paySheet = { ...sheet, confirmed: true, clicked: false, focusOnly: true };
    this.replayState = {
      ...this.replayState,
      focusTab: true,
      tabId: this.active?.tabId || this.replayState.tabId || null,
      paySheet,
      dispatch: false,
      screenshot: null,
      solver: false
    };
    return { ok: true, focused: true, clicked: false, paySheet };
  }
  view(item, role = 'operator') {
    const isOperator = role === 'operator';
    const payload = isOperator ? item.action.payload : redactPayloadForAgent(item.action.payload);
    const review = isOperator ? (item.review || null) : redactReviewForAgent(item.review);
    return {
      id: item.action.id,
      kind: item.action.kind,
      payload,
      status: item.status,
      review,
      approvalRequired: needsApproval(item.action),
      flagged: flaggedVerb(item),
      expiresAt: item.expiresAt,
      cancelled: item.cancelled
    };
  }
  async dispatch(item) {
    const ready=this.arbiter.precheck(item.action, item.approvalToken);
    if(!ready.ok) return {error:ready.reason};
    let release;
    const completed = new Promise(resolve=>{ release=resolve; });
    const prior=item.status;
    this.current={item, release};
    item.status='executing';
    const promise=this.arbiter.execute(item.action, {
      perform:()=>completed,
      verify:async()=>item.observed||'uncertain'
    },item.approvalToken);
    let early=null;
    promise.then(result=>{
      if(result && result.ok===false && !result.receipt){
        early=result.reason||'EXECUTE_REJECTED';
        item.status=prior;
        if(this.current?.item===item) this.current=null;
        return;
      }
      this.last={...result.receipt, ...(item.reason?{reason:item.reason}:{}), observation: item.observation||null};
      this.queue=this.queue.filter(x=>x!==item);
      if (this.current?.item===item) this.current=null;
      settleReplayReceipt(item);
    }).catch(e=>{
      early=early||'EXECUTE_REJECTED';
      this.last={outcome:'uncertain',error:String(e)};
      const pending=this.queue.splice(0);
      this.current=null;
      item.status=prior;
      for (const queued of pending) {
        settleReplayDecision(queued, 'stopped');
        settleReplayReceipt(queued);
      }
      settleReplayReceipt(item);
    });
    await Promise.resolve();
    if(early) return {error:early};
    if(!this.current || this.current.item!==item || item.status!=='executing') return {error:early||'EXECUTE_REJECTED'};
    return this.view(item);
  }
  status(role='operator') {
    this.expire();
    const isOperator = role === 'operator';
    const last = !this.last
      ? null
      : isOperator
        ? { ...this.last, observation: this.last.observation?.slice(0, 1200) }
        : {
          ...this.last,
          observation: typeof this.last.observation === 'string'
            ? redactUrlsInText(this.last.observation)
            : this.last.observation
        };
    return {
      armed: !!this.active,
      mode: this.active?.mode || 'inactive',
      autonomy: this.autonomyMode,
      app: this.active?.app || null,
      allowedApps: isOperator ? this.desktop.allowedApps() : undefined,
      target: this.active?.target || null,
      tabId: this.active?.tabId || null,
      origin: this.active?.origin || null,
      leaseExpiresAt: this.arbiter.lease?.expiresAt || null,
      pending: this.queue.length,
      current: this.current ? this.view(this.current.item, role) : null,
      last
    };
  }
  reply(res, code, obj, origin) {
    if(origin?.startsWith('chrome-extension://')){
      res.setHeader('Access-Control-Allow-Origin',origin);
      res.setHeader('Vary','Origin');
      res.setHeader('Access-Control-Allow-Headers','Authorization,Content-Type');
      res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
    }
    res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.end(JSON.stringify(obj));
  }
  async route(req,res) {
    const origin=req.headers.origin||'';
    // Reject browser web pages: only installed extension pages or non-browser CLI can call.
    if(origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return this.reply(res,403,{error:'ORIGIN_FORBIDDEN'});
    if(req.method==='OPTIONS') return this.reply(res,204,{},origin);
    const url=new URL(req.url,'http://127.0.0.1');
    const role=this.role(req);
    if(!role) return this.reply(res,401,{error:'AUTH_REQUIRED'},origin);
    let input={};
    if(req.method==='POST') {
      try {
        let body='';for await (const chunk of req){ body+=chunk;if(body.length>MAX_BODY) throw Error('BODY_TOO_LARGE');}
        input=JSON.parse(body||'{}');
      } catch { return this.reply(res,400,{error:'INVALID_BODY'},origin); }
    }
    try {
      const op=role==='operator';
      let output,code=200;
      if(req.method==='GET' && url.pathname==='/v1/status') output=this.status(role);
      else if(op && req.method==='GET' && url.pathname==='/v1/hermes/health') {
        try {output=await this.hermes.health();}
        catch(e){code=503;output={error:String(e?.message||e).slice(0,120)};}
      }
      else if(op && req.method==='GET' && url.pathname==='/v1/agent') {
        output={configured:this.agent.configured,...this.agentState};
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/agent/start') {
        this.expire();
        if(!this.agent.configured){code=409;output={error:'HERMES_AGENT_NOT_CONFIGURED'};}
        else if(!this.active || this.active.mode!=='browser' || this.current || this.queue.length || this.planning || this.agentRun || this.replayTask || this.planArmed) {code=409;output={error:'SESSION_BUSY_OR_NOT_ARMED'};}
        else if(input.tabId!==this.active.tabId || typeof input.task!=='string'||!input.task.trim()||input.task.length>1000) {code=400;output={error:'BAD_TASK_OR_TAB'};}
        else if(['127.0.0.1','localhost','[::1]'].includes(new URL(this.active.origin).hostname) && [String(this.server.address()?.port),'8642'].includes(new URL(this.active.origin).port)) {code=403;output={error:'AGENT_BLOCKED_ON_THIS_PAGE'};}
        else {this.startAgent(input.task.trim());output={ok:true};}
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/hermes/step') {
        this.expire();
        if(!this.active || this.active.mode!=='browser' || this.current || this.queue.length || this.planning || this.agentRun) {code=409;output={error:'SESSION_BUSY_OR_NOT_ARMED'};}
        else if(input.tabId!==this.active.tabId || typeof input.task!=='string'||!input.task.trim()||input.task.length>1000) {code=400;output={error:'BAD_TASK_OR_TAB'};}
        else {
          let snapshot;
          try {snapshot=normalizeSnapshot(input.snapshot);}catch(e){code=400;output={error:String(e.message)};}
          if(snapshot && new URL(snapshot.url).origin!==this.active.origin){code=409;output={error:'PAGE_ORIGIN_CHANGED'};}
          if(snapshot && code===200) {
            const generation=this.arbiter.generation, controller=new AbortController();
            this.planning=controller;
            try {
              const fastStep = input.useFastIntent === false ? null : compileFastIntent({task:input.task,snapshot,history:input.history});
              const step = fastStep || await this.hermes.plan({task:input.task,snapshot,history:input.history,signal:controller.signal});
              // Human interruption, tab change, or another grant invalidates stale model output.
              this.expire();
              if(controller.signal.aborted || !this.active || generation!==this.arbiter.generation){code=409;output={error:'PLAN_INTERRUPTED'};}
              else if(step.kind==='done'){output={ok:true,done:true,message:step.message};}
              else if(step.kind==='batch') {
                const queuedItems=[];
                for(const sub of step.actions) {
                  const result=this.checkAction({...sub,tabId:this.active.tabId,contextUrl:snapshot.url});
                  if(result.error){code=422;output={error:result.error};break;}
                  const observed=snapshot.controls.find(c=>c.selector===sub.selector);
                  const item={action:result.action,status:needsApproval(result.action)?'approval_required':'queued',approvalToken:null,review:{origin:this.active.origin,targetLabel:observed?.label||'',targetType:observed?.kind||''}};
                  this.queue.push(item);
                  queuedItems.push(this.view(item));
                }
                if(code===200) output={ok:true,done:false,batch:true,fast:Boolean(step.fast),completeAfterBatch:Boolean(step.completeAfterBatch),actions:queuedItems,action:queuedItems[0],message:step.message};
              }
              else {
                const result=this.checkAction({...step,tabId:this.active.tabId,contextUrl:snapshot.url});
                if(result.error){code=422;output={error:result.error};}
                else {
                  const observed=snapshot.controls.find(c=>c.selector===step.selector);
                  const item={action:result.action,status:needsApproval(result.action)?'approval_required':'queued',approvalToken:null,review:{origin:this.active.origin,targetLabel:observed?.label||'',targetType:observed?.kind||''}};
                  this.queue.push(item);
                  output={ok:true,done:false,action:this.view(item),message:step.message};
                }
              }
            }catch(e){code=502;output={error:String(e?.message||e).slice(0,120)};}
            finally{if(this.planning===controller)this.planning=null;}
          }
        }
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/desktop/enable') {
        if(this.current || this.planning || this.agentRun){code=409;output={error:'SESSION_BUSY'};}
        else if(!this.desktop.allowedApps().length){code=403;output={error:'NO_DESKTOP_APPS_ALLOWLISTED'};}
        else if(typeof input.app!=='string'||!this.desktop.allowedApps().includes(input.app)){code=403;output={error:'DESKTOP_APP_NOT_ALLOWLISTED'};}
        else {
          this.stop('desktop-new-session');
          const target='desktop:allowlisted-workspace';
          const grant=this.arbiter.grant(target,90_000);
          this.active={mode:'desktop',target,app:input.app,heartbeatAt:this.now()};
          output={ok:true,mode:'desktop',app:input.app,expiresAt:grant.lease.expiresAt};
        }
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/desktop/heartbeat') {
        this.expire();
        if(this.active?.mode!=='desktop'){code=409;output={error:'DESKTOP_NOT_ARMED'};}
        else {this.active.heartbeatAt=this.now();this.arbiter.lease.expiresAt=this.now()+90_000;output={ok:true};}
      }
      else if(op && req.method==='GET' && url.pathname==='/v1/desktop/status') {
        output={allowedApps:this.desktop.allowedApps()};
        try{output.native=await this.desktop.status();}
        catch(e){code=503;output={...output,error:String(e.message||e).slice(0,140)};}
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/hermes/desktop-step') {
        this.expire();
        const app=this.active?.app;
        if(this.active?.mode!=='desktop' || this.current || this.queue.length || this.planning){code=409;output={error:'DESKTOP_SESSION_BUSY_OR_NOT_ARMED'};}
        else if(typeof input.task!=='string'||!input.task.trim()||input.task.length>1000){code=400;output={error:'BAD_TASK'};}
        else {
          const generation=this.arbiter.generation,controller=new AbortController();this.planning=controller;
          try{
            const snapshot=await this.desktop.snapshot(app,controller.signal);
            const step=await this.hermes.planDesktop({task:input.task,snapshot,allowedApps:this.desktop.allowedApps(),history:input.history,signal:controller.signal});
            this.expire();
            if(controller.signal.aborted||!this.active||generation!==this.arbiter.generation){code=409;output={error:'PLAN_INTERRUPTED'};}
            else if(step.kind==='done')output={ok:true,done:true,message:step.message};
            else {
              const permitted=validateDesktopRequest(step,this.desktop.allowlist);
              const action={id:randomUUID(),target:this.active.target,kind:`desktop-${permitted.kind}`,sensitive:true,payload:permitted};
              const item={action,status:'approval_required',approvalToken:null,review:{app:permitted.app,ref:permitted.ref||'',warning:'Inspect the real application before approving; content is not included in this approval.'}};this.queue.push(item);
              output={ok:true,done:false,action:this.view(item),message:step.message};
            }
          }catch(e){code=502;output={error:String(e.message||e).slice(0,150)};}
          finally{if(this.planning===controller)this.planning=null;}
        }
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/desktop/execute') {
        this.expire();const item=this.queue.find(x=>x.action.id===input.id);
        if(this.active?.mode!=='desktop'||!item||this.current||item.status!=='approved'||!item.action.kind.startsWith('desktop-')){
          code=409;output={error:'DESKTOP_EXECUTION_DENIED'};
        } else {
          const claimed=await this.dispatch(item);
          if(claimed.error){code=409;output=claimed;}
          else {
            const controller=new AbortController();this.desktopExecution=controller;
            let receipt;
            try{receipt=await this.desktop.execute(item.action.payload,{signal:controller.signal});}
            catch(e){receipt={outcome:'uncertain',observation:String(e.message||e).slice(0,140)};}
            finally{if(this.desktopExecution===controller)this.desktopExecution=null;}
            if(controller.signal.aborted)receipt.outcome='uncertain';
            if(this.current?.item===item){item.observed=receipt.outcome;item.observation=receipt.observation;this.current.release();}
            if(receipt.outcome==='succeeded' && item.action.payload.kind==='launch' && this.active?.mode==='desktop')this.active.app=item.action.payload.app;
            output={ok:true,outcome:receipt.outcome,observation:receipt.observation};
          }
        }
      }
      else if(op && req.method==='GET' && url.pathname==='/v1/autonomy') {
        output={ok:true,mode:this.autonomyMode};
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/autonomy') {
        const VALID=new Set(['full-auto','smart-gate','autonomous','supervised']);
        this.autonomyMode=VALID.has(input.mode)?input.mode:'supervised';
        output={ok:true,mode:this.autonomyMode};
      }
      else if(req.method==='POST' && url.pathname==='/v1/browser/launch' && (op || (role==='agent' && this.allowAgentQueue))) {
        try { output=await launchBrowser({url:input.url}); }
        catch(e) { code=400; output={error:String(e.message||e).slice(0,120)}; }
      }
      else if(req.method==='GET' && url.pathname==='/v1/tabs') {
        output={ok:true,tabs:this.tabs,activeTabId:this.active?.tabId||null,snapshot:role==='agent'?this.lastSnapshot:undefined};
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/tabs/sync') {
        if(Array.isArray(input.tabs)) {
          this.tabs=input.tabs.slice(0,50).map(t=>({id:t.id,title:String(t.title||'').slice(0,120),url:String(t.url||'').slice(0,500),active:Boolean(t.active)}));
        }
        if(input.snapshot && typeof input.snapshot==='object') {
          try{this.lastSnapshot=normalizeSnapshot(input.snapshot);}catch{}
        }
        output={ok:true,count:this.tabs.length};
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/enable') {
        const u=webUrl(input.url);
        if(!validTab(input.tabId)||!u) {code=400;output={error:'INVALID_TAB_OR_URL'};}
        else if(this.current) {code=409;output={error:'ACTION_IN_FLIGHT'};}
        else {
          this.stop('new-session');
          const VALID=new Set(['full-auto','smart-gate','autonomous','supervised']);
          if(VALID.has(input.autonomy)) this.autonomyMode=input.autonomy;
          const target=`browser:tab-${input.tabId}`;
          const grant=this.arbiter.grant(target,90_000);
          this.active={mode:'browser',target,tabId:input.tabId,origin:u.origin,heartbeatAt:this.now()};
          output={ok:true,target,autonomy:this.autonomyMode,expiresAt:grant.lease.expiresAt};
        }
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/heartbeat') {
        this.expire();
        const nextOrigin=webUrl(input.url)?.origin;
        if (this.planArmed && this.loadedSkill && nextOrigin && !this.loadedSkill.origins.includes(nextOrigin)) {
          if (this.replayUnattended) {
            const entry = makeNotification('ORIGIN_NOT_ALLOWLISTED', this.loadedSkill.name, this.now());
            this.notifications.push(entry);
          }
          this.stop('origin-not-allowlisted'); code=409; output={error:'ORIGIN_NOT_ALLOWLISTED'};
        } else if(this.active && this.active.mode==='browser' && !this.agentRun && input.follow===true && this.autonomyMode!=='supervised' && validTab(input.tabId) && nextOrigin) {
          if(input.tabId!==this.active.tabId || nextOrigin!==this.active.origin) {
            const originChanged=nextOrigin!==this.active.origin;
            this.pageScan=null;
            if(originChanged) this.releaseQueued();
            const target=`browser:tab-${input.tabId}`;
            this.arbiter.grant(target,90_000);
            this.active.target=target;this.active.tabId=input.tabId;this.active.origin=nextOrigin;
            if(!originChanged) {
              for(const q of this.queue){q.action.target=target;if(q.action.payload)q.action.payload.tabId=input.tabId;}
            }
          }
          this.active.heartbeatAt=this.now();this.arbiter.lease.expiresAt=this.now()+90_000;output={ok:true,tabId:this.active.tabId,origin:this.active.origin};
        } else if(!this.active || this.active.mode!=='browser' || input.tabId!==this.active.tabId || nextOrigin!==this.active.origin) {
          if(this.active)this.stop('tab-changed');code=409;output={error:'NOT_ARMED_OR_TAB_CHANGED'};
        } else {this.active.heartbeatAt=this.now();this.arbiter.lease.expiresAt=this.now()+90_000;output={ok:true};}
      }
      else if(req.method==='POST' && url.pathname==='/v1/stop' && op) output=this.stop(input.reason||'operator');
      else if(req.method==='POST' && url.pathname==='/v1/queue' && (op || (role==='agent' && this.allowAgentQueue))) {
        this.expire();
        if(this.replayTask || this.planArmed){code=409;output={error:'REPLAY_IN_PROGRESS'};}
        else if(this.agentRun){code=409;output={error:'AGENT_IN_PROGRESS'};}
        else {
        const result=this.checkAction(input);
        if(result.error){ code=409;output={error:result.error};}
        else if(this.queue.length>=25){code=429;output={error:'QUEUE_FULL'};}
        else {const item={action:result.action,status:needsApproval(result.action)?'approval_required':'queued',approvalToken:null};
          this.queue.push(item);output={ok:true,action:this.view(item, role)};}
        }
      }
      else if(req.method==='POST' && url.pathname==='/v1/queue-batch' && (op || (role==='agent' && this.allowAgentQueue))) {
        this.expire();
        if(this.replayTask || this.planArmed){code=409;output={error:'REPLAY_IN_PROGRESS'};}
        else if(this.agentRun){code=409;output={error:'AGENT_IN_PROGRESS'};}
        else if(!Array.isArray(input.actions)||!input.actions.length||input.actions.length>12){code=400;output={error:'INVALID_BATCH'};}
        else if(this.queue.length+input.actions.length>30){code=429;output={error:'QUEUE_FULL'};}
        else {
          const queued=[];
          for(const act of input.actions) {
            const result=this.checkAction(act);
            if(result.error){code=409;output={error:result.error};break;}
            const item={action:result.action,status:needsApproval(result.action)?'approval_required':'queued',approvalToken:null};
            this.queue.push(item);queued.push(this.view(item, role));
          }
          if(code===200) output={ok:true,actions:queued};
        }
      }
      else if(req.method==='GET' && url.pathname==='/v1/poll' && op) {
        this.expire();
        output={armed:!!this.active, action: this.current?null:(this.queue.find(x=>x.status!=='executing')?this.view(this.queue.find(x=>x.status!=='executing')):null)};
      }
      else if(req.method==='POST' && url.pathname==='/v1/approve' && op) {
        this.expire(); const item=this.queue.find(x=>x.action.id===input.id);
        if(!item||item.status!=='approval_required'){code=409;output={error:'NOT_AWAITING_APPROVAL'};}
        else {
          let fpError = null;
          if (Object.prototype.hasOwnProperty.call(input, 'targetFingerprint') && input.targetFingerprint !== undefined) {
            const fp = normalizeTargetFingerprint(input.targetFingerprint);
            if (!fp) fpError = 'INVALID_TARGET_FINGERPRINT';
            else if (item.action.payload?.targetFingerprint && !targetFingerprintsMatch(item.action.payload.targetFingerprint, fp)) {
              fpError = 'TARGET_CHANGED';
            } else {
              if (!item.action.payload || typeof item.action.payload !== 'object') item.action.payload = {};
              item.action.payload.targetFingerprint = fp;
            }
          }
          if (fpError) { code=409; output={error:fpError}; }
          else {
            const r=this.arbiter.approve(item.action);
            if(!r.ok){code=409;output={error:r.reason};}
            else {
              item.approvalToken=r.token;item.status='approved';
              const digest=item.action.payload?.confirmDigest;
              if (digest && this.confirmRunId) this.runConfirms.set(digest, this.confirmRunId);
              settleReplayDecision(item,'approved');output={ok:true,action:this.view(item, role)};
            }
          }
        }
      }
      else if(req.method==='POST' && url.pathname==='/v1/reject' && op) {
        this.expire();const item=this.queue.find(x=>x.action.id===input.id);
        if(!item||!['approval_required','queued','approved'].includes(item.status)){code=409;output={error:'REJECT_DENIED'};}
        else {this.queue=this.queue.filter(x=>x!==item);settleReplayDecision(item,'rejected');settleReplayReceipt(item);this.last={actionId:item.action.id,outcome:'rejected',at:this.now(),kind:item.action.kind};output={ok:true};}
      }
      else if(req.method==='POST' && url.pathname==='/v1/claim' && op) {
        this.expire();const item=this.queue.find(x=>x.action.id===input.id);
        const digest=item?.action?.payload?.confirmDigest;
        const confirmed=digest && this.runConfirms.get(digest)===this.confirmRunId;
        if(this.replayUnattended && digest && !confirmed) {code=409;output={error:'SENSITIVE_UNCONFIRMED'};}
        else if(!this.active||!item||this.current||!['queued','approved'].includes(item.status)) {code=409;output={error:'CLAIM_DENIED'};}
        else {
          const gated=this.gateReplayClaim(item, input);
          if(gated){code=409;output=gated;}
          else {
            let targetErr = null;
            if (Object.prototype.hasOwnProperty.call(input, 'targetFingerprint') && input.targetFingerprint !== undefined) {
              const fp = normalizeTargetFingerprint(input.targetFingerprint);
              if (!fp) {
                targetErr = 'TARGET_CHANGED';
              } else if (item.action.payload?.targetFingerprint) {
                if (!targetFingerprintsMatch(item.action.payload.targetFingerprint, fp)) targetErr = 'TARGET_CHANGED';
              } else if (needsApproval(item.action)) {
                const bound = this.arbiter.bindTargetFingerprint(item.approvalToken, item.action, fp);
                if (!bound.ok) targetErr = bound.reason;
              }
            }
            if (targetErr) {
              if (targetErr === 'TARGET_CHANGED') {
                item.gateReason = 'TARGET_CHANGED';
                item.observed = 'failed';
                item.reason = 'TARGET_CHANGED';
                item.observation = 'TARGET_CHANGED';
                this.last = {
                  actionId: item.action.id, target: item.action.target, kind: item.action.kind,
                  outcome: 'failed', reason: 'TARGET_CHANGED', observation: 'TARGET_CHANGED', at: this.now()
                };
                this.queue = this.queue.filter(entry => entry !== item);
                settleReplayReceipt(item);
              }
              code=409;output={error:targetErr};
            } else {
              const action=await this.dispatch(item);
              if(action.error){code=409;output=action;}
              else output={ok:true,action};
            }
          }
        }
      }
      else if(req.method==='POST' && url.pathname==='/v1/result' && op) {
        const running=this.current;
        if(!running||running.item.action.kind.startsWith('desktop-')||running.item.action.id!==input.id){code=409;output={error:'NO_MATCHING_ACTION'};}
        else {running.item.observed=['succeeded','failed'].includes(input.outcome)?input.outcome:'uncertain';
          running.item.reason=typeof input.reason==='string'?input.reason.slice(0,80):null;
          running.item.observation= typeof input.observation==='string'?input.observation.slice(0,2400):null;
          running.item.evidence=sanitizeEvidence(input.evidence);
          if(running.item.action.payload?.agent && input.page && typeof input.page==='object') running.item.page=input.page;
          running.release();output={ok:true};}
      }
      else if(op && req.method==='GET' && url.pathname==='/v1/skill/sample') {
        try {
          const file=resolve(dirname(fileURLToPath(import.meta.url)),'../skills/example-search/scripts/skill.ir.json');
          const skill=JSON.parse(readFileSync(file,'utf8'));
          const loaded=this.loadSkill(skill);
          if(loaded.error){code=422;output=loaded;} else output={ok:true, skill:loaded.skill, hash:loaded.hash, plan:loaded.plan};
        } catch { code=404; output={error:'SAMPLE_MISSING'}; }
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/load') {
        const loaded=this.loadSkill(input.skill && typeof input.skill==='object' ? input.skill : input);
        if(loaded.error){code=422;output=loaded;} else output=loaded;
      }
      else if(op && req.method==='GET' && url.pathname==='/v1/skill/plan') {
        const live=this.recorder.active ? { name:'recorded-skill', origins:this.recorder.origins(), bindings:this.recorder.bindings, steps:this.recorder.steps } : null;
        output={ ok:true, recording:this.recorder.active, plan: this.loadedSkill ? planCard(this.loadedSkill) : (live && live.steps.length ? planCard(live) : null), notes:this.recorder.notes.slice(-8) };
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/record') {
        if(input.active===true) {
          if(!this.active || this.active.mode!=='browser'){code=409;output={error:'NOT_ARMED'};}
          else output=this.recorder.start(this.active.origin);
        } else if(input.active===false) {
          const stopped=this.recorder.stop();
          if(!stopped.ok){code=422;output=stopped;}
          else { this.loadedSkill=stopped.skill; const hash=skillIrHash(stopped.skill); output={...stopped, hash, plan:planCard(stopped.skill), markdown:renderSkillMarkdown(stopped.skill)}; }
        } else {code=400;output={error:'BAD_RECORDING'};}
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/record/event') {
        const saved=this.recorder.observe(input);
        if(!saved.ok){code=409;output=saved;} else output=saved;
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/replay') {
        const nested=input.skill && typeof input.skill==='object' && Array.isArray(input.skill.steps);
        const raw=nested ? input.skill : input;
        const started=this.agentRun ? {error:'AGENT_IN_PROGRESS'} : startSkillReplay(this, raw, { heal: input?.heal === true || raw?.heal === true });
        if(started.error==='INVALID_IR'){code=422;output=started;}
        else if(started.error){code=409;output=started;}
        else output=started;
      }
      else if(op && req.method==='GET' && url.pathname==='/v1/skill/replay') {
        output={ ok:true, ...(this.replayState || { running:false, modelCalls:0, healed:false }), plan: this.loadedSkill ? planCard(this.loadedSkill) : null };
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/replay/continue') {
        const continued=continueSkillReplay(this, input);
        if(continued.error){code=409;output=continued;}
        else output=continued;
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/page') {
        const scan=typeof input.html==='string' ? parsePageHtml(input.html) : normalizeScan(input.scan);
        this.pageScan=scan;
        output={ ok:true, captcha: detectCaptcha(scan), pay: scan.pay };
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/unattended') {
        output=this.setUnattended(input.on === true);
        if(output.error) code=409;
      }
      else if(op && req.method==='GET' && url.pathname==='/v1/skill/unattended') {
        const name=this.loadedSkill?.name;
        const pref=name ? this.unattendedByName.get(name) : null;
        output={ ok:true, on: pref?.on === true, hash: pref?.hash || null };
      }
      else if(op && req.method==='POST' && url.pathname==='/v1/skill/pay/confirm') {
        output=this.confirmPay();
        if(output.error) code=409;
      }
      else {code=404;output={error:'NO_ROUTE_OR_ROLE'};}
      return this.reply(res,code,output,origin);
    } catch(e){return this.reply(res,500,{error:'LOCAL_BRIDGE_ERROR'},origin);}
  }
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const allowAgentQueue=process.env.HERMES_ALLOW_AGENT_QUEUE==='1'||process.env.HERMES_ALLOW_AGENT_QUEUE==='true';
  const repoRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  const stateFile=process.env.HERMES_BRIDGE_STATE_FILE?resolve(process.env.HERMES_BRIDGE_STATE_FILE):resolve(repoRoot,'.bridge-runtime.json');
  const hex48=/^[a-f0-9]{48}$/;
  let saved={};
  try {
    const parsed=JSON.parse(readFileSync(stateFile,'utf8'));
    if(hex48.test(parsed.operatorToken)&&hex48.test(parsed.agentToken)) {
      saved={operatorToken:parsed.operatorToken, agentToken:parsed.agentToken};
    }
  } catch { /* first start mints tokens */ }
  const app=new LocalBridge({allowAgentQueue, ...saved});
  const port=await app.listen(Number(process.env.HERMES_BRIDGE_PORT||8787));
  const writeState=()=>{
    try{
      mkdirSync(dirname(stateFile),{recursive:true});
      writeFileSync(stateFile,JSON.stringify({
        pid:process.pid,port,url:`http://127.0.0.1:${port}`,
        operatorToken:app.operatorToken,agentToken:app.agentToken,
        allowAgentQueue,startedAt:new Date().toISOString()
      },null,2),{mode:0o600});
    }catch{/* best-effort local state */}
  };
  writeState();
  console.log(`Hermes Together bridge listening ONLY on http://127.0.0.1:${port}`);
  console.log('Operator pairing token (enter in extension side panel):',app.operatorToken);
  console.log(allowAgentQueue
    ?'Agent queue enabled via HERMES_ALLOW_AGENT_QUEUE (clicks/navigation still require one-use operator approval).'
    :'Direct agent queue disabled by default; only paired operator may request Hermes planning.');
  console.log('Closing this terminal stops the bridge. Never expose these tokens to webpages.');
  const shutdown=()=>{ app.close().finally(()=>process.exit(0)); };
  process.on('SIGINT',shutdown);
  process.on('SIGTERM',shutdown);
}
