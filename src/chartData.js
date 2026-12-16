'use strict';

// Builds the read-only chart payload for one alert, from the intraday cache the
// monitor already fills. No feed calls, no writes, no orders. Shared by the
// server (/api/alerts/:id/chart) and the GitHub Pages snapshot writer.
const path = require('path');
const { readJson } = require('./util');
const intraday = require('./intraday');
const setups = require('./setups');

const CHART_BARS = 56;

let monitorConfig = null;
try {
  monitorConfig = require('../monitor.json');
} catch {
  monitorConfig = null;
}

function config() {
  return monitorConfig;
}

function cachedSeries(pair, interval) {
  const cache = readJson(intraday.cacheFile(pair, interval), null);
  if (!cache || !Array.isArray(cache.bars) || !cache.bars.length) return null;
  const bars = intraday.closedBars(intraday.sanitizeBars(cache.bars), interval, new Date());
  return bars.length ? bars : null;
}

function alertChartData(alert, pair, cfg) {
  const c = cfg || config();
  const interval = c.feed.interval;
  const decimals = pair ? pair.decimals : (alert.decimals || 5);
  const base = {
    available: false,
    pair: alert.pair,
    decimals,
    direction: alert.direction,
    pattern: alert.pattern,
    reasons: alert.reasons || [],
  };

  const m15 = cachedSeries(pair, interval);
  if (!m15) return { ...base, note: `No cached ${interval} candles for ${alert.pair} yet, so the chart is skipped.` };

  const signalIndex = m15.findIndex((bar) => bar.time === alert.signal.time);
  const end = signalIndex >= 0 ? Math.min(m15.length, signalIndex + 7) : m15.length;
  const start = Math.max(0, end - CHART_BARS);
  const bars = m15.slice(start, end);
  if (!bars.length) return { ...base, note: `No closed ${interval} candles cover this signal.` };

  const trendCfg = c.strategy.trend;
  let ema = [];
  const h1 = cachedSeries(pair, c.feed.trendInterval);
  if (h1 && h1.length > trendCfg.emaFast) {
    const values = setups.ema(h1.map((bar) => bar.close), trendCfg.emaFast);
    let j = 0;
    for (const bar of bars) {
      while (j + 1 < h1.length && Date.parse(h1[j + 1].time) <= Date.parse(bar.time)) j += 1;
      if (values[j] != null && Date.parse(h1[j].time) <= Date.parse(bar.time)) ema.push({ t: bar.time, v: values[j] });
    }
  }

  const confirmation = bars.some((bar) => bar.time === alert.signal.time) ? alert.signal.time : null;
  let point = alert.pattern === 'pullback' ? confirmation : null;
  if (alert.pattern === 'brc') {
    const index = bars.findIndex((bar) => bar.time === alert.signal.time);
    for (let i = (index < 0 ? bars.length : index) - 1; i >= 0; i -= 1) {
      const broke = alert.direction === 'long' ? bars[i].close > alert.level.price : bars[i].close < alert.level.price;
      if (broke) {
        point = bars[i].time;
        break;
      }
    }
  }

  return {
    ...base,
    available: true,
    interval,
    decimals,
    pip: pair ? pair.pip : 0.0001,
    emaPeriod: trendCfg.emaFast,
    entry: alert.entry,
    stop: alert.stop,
    takeProfit: alert.takeProfit,
    riskPips: alert.riskPips,
    level: alert.level,
    confirmation,
    markers: { confirmation, point, pointLabel: alert.pattern === 'brc' ? 'break' : 'pullback' },
    bars: bars.map((bar) => ({ t: bar.time, o: bar.open, h: bar.high, l: bar.low, c: bar.close })),
    ema,
  };
}

module.exports = { alertChartData, cachedSeries, CHART_BARS };
