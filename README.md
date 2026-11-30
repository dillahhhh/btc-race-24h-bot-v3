[![BTC Race 24h](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/dillahhhh/btc-race-24h-bot-v3/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/dillahhhh/btc-race-24h-bot-v3/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

# BTC Race 24h Bot v3 — 5m EMA(12,48) + ADX, single order

Entry for [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261130-0200) (make.fun, $100, top 50).

## Strategy

One fast trend rule on 5-minute bars, run at full size in a single order:

- **Signal:** EMA(12)/EMA(48) crossover on confirmed 5-minute closes, filled at the next minute's open — entered only while ADX(14) is above 25 and the close is above the slow EMA.
- **Filter:** the ADX filter does real work. The early whipsaw cross at bar 315 has ADX 23.11 and is skipped; the winning entry at bar 845 has ADX 37.75. Thresholds 24–30 all take the identical trade.
- **Size:** one $1,000 order per side. The backtest refuted the idea that clips are cheaper: v2's clips fill at different bar opens against a fresh pool each bar, so each $250 clip pays ~3.8 bps of impact instead of ~15 bps for one $1,000 order, while fee and slippage are proportional to notional either way. Measured: v2 clips +$13.63 vs v2 signal as a single order +$11.95. The single order wins here only because this rule's exit is a single trigger, not a build-up.
- **Exits:** fixed 1.0% trailing stop from the peak close, the opposite EMA cross, or a hard stop of max(0.8%, 2 × ATR) capped at 1.2% (never fires in dev — race insurance). Trail 90/100/110 bps form a smooth plateau; 100 bps is its centre. No fixed take-profit.
- **Discipline:** 60-minute cooldown after every exit, no new entries past an 8% equity drawdown, at most 4 round trips per window.
- **Guardrail:** a $250 probe trade in the last 4 hours if nothing has traded yet, so the 1-trade minimum is always met.

## Why this, and not v2

v2 (EMA 12/36 15m, 4×$250 clips, trail 2.0×ATR) made +$13.63 on the dev window. This version catches the same up-move earlier and lower:

- EMA pairs (10,48), (12,42), (14,48), (16,48) all land the same trade; (12,56) and (12,36) take losing trades, so the slow span matters and 48 is the plateau centre.
- The ADX>25 filter is the difference between this and a plain 5-minute cross: without it the bot takes a −$6.12 whipsaw in the flat early tape.

## Dev numbers (local backtest, harness fill model)

Net **+$16.85** (val1 +$13.50, val2 +$3.35), 1 round trip, max drawdown 1.18%, fees $0.81. Stress: 1.5× costs +$16.24, 2× costs +$15.63, fills delayed a bar +$15.28, 2× costs + delay +$14.06, start offsets +$16.85 / +$16.85 / +$16.85.

Honest caveat, same as v2: everything rests on ONE trade in the dev window. The edge is an earlier, lower entry into the single up-move, not a high-frequency signal.

## Run

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
