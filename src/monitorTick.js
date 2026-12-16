'use strict';

// One monitor pass, for a host that is not this machine (a GitHub Actions
// runner). It uses the same modules as the server tick, so the rules cannot
// drift: seven majors, closed M15 bars, 15 pip cap, 2R target, one trade at a
// time, close on any bar that touches the stop or the target.
//
// Usage:
//   node src/monitorTick.js            # run one tick
//   node src/monitorTick.js approve ID # approve one alert, at the last price
//   node src/monitorTick.js reject ID  # reject one alert
//
// State and journal stay in data/monitor-state.json and
// data/monitor-journal.jsonl, the same files the server uses.

const path = require('path');
const { DATA_DIR, readJson, writeJson } = require('./util');
const intraday = require('./intraday');
const monitor = require('./monitor');
const push = require('./pushSnapshot');
const monitorConfig = require('../monitor.json');

function log(message) {
  console.log(`[tick ${new Date().toISOString()}] ${message}`);
}

function readState() {
  return readJson(monitor.MONITOR_STATE_FILE, null) || monitor.freshMonitorState(monitorConfig);
}

// Same as the server: the latest closed cached M15 close for a pair.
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

async function tick() {
  const state = readState();
  const market = await loadMarket();
  const result = monitor.monitorTick({
    config: monitorConfig,
    state,
    market,
    onChange: (current) => writeJson(monitor.MONITOR_STATE_FILE, current),
  });
  writeJson(monitor.MONITOR_STATE_FILE, state);
  await push.pushSnapshot(state);
  push.writePagesSnapshot(state);

  log(
    `tick done: checked ${result.checked} pair(s), ${result.fired.length} new alert(s), ` +
      `market ${result.marketOpen ? 'open' : 'closed'}, last check ${state.lastCheckAt}`,
  );
  if (result.fired.length) log(`new: ${result.fired.map((a) => `${a.pair} ${a.direction}`).join(', ')}`);
  return result;
}

async function decide(kind, alertId) {
  if (!alertId) throw new Error(`an alert id is needed for ${kind}`);
  const state = readState();
  // Refresh prices first so a decision is made against the newest closed bar.
  await loadMarket();
  const alert = state.alerts.find((item) => item.id === alertId);
  if (!alert) throw new Error(`alert ${alertId} not found`);

  let result;
  if (kind === 'reject') {
    result = monitor.rejectAlert({ state, alertId });
  } else {
    const pair = monitorConfig.pairs.find((item) => item.symbol === alert.pair);
    const price = latestCachedPrice(pair);
    if (!price) throw new Error(`no intraday price for ${alert.pair}; cannot place an order`);
    result = monitor.approveAlert({ state, alertId, price, config: monitorConfig });
  }
  writeJson(monitor.MONITOR_STATE_FILE, state);
  await push.pushSnapshot(state);
  push.writePagesSnapshot(state);
  log(`${kind} ${alertId}: ${result.ok ? 'done' : result.error}`);
  if (!result.ok) process.exitCode = 1;
  return result;
}

async function main() {
  const command = (process.argv[2] || 'tick').toLowerCase();
  const alertId = process.argv[3] || '';
  if (command === 'tick') await tick();
  else if (command === 'approve' || command === 'reject') await decide(command, alertId);
  else throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`[tick] failed: ${error.message}`);
  process.exitCode = 1;
});

// Keep the paths in one place, so the workflow commits the right files.
module.exports = { DATA_DIR, path };
