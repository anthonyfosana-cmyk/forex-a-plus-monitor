'use strict';

// HTTP server for the local monitor: poll prices, check setups, open orders,
// and serve the dashboard. The same monitor rules run on the GitHub Actions
// runner via src/monitorTick.js, so this file stays as the interactive host.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { URL } = require('url');
const { DATA_DIR, readJson, writeJson, ROOT } = require('./util');
const intraday = require('./intraday');
const monitor = require('./monitor');
const push = require('./pushSnapshot');
const monitorConfig = require('../monitor.json');
const chartData = require('./chartData');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

function loadState() {
  return readJson(monitor.MONITOR_STATE_FILE, null) || monitor.freshMonitorState(monitorConfig);
}

function saveState(state) {
  writeJson(monitor.MONITOR_STATE_FILE, state);
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function text(response, status, body, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  response.end(body);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });
}

function latestCachedPrice(pair) {
  const cache = readJson(intraday.cacheFile(pair, monitorConfig.feed.interval), null);
  if (!cache || !Array.isArray(cache.bars) || !cache.bars.length) return null;
  const bars = intraday.closedBars(intraday.sanitizeBars(cache.bars), monitorConfig.feed.interval, new Date());
  return bars.length ? bars[bars.length - 1].close : null;
}

async function loadMarket() {
  const market = {};
  for (const pair of monitorConfig.pairs) {
    const m15 = await intraday.loadIntraday(pair, {
      interval: monitorConfig.feed.interval,
      range: monitorConfig.feed.range,
      ttlMinutes: monitorConfig.feed.cacheTtlMinutes,
    });
    const h1 = await intraday.loadIntraday(pair, {
      interval: monitorConfig.feed.trendInterval,
      range: monitorConfig.feed.trendRange,
      ttlMinutes: monitorConfig.feed.cacheTtlMinutes,
    });
    market[pair.symbol] = {
      m15: intraday.closedBars(m15.bars, monitorConfig.feed.interval),
      h1: intraday.closedBars(h1.bars, monitorConfig.feed.trendInterval),
      error: m15.error || h1.error,
    };
  }
  return market;
}

async function handleCheck(request, response) {
  const state = loadState();
  const market = await loadMarket();
  const result = monitor.monitorTick({
    config: monitorConfig,
    state,
    market,
    onChange: (current) => saveState(current),
  });
  saveState(state);
  push.pushSnapshot(state);
  push.writePagesSnapshot(state);
  json(response, 200, { checked: result.checked, fired: result.fired, marketOpen: result.marketOpen, lastCheckAt: state.lastCheckAt });
}

async function handleApprove(request, response, alertId) {
  const state = loadState();
  await loadMarket();
  const pair = monitorConfig.pairs.find((p) => p.symbol === (loadState().alerts.find((a) => a.id === alertId) || {}).pair);
  const price = latestCachedPrice(pair);
  if (!price) return json(response, 400, { error: 'no intraday price available' });
  const result = monitor.approveAlert({ state, alertId, price, config: monitorConfig });
  saveState(state);
  push.pushSnapshot(state);
  push.writePagesSnapshot(state);
  json(response, result.ok ? 200 : 400, result);
}

async function handleReject(request, response, alertId) {
  const state = loadState();
  const result = monitor.rejectAlert({ state, alertId });
  saveState(state);
  push.pushSnapshot(state);
  push.writePagesSnapshot(state);
  json(response, result.ok ? 200 : 400, result);
}

