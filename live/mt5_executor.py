#!/usr/bin/env python3
"""MT5 order executor for the live robot. Reads one JSON command on stdin and
prints one JSON result on stdout. Only runs on Windows with the MetaTrader5
package installed; on other systems it reports that clearly."""

import json
import sys

def fail(msg):
    print(json.dumps({"ok": False, "error": msg}))
    sys.exit(1)

def main():
    raw = sys.stdin.read().strip()
    if not raw:
        fail("no command on stdin")
    try:
        cmd = json.loads(raw)
    except Exception as e:
        fail(f"bad json: {e}")
        return

    action = cmd.get("action")
    if action == "status":
        try:
            import MetaTrader5 as mt5
        except Exception:
            fail("MetaTrader5 package not available (install on Windows: pip install MetaTrader5)")
            return
        if not mt5.initialize(path=cmd.get("path") or None):
            fail(f"mt5 initialize failed: {mt5.last_error()}")
            return
        if cmd.get("login"):
            ok = mt5.login(int(cmd["login"]), password=cmd.get("password", ""), server=cmd.get("server", ""))
            if not ok:
                mt5.shutdown()
                fail(f"mt5 login failed: {mt5.last_error()}")
                return
        positions = []
        for p in (mt5.positions_get() or []):
            positions.append({"ticket": p.ticket, "symbol": p.symbol, "type": p.type, "volume": p.volume,
                              "price_open": p.price_open, "sl": p.sl, "tp": p.tp, "profit": p.profit})
        # closed deals since last check are not tracked here; node records closure by ticket absence
        print(json.dumps({"ok": True, "positions": positions, "closed": {}}))
        mt5.shutdown()
        return

    if action == "place":
        try:
            import MetaTrader5 as mt5
        except Exception:
            fail("MetaTrader5 package not available (install on Windows: pip install MetaTrader5)")
            return
        if not mt5.initialize(path=cmd.get("path") or None):
            fail(f"mt5 initialize failed: {mt5.last_error()}")
            return
        if cmd.get("login"):
            ok = mt5.login(int(cmd["login"]), password=cmd.get("password", ""), server=cmd.get("server", ""))
            if not ok:
                mt5.shutdown()
                fail(f"mt5 login failed: {mt5.last_error()}")
                return
        symbol = cmd["symbol"]
        info = mt5.symbol_info(symbol)
        if info is None:
            mt5.shutdown()
            fail(f"symbol not found: {symbol}")
            return
        if not info.visible:
            mt5.symbol_select(symbol, True)
        side = cmd["side"]
        order_type = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
        tick = mt5.symbol_info_tick(symbol)
        price = tick.ask if side == "buy" else tick.bid
        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": symbol,
            "volume": float(cmd.get("volume", 0.01)),
            "type": order_type,
            "price": price,
            "sl": float(cmd["sl"]),
            "tp": float(cmd["tp"]),
            "deviation": 20,
            "magic": 20261218,
            "comment": cmd.get("comment", "A+ live"),
            "type_time": mt5.ORDER_TIME_GTC,
            "type_filling": mt5.ORDER_FILLING_IOC,
        }
        result = mt5.order_send(request)
        if result is None or result.retcode != mt5.TRADE_RETCODE_DONE:
            code = getattr(result, "retcode", None)
            mt5.shutdown()
            fail(f"order_send failed: retcode={code} {mt5.last_error()}")
            return
        print(json.dumps({"ok": True, "ticket": result.order, "price": result.price, "volume": result.volume}))
        mt5.shutdown()
        return

    fail(f"unknown action: {action}")

if __name__ == "__main__":
    main()
