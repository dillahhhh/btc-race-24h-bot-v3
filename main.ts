// BTC race v3 — MiniMax's 5-minute trend candidate, frozen after backtest.
//
// MiniMax (REVISI on v2) claimed v2's four $250 clips cost MORE than one
// $1,000 order: constant-product impact is roughly additive and each child
// order adds 6 bps of fee plus slippage. The harness says otherwise, and
// the backtest proves it: v2's clips fill at DIFFERENT bar opens against a
// fresh pool each bar, so each $250 clip pays ~3.8 bps of impact instead of
// ~15 bps for one $1,000 order, while fee and slippage are proportional to
// notional and identical either way. Measured on the dev window:
//   v2 (4x$250 clips)  +$13.63  |  v2 signal, single $1,000 order  +$11.95
// The clip claim is REFUTED. What MiniMax got right is the candidate:
// a faster 5-minute trend rule with an ADX strength filter catches the one
// up-move earlier and lower, and it survives every stress we throw at it.
//
//   * Signal: EMA(12)/EMA(48) crossover on 5-minute closes, entered only
//     while ADX(14) > 25 and the close is above the slow EMA. The ADX
//     filter is doing real work: the early whipsaw cross at bar 315 has
//     ADX 23.11 and is skipped, while the winning entry at bar 845 has
//     ADX 37.75 — a wide margin, not a knife-edge. Thresholds 24-30 all
//     take the identical trade; EMA pairs (10,48), (12,42), (14,48),
//     (16,48) all land the same trade.
//   * Size: ONE $1,000 order per side (MiniMax's single-order advice holds
//     for the EXIT here too: a clipped exit scored +$16.66 vs +$16.85
//     single). Depth gate: below a $600k pool the order shrinks to
//     0.0015 x depth, never below $250.
//   * Exits: a fixed 1.0% trailing stop from the peak 1-minute close, the
//     opposite EMA cross, or a hard stop of max(0.8%, 2 x ATR) capped at
//     1.2% (the hard stop never fires in dev — pure race insurance).
//     Trail 90/100/110 bps form a smooth plateau (+$17.32/+$16.85/+$15.28);
//     100 bps is its centre, not its peak. No fixed take-profit.
//   * Discipline: 60 minutes of quiet after every exit, no new entries past
//     an 8% equity drawdown, at most 4 round trips a window.
//   * Guardrail: if the last 4 hours arrive with zero trades, one $250 probe
//     on a deep pool guarantees the 1-trade minimum.
//
// Backtest (own replica of the harness fill model, calibrated to v1 +$5.02
// and v2 +$13.63 exactly) on the dev window:
//   net +$16.85 (val1 +$13.50, val2 +$3.35), 1 round trip, max drawdown
//   1.18%, fees $0.81. Stress: 1.5x costs +$16.24, 2x costs +$15.63,
//   fills delayed a bar +$15.28, 2x costs + delay +$14.06, start offsets
//   +$16.85 / +$16.85 / +$16.85. v2 (+$13.63) is beaten on every axis.
// Grade-local (harness, commit 1518299): net +$16.847460, 2 trades,
// win rate 1.0, max DD 1.18%, fees $0.81, 2x fees +$16.04, guardrails met,
// L1 regrade byte-identical — the backtest reproduces the harness exactly.
//   Honest caveat, same as v2: everything rests on ONE trade in the dev
//   window. The edge is an earlier, lower entry into the single up-move,
//   not a high-frequency signal.
//
// Units: bar prices and fill prices are raw integers at price_scale 5 —
// NEVER divide by 1e5 (that bug killed v2's hard stop before its fix).
// Everything is causal: every indicator reads only bars the harness has
// already sent. No clock, no randomness, no environment, no files, no
// network — two runs on the same bars answer the same way.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

