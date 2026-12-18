'use strict';

// Live trading robot for the $50 Vantage MT5 account.
//
// Same A+ rules as the paper monitor (src/monitor.js + src/setups.js): seven
// majors, M15 signals with the H1 trend filter, pullback or BRC, 1-15 pip
// risk, 2R target, 1 pip stop buffer, max 2 pip spread, 3-bar alert expiry,
// 12-bar cooldown, one trade at a time. The only differences are:
//   - a fixed 0.01 lot per trade (1000 units), not risk-sized
//   - real orders on MT5 when credentials are set, otherwise a safe paper
//     simulation so the whole flow can be tested first
//   - daily loss stop 0.5% and 15% consistency cap, reset at midnight UTC
//
// Safe mode is the default: no credentials -> no real order is ever placed.

const path = require('path');
const { spawnSync } = require('child_process');
const { ROOT } = require('../src/util');
const util = require('../src/util');
const setups = require('../src/setups');

const LIVE_DATA_DIR = path.join(ROOT, 'live', 'data');
const LIVE_STATE_FILE = path.join(LIVE_DATA_DIR, 'live-state.json');
const LIVE_JOURNAL_FILE = path.join(LIVE_DATA_DIR, 'live-journal.jsonl');

function ensureDir(d) { util.ensureDir(d); }

function writeEvent(type, payload = {}) {
  const event = typeof type === 'string' ? { type, ...payload } : type;
  const entry = { ts: new Date().toISOString(), ...event };
  util.appendJsonl(LIVE_JOURNAL_FILE, entry);
  return entry;
}

function freshLiveState(config, now = new Date()) {
  const equity = config.account.startingEquity;
  return {
    version: 1,
    mode: isLiveMode(config) ? 'live' : 'safe',
    startedOn: util.isoDate(now),
    startingEquity: equity,
    cash: equity,
    equity,
    peakEquity: equity,
    lastCheckAt: null,
    lastBarTime: {},
    checks: {},
    marketOpen: true,
    alerts: [],
    orders: [],
    counts: { checks: 0, alerts: 0, approved: 0, rejected: 0, expired: 0, cleared: 0, suppressed: 0, orders: 0, closed: 0 },
  };
}

function isMarketOpen(now) {
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  if (day === 6) return false;
  if (day === 5 && hour >= 21) return false;
  if (day === 0 && hour < 21) return false;
  return true;
}

function pairOf(config, symbol) {
  return config.pairs.find((pair) => pair.symbol === symbol) || null;
}

function mt5Credentials(config) {
  const m = (config && config.mt5) || {};
  return {
    server: (process.env.MT5_SERVER || m.server || '').trim(),
    login: (process.env.MT5_LOGIN || m.login || '').trim(),
    password: process.env.MT5_PASSWORD || m.password || '',
    symbolSuffix: (process.env.MT5_SYMBOL_SUFFIX || m.symbolSuffix || '').trim(),
    path: process.env.MT5_PATH || m.path || '',
  };
}

function isLiveMode(config) {
  const c = mt5Credentials(config);
  return process.env.LIVE_TRADING_ENABLED === 'true' && Boolean(c.server && c.login && c.password);
}

function expireAlerts(state, config, now, log, market = null) {
  const deadlineBars = config.strategy.alert.expiryBars;
  for (const alert of state.alerts) {
    if (alert.status !== 'pending') continue;
    const bars = market && market[alert.pair] ? market[alert.pair].m15 : null;
    const latest = bars && bars.length ? bars[bars.length - 1].time : null;
    const deadline = Date.parse(alert.signal.time) + deadlineBars * 15 * 60 * 1000;
    if (!latest || Date.parse(latest) < deadline) continue;
    alert.status = 'expired';
    alert.resolvedAt = now.toISOString();
    alert.reason = `no decision within ${deadlineBars} M15 bars of the signal`;
    state.counts.expired += 1;
    log('alert.expired', { alertId: alert.id, symbol: alert.pair, direction: alert.direction, reason: alert.reason });
  }
}