function handleSnapshot(response) {
  const state = loadState();
  const pairsBySymbol = Object.fromEntries(monitorConfig.pairs.map((p) => [p.symbol, p]));
  const pending = (state.alerts || []).filter((a) => a.status === 'pending').map((alert) => ({
    id: alert.id,
    pair: alert.pair,
    direction: alert.direction,
    entry: alert.entry,
    stop: alert.stop,
    takeProfit: alert.takeProfit,
    riskPips: alert.riskPips,
    level: alert.level ? alert.level.label : null,
    reasons: alert.reasons || [],
    chart: chartData.alertChartData(alert, pairsBySymbol[alert.pair], monitorConfig),
  }));
  const open = (state.orders || []).filter((o) => o.status === 'open').map((o) => ({
    pair: o.symbol,
    direction: o.side,
    entry: o.entryPrice,
    stop: o.stop,
    takeProfit: o.takeProfit,
    openedAt: o.openedAt,
    units: o.units,
    lastPrice: o.lastPrice,
    unrealized: o.unrealized,
    riskUsd: o.riskUsd,
  }));
  const closed = (state.orders || []).filter((o) => o.status === 'closed').slice(-5).map((o) => ({
    pair: o.symbol,
    direction: o.side,
    entry: o.entryPrice,
    exitPrice: o.exitPrice,
    exitAt: o.exitAt,
    exitReason: o.exitReason,
    result: o.result || null,
    pips: o.pips == null ? null : o.pips,
    rMultiple: o.rMultiple == null ? null : o.rMultiple,
    netPnl: o.netPnl == null ? null : o.netPnl,
  }));
  const closedAll = (state.orders || []).filter((o) => o.status === 'closed');
  json(response, 200, {
    updatedAt: new Date().toISOString(),
    lastCheckAt: state.lastCheckAt || null,
    riskPerTradePct: monitorConfig.account.riskPerTradePct,
    dailyLossStopPct: monitorConfig.account.dailyLossStopPct,
    consistencyCapPct: monitorConfig.account.consistencyCapPct,
    maxRiskPips: monitorConfig.risk.maxRiskPips,
    takeProfitR: monitorConfig.risk.takeProfitR,
    open,
    closedCount: closedAll.length,
    wins: closedAll.filter((o) => o.result === 'win').length,
    losses: closedAll.filter((o) => o.result === 'loss').length,
    closed,
    pending,
    approvedCount: (state.counts && state.counts.approved) || 0,
    ordersCount: (state.counts && state.counts.orders) || 0,
  });
}

function handleIndex(response) {
  const file = path.join(ROOT, 'docs', 'index.html');
  const body = fs.readFileSync(file, 'utf8');
  text(response, 200, body, 'text/html; charset=utf-8');
}

function handleChart(response, url) {
  const symbol = url.searchParams.get('symbol');
  const interval = url.searchParams.get('interval') || monitorConfig.feed.interval;
  const pair = monitorConfig.pairs.find((p) => p.symbol === symbol);
  if (!pair) return json(response, 404, { error: 'unknown pair' });
  const cache = readJson(intraday.cacheFile(pair, interval), null);
  const bars = cache ? intraday.closedBars(intraday.sanitizeBars(cache.bars), interval, new Date()) : [];
  json(response, 200, { symbol, interval, bars });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  try {
    if (request.method === 'GET' && url.pathname === '/') return handleIndex(response);
    if (request.method === 'GET' && url.pathname === '/snapshot') return handleSnapshot(response);
    if (request.method === 'GET' && url.pathname === '/chart') return handleChart(response, url);
    if (request.method === 'POST' && url.pathname === '/check') return await handleCheck(request, response);
    const approveMatch = url.pathname.match(/^\/approve\/(.+)$/);
    if (request.method === 'POST' && approveMatch) return await handleApprove(request, response, decodeURIComponent(approveMatch[1]));
    const rejectMatch = url.pathname.match(/^\/reject\/(.+)$/);
    if (request.method === 'POST' && rejectMatch) return await handleReject(request, response, decodeURIComponent(rejectMatch[1]));
    if (request.method === 'GET' && url.pathname === '/favicon.ico') return response.end();
    json(response, 404, { error: 'not found' });
  } catch (error) {
    json(response, 500, { error: error.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Forex monitor listening on http://${HOST}:${PORT}`);
});
