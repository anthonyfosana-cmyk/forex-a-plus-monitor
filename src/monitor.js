'use strict';

// Forex monitor: watches the seven majors, turns a completed A+ setup into an
// alert, and only ever places a paper order when a human approves that alert.
// It has its own state, journal and paper account. It never touches the
// six-month daily run's state.json or journal.jsonl.

const path = require('path');
const { DATA_DIR, appendJsonl, isoDate, round, uuid } = require('./util');
const setups = require('./setups');
const risk = require('./risk');

const MONITOR_STATE_FILE = path.join(DATA_DIR, 'monitor-state.json');
const MONITOR_JOURNAL_FILE = path.join(DATA_DIR, 'monitor-journal.jsonl');

// Accepts either an event object or (type, payload), so every caller writes
// a proper event rather than a spread string.
function writeEvent(type, payload = {}) {
  const event = typeof type === 'string' ? { type, ...payload } : type;
  const entry = { ts: new Date().toISOString(), ...event };
  appendJsonl(MONITOR_JOURNAL_FILE, entry);
  return entry;
}

function freshMonitorState(config, now = new Date()) {
  const equity = config.account.startingEquity;
  return {
    version: 1,
    mode: 'paper-monitor',
    startedOn: isoDate(now),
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

// Sunday 21:00 UTC open, Friday 21:00 UTC close.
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

// Alerts expire on bars, not wall clock: a Friday alert stays open over the
// weekend because no candles print, and is still actionable at the next open.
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

  // One trade at a time: while a paper order is open, no new alert may fire at
  // all, on any pair. The monitor starts watching again when it closes.
  const running = state.orders.find((order) => order.status === 'open');
  if (running) {
    state.counts.suppressed += 1;
    log('alert.suppressed', {
      symbol: setupAlert.pair,
      direction: setupAlert.direction,
      level: setupAlert.level.label,
      reason: `one trade at a time: ${running.symbol} ${running.side} is still open (${running.id})`,
    });
    return { alert: null, suppressed: true };
  }

  const waiting = state.alerts.find((alert) => alert.status === 'pending' && alert.pair === setupAlert.pair);
  if (waiting) {
    state.counts.suppressed += 1;
    log('alert.suppressed', {
      symbol: setupAlert.pair,
      direction: setupAlert.direction,
      level: setupAlert.level.label,
      reason: 'an alert on this pair is already waiting for a decision',
    });
    return { alert: null, suppressed: true };
  }

  // A+ means rare. The same pair cannot alert again for a cooldown window even
  // if the level keeps getting touched candle after candle.
  const cooldownMs = (config.strategy.alert.cooldownBars || 0) * 15 * 60 * 1000;
  const recent = state.alerts.find(
    (alert) => alert.pair === setupAlert.pair && now.getTime() - Date.parse(alert.createdAt) < cooldownMs,
  );
  if (recent) {
    state.counts.suppressed += 1;
    log('alert.suppressed', {
      symbol: setupAlert.pair,
      direction: setupAlert.direction,
      level: setupAlert.level.label,
      reason: `cooldown: last alert on this pair was ${Math.round((now.getTime() - Date.parse(recent.createdAt)) / 60000)} min ago (${config.strategy.alert.cooldownBars} bars)`,
    });
    return { alert: null, suppressed: true };
  }

  const openOrder = state.orders.find((order) => order.status === 'open' && order.symbol === setupAlert.pair);
  if (openOrder) {
    state.counts.suppressed += 1;
    log('alert.suppressed', {
      symbol: setupAlert.pair,
      reason: `a paper order is already open on this pair (${openOrder.id})`,
    });
    return { alert: null, suppressed: true };
  }

  const alert = {
    id: uuid(),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + config.strategy.alert.expiryBars * 15 * 60 * 1000).toISOString(),
    pair: setupAlert.pair,
    direction: setupAlert.direction,
    pattern: setupAlert.pattern,
    entry: round(setupAlert.entry, pair.decimals),
    stop: round(setupAlert.stop, pair.decimals),
    takeProfit: round(setupAlert.takeProfit, pair.decimals),
    riskPips: round(setupAlert.riskPips, 1),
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
  log('alert.created', {
    alertId: alert.id,
    symbol: alert.pair,
    direction: alert.direction,
    pattern: alert.pattern,
    entry: alert.entry,
    stop: alert.stop,
    takeProfit: alert.takeProfit,
    riskPips: alert.riskPips,
    level: alert.level,
    confirmation: alert.confirmation,
    reasons: alert.reasons,
    note: 'waiting for a human decision; no order placed',
  });
  return { alert };
}

// Runs one monitor pass over closed M15 bars. Mutates `state`.
function monitorTick({ config, state, market, now = new Date(), log = writeEvent, onChange = null }) {
  const result = { checked: 0, fired: [], skipped: [], marketOpen: isMarketOpen(now) };
  state.marketOpen = result.marketOpen;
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
      log('monitor.check', {
        symbol: pair.symbol,
        barTime: lastBar.time,
        fired: false,
        reason: `last M15 bar is ${Math.round(barAgeMinutes)} min old (feed behind or market closed); not trading stale candles`,
      });
      continue;
    }
    if (state.lastBarTime[pair.symbol] === lastBar.time) continue; // this bar was already checked
    if (feed.error) {
      log('monitor.check', {
        symbol: pair.symbol,
        barTime: lastBar.time,
        fired: false,
        reason: `feed is stale: ${feed.error}`,
        note: 'no alert will fire on stale data',
      });
      continue;
    }
    if (pair.spreadPips > config.risk.maxSpreadPips) {
      state.lastBarTime[pair.symbol] = lastBar.time;
      log('monitor.check', {
        symbol: pair.symbol,
        barTime: lastBar.time,
        fired: false,
        reason: `spread ${pair.spreadPips} pips over the ${config.risk.maxSpreadPips} pip limit`,
      });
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

    const base = {
      symbol: pair.symbol,
      barTime: lastBar.time,
      barDate: lastBar.date,
      price: round(lastBar.close, pair.decimals),
      trend: verdict.trend ? verdict.trend.dir : null,
      fired: Boolean(verdict.fired),
    };
    state.checks[pair.symbol] = {
      at: now.toISOString(),
      barTime: lastBar.time,
      price: round(lastBar.close, pair.decimals),
      trend: verdict.trend ? verdict.trend.dir : null,
      fired: Boolean(verdict.fired),
      reason: verdict.fired ? 'A+ setup' : verdict.reason,
    };

    if (!verdict.fired) {
      result.skipped.push({ symbol: pair.symbol, reason: verdict.reason });
      log('setup.skipped', { ...base, reason: verdict.reason });
      continue;
    }

    const created = createAlert(state, verdict.alert, config, now, log);
    if (onChange) onChange(state);
    if (created.alert) {
      result.fired.push(created.alert);
      log('setup.alert', {
        ...base,
        alertId: created.alert.id,
        direction: created.alert.direction,
        entry: created.alert.entry,
        stop: created.alert.stop,
        takeProfit: created.alert.takeProfit,
        riskPips: created.alert.riskPips,
        level: created.alert.level,
        confirmation: created.alert.confirmation,
        reasons: created.alert.reasons,
      });
    }
  }

  manageOrders({ state, market, config, now, log });
  markToMarket(state, market);
  state.lastCheckAt = now.toISOString();
  return result;
}