function createAlert(state, setupAlert, config, now, log) {
  const pair = pairOf(config, setupAlert.pair);

  const running = state.orders.find((order) => order.status === 'open');
  if (running) {
    state.counts.suppressed += 1;
    log('alert.suppressed', { symbol: setupAlert.pair, direction: setupAlert.direction, level: setupAlert.level.label, reason: `one trade at a time: ${running.symbol} ${running.side} is still open (${running.id})` });
    return { alert: null, suppressed: true };
  }

  const waiting = state.alerts.find((alert) => alert.status === 'pending' && alert.pair === setupAlert.pair);
  if (waiting) {
    state.counts.suppressed += 1;
    log('alert.suppressed', { symbol: setupAlert.pair, direction: setupAlert.direction, level: setupAlert.level.label, reason: 'an alert on this pair is already waiting for a decision' });
    return { alert: null, suppressed: true };
  }

  const cooldownMs = (config.strategy.alert.cooldownBars || 0) * 15 * 60 * 1000;
  const recent = state.alerts.find((alert) => alert.pair === setupAlert.pair && now.getTime() - Date.parse(alert.createdAt) < cooldownMs);
  if (recent) {
    state.counts.suppressed += 1;
    log('alert.suppressed', { symbol: setupAlert.pair, direction: setupAlert.direction, level: setupAlert.level.label, reason: `cooldown: last alert on this pair was ${Math.round((now.getTime() - Date.parse(recent.createdAt)) / 60000)} min ago (${config.strategy.alert.cooldownBars} bars)` });
    return { alert: null, suppressed: true };
  }

  const openOrder = state.orders.find((order) => order.status === 'open' && order.symbol === setupAlert.pair);
  if (openOrder) {
    state.counts.suppressed += 1;
    log('alert.suppressed', { symbol: setupAlert.pair, reason: `an order is already open on this pair (${openOrder.id})` });
    return { alert: null, suppressed: true };
  }

  const alert = {
    id: util.uuid(),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + config.strategy.alert.expiryBars * 15 * 60 * 1000).toISOString(),
    pair: setupAlert.pair,
    direction: setupAlert.direction,
    pattern: setupAlert.pattern,
    entry: util.round(setupAlert.entry, pair.decimals),
    stop: util.round(setupAlert.stop, pair.decimals),
    takeProfit: util.round(setupAlert.takeProfit, pair.decimals),
    riskPips: util.round(setupAlert.riskPips, 1),
    level: setupAlert.level,
    confirmation: setupAlert.confirmation,
    trend: setupAlert.trend,
    signal: setupAlert.signal,
    reasons: setupAlert.reasons,
    status: 'pending',
    resolvedAt: null,
    orderId: null,
  };
  state.alerts.push(alert);
  state.counts.alerts += 1;
  log('alert.created', { alertId: alert.id, symbol: alert.pair, direction: alert.direction, pattern: alert.pattern, entry: alert.entry, stop: alert.stop, takeProfit: alert.takeProfit, riskPips: alert.riskPips, level: alert.level, confirmation: alert.confirmation, reasons: alert.reasons, note: 'waiting for a human decision; no order placed' });
  return { alert };
}

function pnlOf(order, price) {
  const factor = order.quote === 'USD' ? 1 : 1 / price;
  return (price - order.entryPrice) * (order.side === 'long' ? 1 : -1) * order.units * factor;
}

function markToMarket(state, market) {
  let unrealized = 0;
  for (const order of state.orders) {
    if (order.status !== 'open') continue;
    const bars = (market[order.symbol] && market[order.symbol].m15) || [];
    const last = bars[bars.length - 1];
    const price = last ? last.close : order.entryPrice;
    order.lastPrice = price;
    order.unrealized = util.round(pnlOf(order, price), 2);
    unrealized += order.unrealized;
  }
  state.equity = util.round(state.cash + unrealized, 2);
  state.peakEquity = Math.max(state.peakEquity || state.equity, state.equity);
}

function closeOrder({ state, order, exitPrice, exitReason, barTime, config, log }) {
  const pair = pairOf(config, order.symbol);
  const dir = order.side === 'long' ? 1 : -1;
  const factor = order.quote === 'USD' ? 1 : 1 / exitPrice;
  const gross = (exitPrice - order.entryPrice) * dir * order.units * factor;
  const costs = pair.spreadPips * pair.pip * factor * order.units;
  const netPnl = gross - costs;
  const pips = ((exitPrice - order.entryPrice) * dir) / pair.pip;

  order.status = 'closed';
  order.exitPrice = util.round(exitPrice, pair.decimals);
  order.exitAt = barTime;
  order.exitReason = exitReason;
  order.result = exitReason === 'take_profit' ? 'win' : netPnl > 0 ? 'win' : 'loss';
  order.pips = util.round(pips, 1);
  order.grossPnl = util.round(gross, 2);
  order.costsUsd = util.round(costs, 2);
  order.netPnl = util.round(netPnl, 2);
  order.rMultiple = order.riskUsd ? util.round(netPnl / order.riskUsd, 2) : null;
  order.closedAt = new Date().toISOString();
  state.cash = util.round(state.cash + netPnl, 2);
  state.counts.closed += 1;
  log('order.closed', { orderId: order.id, symbol: order.symbol, side: order.side, entryPrice: order.entryPrice, exitPrice: order.exitPrice, exitAt: order.exitAt, exitReason: order.exitReason, result: order.result, pips: order.pips, netPnl: order.netPnl, rMultiple: order.rMultiple });
  return order;
}

