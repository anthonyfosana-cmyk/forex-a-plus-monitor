'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const monitor = require('../src/monitor');
const f = require('./fixtures');

const config = f.config;
const NOW = new Date('2026-12-11T08:20:00Z');

function state() {
  return monitor.freshMonitorState(config, new Date('2026-12-10T00:00:00Z'));
}

function setup(overrides = {}) {
  return {
    pair: 'EUR/USD',
    direction: 'long',
    pattern: 'pullback',
    entry: 1.09,
    stop: 1.089,
    takeProfit: 1.092,
    riskPips: 10,
    level: { type: 'round', label: 'round number 1.09000', price: 1.09 },
    confirmation: 'close_back',
    trend: 'long',
    signal: { time: '2026-12-11T08:15:00.000Z', date: '2026-12-11' },
    reasons: ['H1 trend up', 'confirmation: close_back'],
    ...overrides,
  };
}

function collectedLog() {
  const events = [];
  const log = (type, payload = {}) => events.push({ type, ...payload });
  return { events, log };
}

test('approve places exactly one paper order, a second approve does not', () => {
  const s = state();
  const { log, events } = collectedLog();
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  assert.equal(s.orders.length, 0);

  const first = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.0902, config, now: new Date(NOW.getTime() + 60000), log });
  assert.equal(first.ok, true);
  assert.equal(s.orders.length, 1);
  assert.equal(first.order.side, 'long');
  assert.ok(first.order.units >= config.account.minUnits);
  // 0.25% risk of the monitor account, allowing for lot rounding down.
  assert.ok(first.order.riskUsd <= s.equity * 0.0025 + 0.01);
  assert.ok(first.order.riskUsd > s.equity * 0.0025 * 0.98);
  assert.ok(events.some((event) => event.type === 'order.opened'));

  const second = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.0902, config, now: new Date(NOW.getTime() + 120000), log });
  assert.equal(second.ok, false);
  assert.equal(second.code, 409);
  assert.equal(s.orders.length, 1);
  assert.equal(alert.status, 'approved');
});

test('reject dismisses the alert and places no order', () => {
  const s = state();
  const { log, events } = collectedLog();
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  const result = monitor.rejectAlert({ state: s, alertId: alert.id, now: NOW, log });

  assert.equal(result.ok, true);
  assert.equal(alert.status, 'rejected');
  assert.equal(s.orders.length, 0);
  assert.equal(s.counts.rejected, 1);
  assert.ok(events.some((event) => event.type === 'alert.rejected'));
});

test('an alert expires after the configured number of M15 bars and cannot be approved', () => {
  const s = state();
  const { log, events } = collectedLog();
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);

  // Three new bars after the signal bar; alert expiry is 3 bars.
  const bars = [1, 2, 3, 4].map((n) => ({
    time: new Date(Date.parse(alert.signal.time) + n * 15 * 60 * 1000).toISOString(),
    date: '2026-12-11',
    open: 1.09, high: 1.0901, low: 1.0899, close: 1.09,
  }));
  monitor.monitorTick({
    config,
    state: s,
    market: {
      'EUR/USD': { m15: bars, h1: f.upTrendH1(), error: null },
      'GBP/USD': { m15: [], h1: [], error: 'offline' },
      'USD/JPY': { m15: [], h1: [], error: 'offline' },
      'USD/CHF': { m15: [], h1: [], error: 'offline' },
      'USD/CAD': { m15: [], h1: [], error: 'offline' },
      'AUD/USD': { m15: [], h1: [], error: 'offline' },
      'NZD/USD': { m15: [], h1: [], error: 'offline' },
    },
    now: new Date(Date.parse(alert.signal.time) + 4 * 15 * 60 * 1000),
    log,
  });

  assert.equal(alert.status, 'expired');
  assert.ok(events.some((event) => event.type === 'alert.expired'));

  const result = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.09, config, now: new Date(), log });
  assert.equal(result.ok, false);
  assert.equal(result.code, 409);
  assert.equal(s.orders.length, 0);
});

test('a duplicate identical pending alert is suppressed', () => {
  const s = state();
  const { log } = collectedLog();
  const first = monitor.createAlert(s, setup(), config, NOW, log);
  const second = monitor.createAlert(s, setup(), config, new Date(NOW.getTime() + 5 * 60000), log);

  assert.ok(first.alert);
  assert.equal(second.alert, null);
  assert.equal(s.alerts.length, 1);
  assert.equal(s.counts.suppressed, 1);
});

