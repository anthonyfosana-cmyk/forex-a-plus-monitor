'use strict';

// Pushes a read-only snapshot of the monitor to the fixed Site address, so the
// owner can poll one https URL that never changes. Fire-and-forget on purpose:
// a failed push must never block a check, an approval or a rejection.

const fs = require('fs');
const path = require('path');
const https = require('https');
const { DATA_DIR, readJson, writeJson, ROOT, round, isoDate } = require('./util');
const monitor = require('./monitor');
const monitorConfig = require('../monitor.json');
const chartData = require('./chartData');

const DEFAULT_URL = 'https://fx-monitor-snapshot-7w4rss.freebuff.site';
const SECRET_FILE = process.env.MONITOR_PUSH_SECRET_FILE || path.join(DATA_DIR, 'monitor-push-secret');
const TIMEOUT_MS = 8000;

function closedOf(order) {
  return {
    pair: order.symbol,
    direction: order.side,
    entry: order.entryPrice,
    exitPrice: order.exitPrice,
    exitAt: order.exitAt,
    exitReason: order.exitReason,
    result: order.result || null,
    pips: order.pips == null ? null : order.pips,
    rMultiple: order.rMultiple == null ? null : order.rMultiple,
    netPnl: order.netPnl == null ? null : order.netPnl,
  };
}

function snapshotOf(state) {
  const alerts = (state.alerts || []).filter((alert) => alert.status === 'pending');
  const orders = state.orders || [];
  const open = orders.filter((order) => order.status === 'open');
  const closed = orders.filter((order) => order.status === 'closed');
  return {
    updatedAt: new Date().toISOString(),
    lastCheckAt: state.lastCheckAt || null,
    // One trade at a time: while this list is not empty, no new alert can fire.
    open: open.map((order) => ({
      pair: order.symbol,
      direction: order.side,
      entry: order.entryPrice,
      stop: order.stop,
      takeProfit: order.takeProfit,
      openedAt: order.openedAt,
    })),
    closedCount: closed.length,
    wins: closed.filter((order) => order.result === 'win').length,
    losses: closed.filter((order) => order.result === 'loss').length,
    closed: closed.slice(-5).map(closedOf),
    pending: alerts.map((alert) => ({
      id: alert.id,
      pair: alert.pair,
      direction: alert.direction,
      entry: alert.entry,
      stop: alert.stop,
      takeProfit: alert.takeProfit,
      riskPips: alert.riskPips,
      level: alert.level ? alert.level.label : null,
      reasons: alert.reasons || [],
    })),
    approvedCount: (state.counts && state.counts.approved) || 0,
    ordersCount: (state.counts && state.counts.orders) || 0,
  };
}

