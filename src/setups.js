'use strict';

// Pure A+ setup evaluation: bars in, verdict out. No I/O, no clock reads
// (the caller passes `now` and the already-closed bars).
//
// Long setup: H1 uptrend, price pulls back into a computed key level, and the
// M15 signal bar confirms the bounce. The break-retest-continue (BRC) branch
// covers the case where price broke the level instead of rejecting from it.
// Stops are measured in pips and a setup wider than the risk cap never fires.

const { round } = require('./util');

function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let value = 0;
  for (let i = 0; i < period; i += 1) value += values[i];
  value /= period;
  out[period - 1] = value;
  for (let i = period; i < values.length; i += 1) {
    value = values[i] * k + value * (1 - k);
    out[i] = value;
  }
  return out;
}

function trueRange(bar, prevClose) {
  return Math.max(bar.high - bar.low, Math.abs(bar.high - prevClose), Math.abs(bar.low - prevClose));
}

function atrSeries(bars, period) {
  const out = new Array(bars.length).fill(null);
  if (bars.length <= period) return out;
  let value = 0;
  for (let i = 1; i <= period; i += 1) value += trueRange(bars[i], bars[i - 1].close);
  value /= period;
  out[period] = value;
  for (let i = period + 1; i < bars.length; i += 1) {
    value = (value * (period - 1) + trueRange(bars[i], bars[i - 1].close)) / period;
    out[i] = value;
  }
  return out;
}

function bodyPct(bar) {
  const range = bar.high - bar.low;
  return range > 0 ? Math.abs(bar.close - bar.open) / range : 0;
}

function closePosition(bar) {
  const range = bar.high - bar.low;
  return range > 0 ? (bar.close - bar.low) / range : 0.5;
}

function parseMinutes(hm) {
  const [h, m] = String(hm).split(':').map(Number);
  return h * 60 + m;
}

function inWindow(date, [start, end]) {
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  const s = parseMinutes(start);
  const e = parseMinutes(end);
  return s <= e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

function sessionOf(time, sessions) {
  const date = new Date(time);
  for (const [name, window] of Object.entries(sessions)) {
    if (inWindow(date, window)) return { name, window };
  }
  return null;
}

// High/low of the current session, up to but excluding `index`.
function sessionRange(bars, index, sessions) {
  const signal = new Date(bars[index].time);
  const found = sessionOf(bars[index].time, sessions);
  if (!found) return null;
  let high = -Infinity;
  let low = Infinity;
  let count = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!inWindow(new Date(bars[i].time), found.window)) break;
    high = Math.max(high, bars[i].high);
    low = Math.min(low, bars[i].low);
    count += 1;
  }
  if (!count) return null;
  return { session: found.name, date: signal.toISOString().slice(0, 10), high, low };
}

function previousDayRange(bars, index) {
  const date = bars[index].date;
  let previousDate = null;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (bars[i].date !== date) {
      previousDate = bars[i].date;
      break;
    }
  }
  if (!previousDate) return null;
  let high = -Infinity;
  let low = Infinity;
  for (let i = index - 1; i >= 0 && bars[i].date === previousDate; i -= 1) {
    high = Math.max(high, bars[i].high);
    low = Math.min(low, bars[i].low);
  }
  return { date: previousDate, high, low };
}

function swingLevels(bars, index, cfg) {
  const k = cfg.swingFractalBars;
  const from = Math.max(k, index - cfg.swingLookback);
  const highs = [];
  const lows = [];
  for (let i = from; i <= index - 1; i += 1) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - k; j <= i + k; j += 1) {
      if (j === i || j < 0 || j > index - 1) continue;
      if (bars[j].high >= bars[i].high) isHigh = false;
      if (bars[j].low <= bars[i].low) isLow = false;
    }
    if (isHigh) highs.push(bars[i].high);
    if (isLow) lows.push(bars[i].low);
  }
  return {
    high: highs.length ? Math.max(...highs) : null,
    low: lows.length ? Math.min(...lows) : null,
  };
}