test('approval is refused when price moved past the slippage tolerance', () => {
  const s = state();
  const { log } = collectedLog();
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  const result = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.0935, config, now: new Date(NOW.getTime() + 60000), log });

  assert.equal(result.ok, false);
  assert.equal(result.code, 410);
  assert.equal(s.orders.length, 0);
  assert.equal(alert.status, 'expired');
});

test('one tick checks all seven pairs, alerts on one, and journals every skip', () => {
  const s = state();
  const { log, events } = collectedLog();
  const h1Up = f.upTrendH1();
  const h1Flat = f.flatTrendH1();
  const firing = f.m15Series({ open: 1.0893, high: 1.0904, low: 1.0890, close: 1.0902 });
  const flat = f.m15Series({});

  const market = {};
  for (const pair of config.pairs) {
    market[pair.symbol] =
      pair.symbol === 'EUR/USD'
        ? { m15: firing, h1: h1Up, error: null }
        : { m15: flat, h1: h1Flat, error: null };
  }

  const result = monitor.monitorTick({ config, state: s, market, now: NOW, log });

  assert.equal(result.checked, 7);
  assert.equal(result.fired.length, 1);
  assert.equal(result.fired[0].pair, 'EUR/USD');
  assert.equal(Object.keys(s.checks).length, 7);
  assert.ok(events.filter((event) => event.type === 'setup.skipped').length >= 6);
  const skip = events.find((event) => event.type === 'setup.skipped');
  assert.ok(skip.reason && skip.reason.length > 0);
});

test('take profit and stop close the order with a journal line', () => {
  const s = state();
  const { log, events } = collectedLog();
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  const opened = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.09, config, now: new Date(NOW.getTime() + 60000), log });
  const order = opened.order;

  const later = new Date(NOW.getTime() + 30 * 60000);
  const bars = [
    { time: '2026-12-11T08:30:00.000Z', date: '2026-12-11', open: 1.09, high: 1.0902, low: 1.0898, close: 1.0901 },
    { time: '2026-12-11T08:45:00.000Z', date: '2026-12-11', open: 1.0901, high: 1.0924, low: 1.09, close: 1.0921 },
  ];
  monitor.manageOrders({
    state: s,
    market: { 'EUR/USD': { m15: bars, h1: [] } },
    config,
    now: later,
    log,
  });

  assert.equal(order.status, 'closed');
  assert.equal(order.exitReason, 'take_profit');
  assert.ok(order.netPnl > 0);
  assert.ok(events.some((event) => event.type === 'order.closed'));
});

test('the close checks every bar since entry, not only the bar after entry', () => {
  const s = state();
  const { log, events } = collectedLog();
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  const opened = monitor.approveAlert({
    state: s,
    alertId: alert.id,
    price: 1.09,
    config,
    now: new Date(NOW.getTime() + 60000),
    log,
  });
  const order = opened.order;

  // Two quiet bars first: the order must stay open.
  const quiet = [
    { time: '2026-12-11T08:30:00.000Z', date: '2026-12-11', open: 1.09, high: 1.0902, low: 1.0898, close: 1.0901 },
    { time: '2026-12-11T08:45:00.000Z', date: '2026-12-11', open: 1.0901, high: 1.0905, low: 1.0899, close: 1.0903 },
  ];
  monitor.manageOrders({
    state: s,
    market: { 'EUR/USD': { m15: quiet } },
    config,
    now: new Date('2026-12-11T08:46:00.000Z'),
    log,
  });
  assert.equal(order.status, 'open');

  // The target is touched on a much later bar. That bar's time is the exit time.
  const later = quiet.concat([
    { time: '2026-12-11T09:00:00.000Z', date: '2026-12-11', open: 1.0903, high: 1.0924, low: 1.0902, close: 1.0922 },
  ]);
  monitor.manageOrders({
    state: s,
    market: { 'EUR/USD': { m15: later } },
    config,
    now: new Date('2026-12-11T09:15:00.000Z'),
    log,
  });

  assert.equal(order.status, 'closed');
  assert.equal(order.exitReason, 'take_profit');
  assert.equal(order.exitAt, '2026-12-11T09:00:00.000Z');
  assert.equal(order.exitPrice, 1.092);
  assert.equal(order.result, 'win');
  assert.ok(order.pips >= 19.9 && order.pips <= 20.1, `pips ${order.pips}`);
  assert.ok(order.rMultiple > 1.5, `R ${order.rMultiple}`);
  const closedEvent = events.find((event) => event.type === 'order.closed');
  assert.ok(closedEvent);
  assert.equal(closedEvent.result, 'win');
  assert.equal(closedEvent.exitAt, '2026-12-11T09:00:00.000Z');
  assert.ok(closedEvent.pips > 0);
});