function markToMarket(state, market) {
  let unrealized = 0;
  for (const order of state.orders) {
    if (order.status !== 'open') continue;
    const bars = (market[order.symbol] && market[order.symbol].m15) || [];
    const last = bars[bars.length - 1];
    const price = last ? last.close : order.entryPrice;
    order.lastPrice = price;
    order.unrealized = round(pnlOf(order, price), 2);
    unrealized += order.unrealized;
  }
  state.equity = round(state.cash + unrealized, 2);
  state.peakEquity = Math.max(state.peakEquity || state.equity, state.equity);
}

function pnlOf(order, price) {
  const factor = order.quote === 'USD' ? 1 : 1 / price;
  return (price - order.entryPrice) * (order.side === 'long' ? 1 : -1) * order.units * factor;
}

// Writes the full result of a closed order: win or loss, R, pips, exit price,
// exit time and money. One place, so every close path records the same fields.
function closeOrder({ state, order, exitPrice, exitReason, barTime, config, log }) {
  const pair = pairOf(config, order.symbol);
  const dir = order.side === 'long' ? 1 : -1;
  const factor = order.quote === 'USD' ? 1 : 1 / exitPrice;
  const gross = (exitPrice - order.entryPrice) * dir * order.units * factor;
  const costs = pair.spreadPips * pair.pip * factor * order.units;
  const netPnl = gross - costs;
  const pips = ((exitPrice - order.entryPrice) * dir) / pair.pip;

  order.status = 'closed';
  order.exitPrice = round(exitPrice, pair.decimals);
  order.exitAt = barTime;
  order.exitReason = exitReason;
  order.result = exitReason === 'take_profit' ? 'win' : netPnl > 0 ? 'win' : 'loss';
  order.pips = round(pips, 1);
  order.grossPnl = round(gross, 2);
  order.costsUsd = round(costs, 2);
  order.netPnl = round(netPnl, 2);
  order.rMultiple = order.riskUsd ? round(netPnl / order.riskUsd, 2) : null;
  order.closedAt = new Date().toISOString();
  state.cash = round(state.cash + netPnl, 2);
  state.counts.closed += 1;
  log('order.closed', {
    orderId: order.id,
    symbol: order.symbol,
    side: order.side,
    entryPrice: order.entryPrice,
    exitPrice: order.exitPrice,
    exitAt: order.exitAt,
    exitReason: order.exitReason,
    result: order.result,
    pips: order.pips,
    netPnl: order.netPnl,
    rMultiple: order.rMultiple,
  });
  return order;
}

