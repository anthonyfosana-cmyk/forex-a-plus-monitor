// Free external trigger and watchdog for the forex paper monitor.
//
// A Cloudflare cron trigger runs this Worker every 5 minutes. The Worker calls
// the GitHub Actions workflow_dispatch API for the same workflow, so the
// monitor ticks even when GitHub's own schedule is late or skipped.
//
// Watchdog: each run reads the public snapshot. If lastCheckAt is missing or
// more than 20 minutes old, the Worker marks the run as a watchdog fire and
// retries the dispatch up to 3 times.
//
// Setup in the Cloudflare dashboard:
//   1. Add one secret named GITHUB_TOKEN. The fine-grained token needs
//      "Actions: Read and write" on anthonyfosana-cmyk/forex-a-plus-monitor.
//   2. Add one cron trigger: */5 * * * *
// No route, binding or other variable is needed.
//
// Routes on the workers.dev URL:
//   GET /      status only (snapshot age, stale flag)
//   GET /run   run one check now (fires the workflow)

const OWNER = 'anthonyfosana-cmyk';
const REPO = 'forex-a-plus-monitor';
const WORKFLOW = 'monitor.yml';
const REF = 'main';
const SNAPSHOT_URL = 'https://fx-monitor-snapshot-7w4rss.freebuff.site/snapshot.json';
const STALE_MINUTES = 20;
const DISPATCH_URL = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round1(value) {
  return value === null ? null : Math.round(value * 10) / 10;
}

async function readSnapshot() {
  try {
    const response = await fetch(SNAPSHOT_URL, { cache: 'no-store' });
    if (!response.ok) {
      return { ok: false, error: `snapshot HTTP ${response.status}`, lastCheckAt: null, ageMinutes: null, stale: true };
    }
    const data = await response.json();
    const lastCheckAt = typeof data.lastCheckAt === 'string' ? data.lastCheckAt : null;
    const time = lastCheckAt ? Date.parse(lastCheckAt) : NaN;
    const ageMinutes = Number.isFinite(time) ? (Date.now() - time) / 60000 : null;
    const stale = ageMinutes === null || ageMinutes > STALE_MINUTES;
    return { ok: true, lastCheckAt, ageMinutes, stale };
  } catch (error) {
    return {
      ok: false,
      error: String(error && error.message ? error.message : error),
      lastCheckAt: null,
      ageMinutes: null,
      stale: true,
    };
  }
}

async function dispatchTick(env, attempts) {
  if (!env.GITHUB_TOKEN) {
    return { ok: false, status: null, error: 'GITHUB_TOKEN is not set' };
  }
  let last = { ok: false, status: null, error: 'not sent' };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(DISPATCH_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'forex-monitor-trigger',
        },
        body: JSON.stringify({ ref: REF, inputs: { action: 'tick' } }),
      });
      if (response.status === 204 || response.ok) return { ok: true, status: response.status };
      const body = await response.text();
      last = { ok: false, status: response.status, error: body.slice(0, 200) };
    } catch (error) {
      last = { ok: false, status: null, error: String(error && error.message ? error.message : error) };
    }
    if (attempt < attempts) await sleep(10000);
  }
  return last;
}

// One check: read the snapshot, fire a tick, and retry harder when stale.
async function runCheck(env) {
  const before = await readSnapshot();
  const attempts = before.stale ? 3 : 1;
  const dispatch = await dispatchTick(env, attempts);
  const result = {
    checkedAt: new Date().toISOString(),
    snapshotOk: before.ok,
    snapshotError: before.error || null,
    lastCheckAt: before.lastCheckAt,
    ageMinutes: round1(before.ageMinutes),
    stale: before.stale,
    watchdog: before.stale,
    dispatchOk: dispatch.ok,
    dispatchStatus: dispatch.status === null ? null : dispatch.status,
    dispatchError: dispatch.error || null,
  };
  if (before.stale) console.warn('watchdog: snapshot is stale; fired tick again ' + JSON.stringify(result));
  else console.log('tick fired ' + JSON.stringify(result));
  return result;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env).catch((error) => console.error('runCheck failed', error)));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/run') {
      const result = await runCheck(env);
      return Response.json(result, { status: result.dispatchOk ? 200 : 502 });
    }
    const snapshot = await readSnapshot();
    return Response.json({
      ok: true,
      stale: snapshot.stale,
      lastCheckAt: snapshot.lastCheckAt,
      ageMinutes: round1(snapshot.ageMinutes),
      staleAfterMinutes: STALE_MINUTES,
      snapshotOk: snapshot.ok,
      snapshotError: snapshot.error || null,
    });
  },
};