// All key levels near the signal bar, labelled so the alert can say which matched.
function buildLevels({ bars, index, pair, cfg, pip }) {
  const levels = [];
  const price = bars[index].close;
  const types = new Set(cfg.levels.types);

  if (types.has('prior_day')) {
    const prior = previousDayRange(bars, index);
    if (prior) {
      levels.push({ type: 'prior_day', label: `prior day low ${fmt(prior.low, pair)}`, price: prior.low, side: 'support' });
      levels.push({ type: 'prior_day', label: `prior day high ${fmt(prior.high, pair)}`, price: prior.high, side: 'resistance' });
    }
  }

  if (types.has('session')) {
    const range = sessionRange(bars, index, cfg.sessions || {});
    if (range) {
      levels.push({ type: 'session', label: `session low (${range.session}) ${fmt(range.low, pair)}`, price: range.low, side: 'support' });
      levels.push({ type: 'session', label: `session high (${range.session}) ${fmt(range.high, pair)}`, price: range.high, side: 'resistance' });
    }
  }

  if (types.has('round')) {
    const step = cfg.levels.roundStepPips * pip;
    const base = Math.floor(price / step) * step;
    for (const n of [base - step, base, base + step, base + 2 * step]) {
      if (!(n > 0)) continue;
      levels.push({
        type: 'round',
        label: `round number ${fmt(n, pair)}`,
        price: n,
        side: n <= price ? 'support' : 'resistance',
      });
    }
  }

  if (types.has('swing')) {
    const swing = swingLevels(bars, index, cfg.levels);
    if (swing.low) levels.push({ type: 'swing', label: `swing low ${fmt(swing.low, pair)}`, price: swing.low, side: 'support' });
    if (swing.high) levels.push({ type: 'swing', label: `swing high ${fmt(swing.high, pair)}`, price: swing.high, side: 'resistance' });
  }

  if (types.has('ema')) {
    const closes = bars.map((b) => b.close);
    for (const period of cfg.levels.emaLevels || []) {
      const series = ema(closes, period);
      const value = series[index - 1];
      if (!value) continue;
      levels.push({
        type: 'ema',
        label: `EMA${period} ${fmt(value, pair)}`,
        price: value,
        side: value <= price ? 'support' : 'resistance',
      });
    }
  }

  // Keep the nearest level per label so a wide list stays readable.
  return levels.filter((level) => Number.isFinite(level.price) && level.price > 0);
}

function fmt(price, pair) {
  return Number(price).toFixed(pair.decimals);
}

function confirmationType(bar, prev, side, level, cfg) {
  const types = new Set(cfg.confirmation.types);
  const body = bodyPct(bar);
  const closePos = closePosition(bar);

  if (side === 'long') {
    if (
      types.has('close_back') &&
      bar.close > level.price &&
      bar.close > bar.open &&
      body >= cfg.confirmation.minBodyPct &&
      closePos >= 1 - cfg.confirmation.closeInTopPct
    ) {
      return 'close_back';
    }
    if (
      types.has('engulfing') &&
      prev &&
      prev.close < prev.open &&
      bar.close > bar.open &&
      bar.close >= prev.open &&
      bar.open <= prev.close
    ) {
      return 'engulfing';
    }
    if (
      types.has('pin') &&
      bar.close > bar.open &&
      bar.low < Math.min(bar.open, bar.close) &&
      Math.min(bar.open, bar.close) - bar.low >= 2 * Math.abs(bar.close - bar.open) &&
      closePos >= 0.6
    ) {
      return 'pin';
    }
  } else {
    if (
      types.has('close_back') &&
      bar.close < level.price &&
      bar.close < bar.open &&
      body >= cfg.confirmation.minBodyPct &&
      closePos <= cfg.confirmation.closeInTopPct
    ) {
      return 'close_back';
    }
    if (
      types.has('engulfing') &&
      prev &&
      prev.close > prev.open &&
      bar.close < bar.open &&
      bar.close <= prev.open &&
      bar.open >= prev.close
    ) {
      return 'engulfing';
    }
    if (
      types.has('pin') &&
      bar.close < bar.open &&
      bar.high > Math.max(bar.open, bar.close) &&
      bar.high - Math.max(bar.open, bar.close) >= 2 * Math.abs(bar.close - bar.open) &&
      closePos <= 0.4
    ) {
      return 'pin';
    }
  }
  return null;
}

