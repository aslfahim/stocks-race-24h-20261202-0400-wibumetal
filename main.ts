// Keltner Channel Breakout — tokenized-stocks trading bot for
// make.fun stocks-race-24h-20261202-0400.
//
// Strategy (two Keltner-channel legs, NVDAX / TSLAX only — QQQX and SPYX
// are left alone because their 60-bar moves barely exceed the ~42 bps
// round-trip cost):
//
//   Keltner channel per asset: EMA(30) midline, Wilder ATR(14), bands at
//   midline +/- 1.5 * ATR.
//
//   CORE leg — fresh breakout. Buy when the close breaks above the upper
//   band after spending at least 10 bars inside/below the channel (a genuine
//   breakout, not a re-entry while already riding above it), the trailing
//   30-bar return is >= +50 bps, and the bar's true range exceeds the ATR
//   (expanding range). Size 45% of equity. Exit the whole lot at a +350 bps
//   profit target, a -150 bps hard stop, or a 110 bps trailing stop from
//   the peak close.
//
//   RIDER leg — midline-zone re-entry. While the 60-bar trend is up, buy a
//   small 3% slice when the price re-enters the zone within 0.5 ATR above
//   the midline from above, after pulling back >= 20 bps off its 60-bar
//   high. Exit at +60 bps, -50 bps, a close back below the midline, or a
//   90-bar max hold. Riders are the trade volume the race guardrail needs;
//   the core leg is the money.
//
// All arithmetic is integer (bigint, basis points). No floats, no wall
// clock, no environment reads, no randomness. Fills are reconciled from
// each batch's fills via client_id prefixes (cb/cs/rb/rs), so the lot book
// always matches the harness.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tuned parameters (broad plateau on the dev window, not a knife edge) ----
const EMA_N = 30;
const ATR_N = 14;
const K_NUM = 3; // upper/lower = midline +/- 1.5 * ATR
const K_DEN = 2;
const FRESH_BARS = 10; // bars inside/below the channel before a breakout counts
const MOM_N = 30; // momentum lookback (bars)
const MOM_MIN_BPS = 50; // core entry needs trailing 30-bar return >= +50 bps
const CORE_SIZE_BPS = 4500; // 45% of equity
const CORE_TARGET_BPS = 350;
const CORE_STOP_BPS = 150;
const CORE_TRAIL_BPS = 110;
const RIDE_SIZE_BPS = 300; // 3% of equity
const RIDE_TARGET_BPS = 60;
const RIDE_STOP_BPS = 50;
const RIDE_MAX_HOLD = 90; // bars
const RIDE_DIP_BPS = 20; // pullback off the 60-bar high
const RIDE_ZONE_NUM = 1; // rider zone: within 0.5 ATR above the midline
const RIDE_ZONE_DEN = 2;
const COOLDOWN_BARS = 10;
const MAX_SLIPPAGE_BPS = 1000;
const SYMBOLS = ['NVDAX', 'TSLAX'];
const HISTORY_BARS = 70;

const BPS = 10000n;

interface Lot {
  qty: bigint;
  entryPrice: bigint; // fill price (raw units)
  peakPrice: bigint; // highest close since entry
  entrySeq: number; // seq of the deciding batch
}

interface SymState {
  closes: bigint[];
  bars: { o: bigint; h: bigint; l: bigint; c: bigint }[];
  ema: bigint | null;
  atr: bigint | null;
  prevClose: bigint | null;
  prevEma: bigint | null;
  prevAtr: bigint | null;
  belowUpper: number;
  core: Lot | null;
  ride: Lot | null;
  coreCoolUntil: number;
  rideCoolUntil: number;
  corePending: boolean;
  ridePending: boolean;
}

function newSymState(): SymState {
  return {
    closes: [],
    bars: [],
    ema: null,
    atr: null,
    prevClose: null,
    prevEma: null,
    prevAtr: null,
    belowUpper: 0,
    core: null,
    ride: null,
    coreCoolUntil: -1,
    rideCoolUntil: -1,
    corePending: false,
    ridePending: false,
  };
}

function trueRange(h: bigint, l: bigint, prevClose: bigint): bigint {
  const a = h - l;
  const b = h - prevClose >= 0n ? h - prevClose : prevClose - h;
  const c = l - prevClose >= 0n ? l - prevClose : prevClose - l;
  let m = a;
  if (b > m) m = b;
  if (c > m) m = c;
  return m;
}

/** Return in bps of `now` vs `then` (truncated toward zero). */
function retBps(now: bigint, then: bigint): bigint {
  return ((now - then) * BPS) / then;
}

