'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const setups = require('../src/setups');
const f = require('./fixtures');

const now = new Date('2026-12-10T12:00:00Z');

function evaluateLong({ cfg = f.roundOnlyConfig(), m15, h1 = f.upTrendH1(), symbol = 'EUR/USD' }) {
  return setups.evaluate({ pair: f.pair(symbol), m15, h1, cfg, now });
}

test('pullback long fires with entry, stop, target and matched level', () => {
  // low is exactly the 10-pip penetration limit below 1.0900
  const m15 = f.m15Series({ open: 1.0893, high: 1.0904, low: 1.0890, close: 1.0902 });
  const result = evaluateLong({ m15 });

  assert.equal(result.fired, true);
  const alert = result.alert;
  assert.equal(alert.direction, 'long');
  assert.equal(alert.pattern, 'pullback');
  assert.equal(alert.level.type, 'round');
  assert.match(alert.level.label, /1\.0900/);
  assert.ok(alert.riskPips > 0 && alert.riskPips <= 15);
  assert.ok(alert.stop < alert.entry);
  assert.ok(alert.takeProfit > alert.entry);
  // 2R target from the entry, as configured.
  assert.ok(Math.abs(alert.takeProfit - (alert.entry + 2 * (alert.entry - alert.stop))) < 1e-9);
  assert.ok(alert.reasons.some((reason) => /confirmation/.test(reason)));
  assert.ok(alert.reasons.some((reason) => /within the 15 pip limit/.test(reason)));
});

test('risk cap: a 24-pip stop never fires and says why', () => {
  const cfg = f.roundOnlyConfig({ pullback: { maxPenetrationPips: 30 } });
  const m15 = f.m15Series({ open: 1.0888, high: 1.0904, low: 1.0879, close: 1.0902 });
  const result = evaluateLong({ cfg, m15 });

  assert.equal(result.fired, false);
  assert.match(result.reason, /pips, over the 15 pip limit/);
});

test('risk cap boundary: exactly 15.0 pips is allowed', () => {
  const cfg = f.roundOnlyConfig({ pullback: { maxPenetrationPips: 20 } });
  const m15 = f.m15Series({ open: 1.0892, high: 1.0904, low: 1.0888, close: 1.0902 });
  const result = evaluateLong({ cfg, m15 });

  assert.equal(result.fired, true);
  assert.equal(result.alert.riskPips, 15);
});

test('JPY pairs use a 0.01 pip size, not 0.0001', () => {
  const prices = Array.from({ length: 130 }, (_, i) => 160.762 + i * 0.002);
  const bars = f.makeBars({ start: f.M15_START, stepMs: 900000, prices, wick: 0.002 });
  Object.assign(bars[129], { open: 160.95, high: 161.04, low: 160.905, close: 161.02 });

  const result = setups.evaluate({ pair: f.pair('USD/JPY'), m15: bars, h1: f.upTrendH1({ base: 160, step: 0.02 }), cfg: f.roundOnlyConfig(), now });
  assert.equal(result.fired, true);
  assert.ok(Math.abs(result.alert.riskPips - 12.5) < 0.01, `expected 12.5 pips, got ${result.alert.riskPips}`);
  assert.ok(Math.abs(result.alert.entry - 161.02) < 0.001);
});

test('a touched level without a confirmation candle is skipped', () => {
  const m15 = f.m15Series({ open: 1.0901, high: 1.0903, low: 1.0891, close: 1.0901 });
  const result = evaluateLong({ m15 });

  assert.equal(result.fired, false);
  assert.match(result.reason, /no confirmation candle/);
});

test('a flat H1 trend blocks every setup', () => {
  const m15 = f.m15Series({ open: 1.0893, high: 1.0904, low: 1.0889, close: 1.0902 });
  const result = evaluateLong({ m15, h1: f.flatTrendH1() });

  assert.equal(result.fired, false);
  assert.match(result.reason, /trend is flat/);
});

test('BRC: break, retest and continue is recognised as its own pattern', () => {
  const prices = Array.from({ length: 126 }, (_, i) => 1.0880 + i * 0.00001);
  const bars = f.makeBars({ start: f.M15_START, stepMs: 900000, prices });
  const t = (i) => f.M15_START + i * 900000;
  bars.push(f.explicitBar(t(126), { open: 1.0890, high: 1.0896, low: 1.0886, close: 1.0895 })); // below
  bars.push(f.explicitBar(t(127), { open: 1.0894, high: 1.0910, low: 1.0892, close: 1.0908 })); // break
  bars.push(f.explicitBar(t(128), { open: 1.0905, high: 1.0914, low: 1.0901, close: 1.0912 })); // above
  bars.push(f.explicitBar(t(129), { open: 1.0906, high: 1.0914, low: 1.0902, close: 1.0912 })); // retest + confirm

  const result = evaluateLong({ m15: bars });
  assert.equal(result.fired, true);
  assert.equal(result.alert.pattern, 'brc');
  assert.match(result.alert.reasons.join(' '), /BRC: broke/);
  assert.ok(result.alert.riskPips <= 15);
});

test('a short setup mirrors the long rules', () => {
  const h1 = f.downTrendH1({ base: 1.1, step: 0.00012 });
  const bars = f.m15Series({}, { base: 1.12, step: -0.00002 });
  // Signal bar pulls up into the 1.10 round level and closes back below it.
  Object.assign(bars[129], { open: 1.0991, high: 1.0997, low: 1.0988, close: 1.0989 });

  const result = setups.evaluate({ pair: f.pair('EUR/USD'), m15: bars, h1, cfg: f.roundOnlyConfig(), now });
  assert.equal(result.fired, true);
  assert.equal(result.alert.direction, 'short');
  assert.ok(result.alert.stop > result.alert.entry);
  assert.ok(result.alert.takeProfit < result.alert.entry);
});