function manageOrdersSafe({ state, market, config, now, log }) {
  for (const order of state.orders) {
    if (order.status !== 'open') continue;
    const bars = ((market[order.symbol] && market[order.symbol].m15) || [])
      .filter((bar) => Date.parse(bar.time) > Date.parse(order.openedAt) && Date.parse(bar.time) <= now.getTime())
      .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    for (const bar of bars) {
      const dir = order.side === 'long' ? 1 : -1;
      const stopHit = dir === 1 ? bar.low <= order.stop : bar.high >= order.stop;
      const tpHit = dir === 1 ? bar.high >= order.takeProfit : bar.low <= order.takeProfit;
      let exit = null;
      if (stopHit) {
        exit = { price: dir === 1 ? Math.min(bar.open, order.stop) : Math.max(bar.open, order.stop), reason: 'stop' };
      } else if (tpHit) {
        exit = { price: order.takeProfit, reason: 'take_profit' };
      }
      if (!exit) continue;
      closeOrder({ state, order, exitPrice: exit.price, exitReason: exit.reason, barTime: bar.time, config, log });
      break;
    }
  }
}

function syncLivePositions({ state, config, log }) {
  // Best-effort: ask MT5 which positions are still open. If a tracked order's
  // ticket is gone, the broker closed it (SL/TP hit) - record the closure.
  const creds = mt5Credentials(config);
  const openTickets = new Set();
  let exitInfo = {};
  try {
    const payload = JSON.stringify({ action: 'status', ...creds });
    const res = spawnSync('python', [path.join(ROOT, 'live', 'mt5_executor.py')], { input: payload, encoding: 'utf8', timeout: 30000 });
    if (res.status !== 0) throw new Error(res.stderr || res.stdout || 'executor failed');
    const out = JSON.parse((res.stdout || '').trim());
    if (!out.ok) throw new Error(out.error || 'executor error');
    for (const p of out.positions || []) openTickets.add(String(p.ticket));
    exitInfo = out.closed || {};
  } catch (error) {
    log('live.sync_failed', { reason: error.message });
    return;
  }
  for (const order of state.orders) {
    if (order.status !== 'open' || !order.mt5Ticket) continue;
    if (openTickets.has(String(order.mt5Ticket))) continue;
    // closed by broker
    const info = exitInfo[String(order.mt5Ticket)] || {};
    const exitPrice = Number.isFinite(info.price) ? info.price : (order.lastPrice || order.entryPrice);
    closeOrder({ state, order, exitPrice, exitReason: info.reason || 'broker_close', barTime: info.time || new Date().toISOString(), config, log });
  }
}

function todayUtc(now) { return now.toISOString().slice(0, 10); }

function dailyLossStopBlocks(state, config, now) {
  const lossStopPct = config.account.dailyLossStopPct;
  if (!Number.isFinite(lossStopPct)) return { blocked: false };
  const today = todayUtc(now);
  const todayRealized = (state.orders || [])
    .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) === today)
    .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  const dayStartEquity = Number(state.equity) - todayRealized;
  const threshold = - (lossStopPct / 100) * dayStartEquity;
  if (todayRealized <= threshold + 1e-9) {
    return { blocked: true, reason: `daily loss stop of ${lossStopPct}% hit (today ${util.round(todayRealized, 2)}, limit ${util.round(threshold, 2)}); resets at midnight UTC` };
  }
  return { blocked: false, todayRealized, dayStartEquity, threshold };
}

function consistencyBlocks(state, config, now) {
  const capPct = config.account.consistencyCapPct;
  if (!Number.isFinite(capPct)) return { blocked: false };
  const today = todayUtc(now);
  const todayRealized = (state.orders || [])
    .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) === today)
    .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  const priorTotal = (state.orders || [])
    .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) < today)
    .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  const CAP = capPct / 100;
  if (priorTotal > 0 && CAP > 0 && CAP < 1) {
    const maxTodayProfit = (CAP / (1 - CAP)) * priorTotal;
    if (todayRealized + 1e-9 >= maxTodayProfit) {
      return { blocked: true, reason: `consistency cap of ${capPct}% would be exceeded (today ${util.round(todayRealized, 2)}, limit ${util.round(maxTodayProfit, 2)})` };
    }
  }
  return { blocked: false };
}

