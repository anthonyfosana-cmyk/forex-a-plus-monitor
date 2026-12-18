# Live robot for the $50 Vantage MT5 account

This folder is the live trading robot. It is separate from the paper monitor in
the repo root. The paper monitor, its workflow, snapshot and dashboard are not
changed by this folder.

## What it does

- Uses the same A+ rules as the paper monitor: 7 majors, M15 signals with the
  H1 trend filter (EMA 50/200, slope 10), pullback to a key level with a
  confirmation candle (close back, engulfing, pin) or BRC (break, retest,
  continue), risk 1-15 pips, 2R target, 1 pip stop buffer, max 2 pip spread,
  alert expiry 3 closed M15 candles, 12-candle cooldown per pair.
- Places one real order at a fixed 0.01 lot per trade. This is fixed, not
  risk-sized. Anthony accepts that this is above his 0.25% rule until the
  account grows to about $400 to $600.
- One open position at a time. After one trade opens, no other alert is taken
  until it closes.
- Anthony approves every trade himself before it is placed. Nothing is placed
  on its own.
- Daily rules, reset at midnight UTC (8am Manila):
  - Stop trading for the day when realized loss reaches -0.5% of the day
    starting equity.
  - When up, keep trading until the day's profit would pass the 15%
    consistency cap.

## What the dollars mean on a $50 account

- Starting equity: $50.
- Fixed size: 0.01 lot = 1000 units.
- A 10-pip stop on EUR/USD risks about $1.00, which is about 2% of the
  account. That is above the 0.25% rule on purpose, and is accepted until the
  account grows.
- Daily loss stop at 0.5% = $0.25 of the day starting equity. Because one
  losing 0.01-lot trade loses about $1, in practice one loss ends the day.
  This is handled, not skipped: the stop is enforced and the next approval is
  blocked until midnight UTC.
- Consistency cap at 15%: today's profit may not push today over 15% of total
  profit. With no prior profit (new account) the cap does not bind.
- If the stop would be tiny (under 1 pip) the setup is rejected by the
  strategy rules, same as paper.

## Safe mode (default)

No credentials are set, so the robot runs in safe mode. It detects the same
A+ setups, creates pending alerts, and on approval records a simulated open
order in `live/data/live-state.json`. It manages that order against cached
prices (stop / take profit) and updates equity. No real order is ever sent.
Use this to test the whole flow first.

## How Anthony approves a trade

1. Run a tick to refresh alerts:
   `node live/liveTick.js`
2. List pending alerts:
   `node live/liveTick.js list`
3. Approve one:
   `node live/liveTick.js approve <alert-id>`
   or reject:
   `node live/liveTick.js reject <alert-id>`
4. In safe mode the order is simulated and managed on the next tick.
   In live mode the order is sent to MT5 with 0.01 lot, the alert's stop and
   take profit.

Nothing is placed without the approve command.

## Install and run (Windows VPS or own PC)

1. Install Node.js 20+ and Python 3.10+.
2. Install the MT5 Python package (only needed for live mode):
   `pip install MetaTrader5`
3. Install MetaTrader 5 terminal and log in to the Vantage account once so the
   terminal stores the server.
4. Copy this repo to the machine. Do not put real credentials in any file.
5. Set credentials through environment variables (not in files):
   - `MT5_SERVER` (Vantage server name)
   - `MT5_LOGIN`
   - `MT5_PASSWORD`
   - `MT5_SYMBOL_SUFFIX` (only if Vantage adds a suffix, e.g. `.raw`)
   - `LIVE_TRADING_ENABLED=true` (only when you really want real orders)
6. Edit `live/liveConfig.json` if the symbol suffix or starting equity differs.
   Leave `mt5.server/login/password` empty; they are read from the environment.
7. Test in safe mode first: run with no env vars set:
   `node live/liveTick.js`
   Approve a pending alert and confirm it is managed and closed in state.
8. To go live on Vantage: set the env vars and `LIVE_TRADING_ENABLED=true`,
   then run `node live/liveTick.js`. The first approval sends a real 0.01-lot
   order.

## Symbol suffix

Vantage may use symbols like `EURUSD` or `EURUSD.raw`. Set `MT5_SYMBOL_SUFFIX`
or `liveConfig.json` -> `mt5.symbolSuffix`. The robot appends it to each
pair's `mt5Symbol`.

## Files

- `live/liveConfig.json` - config (no secrets).
- `live/liveMonitor.js` - core robot logic.
- `live/liveTick.js` - one tick / approve / reject / list.
- `live/mt5_executor.py` - Python bridge to MT5 (Windows only).
- `live/data/live-state.json` - robot state (created at runtime).
- `live/data/live-journal.jsonl` - robot journal (created at runtime).

## Safety notes

- Credentials are never stored in the repo. They come from the environment.
- Safe mode is the default. `LIVE_TRADING_ENABLED` must be `true` plus valid
  credentials before any real order is sent.
- One trade at a time, fixed 0.01 lot, daily loss stop and consistency cap
  are enforced on every approval.
- The paper monitor in the repo root is untouched.