// A richer snapshot for the GitHub Pages page. It keeps every field of the
// pushed snapshot and adds chart data for pending alerts plus the risk rules,
// so the always-on page can draw each setup's chart without a server.
function pagesSnapshotOf(state) {
  const base = snapshotOf(state);
  const config = monitorConfig;
  const startingEquity = (state && Number.isFinite(state.startingEquity))
    ? state.startingEquity
    : (config.account && Number.isFinite(config.account.startingEquity) ? config.account.startingEquity : 100000);
  const closedOrders = (state.orders || []).filter((order) => order.status === 'closed');
  const realizedPnl = closedOrders.reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  const openOrders = (state.orders || []).filter((order) => order.status === 'open');
  const unrealizedPnl = openOrders.reduce((sum, order) => sum + (Number(order.unrealized) || 0), 0);
  let equity = (state && Number.isFinite(state.equity)) ? state.equity : null;
  if (equity == null) equity = startingEquity + realizedPnl;

  base.equity = round(equity, 2);
  base.startingEquity = round(startingEquity, 2);
  base.realizedPnl = round(realizedPnl, 2);
  base.unrealizedPnl = round(unrealizedPnl, 2);
  base.riskPerTradePct = config.account.riskPerTradePct;
  base.dailyLossStopPct = config.account.dailyLossStopPct;
  base.consistencyCapPct = config.account.consistencyCapPct;
  base.maxRiskPips = config.risk.maxRiskPips;

  // Today's realized PnL (UTC day) and remaining room on both sides.
  const today = isoDate(new Date());
  const todayRealized = closedOrders
    .filter((order) => String(order.exitAt || '').slice(0, 10) === today)
    .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  base.todayRealizedPnl = round(todayRealized, 2);
  const dayStartEquity = equity - todayRealized;
  const lossStopPct = (config.account.dailyLossStopPct != null ? config.account.dailyLossStopPct : 0.5);
  const threshold = - (lossStopPct / 100) * dayStartEquity;
  base.dailyLossStopRemaining = round(todayRealized - threshold, 2);
  const priorTotal = closedOrders
    .filter((order) => String(order.exitAt || '').slice(0, 10) < today)
    .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  const capPct = (config.account.consistencyCapPct != null ? config.account.consistencyCapPct : 15) / 100;
  if (priorTotal > 0 && capPct > 0 && capPct < 1) {
    const maxTodayProfit = (capPct / (1 - capPct)) * priorTotal;
    base.consistencyProfitRemaining = round(maxTodayProfit - todayRealized, 2);
    base.consistencyMaxTodayProfit = round(maxTodayProfit, 2);
  } else {
    base.consistencyProfitRemaining = null;
    base.consistencyMaxTodayProfit = null;
  }
  base.takeProfitR = config.risk.takeProfitR;

  // Full closed list (all trades) for analytics, separate from the last-5 display list.
  base.closedTrades = closedOrders.map(closedOf);

  const pairsBySymbol = Object.fromEntries(config.pairs.map((pair) => [pair.symbol, pair]));
  const pendingFull = (state.alerts || []).filter((alert) => alert.status === 'pending');
  const chartById = new Map(
    pendingFull.map((alert) => [alert.id, chartData.alertChartData(alert, pairsBySymbol[alert.pair], config)]),
  );
  base.pending = (base.pending || []).map((pending) => ({
    ...pending,
    chart: chartById.get(pending.id) || null,
  }));

  // Open orders with the extra fields the dashboard shows (units, last price,
  // unrealized). Kept additive so an old page still works.
  const openOrdersFull = (state.orders || []).filter((order) => order.status === 'open');
  base.open = openOrdersFull.map((order) => ({
    pair: order.symbol,
    direction: order.side,
    entry: order.entryPrice,
    stop: order.stop,
    takeProfit: order.takeProfit,
    openedAt: order.openedAt,
    units: order.units,
    lastPrice: order.lastPrice,
    unrealized: order.unrealized,
    riskUsd: order.riskUsd,
  }));

  return base;
}

// Writes docs/snapshot.json so GitHub Pages can serve the full dashboard. Safe
// to call on any host: it only writes inside the repo's docs/ folder.
function writePagesSnapshot(state = null) {
  try {
    const current = state || readJson(monitor.MONITOR_STATE_FILE, null);
    if (!current) return false;
    const target = path.join(ROOT, 'docs', 'snapshot.json');
    writeJson(target, pagesSnapshotOf(current));
    return true;
  } catch (error) {
    console.error(`[snapshot] pages write failed: ${error.message}`);
    return false;
  }
}

// The secret comes from the environment when the monitor runs on a host that
// has no data directory (a GitHub runner), and from the file otherwise. The
// promise settles when the push is done or has failed; nothing throws.
function pushSnapshot(state = null) {
  try {
    const current = state || readJson(monitor.MONITOR_STATE_FILE, null);
    if (!current) return Promise.resolve(false);
    const secret = (process.env.MONITOR_PUSH_SECRET || fs.readFileSync(SECRET_FILE, 'utf8')).trim();
    if (!secret) {
      console.error('[snapshot] push skipped: the secret is empty');
      return Promise.resolve(false);
    }
    const target = new URL((process.env.MONITOR_SNAPSHOT_URL || DEFAULT_URL).replace(/\/+$/, '') + '/ingest');
    const payload = JSON.stringify(snapshotOf(current));
    const request = https.request(
      target,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
          'x-monitor-secret': secret,
        },
      },
      (response) => {
        let body = '';
        response.on('data', (chunk) => {
          if (body.length < 500) body += chunk;
        });
        response.on('end', () => {
          if (response.statusCode !== 200) {
            console.error(`[snapshot] push refused: HTTP ${response.statusCode} ${body.slice(0, 200)}`);
          }
        });
      },
    );
    return new Promise((resolve) => {
      request.setTimeout(TIMEOUT_MS, () => request.destroy(new Error(`no answer in ${TIMEOUT_MS} ms`)));
      request.on('error', (error) => {
        console.error(`[snapshot] push failed: ${error.message}`);
        resolve(false);
      });
      request.on('response', (response) => response.on('end', () => resolve(response.statusCode === 200)));
      request.end(payload);
    });
  } catch (error) {
    console.error(`[snapshot] push failed: ${error.message}`);
    return Promise.resolve(false);
  }
}

module.exports = { pushSnapshot, snapshotOf, pagesSnapshotOf, writePagesSnapshot, SECRET_FILE, DEFAULT_URL };