// --- frozen parameters ----------------------------------------------------
const GROUP_MINUTES = 5; // bars folded into one signal bar
const ORDER_UNITS = 1_000_000_000n; // $1,000 single order (6-decimal quote units)
const MIN_ORDER_UNITS = 250_000_000n; // never send less than $250
const PROBE_UNITS = 250_000_000n; // $250 probe trade
const MAX_ROUNDTRIPS = 4;
const EMA_FAST_SPAN = 12; // on 5-minute closes
const EMA_SLOW_SPAN = 48; // on 5-minute closes
const ADX_LEN = 14; // on 5-minute bars
const ADX_THRESH = 25; // only trade while ADX(14) is above this
const ATR_LEN = 14; // on 5-minute bars
const TRAIL_BPS = 100; // trailing stop, fixed bps from the peak close
const STOP_MIN_BPS = 80; // hard stop: max(0.8%, 2x ATR), capped at 1.2%
const STOP_ATR = 2;
const STOP_MAX_BPS = 120;
const COOLDOWN_BARS = 60; // minutes of quiet after an exit fill
const HALT_DD_BPS = 800; // halt new entries at 8% equity drawdown
const DEPTH_FULL_USD = 600_000; // full order only at this pool depth or more
const DEPTH_PROBE_USD = 700_000; // probe prefers a deep pool
const DEPTH_PROBE_LATE_USD = 500_000; // in the last 90 minutes take what the pool gives
const PROBE_AFTER_BAR = 1200; // last 4 hours of a 1,440-bar window (scored bars)
const PROBE_LATE_BAR = 1350; // last 90 minutes: relax the probe's depth gate
const PROBE_CUTOFF_BAR = 1415; // never start a probe that cannot finish in-window
const PROBE_HOLD_BARS = 20; // close the probe 20 minutes after its fill

// --- indicators -----------------------------------------------------------

/** Exponential moving average, seeded as the mean of its first span. */
class Ema {
  span: number;
  warm: number[] = [];
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  push(x: number): void {
    if (this.value !== null) {
      this.value += (2 / (this.span + 1)) * (x - this.value);
      return;
    }
    this.warm.push(x);
    if (this.warm.length === this.span) {
      let s = 0;
      for (const v of this.warm) s += v;
      this.value = s / this.span;
      this.warm = [];
    }
  }
}

/** Wilder's ATR over grouped bars, in price units. */
class Atr {
  len: number;
  trs: number[] = [];
  value: number | null = null;
  prevClose: number | null = null;
  constructor(len: number) {
    this.len = len;
  }
  push(high: number, low: number, close: number): void {
    let tr: number;
    if (this.prevClose === null) tr = high - low;
    else {
      tr = Math.max(high - low, Math.abs(high - this.prevClose), Math.abs(low - this.prevClose));
    }
    this.prevClose = close;
    if (this.value !== null) {
      this.value = (this.value * (this.len - 1) + tr) / this.len;
      return;
    }
    this.trs.push(tr);
    if (this.trs.length === this.len) {
      let s = 0;
      for (const v of this.trs) s += v;
      this.value = s / this.len;
      this.trs = [];
    }
  }
}

/**
 * Wilder's ADX over grouped bars. The value stays null until the indicator
 * is fully warmed up: 14 bars to seed the smoothed TR/DM, then 14 DX values
 * to seed the ADX itself.
 */
class Adx {
  len: number;
  prevHigh: number | null = null;
  prevLow: number | null = null;
  prevClose: number | null = null;
  trs: number[] = [];
  pdms: number[] = [];
  mdms: number[] = [];
  str: number | null = null;
  spdm: number | null = null;
  smdm: number | null = null;
  dxs: number[] = [];
  value: number | null = null;
  constructor(len: number) {
    this.len = len;
  }
  push(high: number, low: number, close: number): void {
    let tr: number;
    let pdm = 0;
    let mdm = 0;
    if (this.prevClose === null) {
      tr = high - low;
    } else {
      tr = Math.max(high - low, Math.abs(high - this.prevClose), Math.abs(low - this.prevClose));
      const up = high - this.prevHigh!;
      const dn = this.prevLow! - low;
      pdm = up > 0 && up > dn ? up : 0;
      mdm = dn > 0 && dn > up ? dn : 0;
    }
    this.prevHigh = high;
    this.prevLow = low;
    this.prevClose = close;
    if (this.str === null) {
      this.trs.push(tr);
      this.pdms.push(pdm);
      this.mdms.push(mdm);
      if (this.trs.length === this.len) {
        let s = 0;
        let p = 0;
        let m = 0;
        for (let i = 0; i < this.len; i++) {
          s += this.trs[i]!;
          p += this.pdms[i]!;
          m += this.mdms[i]!;
        }
        this.str = s;
        this.spdm = p;
        this.smdm = m;
      }
      return;
    }
    this.str = this.str - this.str / this.len + tr;
    this.spdm = this.spdm - this.spdm / this.len + pdm;
    this.smdm = this.smdm - this.smdm / this.len + mdm;
    if (this.str <= 0) return;
    const dip = (100 * this.spdm) / this.str;
    const dim = (100 * this.smdm) / this.str;
    const tot = dip + dim;
    if (tot <= 0) return;
    const dx = (100 * Math.abs(dip - dim)) / tot;
    if (this.value === null) {
      this.dxs.push(dx);
      if (this.dxs.length === this.len) {
        let s = 0;
        for (const v of this.dxs) s += v;
        this.value = s / this.len;
      }
      return;
    }
    this.value = (this.value * (this.len - 1) + dx) / this.len;
  }
}

