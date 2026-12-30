'use strict';

// Phone approval page for the live robot.
//
// A tiny HTTP server using only Node built-ins. It binds to 127.0.0.1 and
// prints a local URL plus a random access token on startup. Open that URL (or
// the same URL through a tunnel) on a phone to see alerts and approve or
// reject them. Nothing is placed unless a human taps Approve.
//
// Approve/reject reuse live/liveTick.js decide(), which calls liveMonitor.js
// approveAlert()/rejectAlert() with all the same checks (one open position,
// daily loss stop, 15% consistency cap, 2 pip price window, MT5 execution in
// live mode, simulated order in safe mode). This file adds no second approval
// path.

const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { readJson } = require('../src/util');
const intraday = require('../src/intraday');
const liveMonitor = require('./liveMonitor');
const liveTick = require('./liveTick');

const config = require('./liveConfig.json');
const STATE_FILE = liveMonitor.LIVE_STATE_FILE;
const PORT = Number(process.env.LIVE_WEB_PORT || process.env.PORT || 8787);
const HOST = '127.0.0.1';
const TOKEN = crypto.randomBytes(18).toString('hex');

function log(message) { console.log(`[live-web ${new Date().toISOString()}] ${message}`); }

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function readState() {
  return readJson(STATE_FILE, null) || liveMonitor.freshLiveState(config);
}

function latestCachedPrice(pair) {
  try {
    const cache = readJson(intraday.cacheFile(pair, config.feed.interval), null);
    if (!cache || !Array.isArray(cache.bars) || !cache.bars.length) return null;
    const bars = intraday.closedBars(intraday.sanitizeBars(cache.bars), config.feed.interval, new Date());
    return bars.length ? bars[bars.length - 1].close : null;
  } catch (error) { return null; }
}

function buildSnapshot() {
  const state = readState();
  const snap = liveMonitor.monitorSnapshot(state, config);
  const open = (snap.openOrders || []).map((order) => {
    const pair = config.pairs.find((p) => p.symbol === order.symbol);
    const price = latestCachedPrice(pair) || order.lastPrice || order.entryPrice;
    const unrealized = (price != null) ? liveMonitor.pnlOf(order, price) : (order.unrealized || 0);
    const r = (order.riskUsd && order.riskUsd > 0) ? (unrealized / order.riskUsd) : null;
    return {
      symbol: order.symbol,
      side: order.side,
      entry: order.entryPrice,
      stop: order.stop,
      takeProfit: order.takeProfit,
      price: (price != null) ? price : order.lastPrice,
      r: (r != null) ? Number(r.toFixed(2)) : null,
      unrealized: Number((unrealized || 0).toFixed(2)),
      riskUsd: order.riskUsd,
      openedAt: order.openedAt,
      execution: order.execution,
    };
  });
  const pending = (snap.pending || []).map((alert) => {
    const msLeft = Math.max(0, Date.parse(alert.expiresAt) - Date.now());
    return {
      id: alert.id,
      pair: alert.pair,
      direction: alert.direction,
      pattern: alert.pattern,
      entry: alert.entry,
      stop: alert.stop,
      takeProfit: alert.takeProfit,
      riskPips: alert.riskPips,
      reasons: alert.reasons || [],
      level: alert.level ? alert.level.label : null,
      createdAt: alert.createdAt,
      expiresAt: alert.expiresAt,
      msLeft: msLeft,
    };
  });
  const closedRaw = (snap.closedOrders || []).slice();
  const closed = closedRaw
    .slice()
    .sort((a, b) => (Date.parse(b.closedAt || b.exitAt || 0) - Date.parse(a.closedAt || a.exitAt || 0)))
    .slice(0, 6)
    .map((order) => ({
      symbol: order.symbol,
      side: order.side,
      entry: order.entryPrice,
      exit: order.exitPrice,
      pips: order.pips,
      netPnl: order.netPnl,
      result: order.result,
      closedAt: order.closedAt || order.exitAt,
    }));
  return {
    now: new Date().toISOString(),
    mode: snap.mode,
    equity: snap.equity,
    cash: snap.cash,
    startingEquity: snap.startingEquity,
    marketOpen: snap.marketOpen,
    lastCheckAt: snap.lastCheckAt,
    todayRealizedPnl: snap.todayRealizedPnl,
    dailyLossStopDollars: snap.dailyLossStopDollars,
    dailyLossStopRemaining: snap.dailyLossStopRemaining,
    consistencyProfitRemaining: snap.consistencyProfitRemaining,
    tradeLock: snap.tradeLock,
    open: open,
    pending: pending,
    closed: closed,
  };
}