async function approveAlert({ state, alertId, price, config, now = new Date(), log = writeEvent }) {
  const alert = state.alerts.find((item) => item.id === alertId);
  if (!alert) return { ok: false, code: 404, error: 'alert not found' };
  if (alert.status !== 'pending') return { ok: false, code: 409, error: `alert is already ${alert.status}` };

  const running = state.orders.find((order) => order.status === 'open');
  if (running) return { ok: false, code: 409, error: `a trade is already open on ${running.symbol}; one trade at a time` };

  const pair = pairOf(config, alert.pair);
  const slippage = Math.abs(price - alert.entry) / pair.pip;
  if (slippage > (config.execution.maxSlippagePips || 2.0)) {
    alert.status = 'expired';
    alert.resolvedAt = now.toISOString();
    alert.reason = `price moved ${slippage.toFixed(1)} pips away from the alert entry (max ${config.execution.maxSlippagePips})`;
    state.counts.expired += 1;
    log('alert.expired', { alertId: alert.id, symbol: alert.pair, reason: alert.reason });
    return { ok: false, code: 410, error: alert.reason };
  }

  // daily rules
  const lossCheck = dailyLossStopBlocks(state, config, now);
  if (lossCheck.blocked) {
    log('alert.approve_rejected', { alertId: alert.id, symbol: alert.pair, reason: 'daily loss stop hit' });
    return { ok: false, code: 409, error: lossCheck.reason };
  }
  const capCheck = consistencyBlocks(state, config, now);
  if (capCheck.blocked) {
    log('alert.approve_rejected', { alertId: alert.id, symbol: alert.pair, reason: 'consistency cap would be exceeded' });
    return { ok: false, code: 409, error: capCheck.reason };
  }

  const live = isLiveMode(config);
  const units = config.account.fixedUnits || 1000;
  const side = alert.direction;
  const dir = side === 'long' ? 1 : -1;
  const stopDistance = Math.abs(price - alert.stop);
  const quoteFactor = pair.quote === 'USD' ? 1 : 1 / price;
  const riskUsd = util.round(stopDistance * units * quoteFactor, 2);

  let mt5Ticket = null;
  let mt5Result = null;
  if (live) {
    const creds = mt5Credentials(config);
    const suffix = creds.symbolSuffix;
    const mt5Symbol = (pair.mt5Symbol || pair.symbol.replace('/', '')) + suffix;
    const payload = JSON.stringify({
      action: 'place',
      server: creds.server,
      login: creds.login,
      password: creds.password,
      path: creds.path,
      symbol: mt5Symbol,
      side: side === 'long' ? 'buy' : 'sell',
      volume: config.account.fixedLots,
      sl: alert.stop,
      tp: alert.takeProfit,
      comment: `A+ ${alert.pair} ${alert.pattern}`,
    });
    try {
      const res = spawnSync('python', [path.join(ROOT, 'live', 'mt5_executor.py')], { input: payload, encoding: 'utf8', timeout: 60000 });
      if (res.status !== 0) throw new Error((res.stderr || res.stdout || 'executor failed').trim());
      mt5Result = JSON.parse((res.stdout || '').trim());
      if (!mt5Result.ok) throw new Error(mt5Result.error || 'order rejected by MT5');
      mt5Ticket = mt5Result.ticket;
    } catch (error) {
      log('alert.approve_rejected', { alertId: alert.id, symbol: alert.pair, reason: 'mt5 place failed', error: error.message });
      return { ok: false, code: 502, error: `MT5 order failed: ${error.message}` };
    }
  }

  const order = {
    id: util.uuid(),
    alertId: alert.id,
    symbol: alert.pair,
    quote: pair.quote,
    side: alert.direction,
    units,
    entryPrice: util.round(price, pair.decimals),
    stop: alert.stop,
    takeProfit: alert.takeProfit,
    riskPips: alert.riskPips,
    riskUsd,
    openedAt: now.toISOString(),
    status: 'open',
    lastPrice: util.round(price, pair.decimals),
    unrealized: 0,
    mt5Ticket,
    execution: live ? 'live' : 'safe',
  };
  alert.status = 'approved';
  alert.resolvedAt = now.toISOString();
  alert.orderId = order.id;
  state.orders.push(order);
  state.counts.approved += 1;
  state.counts.orders += 1;
  log('alert.approved', { alertId: alert.id, orderId: order.id, symbol: alert.pair, side: alert.direction, units: order.units, entryPrice: order.entryPrice, stop: order.stop, takeProfit: order.takeProfit, riskPips: order.riskPips, riskUsd: order.riskUsd, execution: order.execution, mt5Ticket });
  log('order.opened', { orderId: order.id, alertId: alert.id, symbol: order.symbol, side: order.side, units: order.units, entryPrice: order.entryPrice, stop: order.stop, takeProfit: order.takeProfit, note: live ? 'real order placed on MT5' : 'safe-mode paper order (no real order)' });

  // clear other pending
  const cleared = [];
  for (const other of state.alerts) {
    if (other.status !== 'pending' || other.id === alert.id) continue;
    other.status = 'cleared';
    other.resolvedAt = now.toISOString();
    other.reason = `cleared: ${order.symbol} ${order.side} was approved, and only one trade runs at a time`;
    state.counts.cleared = (state.counts.cleared || 0) + 1;
    cleared.push(other);
    log('alert.cleared', { alertId: other.id, symbol: other.pair, direction: other.direction, reason: other.reason, approvedAlertId: alert.id });
  }

  return { ok: true, order, alert, cleared };
}