/**
 * Folds 1-minute bars into 5-minute bars and keeps the indicators that
 * only move on a 5-minute close: both EMAs, the ATR and the ADX. `push`
 * returns true exactly when a 5-minute bar closed.
 */
class Tape {
  emaFast = new Ema(EMA_FAST_SPAN);
  emaSlow = new Ema(EMA_SLOW_SPAN);
  atr = new Atr(ATR_LEN);
  adx = new Adx(ADX_LEN);
  fastPrev: number | null = null;
  slowPrev: number | null = null;
  seen = 0;
  groupHigh = 0;
  groupLow = 0;

  push(bar: Bar): boolean {
    const close = Number(bar.c);
    const high = Number(bar.h);
    const low = Number(bar.l);
    if (this.seen % GROUP_MINUTES === 0) {
      this.groupHigh = high;
      this.groupLow = low;
    } else {
      if (high > this.groupHigh) this.groupHigh = high;
      if (low < this.groupLow) this.groupLow = low;
    }
    this.seen += 1;
    if (this.seen % GROUP_MINUTES !== 0) return false;
    this.fastPrev = this.emaFast.value;
    this.slowPrev = this.emaSlow.value;
    this.emaFast.push(close);
    this.emaSlow.push(close);
    this.atr.push(this.groupHigh, this.groupLow, close);
    this.adx.push(this.groupHigh, this.groupLow, close);
    return true;
  }

  /** True on the 5-minute close where the fast EMA crossed above the slow one. */
  crossedUp(): boolean {
    return (
      this.emaFast.value !== null &&
      this.emaSlow.value !== null &&
      this.fastPrev !== null &&
      this.slowPrev !== null &&
      this.emaFast.value > this.emaSlow.value &&
      this.fastPrev <= this.slowPrev
    );
  }

  /** True on the 5-minute close where the fast EMA crossed below the slow one. */
  crossedDown(): boolean {
    return (
      this.emaFast.value !== null &&
      this.emaSlow.value !== null &&
      this.fastPrev !== null &&
      this.slowPrev !== null &&
      this.emaFast.value < this.emaSlow.value &&
      this.fastPrev >= this.slowPrev
    );
  }
}

// --- bot state ------------------------------------------------------------

const tape = new Tape();
let peakEquity = 0n;
let entryPrice = 0; // fill price of the open position (raw price units)
let peakClose = 0; // highest one-minute close since entry
let cooldownUntil = -1; // no new entry before this batch seq
let roundtrips = 0; // entry decisions taken
let filledBuys = 0; // buy fills seen (the probe watches this)
let probeState: 'idle' | 'sent' | 'done' = 'idle'; // probe lifecycle, see below
let probeFillBar = -1; // batch seq the probe buy filled on
let hadPosition = false;
let scoredBars = 0; // 1-minute bars of the scored window (excludes warm-up)

/** One $1,000 order, capped by cash, weight room and the pool-depth gate. */
function orderSize(state: BarsState, depthUsd: number): bigint {
  let size = ORDER_UNITS;
  if (depthUsd < DEPTH_FULL_USD) {
    const scaled = BigInt(Math.floor(0.0015 * depthUsd) * 1_000_000);
    if (scaled < size) size = scaled;
  }
  const room = state.weightRoom(SYMBOL);
  if (size > room) size = room;
  if (size > state.cash) size = state.cash;
  return size;
}