function trendInfo(h1, cfg) {
  const closes = h1.map((b) => b.close);
  const fast = ema(closes, cfg.emaFast);
  const slow = ema(closes, cfg.emaSlow);
  const i = h1.length - 1;
  const offset = cfg.slopeBars;
  if (i - offset < 0 || fast[i] == null || slow[i] == null || fast[i - offset] == null) return null;

  const close = h1[i].close;
  const rising = fast[i] > fast[i - offset];
  const falling = fast[i] < fast[i - offset];
  let dir = null;
  if (fast[i] > slow[i] && close > slow[i] && rising) dir = 'long';
  else if (fast[i] < slow[i] && close < slow[i] && falling) dir = 'short';

  return {
    dir,
    fast: fast[i],
    slow: slow[i],
    slope: fast[i] - fast[i - offset],
    note:
      dir === null
        ? `H1 trend is flat: EMA${cfg.emaFast} ${fast[i].toFixed(5)}, EMA${cfg.emaSlow} ${slow[i].toFixed(5)}, slope ${(fast[i] - fast[i - offset]).toFixed(5)}`
        : `H1 trend ${dir === 'long' ? 'up' : 'down'}: EMA${cfg.emaFast} ${fast[i].toFixed(5)} ${dir === 'long' ? '>' : '<'} EMA${cfg.emaSlow} ${slow[i].toFixed(5)}, ${dir === 'long' ? 'rising' : 'falling'}`,
  };
}

