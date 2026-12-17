'use strict';

const config = require('../monitor.json');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function pair(symbol) {
  return config.pairs.find((item) => item.symbol === symbol);
}

// Builds a bar series from a list of closes, with a small wick on every bar.
function makeBars({ start, stepMs, prices, wick = 0.00005 }) {
  return prices.map((close, i) => {
    const time = new Date(start + i * stepMs).toISOString();
    const open = i ? prices[i - 1] : close - wick;
    return {
      time,
      date: time.slice(0, 10),
      open,
      high: Math.max(open, close) + wick,
      low: Math.min(open, close) - wick,
      close,
    };
  });
}

const H1_START = Date.UTC(2026, 10, 1, 0, 0);
const M15_START = Date.UTC(2026, 11, 10, 0, 0);

function upTrendH1({ count = 260, base = 1.06, step = 0.00012 } = {}) {
  const prices = Array.from({ length: count }, (_, i) => base + i * step);
  return makeBars({ start: H1_START, stepMs: 3600000, prices });
}

function downTrendH1({ count = 260, base = 1.10, step = 0.00012 } = {}) {
  const prices = Array.from({ length: count }, (_, i) => base - i * step);
  return makeBars({ start: H1_START, stepMs: 3600000, prices });
}

function flatTrendH1({ count = 260, base = 1.08 } = {}) {
  const prices = Array.from({ length: count }, () => base);
  return makeBars({ start: H1_START, stepMs: 3600000, prices });
}

// 130 M15 bars drifting up to just above 1.09 (last bar is replaced by the test).
function m15Series(lastBar = {}, { count = 130, base = 1.0880, step = 0.00002, start = M15_START } = {}) {
  const prices = Array.from({ length: count }, (_, i) => base + i * step);
  const bars = makeBars({ start, stepMs: 900000, prices });
  Object.assign(bars[count - 1], lastBar);
  return bars;
}

function explicitBar(time, { open, high, low, close }) {
  const iso = new Date(time).toISOString();
  return { time: iso, date: iso.slice(0, 10), open, high, low, close };
}

// Trend config and levels limited to round numbers, so each test controls the level.
function roundOnlyConfig(overrides = {}) {
  const cfg = clone(config);
  cfg.strategy.levels.types = ['round'];
  cfg.strategy.levels.roundStepPips = 50;
  Object.assign(cfg.risk, overrides.risk || {});
  Object.assign(cfg.strategy.pullback, overrides.pullback || {});
  return cfg;
}

module.exports = {
  config,
  clone,
  pair,
  makeBars,
  upTrendH1,
  downTrendH1,
  flatTrendH1,
  m15Series,
  explicitBar,
  roundOnlyConfig,
  M15_START,
  H1_START,
};