function rejectAlert({ state, alertId, reason, now = new Date(), log = writeEvent }) {
  const alert = state.alerts.find((item) => item.id === alertId);
  if (!alert) return { ok: false, code: 404, error: 'alert not found' };
  if (alert.status !== 'pending') return { ok: false, code: 409, error: `alert is already ${alert.status}` };
  alert.status = 'rejected';
  alert.resolvedAt = now.toISOString();
  alert.reason = reason || 'rejected by the owner';
  state.counts.rejected += 1;
  log('alert.rejected', { alertId: alert.id, symbol: alert.pair, direction: alert.direction, reason: alert.reason });
  return { ok: true, alert };
}

function monitorTick({ config, state, market, now = new Date(), log = writeEvent, onChange = null }) {
  const result = { checked: 0, fired: [], skipped: [], marketOpen: isMarketOpen(now) };
  state.marketOpen = result.marketOpen;
  state.mode = isLiveMode(config) ? 'live' : 'safe';
  expireAlerts(state, config, now, log, market);

  if (!result.marketOpen) {
    state.lastCheckAt = now.toISOString();
    return result;
  }

  for (const pair of config.pairs) {
    const feed = market[pair.symbol] || {};
    const m15 = feed.m15 || [];
    const h1 = feed.h1 || [];
    const lastBar = m15[m15.length - 1];
    if (!lastBar) {
      log('monitor.check', { symbol: pair.symbol, fired: false, reason: feed.error || 'no intraday bars' });
      continue;
    }
    const barAgeMinutes = (now.getTime() - Date.parse(lastBar.time)) / 60000;
    if (barAgeMinutes > 45) {
      log('monitor.check', { symbol: pair.symbol, barTime: lastBar.time, fired: false, reason: `last M15 bar is ${Math.round(barAgeMinutes)} min old (feed behind or market closed); not trading stale candles` });
      continue;
    }
    if (state.lastBarTime[pair.symbol] === lastBar.time) continue;
    if (feed.error) {
      log('monitor.check', { symbol: pair.symbol, barTime: lastBar.time, fired: false, reason: `feed is stale: ${feed.error}`, note: 'no alert will fire on stale data' });
      continue;
    }
    if (pair.spreadPips > config.risk.maxSpreadPips) {
      state.lastBarTime[pair.symbol] = lastBar.time;
      log('monitor.check', { symbol: pair.symbol, barTime: lastBar.time, fired: false, reason: `spread ${pair.spreadPips} pips over the ${config.risk.maxSpreadPips} pip limit` });
      continue;
    }

    state.lastBarTime[pair.symbol] = lastBar.time;
    state.counts.checks += 1;
    result.checked += 1;

    let verdict;
    try {
      verdict = setups.evaluate({ pair, m15, h1, cfg: config, now });
    } catch (error) {
      log('monitor.check', { symbol: pair.symbol, barTime: lastBar.time, fired: false, reason: `check error: ${error.message}` });
      continue;
    }

    const base = { symbol: pair.symbol, barTime: lastBar.time, barDate: lastBar.date, price: util.round(lastBar.close, pair.decimals), trend: verdict.trend ? verdict.trend.dir : null, fired: Boolean(verdict.fired) };
    state.checks[pair.symbol] = { at: now.toISOString(), barTime: lastBar.time, price: util.round(lastBar.close, pair.decimals), trend: verdict.trend ? verdict.trend.dir : null, fired: Boolean(verdict.fired), reason: verdict.fired ? 'A+ setup' : verdict.reason };

    if (!verdict.fired) {
      result.skipped.push({ symbol: pair.symbol, reason: verdict.reason });
      log('setup.skipped', { ...base, reason: verdict.reason });
      continue;
    }

    const created = createAlert(state, verdict.alert, config, now, log);
    if (onChange) onChange(state);
    if (created.alert) {
      result.fired.push(created.alert);
      log('setup.alert', { ...base, alertId: created.alert.id, direction: created.alert.direction, entry: created.alert.entry, stop: created.alert.stop, takeProfit: created.alert.takeProfit, riskPips: created.alert.riskPips, level: created.alert.level, confirmation: created.alert.confirmation, reasons: created.alert.reasons });
    }
  }

  if (isLiveMode(config)) {
    syncLivePositions({ state, config, log });
  } else {
    manageOrdersSafe({ state, market, config, now, log });
  }
  markToMarket(state, market);
  state.lastCheckAt = now.toISOString();
  return result;
}