// One pair, one closed signal bar. Returns the alert or the reason it did not fire.
function evaluate({ pair, m15, h1, cfg, now = new Date() }) {
  const trendCfg = cfg.strategy.trend;
  if (!m15 || m15.length < 120) {
    return { fired: false, reason: `not enough M15 history (${m15 ? m15.length : 0} bars, need 120)` };
  }
  if (!h1 || h1.length < trendCfg.emaSlow + trendCfg.slopeBars + 2) {
    return { fired: false, reason: `not enough H1 history (${h1 ? h1.length : 0} bars, need ${trendCfg.emaSlow + trendCfg.slopeBars + 2})` };
  }

  const index = m15.length - 1;
  const bar = m15[index];
  const prev = m15[index - 1];
  const trend = trendInfo(h1, trendCfg);
  if (!trend || !trend.dir) {
    return { fired: false, trend, reason: trend ? trend.note : 'H1 trend unavailable' };
  }

  const side = trend.dir; // 'long' | 'short'
  const pip = pair.pip;
  const price = bar.close;
  const levels = buildLevels({ bars: m15, index, pair, cfg: cfg.strategy, pip });

  const stopsOverLimit = [];
  const insufficientConfirm = [];
  const considered = [];

  for (const level of levels) {
    const distance = side === 'long' ? price - level.price : level.price - price;
    if (side === 'long' && level.side !== 'support') continue;
    if (side === 'short' && level.side !== 'resistance') continue;
    if (!(distance >= 0) || distance > cfg.strategy.levels.searchRangePips * pip) continue;

    considered.push(level);
    const tolerance = cfg.strategy.levels.tolerancePips * pip;
    const penetration = cfg.strategy.pullback.maxPenetrationPips * pip;
    // 1e-9 epsilon: pips are computed from decimal floats, and a stop exactly
    // on the limit must count as inside it.
    const touched =
      side === 'long' ? bar.low <= level.price + tolerance + 1e-9 : bar.high >= level.price - tolerance - 1e-9;
    const held = side === 'long' ? bar.close > level.price : bar.close < level.price;
    const overshoot =
      side === 'long' ? bar.low >= level.price - penetration - 1e-9 : bar.high <= level.price + penetration + 1e-9;

    // Pullback: the signal bar touches the level and closes back on the trend side.
    const pullback = touched && held && overshoot;

    // BRC: an earlier bar closed through the level, then the signal bar retests
    // it from the new side and closes away again. Checked before the pullback
    // test, because a retest from the new side looks like a bounce too; the
    // break is what makes it BRC.
    let brc = false;
    let brokeAt = null;
    if (cfg.strategy.brc.enabled) {
      const windowStart = Math.max(1, index - cfg.strategy.brc.maxBarsAfterBreak);
      let breakIndex = -1;
      // The first bar in the window that closed through the level from the old
      // side is the break. Later bars above the level are not a new break.
      for (let i = windowStart; i < index; i += 1) {
        const broke = side === 'long' ? m15[i].close > level.price : m15[i].close < level.price;
        const before = m15[i - 1];
        const cameFromOldSide = before && (side === 'long' ? before.close <= level.price : before.close >= level.price);
        if (broke && cameFromOldSide) {
          breakIndex = i;
          break;
        }
      }
      if (breakIndex >= 0) {
        const retest =
          side === 'long'
            ? bar.low <= level.price + cfg.strategy.brc.retestPips * pip + 1e-9
            : bar.high >= level.price - cfg.strategy.brc.retestPips * pip - 1e-9;
        if (retest && held) {
          brc = true;
          brokeAt = m15[breakIndex].time;
        }
      }
    }

    if (!pullback && !brc) continue;

    const confirmation = confirmationType(bar, prev, side, level, cfg.strategy);
    if (!confirmation) {
      insufficientConfirm.push(`${level.label} touched, but no confirmation candle (close ${fmt(price, pair)})`);
      continue;
    }

    const buffer = cfg.risk.stopBufferPips * pip;
    const rawStop =
      side === 'long' ? Math.min(bar.low, level.price) - buffer : Math.max(bar.high, level.price) + buffer;
    const riskPips = Math.abs(price - rawStop) / pip;

    if (riskPips < cfg.risk.minRiskPips - 1e-9) {
      insufficientConfirm.push(`${level.label}: stop only ${riskPips.toFixed(1)} pips, too tight`);
      continue;
    }
    if (riskPips > cfg.risk.maxRiskPips + 1e-9) {
      stopsOverLimit.push(`${level.label}: stop ${riskPips.toFixed(1)} pips, over the ${cfg.risk.maxRiskPips} pip limit`);
      continue;
    }

    const risk = Math.abs(price - rawStop);
    const takeProfit = side === 'long' ? price + cfg.risk.takeProfitR * risk : price - cfg.risk.takeProfitR * risk;
    const pipsToLevel = (distance / pip).toFixed(1);

    const pattern = brc ? 'brc' : 'pullback';
    const reasons = [
      trend.note,
      pattern === 'pullback'
        ? `pullback to ${level.label}, ${pipsToLevel} pips away, held on the close`
        : `BRC: broke ${level.label} at ${new Date(brokeAt).toISOString().slice(11, 16)}Z, retested and held`,

      `confirmation: ${confirmation} (body ${(bodyPct(bar) * 100).toFixed(0)}%, close at ${(closePosition(bar) * 100).toFixed(0)}% of range)`,
      `stop ${riskPips.toFixed(1)} pips ${side === 'long' ? 'below' : 'above'} ${level.type.replace('_', ' ')} level`,
      `risk ${riskPips.toFixed(1)} pips, within the ${cfg.risk.maxRiskPips} pip limit`,
      `target ${cfg.risk.takeProfitR}R at ${fmt(takeProfit, pair)}`,
    ];

    const candidate = {
      pair: pair.symbol,
      direction: side,
      pattern,
      entry: price,
      stop: rawStop,
      takeProfit,
      riskPips: round(riskPips, 1),
      level: { type: level.type, label: level.label, price: level.price },
      confirmation,
      trend: trend.dir,
      signal: { time: bar.time, date: bar.date },
      signals: { close: price, high: bar.high, low: bar.low, open: bar.open },
      reasons,
    };
    return { fired: true, alert: candidate, trend };
  }

  if (!considered.length) {
    const names = [...new Set(levels.map((l) => l.type))].join(', ') || 'none';
    return {
      fired: false,
      trend,
      reason: `no ${side === 'long' ? 'support' : 'resistance'} within ${cfg.strategy.levels.searchRangePips} pips of ${fmt(price, pair)} (levels checked: ${names})`,
    };
  }
  if (stopsOverLimit.length) {
    return {
      fired: false,
      trend,
      reason: `${stopsOverLimit[0]} — not an A+ setup`,
      riskBlocked: true,
    };
  }
  return {
    fired: false,
    trend,
    reason: insufficientConfirm.length
      ? `${insufficientConfirm[0]}`
      : `levels touched (${considered.map((l) => l.type).join(', ')}) but no setup completed`,
  };
}

module.exports = { evaluate, ema, atrSeries, buildLevels, confirmationType, trendInfo, previousDayRange, sessionRange, swingLevels };
