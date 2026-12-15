'use strict';

const path = require('path');
const { DATA_DIR, readJson, writeJson } = require('./util');

const CACHE_DIR = path.join(DATA_DIR, 'cache', 'intraday');
const INTERVAL_MS = { '15m': 15 * 60 * 1000, '60m': 60 * 60 * 1000 };

function cacheFile(pair, interval) {
  const safe = pair.feedSymbol.replace(/[^A-Za-z0-9]/g, '_');
  return path.join(CACHE_DIR, `${safe}_${interval}.json`);
}

// Forex trades from Sunday 21:00 UTC to Friday 21:00 UTC. Yahoo ships thin bars
// outside that window; they would distort sessions and key levels.
function inFxWeek(time) {
  const day = new Date(time).getUTCDay();
  const hour = new Date(time).getUTCHours();
  if (day === 6) return false;
  if (day === 5 && hour >= 21) return false;
  if (day === 0) return hour >= 21;
  return true;
}

// Yahoo intraday FX sometimes reports open/close a tick outside high/low.
function sanitizeBars(bars) {
  return bars
    .map((bar) => ({
      ...bar,
      high: Math.max(bar.high, bar.open, bar.close),
      low: Math.min(bar.low, bar.open, bar.close),
    }))
    .filter(
      (bar) =>
        [bar.open, bar.high, bar.low, bar.close].every((v) => Number.isFinite(v) && v > 0) &&
        bar.high >= bar.low,
    )
    .sort((a, b) => (a.time < b.time ? -1 : 1));
}

async function fetchIntraday(pair, interval, range) {
  const url =
    'https://query1.finance.yahoo.com/v8/finance/chart/' +
    encodeURIComponent(pair.feedSymbol) +
    `?interval=${interval}&range=${range}`;

  // A feed call that never answers must fail, not hang: one stalled socket
  // would otherwise block the single monitor loop for hours.
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; six-month-paper-trader)' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`intraday ${pair.symbol} ${interval}: HTTP ${res.status}`);

  const body = await res.json();
  const result = body && body.chart && body.chart.result && body.chart.result[0];
  if (!result || !result.timestamp) throw new Error(`intraday ${pair.symbol} ${interval}: empty response`);

  const quote = result.indicators.quote[0];
  const bars = [];
  result.timestamp.forEach((ts, i) => {
    const open = quote.open[i];
    const high = quote.high[i];
    const low = quote.low[i];
    const close = quote.close[i];
    if ([open, high, low, close].some((v) => v == null || !Number.isFinite(v))) return;
    const time = new Date(ts * 1000).toISOString();
    if (!inFxWeek(time)) return;
    bars.push({ time, date: time.slice(0, 10), open, high, low, close });
  });

  const clean = sanitizeBars(bars);
  if (clean.length < 50) throw new Error(`intraday ${pair.symbol} ${interval}: only ${clean.length} usable bars`);
  return clean;
}

async function loadIntraday(pair, { interval = '15m', range = '60d', ttlMinutes = 15, force = false } = {}) {
  const file = cacheFile(pair, interval);
  const cache = readJson(file, null);
  const fresh = cache && Date.now() - Date.parse(cache.fetchedAt) < ttlMinutes * 60 * 1000;

  if (cache && fresh && !force) {
    return { bars: sanitizeBars(cache.bars), source: 'cache', fetchedAt: cache.fetchedAt, error: null };
  }

  try {
    const bars = await fetchIntraday(pair, interval, range);
    const payload = {
      pair: pair.symbol,
      feedSymbol: pair.feedSymbol,
      interval,
      fetchedAt: new Date().toISOString(),
      bars,
    };
    writeJson(file, payload);
    return { bars, source: 'live', fetchedAt: payload.fetchedAt, error: null };
  } catch (error) {
    if (cache && cache.bars && cache.bars.length) {
      return {
        bars: sanitizeBars(cache.bars),
        source: 'stale-cache',
        fetchedAt: cache.fetchedAt,
        error: error.message,
      };
    }
    return { bars: [], source: 'none', fetchedAt: null, error: error.message };
  }
}

// Only closed bars: the last Yahoo bar is usually the one still forming.
function closedBars(bars, interval, now = new Date()) {
  const ms = INTERVAL_MS[interval];
  if (!ms) return bars.slice();
  const cutoff = now.getTime();
  return bars.filter((bar) => Date.parse(bar.time) + ms <= cutoff);
}

module.exports = { loadIntraday, fetchIntraday, cacheFile, sanitizeBars, closedBars, inFxWeek, CACHE_DIR };