function manilaTime(iso) {
  if (!iso) return '-';
  const d = new Date(Date.parse(iso) + 8 * 60 * 60 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function fmtMs(ms) {
  if (ms <= 0) return 'expired';
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

function pageHtml() {
  const base = '/' + TOKEN;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Live robot approvals</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, system-ui, sans-serif; background: #0b0f14; color: #e6edf3; font-size: 15px; }
  header { padding: 14px 16px; background: #111820; border-bottom: 1px solid #1f2937; position: sticky; top: 0; z-index: 5; }
  header h1 { margin: 0; font-size: 17px; }
  header .sub { color: #9aa4b2; font-size: 12px; margin-top: 2px; }
  main { padding: 12px 16px 40px; }
  .card { background: #151c24; border: 1px solid #1f2937; border-radius: 12px; padding: 12px 14px; margin-bottom: 12px; }
  .row { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .label { color: #9aa4b2; font-size: 12px; }
  .val { font-weight: 600; }
  .mode-safe { color: #f59e0b; }
  .mode-live { color: #ef4444; }
  .alert { border-left: 4px solid #3b82f6; }
  .alert.short { border-left-color: #a855f7; }
  .reasons { color: #9aa4b2; font-size: 12px; margin-top: 4px; }
  .btns { display: flex; gap: 8px; margin-top: 10px; }
  button { flex: 1; padding: 11px 10px; border: 0; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer; }
  .approve { background: #16a34a; color: #fff; }
  .reject { background: #374151; color: #e6edf3; }
  button:disabled { opacity: 0.5; }
  .msg { padding: 10px 12px; border-radius: 8px; margin-bottom: 12px; font-size: 13px; }
  .msg.ok { background: #0f2a1a; border: 1px solid #16a34a; color: #86efac; }
  .msg.err { background: #2a0f0f; border: 1px solid #ef4444; color: #fca5a5; }
  .closed { font-size: 13px; color: #9aa4b2; }
  .closed .line { display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 1px solid #1f2937; }
  .win { color: #86efac; }
  .loss { color: #fca5a5; }
  .empty { color: #9aa4b2; font-style: italic; font-size: 13px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #1f2937; font-size: 11px; }
  .countdown { font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; }
  td { padding: 2px 0; }
</style>
</head>
<body>
<header>
  <h1>Live robot approvals</h1>
  <div class="sub" id="hdr">Loading...</div>
</header>
<main>
  <div id="msg"></div>
  <div id="root"></div>
</main>
<script>
const BASE = ${JSON.stringify(base)};
const qs = new URLSearchParams(location.search);
const msgText = qs.get('msg');
const msgOk = qs.get('ok');
if (msgText) {
  const d = document.createElement('div');
  d.className = 'msg ' + (msgOk === '1' ? 'ok' : 'err');
  d.textContent = msgText;
  document.getElementById('msg').appendChild(d);
}
let pending = [];
let busy = false;
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function fmtNum(v, d) { if (v == null || !isFinite(v)) return '-'; return Number(v).toFixed(d == null ? 2 : d); }
function fmtMs(ms) { if (ms <= 0) return 'expired'; const m = Math.floor(ms/60000); const s = Math.floor((ms%60000)/1000); return m+'m '+s+'s'; }
async function loadState() {
  try {
    const r = await fetch(BASE + '/api/state', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const s = await r.json();
    render(s);
  } catch (e) { document.getElementById('root').textContent = 'Failed to load state: ' + e.message; }
}
function render(s) {
  const root = document.getElementById('root');
  root.innerHTML = '';
  const hdr = document.getElementById('hdr');
  hdr.textContent = (s.mode === 'live' ? 'LIVE' : 'SAFE') + '  |  equity $' + fmtNum(s.equity,2) + '  |  ' + (s.marketOpen ? 'market open' : 'market closed') + '  |  last tick ' + (s.lastCheckAt ? new Date(s.lastCheckAt).toLocaleTimeString() : 'never');
  // account card
  const acct = el('div','card');
  acct.innerHTML = '<div class="row"><span class="label">Mode</span><span class="val ' + (s.mode==='live'?'mode-live':'mode-safe') + '">' + s.mode.toUpperCase() + '</span></div>'
    + '<div class="row"><span class="label">Equity</span><span class="val">$' + fmtNum(s.equity,2) + '</span></div>'
    + '<div class="row"><span class="label">Today realized P&L</span><span class="val">$' + fmtNum(s.todayRealizedPnl,2) + '</span></div>'
    + '<div class="row"><span class="label">Daily loss stop</span><span class="val">$' + fmtNum(s.dailyLossStopDollars,2) + ' (' + fmtNum(s.dailyLossStopRemaining,2) + ' left)</span></div>';
  if (s.consistencyProfitRemaining != null) acct.innerHTML += '<div class="row"><span class="label">Consistency room</span><span class="val">$' + fmtNum(s.consistencyProfitRemaining,2) + '</span></div>';
  root.appendChild(acct);
  // open position
  const oc = el('div','card');
  oc.innerHTML = '<h3 style="margin:0 0 6px;font-size:14px;color:#9aa4b2">Open position</h3>';
  if (!s.open || !s.open.length) { oc.innerHTML += '<div class="empty">None open.</div>'; }
  else {
    for (const o of s.open) {
      oc.innerHTML += '<div class="row"><span class="label">Pair</span><span class="val">' + esc(o.symbol) + ' ' + esc(o.side).toUpperCase() + '</span></div>'
        + '<div class="row"><span class="label">Entry</span><span class="val">' + fmtNum(o.entry,5) + '</span></div>'
        + '<div class="row"><span class="label">Stop</span><span class="val">' + fmtNum(o.stop,5) + '</span></div>'
        + '<div class="row"><span class="label">Target</span><span class="val">' + fmtNum(o.takeProfit,5) + '</span></div>'
        + '<div class="row"><span class="label">Current price</span><span class="val">' + fmtNum(o.price,5) + '</span></div>'
        + '<div class="row"><span class="label">R</span><span class="val">' + (o.r==null?'-':o.r+'R') + '  ($' + fmtNum(o.unrealized,2) + ')</span></div>'
        + '<div class="row"><span class="label">Opened</span><span class="val">' + esc(o.openedAt) + '  (' + esc(o.execution) + ')</span></div>';
    }
  }
  root.appendChild(oc);
  // pending alerts
  const pc = el('div','card');
  pc.innerHTML = '<h3 style="margin:0 0 6px;font-size:14px;color:#9aa4b2">Pending alerts (' + (s.pending?s.pending.length:0) + ')</h3>';
  pending = s.pending || [];
  if (!pending.length) { pc.innerHTML += '<div class="empty">No pending alerts. Run a tick on the laptop to create one.</div>'; }
  for (const a of pending) {
    const card = el('div','card alert ' + (a.direction==='short'?'short':''));
    card.innerHTML = '<div class="row"><span class="val">' + esc(a.pair) + ' ' + esc(a.direction).toUpperCase() + '</span><span class="pill">' + esc(a.pattern) + '</span></div>'
      + '<div class="row"><span class="label">Entry</span><span class="val">' + fmtNum(a.entry,5) + '</span></div>'
      + '<div class="row"><span class="label">Stop</span><span class="val">' + fmtNum(a.stop,5) + '</span></div>'
      + '<div class="row"><span class="label">Target</span><span class="val">' + fmtNum(a.takeProfit,5) + '</span></div>'
      + '<div class="row"><span class="label">Risk</span><span class="val">' + fmtNum(a.riskPips,1) + ' pips</span></div>'
      + '<div class="reasons">' + esc((a.reasons||[]).join(' · ')) + '</div>'
      + '<div class="row" style="margin-top:6px"><span class="label">Expires in</span><span class="val countdwon" data-id="' + esc(a.id) + '" data-exp="' + esc(a.expiresAt) + '">' + fmtMs(a.msLeft) + '</span></div>';
    const btns = el('div','btns');
    const ab = el('button','approve','Approve'); ab.type='button';
    const rb = el('button','reject','Reject'); rb.type='button';
    ab.addEventListener('click', () => doAction('approve', a.id, ab, rb));
    rb.addEventListener('click', () => doAction('reject', a.id, ab, rb));
    btns.appendChild(ab); btns.appendChild(rb);
    card.appendChild(btns);
    pc.appendChild(card);
  }
  root.appendChild(pc);
  // closed trades
  const cc = el('div','card');
  cc.innerHTML = '<h3 style="margin:0 0 6px;font-size:14px;color:#9aa4b2">Recent closed trades</h3>';
  if (!s.closed || !s.closed.length) { cc.innerHTML += '<div class="empty">None yet.</div>'; }
  else {
    for (const c of s.closed) {
      const cls = c.result === 'win' ? 'win' : (c.result === 'loss' ? 'loss' : '');
      cc.innerHTML += '<div class="line"><span>' + esc(c.symbol) + ' ' + esc(c.side).toUpperCase() + '  ' + fmtNum(c.pips,1) + 'p</span><span class="' + cls + '">$' + fmtNum(c.netPnl,2) + '</span></div>';
    }
  }
  root.appendChild(cc);
}
async function doAction(kind, id, ab, rb) {
  if (busy) return;
  busy = true; ab.disabled = true; rb.disabled = true;
  try {
    const r = await fetch(BASE + '/api/' + kind + '/' + encodeURIComponent(id), { method: 'POST' });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok) {
      const extra = data.order ? (' Order ' + data.order.id + ' (' + data.order.execution + ').') : '';
      location.href = '/?token=' + encodeURIComponent(TOKEN) + '&msg=' + encodeURIComponent((kind==='approve'?'Approved':'Rejected') + ' ' + id + extra) + '&ok=1';
    } else {
      location.href = '/?token=' + encodeURIComponent(TOKEN) + '&msg=' + encodeURIComponent(data.error || (kind + ' failed')) + '&ok=0';
    }
  } catch (e) {
    location.href = '/?token=' + encodeURIComponent(TOKEN) + '&msg=' + encodeURIComponent(e.message) + '&ok=0';
  } finally { busy = false; }
}
// countdown refresh
setInterval(() => {
  document.querySelectorAll('.countdwon').forEach((n) => {
    const exp = n.getAttribute('data-exp');
    const ms = Date.parse(exp) - Date.now();
    n.textContent = fmtMs(ms);
  });
}, 1000);
// auto refresh state every 4s
setInterval(loadState, 4000);
loadState();
</script>
</body>
</html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 64) { reject(new Error('body too large')); return; }
      data += chunk.toString('utf8');
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function send(res, status, body, type) {
  const buf = Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(buf);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
}

function parseRoute(reqUrl) {
  const url = new URL(reqUrl, 'http://localhost');
  const segs = url.pathname.split('/').filter(Boolean);
  let token = url.searchParams.get('token') || '';
  let rest = segs.slice();
  if (segs.length && tokenMatches(segs[0], TOKEN)) {
    token = segs[0];
    rest = segs.slice(1);
  }
  return { url, token, rest };
}

// Serialize approve/reject calls so two taps cannot race on the state file.
let decisionQueue = Promise.resolve();
function queueDecision(kind, id) {
  const run = decisionQueue.then(() => liveTick.decide(kind, id));
  decisionQueue = run.then(() => {}, () => {});
  return run;
}

const server = http.createServer(async (req, res) => {
  const { url, token, rest } = parseRoute(req.url);
  if (!tokenMatches(token, TOKEN)) {
    send(res, 404, 'Not found');
    return;
  }
  try {
    if (req.method === 'GET' && (rest.length === 0 || (rest.length === 1 && rest[0] === ''))) {
      send(res, 200, pageHtml(), 'text/html; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && rest.join('/') === 'api/state') {
      sendJson(res, 200, buildSnapshot());
      return;
    }
    const approveMatch = rest.join('/').match(/^api\/approve\/(.+)$/);
    const rejectMatch = rest.join('/').match(/^api\/reject\/(.+)$/);
    if (approveMatch || rejectMatch) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'use POST' });
        return;
      }
      const id = decodeURIComponent((approveMatch || rejectMatch)[1]);
      const kind = approveMatch ? 'approve' : 'reject';
      try {
        const result = await queueDecision(kind, id);
        sendJson(res, result && result.ok ? 200 : (result && result.code ? result.code : 400), result || { ok: false, error: 'no result' });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error.message });
      }
      return;
    }
    send(res, 404, 'Not found');
  } catch (error) {
    log('request error: ' + (error && error.message ? error.message : error));
    sendJson(res, 500, { ok: false, error: error.message });
  }
});

server.listen(PORT, HOST, () => {
  const url = 'http://' + HOST + ':' + PORT + '/' + TOKEN + '/';
  log('Live robot approval page listening on ' + url);
  console.log('');
  console.log('Local URL:  ' + url);
  console.log('Access token: ' + TOKEN);
  console.log('');
  console.log('Bind: ' + HOST + ':' + PORT + ' (loopback only).');
  console.log('Keep the URL and token private. A Cloudflare quick tunnel can expose');
  console.log('http://localhost:' + PORT + ' to your phone while the laptop is on.');
});

server.on('error', (error) => {
  console.error('[live-web] failed to listen: ' + error.message);
  process.exit(1);
});
