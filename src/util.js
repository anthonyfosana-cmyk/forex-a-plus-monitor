'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  // Write then rename so a crash mid-write cannot leave a truncated state
  // file (which would otherwise look like \"no run\" on the next start).
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function appendJsonl(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(value) + '\n');
}

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { type: 'journal.corrupt', raw: line };
        }
      });
  } catch {
    return [];
  }
}

function uuid() {
  return crypto.randomUUID();
}

function isoDate(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function round(n, dp = 2) {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON) * f) / f;
}

function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

function addDays(dateStr, n) {
  return new Date(Date.parse(dateStr + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

function shiftMonths(dateStr, months) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function isWeekend(dateStr) {
  const day = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  return day === 0 || day === 6;
}

function nextTradingDay(dateStr) {
  let next = addDays(dateStr, 1);
  while (isWeekend(next)) next = addDays(next, 1);
  return next;
}

// Weekdays strictly after `a`, up to and including `b`.
function businessDaysBetween(a, b) {
  let count = 0;
  let cursor = new Date(a + 'T00:00:00Z');
  const end = new Date(b + 'T00:00:00Z');
  while (cursor < end) {
    cursor = new Date(cursor.getTime() + 86400000);
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
  }
  return count;
}

function configHash(config) {
  return crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 12);
}

function money(n) {
  return Number(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function sum(list, pick = (x) => x) {
  return list.reduce((acc, item) => acc + pick(item), 0);
}

function mean(list, pick = (x) => x) {
  return list.length ? sum(list, pick) / list.length : 0;
}

// 1-based month of the test window that `date` falls in.
function monthIndex(startDate, date) {
  const s = new Date(startDate + 'T00:00:00Z');
  const d = new Date(date + 'T00:00:00Z');
  return (d.getUTCFullYear() - s.getUTCFullYear()) * 12 + (d.getUTCMonth() - s.getUTCMonth()) + 1;
}

module.exports = {
  ROOT,
  DATA_DIR,
  ensureDir,
  readJson,
  writeJson,
  appendJsonl,
  readJsonl,
  uuid,
  isoDate,
  round,
  daysBetween,
  addDays,
  shiftMonths,
  isWeekend,
  nextTradingDay,
  businessDaysBetween,
  configHash,
  money,
  sum,
  mean,
  monthIndex,
};