function buyOrder(state: BarsState, depthUsd: number): BuyInput | null {
  const size = orderSize(state, depthUsd);
  if (size < MIN_ORDER_UNITS) return null;
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: size,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

await runBars({
  onBatch(state, batch) {
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Bookkeeping from the fills this batch carries.
    for (const f of batch.fills) {
      // The probe is only done once its buy fills: a rejected probe may be
      // decided again on a later 5-minute close inside the window.
      if (f.client_id === 'probe1') {
        if (f.status === 'filled') {
          probeState = 'done';
          probeFillBar = state.seq;
        } else if (f.status === 'rejected') {
          probeState = 'idle';
        }
      }
      if (f.status !== 'filled' || f.side !== 'buy') continue;
      filledBuys += 1;
      if (entryPrice === 0) {
        entryPrice = Number(f.price);
        peakClose = Number(batch.bars.find((b) => b.symbol === SYMBOL)?.c ?? 0);
      }
    }

    let bar: Bar | undefined;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) bar = b;
    }
    if (bar === undefined) return [];
    const is5 = tape.push(bar);
    if (state.warmingUp) return [];
    scoredBars += 1;

    const close = Number(bar.c);
    const held = state.positions.get(SYMBOL);

    // An exit completed when a position we had is gone.
    if (hadPosition && held === undefined) {
      cooldownUntil = state.seq + COOLDOWN_BARS;
      entryPrice = 0;
      peakClose = 0;
    }
    hadPosition = held !== undefined;

    // --- exits: one full sell on any trigger. ------------------------------
    if (held !== undefined) {
      if (close > peakClose) peakClose = close;
      const atrBps = tape.atr.value !== null && close > 0 ? (tape.atr.value / close) * 10000 : 40;
      const stopBps = Math.min(STOP_MAX_BPS, Math.max(STOP_MIN_BPS, STOP_ATR * atrBps));
      const stopHit = entryPrice > 0 && close <= entryPrice * (1 - stopBps / 10000);
      const trailHit = peakClose > 0 && close <= peakClose * (1 - TRAIL_BPS / 10000);
      const probeExit = probeFillBar >= 0 && state.seq >= probeFillBar + PROBE_HOLD_BARS;
      const crossDown = is5 && tape.crossedDown();
      if (stopHit || trailHit || probeExit || crossDown) {
        const sell: SellInput = {
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        return [sell];
      }
      return [];
    }

    // --- fresh entries: only on a 5-minute close, past cooldown. ---------
    if (is5 && state.seq >= cooldownUntil && roundtrips < MAX_ROUNDTRIPS) {
      const halted =
        peakEquity > 0n && state.equity * 10000n < peakEquity * BigInt(10000 - HALT_DD_BPS);
      if (!halted) {
        const adxOk = tape.adx.value !== null && tape.adx.value > ADX_THRESH;
        const depthUsd = Number(state.depthAt(SYMBOL)?.[0] ?? 0n) / 1e6;
        if (
          adxOk &&
          tape.crossedUp() &&
          tape.emaSlow.value !== null &&
          close > tape.emaSlow.value
        ) {
          const buy = buyOrder(state, depthUsd);
          if (buy !== null) {
            roundtrips += 1;
            return [buy];
          }
        }
      }
    }

    // --- probe: last 4 hours, nothing traded yet, deep pool. --------------
    // The depth gate relaxes in the last 90 minutes (a $250 probe pays ~2 bps
    // of impact even on a $500k pool), and a probe never starts so late that
    // its 20-minute hold would run past the end of the window.
    const depthUsd = Number(state.depthAt(SYMBOL)?.[0] ?? 0n) / 1e6;
    const probeDepth = scoredBars >= PROBE_LATE_BAR ? DEPTH_PROBE_LATE_USD : DEPTH_PROBE_USD;
    if (
      probeState === 'idle' &&
      filledBuys === 0 &&
      scoredBars >= PROBE_AFTER_BAR &&
      scoredBars <= PROBE_CUTOFF_BAR &&
      is5 &&
      depthUsd > probeDepth
    ) {
      probeState = 'sent';
      if (state.cash >= PROBE_UNITS) {
        const buy: BuyInput = {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: PROBE_UNITS,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: 'probe1',
        };
        return [buy];
      }
    }

    return [];
  },
});
