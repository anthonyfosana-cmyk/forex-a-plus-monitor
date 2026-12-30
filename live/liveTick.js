'use strict';

const path = require('path');
const { readJson, writeJson } = require('../src/util');
const intraday = require('../src/intraday');
const liveMonitor = require('./liveMonitor');
const config = require('./liveConfig.json');

const STATE_FILE = liveMonitor.LIVE_STATE_FILE;

function log(message) { console.log(`[live ${new Date().toISOString()}] ${message}`); }

function readState() {
  return readJson(STATE_FILE, null) || liveMonitor.freshLiveState(config);
}

async function loadMarket() {
  const market = {};
  for (const pair of config.pairs) {
    const m15 = await intraday.loadIntraday(pair, { interval: config.feed.interval, range: config.feed.range, ttlMinutes: config.feed.cacheTtlMinutes });
    const h1 = await intraday.loadIntraday(pair, { interval: config.feed.trendInterval, range: config.feed.trendRange, ttlMinutes: config.feed.cacheTtlMinutes });
    market[pair.symbol] = {
      m15: intraday.closedBars(m15.bars, config.feed.interval),
      h1: intraday.closedBars(h1.bars, config.feed.trendInterval),
      error: m15.error || h1.error,
    };
  }
  return market;
}

async function tick() {
  const state = readState();
  const market = await loadMarket();
  const result = liveMonitor.monitorTick({ config, state, market, onChange: (current) => writeJson(STATE_FILE, current) });
  writeJson(STATE_FILE, state);
  log(`tick done: mode ${state.mode}, checked ${result.checked} pair(s), ${result.fired.length} new alert(s), market ${result.marketOpen ? 'open' : 'closed'}`);
  if (result.fired.length) log(`new: ${result.fired.map((a) => `${a.pair} ${a.direction}`).join(', ')}`);
  return result;
}

async function decide(kind, alertId) {
  if (!alertId) throw new Error(`an alert id is needed for ${kind}`);
  const state = readState();
  await loadMarket();
  const alert = state.alerts.find((item) => item.id === alertId);
  if (!alert) throw new Error(`alert ${alertId} not found`);

  let result;
  if (kind === 'reject') {
    result = liveMonitor.rejectAlert({ state, alertId });
  } else {
    const pair = config.pairs.find((item) => item.symbol === alert.pair);
    // latest cached price
    const cache = readJson(require('../src/intraday').cacheFile(pair, config.feed.interval), null);
    const bars = cache ? require('../src/intraday').closedBars(require('../src/intraday').sanitizeBars(cache.bars), config.feed.interval, new Date()) : [];
    const price = bars.length ? bars[bars.length - 1].close : null;
    if (!price) throw new Error(`no intraday price for ${alert.pair}; cannot place an order`);
    result = await liveMonitor.approveAlert({ state, alertId, price, config });
  }
  writeJson(STATE_FILE, state);
  log(`${kind} ${alertId}: ${result.ok ? 'done' : result.error}`);
  if (!result.ok) process.exitCode = 1;
  return result;
}

async function main() {
  const command = (process.argv[2] || 'tick').toLowerCase();
  const alertId = process.argv[3] || '';
  if (command === 'tick') await tick();
  else if (command === 'approve' || command === 'reject') await decide(command, alertId);
  else if (command === 'list') {
    const state = readState();
    const snap = liveMonitor.monitorSnapshot(state, config);
    console.log(`\nMode: ${snap.mode} | equity $${snap.equity} | open orders ${snap.openOrders.length}`);
    console.log(`Pending alerts: ${snap.pending.length}`);
    for (const a of snap.pending) console.log(`  ${a.id}  ${a.pair} ${a.direction.toUpperCase()} ${a.pattern} entry ${a.entry} stop ${a.stop} tp ${a.takeProfit} risk ${a.riskPips}pips`);
    if (snap.pending.length) { console.log('\nApprove: node live/liveTick.js approve <id>'); console.log('Reject:  node live/liveTick.js reject <id>'); }
    console.log('');
  } else throw new Error(`unknown command: ${command}`);
}

if (require.main === module) {
  main().catch((error) => { console.error(`[live] failed: ${error.message}`); process.exitCode = 1; });
}
module.exports = { STATE_FILE, decide };