function monitorSnapshot(state, config) {
  const alerts = state.alerts.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const openOrders = state.orders.filter((order) => order.status === 'open');
  const today = new Date().toISOString().slice(0, 10);
  const todayRealized = (state.orders || [])
    .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) === today)
    .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  const priorTotal = (state.orders || [])
    .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) < today)
    .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
  const dayStartEquity = Number(state.equity) - todayRealized;
  const lossStopPct = (config.account.dailyLossStopPct != null ? config.account.dailyLossStopPct : 0.5);
  const threshold = - (lossStopPct / 100) * dayStartEquity;
  const capPct = (config.account.consistencyCapPct != null ? config.account.consistencyCapPct : 15) / 100;
  let consistencyProfitRemaining = null;
  if (priorTotal > 0 && capPct > 0 && capPct < 1) {
    const maxTodayProfit = (capPct / (1 - capPct)) * priorTotal;
    consistencyProfitRemaining = maxTodayProfit - todayRealized;
  }
  return {
    equity: state.equity,
    cash: state.cash,
    startingEquity: state.startingEquity,
    mode: state.mode,
    marketOpen: state.marketOpen,
    lastCheckAt: state.lastCheckAt,
    startedOn: state.startedOn,
    counts: state.counts,
    checks: state.checks,
    tradeLock: openOrders.length > 0,
    pending: alerts.filter((alert) => alert.status === 'pending'),
    recent: alerts.filter((alert) => alert.status !== 'pending').slice(0, 12),
    openOrders: state.orders.filter((order) => order.status === 'open'),
    closedOrders: state.orders.filter((order) => order.status === 'closed').slice(0, 12),
    pairs: config.pairs.map((pair) => ({ symbol: pair.symbol, pip: pair.pip, decimals: pair.decimals, spreadPips: pair.spreadPips })),
    fixedLots: config.account.fixedLots,
    fixedUnits: config.account.fixedUnits,
    dailyLossStopPct: config.account.dailyLossStopPct,
    consistencyCapPct: config.account.consistencyCapPct,
    todayRealizedPnl: Math.round((todayRealized + Number.EPSILON) * 100) / 100,
    dailyLossStopRemaining: Math.round((todayRealized - threshold + Number.EPSILON) * 100) / 100,
    consistencyProfitRemaining: consistencyProfitRemaining == null ? null : Math.round((consistencyProfitRemaining + Number.EPSILON) * 100) / 100,
    dailyLossStopDollars: Math.round((Math.abs(threshold) + Number.EPSILON) * 100) / 100,
  };
}

module.exports = {
  LIVE_STATE_FILE,
  LIVE_JOURNAL_FILE,
  LIVE_DATA_DIR,
  writeEvent,
  freshLiveState,
  isMarketOpen,
  monitorTick,
  manageOrdersSafe,
  syncLivePositions,
  createAlert,
  expireAlerts,
  approveAlert,
  rejectAlert,
  monitorSnapshot,
  pnlOf,
  mt5Credentials,
  isLiveMode,
  dailyLossStopBlocks,
  consistencyBlocks,
};