// Every closed M15 bar since entry is checked, not only the bar after entry.
// The order closes on the first bar that touches the stop or the target, at that
// bar's time, so the result carries the real exit time and not the check time.
function manageOrders({ state, market, config, now, log }) {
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
      // Conservative: if one bar spans both, the stop is assumed first.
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

// A human approved the alert. One order, ever. Returns {ok, order} or {ok:false, code, error}.
function approveAlert({ state, alertId, price, config, now = new Date(), log = writeEvent }) {
  const alert = state.alerts.find((item) => item.id === alertId);
  if (!alert) return { ok: false, code: 404, error: 'alert not found' };
  if (alert.status !== 'pending') return { ok: false, code: 409, error: `alert is already ${alert.status}` };

  // One trade at a time: a second position is refused until the open one closes.
  const running = state.orders.find((order) => order.status === 'open');
  if (running) {
    return { ok: false, code: 409, error: `a paper trade is already open on ${running.symbol}; one trade at a time` };
  }

  const pair = pairOf(config, alert.pair);
  const slippage = Math.abs(price - alert.entry) / pair.pip;
  if (slippage > config.risk.maxSlippagePips) {
    alert.status = 'expired';
    alert.resolvedAt = now.toISOString();
    alert.reason = `price moved ${slippage.toFixed(1)} pips away from the alert entry (max ${config.risk.maxSlippagePips})`;
    state.counts.expired += 1;
    log('alert.expired', { alertId: alert.id, symbol: alert.pair, reason: alert.reason });
    return { ok: false, code: 410, error: alert.reason };
  }

  const stopDistance = Math.abs(price - alert.stop);
  const sizing = risk.sizePosition({
    equity: state.equity,
    riskPerTradePct: config.account.riskPerTradePct,
    stopDistance,
    instrument: { pip: pair.pip, quote: pair.quote },
    price,
    unitStep: config.account.unitStep,
    minUnits: config.account.minUnits,
  });
  if (!(sizing.units >= config.account.minUnits)) {
    log('alert.approve_rejected', {
      alertId: alert.id,
      symbol: alert.pair,
      reason: 'size below the minimum lot',
      units: sizing.units,
    });
    return { ok: false, code: 409, error: 'size below the minimum lot for this account' };
  }

  const today = isoDate(now);

  // Daily loss stop: if today's realized PnL is at or below -lossStopPct of the
  // day's starting equity, block new approvals until midnight UTC.
  const lossStopPct = config.account.dailyLossStopPct;
  if (Number.isFinite(lossStopPct)) {
    const todayRealized = (state.orders || [])
      .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) === today)
      .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
    const dayStartEquity = Number(state.equity) - todayRealized;
    const threshold = - (lossStopPct / 100) * dayStartEquity;
    if (todayRealized <= threshold + 1e-9) {
      log('alert.approve_rejected', {
        alertId: alert.id,
        symbol: alert.pair,
        reason: 'daily loss stop hit',
        todayRealized: round(todayRealized, 2),
        lossStopPct,
      });
      return {
        ok: false,
        code: 409,
        error: `daily loss stop of ${lossStopPct}% hit; resets at midnight UTC`,
      };
    }
  }

  // Profit side: keep trading only while the prop-firm consistency rule stays
  // within its cap. Block once today's realized profit would put today over.
  const consistencyCapPct = config.account.consistencyCapPct;
  if (Number.isFinite(consistencyCapPct)) {
    const todayRealized = (state.orders || [])
      .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) === today)
      .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
    const priorTotal = (state.orders || [])
      .filter((order) => order.status === 'closed' && String(order.exitAt || '').slice(0, 10) < today)
      .reduce((sum, order) => sum + (Number(order.netPnl) || 0), 0);
    const CAP = consistencyCapPct / 100;
    if (priorTotal > 0 && CAP > 0 && CAP < 1) {
      const maxTodayProfit = (CAP / (1 - CAP)) * priorTotal;
      if (todayRealized + 1e-9 >= maxTodayProfit) {
        log('alert.approve_rejected', {
          alertId: alert.id,
          symbol: alert.pair,
          reason: 'consistency cap would be exceeded',
          todayRealized: round(todayRealized, 2),
          maxTodayProfit: round(maxTodayProfit, 2),
          consistencyCapPct,
        });
        return {
          ok: false,
          code: 409,
          error: `consistency cap of ${consistencyCapPct}% would be exceeded (today ${round(todayRealized, 2)}, limit ${round(maxTodayProfit, 2)})`,
        };
      }
    }
  }

  const order = {
    id: uuid(),
    alertId: alert.id,
    symbol: alert.pair,
    quote: pair.quote,
    side: alert.direction,
    units: sizing.units,
    entryPrice: round(price, pair.decimals),
    stop: alert.stop,
    takeProfit: alert.takeProfit,
    riskPips: alert.riskPips,
    riskUsd: round(sizing.riskUsd, 2),
    openedAt: now.toISOString(),
    status: 'open',
    lastPrice: round(price, pair.decimals),
    unrealized: 0,
  };
  alert.status = 'approved';
  alert.resolvedAt = now.toISOString();
  alert.orderId = order.id;
  state.orders.push(order);
  state.counts.approved += 1;
  state.counts.orders += 1;
  log('alert.approved', {
    alertId: alert.id,
    orderId: order.id,
    symbol: alert.pair,
    side: alert.direction,
    units: order.units,
    entryPrice: order.entryPrice,
    stop: order.stop,
    takeProfit: order.takeProfit,
    riskPips: order.riskPips,
    riskUsd: order.riskUsd,
  });
  log('order.opened', {
    orderId: order.id,
    alertId: alert.id,
    symbol: order.symbol,
    side: order.side,
    units: order.units,
    entryPrice: order.entryPrice,
    stop: order.stop,
    takeProfit: order.takeProfit,
    note: 'paper order placed after explicit approval',
  });

  // One trade at a time: approving one alert clears every other pending alert,
  // so no old alert stays on the dashboard or on the phone.
  const cleared = [];
  for (const other of state.alerts) {
    if (other.status !== 'pending' || other.id === alert.id) continue;
    other.status = 'cleared';
    other.resolvedAt = now.toISOString();
    other.reason = `cleared: ${order.symbol} ${order.side} was approved, and only one trade runs at a time`;
    state.counts.cleared = (state.counts.cleared || 0) + 1;
    cleared.push(other);
    log('alert.cleared', {
      alertId: other.id,
      symbol: other.pair,
      direction: other.direction,
      reason: other.reason,
      approvedAlertId: alert.id,
    });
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

function monitorSnapshot(state, config) {
  const alerts = state.alerts.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const openOrders = state.orders.filter((order) => order.status === 'open');
  return {
    equity: state.equity,
    cash: state.cash,
    startingEquity: state.startingEquity,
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
    maxRiskPips: config.risk.maxRiskPips,
    takeProfitR: config.risk.takeProfitR,
    riskPerTradePct: config.account.riskPerTradePct,
    dailyLossStopPct: config.account.dailyLossStopPct,
    consistencyCapPct: config.account.consistencyCapPct,
  };
}

module.exports = {
  MONITOR_STATE_FILE,
  MONITOR_JOURNAL_FILE,
  writeEvent,
  freshMonitorState,
  isMarketOpen,
  monitorTick,
  manageOrders,
  closeOrder,
  markToMarket,
  createAlert,
  expireAlerts,
  approveAlert,
  rejectAlert,
  monitorSnapshot,
  pnlOf,
};