test('approving one alert clears every other pending alert and blocks new ones', () => {
  const s = state();
  const { log, events } = collectedLog();
  const eur = monitor.createAlert(s, setup(), config, NOW, log).alert;
  const gbp = monitor.createAlert(s, setup({ pair: 'GBP/USD' }), config, NOW, log).alert;
  const jpy = monitor.createAlert(
    s,
    setup({ pair: 'USD/JPY', entry: 161.4, stop: 161.32, takeProfit: 161.56, riskPips: 8 }),
    config,
    NOW,
    log,
  ).alert;
  assert.equal(s.alerts.filter((alert) => alert.status === 'pending').length, 3);

  const approved = monitor.approveAlert({
    state: s,
    alertId: eur.id,
    price: 1.09,
    config,
    now: new Date(NOW.getTime() + 60000),
    log,
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.cleared.length, 2);
  assert.equal(gbp.status, 'cleared');
  assert.equal(jpy.status, 'cleared');
  assert.equal(s.alerts.filter((alert) => alert.status === 'pending').length, 0);
  assert.equal(s.counts.cleared, 2);
  assert.equal(events.filter((event) => event.type === 'alert.cleared').length, 2);

  // While the approved trade is open, no new alert may fire on any pair.
  const blocked = monitor.createAlert(s, setup({ pair: 'USD/CHF', entry: 0.8629, stop: 0.8622, takeProfit: 0.8643 }), config, NOW, log);
  assert.equal(blocked.alert, null);
  assert.equal(blocked.suppressed, true);

  // And no second trade may be approved either.
  const second = monitor.approveAlert({
    state: s,
    alertId: gbp.id,
    price: 1.29,
    config,
    now: new Date(NOW.getTime() + 120000),
    log,
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, 409);
});

test('daily loss stop blocks approval once today is down 0.5% or more', () => {
  const s = state();
  const { log } = collectedLog();
  const today = '2026-12-11';
  s.orders.push({
    id: 'closed-1', status: 'closed', exitAt: today + 'T08:00:00.000Z', netPnl: -600,
  });
  s.cash = 99400;
  s.equity = 99400;
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  const result = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.0902, config, now: new Date(NOW.getTime() + 60000), log });
  assert.equal(result.ok, false);
  assert.equal(result.code, 409);
  assert.match(result.error, /daily loss stop/i);
  assert.match(result.error, /midnight UTC/i);
});

test('consistency cap blocks approval once today would push today over the cap', () => {
  const s = state();
  const { log } = collectedLog();
  const today = '2026-12-11';
  // prior day profit
  s.orders.push({ id: 'prior', status: 'closed', exitAt: '2026-12-10T08:00:00.000Z', netPnl: 1837.85 });
  // today already profitable enough to exceed the cap
  s.orders.push({ id: 'today', status: 'closed', exitAt: today + 'T07:00:00.000Z', netPnl: 400 });
  s.cash = 100000 + 1837.85 + 400;
  s.equity = s.cash;
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  const result = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.0902, config, now: new Date(NOW.getTime() + 60000), log });
  assert.equal(result.ok, false);
  assert.equal(result.code, 409);
  assert.match(result.error, /consistency cap/i);
});

test('consistency cap allows approval when today stays under the cap', () => {
  const s = state();
  const { log } = collectedLog();
  const today = '2026-12-11';
  s.orders.push({ id: 'prior', status: 'closed', exitAt: '2026-12-10T08:00:00.000Z', netPnl: 1837.85 });
  s.orders.push({ id: 'today', status: 'closed', exitAt: today + 'T07:00:00.000Z', netPnl: 200 });
  s.cash = 100000 + 1837.85 + 200;
  s.equity = s.cash;
  const { alert } = monitor.createAlert(s, setup(), config, NOW, log);
  const result = monitor.approveAlert({ state: s, alertId: alert.id, price: 1.0902, config, now: new Date(NOW.getTime() + 60000), log });
  assert.equal(result.ok, true);
});