const states = new Map<string, SymState>();
for (const s of SYMBOLS) states.set(s, newSymState());

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // ---- reconcile fills first: lots exist only once a buy actually filled ----
    for (const f of batch.fills) {
      const st = states.get(f.symbol);
      if (st === undefined) continue;
      if (f.status === 'filled' && f.side === 'buy' && f.client_id.startsWith('cb')) {
        st.core = { qty: BigInt(f.qty), entryPrice: BigInt(f.price), peakPrice: BigInt(f.price), entrySeq: f.decided_bar };
        st.corePending = false;
      } else if (f.status === 'filled' && f.side === 'buy' && f.client_id.startsWith('rb')) {
        st.ride = { qty: BigInt(f.qty), entryPrice: BigInt(f.price), peakPrice: BigInt(f.price), entrySeq: f.decided_bar };
        st.ridePending = false;
      } else if (f.status === 'filled' && f.side === 'sell' && f.client_id.startsWith('cs')) {
        st.core = null;
        st.coreCoolUntil = batch.seq + COOLDOWN_BARS;
      } else if (f.status === 'filled' && f.side === 'sell' && f.client_id.startsWith('rs')) {
        st.ride = null;
        st.rideCoolUntil = batch.seq + COOLDOWN_BARS;
      } else if (f.status === 'rejected') {
        if (f.client_id.startsWith('cb')) st.corePending = false;
        if (f.client_id.startsWith('rb')) st.ridePending = false;
      }
    }

    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let remainingCash = state.cash;

    for (const bar of batch.bars) {
      const sym = bar.symbol;
      const st = states.get(sym);
      if (st === undefined) continue;
      const o = BigInt(bar.o);
      const h = BigInt(bar.h);
      const l = BigInt(bar.l);
      const c = BigInt(bar.c);
      st.closes.push(c);
      if (st.closes.length > HISTORY_BARS) st.closes.shift();
      st.bars.push({ o, h, l, c });
      if (st.bars.length > HISTORY_BARS) st.bars.shift();

      // ---- seed EMA / ATR, then Wilder-update them (seed bar: no signals) ----
      if (st.ema === null) {
        if (st.closes.length >= EMA_N) {
          let s = 0n;
          for (const x of st.closes.slice(-EMA_N)) s += x;
          st.ema = s / BigInt(EMA_N);
        }
        if (st.closes.length >= ATR_N) {
          let s = 0n;
          for (let j = st.bars.length - ATR_N; j < st.bars.length; j++) {
            const bb = st.bars[j]!;
            const pc = j > 0 ? st.bars[j - 1]!.c : bb.c;
            s += trueRange(bb.h, bb.l, pc);
          }
          st.atr = s / BigInt(ATR_N);
        }
        st.prevClose = c;
        continue;
      }
      st.prevEma = st.ema;
      st.prevAtr = st.atr;
      st.ema = st.ema + ((c - st.ema) * 2n) / BigInt(EMA_N + 1);
      const tr = trueRange(h, l, st.prevClose!);
      st.atr = st.atr! + (tr - st.atr!) / BigInt(ATR_N);

      const ema = st.ema;
      const atr = st.atr!;
      const upper = ema + (atr * BigInt(K_NUM)) / BigInt(K_DEN);
      const belowUpperBefore = st.belowUpper;
      if (c <= upper) st.belowUpper++;
      else st.belowUpper = 0;

      const mom30 = st.closes.length > MOM_N
        ? retBps(c, st.closes[st.closes.length - 1 - MOM_N]!)
        : -99999n;
      const mom60 = st.closes.length > 60
        ? retBps(c, st.closes[st.closes.length - 61]!)
        : -99999n;
      let high60 = 0n;
      for (const x of st.closes.slice(-60)) if (x > high60) high60 = x;
      const pullBps = high60 > 0n ? ((high60 - c) * BPS) / high60 : 0n;

      const seq = batch.seq;

      // ---- core entry: fresh Keltner breakout, expanding range, momentum ----
      if (
        st.core === null && !st.corePending && seq >= st.coreCoolUntil &&
        c > upper && belowUpperBefore >= FRESH_BARS && mom30 >= BigInt(MOM_MIN_BPS) && tr > atr
      ) {
        const room = state.weightRoom(sym);
        let spend = (state.equity * BigInt(CORE_SIZE_BPS)) / BPS;
        if (spend > room) spend = room;
        if (spend > remainingCash) spend = remainingCash;
        if (spend >= 1_000_000n) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `cb${sym}${seq}` });
          remainingCash -= spend;
          st.corePending = true;
        }
      }

      // ---- rider entry: re-enter the midline zone from above after a pullback ----
      if (st.ride === null && !st.ridePending && seq >= st.rideCoolUntil) {
        const inZone = c > ema && (c - ema) * BigInt(RIDE_ZONE_DEN) <= atr * BigInt(RIDE_ZONE_NUM);
        const wasInZone = st.prevClose !== null && st.prevEma !== null && st.prevAtr !== null &&
          st.prevClose > st.prevEma && (st.prevClose - st.prevEma) * BigInt(RIDE_ZONE_DEN) <= st.prevAtr * BigInt(RIDE_ZONE_NUM);
        if (inZone && !wasInZone && mom60 > 0n && pullBps >= BigInt(RIDE_DIP_BPS)) {
          const room = state.weightRoom(sym);
          let spend = (state.equity * BigInt(RIDE_SIZE_BPS)) / BPS;
          if (spend > room) spend = room;
          if (spend > remainingCash) spend = remainingCash;
          if (spend >= 1_000_000n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `rb${sym}${seq}` });
            remainingCash -= spend;
            st.ridePending = true;
          }
        }
      }

      // ---- core exit: target / hard stop / trailing stop ----
      if (st.core !== null) {
        const lot = st.core;
        if (c > lot.peakPrice) lot.peakPrice = c;
        const r = retBps(c, lot.entryPrice);
        const trailBps = lot.peakPrice > 0n ? ((lot.peakPrice - c) * BPS) / lot.peakPrice : 0n;
        if (r >= BigInt(CORE_TARGET_BPS) || r <= -BigInt(CORE_STOP_BPS) || trailBps >= BigInt(CORE_TRAIL_BPS)) {
          orders.push({ side: 'sell', symbol: sym, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `cs${sym}${seq}` });
        }
      }

      // ---- rider exit: target / stop / close below the midline / max hold ----
      if (st.ride !== null) {
        const lot = st.ride;
        const r = retBps(c, lot.entryPrice);
        if (
          r >= BigInt(RIDE_TARGET_BPS) || r <= -BigInt(RIDE_STOP_BPS) ||
          c < ema || seq - lot.entrySeq >= RIDE_MAX_HOLD
        ) {
          orders.push({ side: 'sell', symbol: sym, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `rs${sym}${seq}` });
        }
      }

      st.prevClose = c;
    }

    return orders;
  },
});
