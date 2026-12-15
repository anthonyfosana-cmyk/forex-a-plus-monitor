'use strict';

// USD value of one price unit per one unit of the base currency.
function quoteFactor(instrument, price) {
  return instrument.quote === 'USD' ? 1 : 1 / price;
}

function pipValueUsdPerUnit(instrument, price) {
  return instrument.pip * quoteFactor(instrument, price);
}

// units = equity x risk% / stop distance (in USD per unit), rounded down to the lot step.
function sizePosition({ equity, riskPerTradePct, stopDistance, instrument, price, unitStep, minUnits }) {
  const perUnitRisk = stopDistance * quoteFactor(instrument, price);
  if (!(perUnitRisk > 0)) {
    return { units: 0, perUnitRisk: 0, riskUsd: 0, raw: 0, reason: 'invalid_stop_distance' };
  }
  const rawUnits = (equity * (riskPerTradePct / 100)) / perUnitRisk;
  const units = Math.floor(rawUnits / unitStep) * unitStep;
  return {
    units,
    raw: rawUnits,
    perUnitRisk,
    riskUsd: units * perUnitRisk,
    reason: units < minUnits ? 'sizing_below_minimum' : null,
  };
}

module.exports = { quoteFactor, pipValueUsdPerUnit, sizePosition };
