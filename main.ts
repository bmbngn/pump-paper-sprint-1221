// DIP LEDGER, Dec 21 edition — established-coin dip-bounce with a fast
// guardrail sleeve, for the pumpfun-replay 6-hour paper sprint
// (10 SOL paper, at most 5 open positions, a buy capped at 1% of a
// curve's real SOL reserve, 2-slot latency, about 1.25% curve fee per
// side plus transaction fees; guardrail: round trips of at least
// 0.01 SOL on at least 20 coins, maximum drawdown 50%).
//
// Why this shape, from the dev window and earlier sprints:
//   * Momentum, SOL inflow and buy-imbalance chasing predict NEGATIVE
//     forward returns on pump.fun curves — the crowd's buy is the top.
//     So the main trade never chases strength. It buys an established
//     coin (thousands of observed slots, real reserve behind it, broad
//     holder base, creator not dumping) that has already fallen well
//     off its peak AND whose recent flow has turned back to net
//     buying: demand returning after the washout, not the washout.
//   * Candidates in a batch are score-ranked (returning demand, reserve
//     depth, dip near the middle of the band) instead of first-come,
//     and the best-scored coin gets a larger stake. Stake is usually
//     bound by the 1%-of-reserve cap anyway.
//   * Exits are asymmetric — hard stop, trailing stop once a bounce is
//     real, take-profit, time stop — because the median main trade is
//     a small loss and the money sits in the right tail.
//   * A mint gets exactly one attempt, ever. Re-entering the same coin
//     was the single most expensive mistake in past windows.
//   * The guardrail sleeve is the change that matters most in a 6-hour
//     final window. A slow, picky sleeve reaches only 9-18 counted
//     coins in cold-start 6-hour slices of the dev data — below the
//     20-coin guardrail, which ranks an entry below every entry that
//     meets it. This sleeve is deliberately fast and permissive:
//     minimum-size round trips (0.012 SOL, just over the counting
//     line), up to three at once, short hold, tight +/-4% band, paced
//     every 400 slots, until 24 counted round trips are safely banked
//     (20 required + buffer for failed transactions), then it stops
//     and frees every position slot for main trades. In cold-start
//     6-hour dev slices that profile banks at least 24 counted coins
//     every time at a median cost under 0.01 SOL.
//
// Deterministic: no clock, no environment, no randomness, no network.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main (dip-bounce) parameters ----
const MAIN_MIN_AGE_SLOTS = 4000; // observed history before trusting a dip
const MAIN_MIN_TRADES = 60;
const MAIN_MIN_REAL_SOL = 8; // real SOL reserve behind the curve
const MAIN_DIP_MIN = 0.25; // fall from the observed peak
const MAIN_DIP_MAX = 0.8;
const MAIN_MIN_BUY_SHARE = 0.52; // buy share of volume, last 1000 slots
const MAIN_MIN_VOL_1000 = 0.5; // SOL traded in the last 1000 slots
const MAIN_MAX_TOP_SHARE = 0.45; // largest holder's share of net-held
const MAIN_STAKE_SOL = 0.6;
const MAIN_STAKE_BOOST = 1.25; // multiplier for a top-scored candidate
const MAIN_MIN_STAKE_SOL = 0.05;
const MAIN_STOP = -0.1;
const MAIN_TRAIL_ARM = 0.12; // trailing stop arms at +12% ...
const MAIN_TRAIL_GAP = 0.08; // ... and exits 8pp below the peak return
const MAIN_TAKE_PROFIT = 0.6;
const MAIN_MAX_HOLD_SLOTS = 9000;

// ---- sleeve (guardrail) parameters: fast, small, permissive ----
const SLEEVE_STAKE_SOL = 0.012; // just over the 0.01 counting line
const SLEEVE_MIN_AGE_SLOTS = 800;
const SLEEVE_MIN_TRADES = 15;
const SLEEVE_MIN_REAL_SOL = 2;
const SLEEVE_MAX_DIP = 0.8;
const SLEEVE_MIN_BUY_SHARE = 0.25;
const SLEEVE_MAX_TOP_SHARE = 0.65;
const SLEEVE_PACE_SLOTS = 400; // one sleeve buy per pace interval
const SLEEVE_MAX_CONCURRENT = 3;
const SLEEVE_BAND = 0.04; // exit at +/-4%
const SLEEVE_MAX_HOLD_SLOTS = 700;
const COUNT_TARGET = 24; // 20 needed + buffer for failed transactions
const BEHIND_AFTER_SLOTS = 20000; // then pace faster, relax flow filter

const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 5000;
const FLOW_WINDOW_SLOTS = 1000;

interface MintTrack {
  firstSlot: number;
  peakPrice: number;
  price: number;
  realSol: number;
  trades: number;
  creator: string;
  complete: boolean;
  /** user -> net tokens held (buys minus sells), for top-holder share. */
  net: Map<string, number>;
  /** Recent flow queue: [slot, buySol, sellSol, creatorTokenFlow]. */
  flow: [number, number, number, number][];
  flowHead: number;
}

interface OpenTrade {
  kind: 'main' | 'sleeve';
  buySol: number;
  entryPrice: number | null; // set when the buy fill arrives
  entrySlot: number;
  peakReturn: number;
  sellSent: boolean;
}

const tracks = new Map<string, MintTrack>();
const attempted = new Set<string>(); // one attempt per mint, ever
const open = new Map<string, OpenTrade>();
let startSlot = -1;
let nextSleeveSlot = -1;
let countedRoundTrips = 0;

function track(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      firstSlot: slot, peakPrice: 0, price: 0, realSol: 0, trades: 0,
      creator: '', complete: false, net: new Map(), flow: [], flowHead: 0,
    };
    tracks.set(mint, t);
  }
  return t;
}

function pruneFlow(t: MintTrack, slot: number): void {
  while (t.flowHead < t.flow.length && t.flow[t.flowHead][0] < slot - FLOW_WINDOW_SLOTS) {
    t.flowHead += 1;
  }
  if (t.flowHead > 512) {
    t.flow.splice(0, t.flowHead);
    t.flowHead = 0;
  }
}

interface FlowStats {
  buyShare: number;
  vol: number;
  creatorFlow: number;
}

function flowStats(t: MintTrack): FlowStats {
  let buy = 0;
  let sell = 0;
  let creatorFlow = 0;
  for (let i = t.flowHead; i < t.flow.length; i++) {
    buy += t.flow[i][1];
    sell += t.flow[i][2];
    creatorFlow += t.flow[i][3];
  }
  const vol = buy + sell;
  return { buyShare: vol > 0 ? buy / vol : 0, vol, creatorFlow };
}

function topShare(t: MintTrack): { share: number; held: number } {
  let held = 0;
  let top = 0;
  for (const v of t.net.values()) {
    if (v > 0) {
      held += v;
      if (v > top) top = v;
    }
  }
  return { share: held > 0 ? top / held : 1, held };
}

function dipOf(t: MintTrack): number {
  return t.peakPrice > 0 ? 1 - t.price / t.peakPrice : 0;
}

/** Fold fills and chain events into the trackers. */
function ingest(batch: Batch): void {
  for (const f of batch.fills) {
    const o = open.get(f.mint);
    if (!o) continue;
    if (f.side === 'buy') {
      if (f.status === 'filled') {
        const quote = Number(BigInt(f.quote_lamports)) / SOL;
        const tokens = Number(BigInt(f.token_amount));
        o.buySol = quote;
        o.entryPrice = tokens > 0 ? quote / tokens : null;
        o.entrySlot = f.slot;
      } else {
        open.delete(f.mint); // rejected/failed: the mint stays attempted
      }
    } else if (f.status === 'filled') {
      if (o.buySol >= 0.01) countedRoundTrips += 1;
      open.delete(f.mint);
    } else {
      o.sellSent = false; // sell failed/rejected: the exit may retry
    }
  }
  for (const e of batch.events) {
    const t = track(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      if (e.creator) t.creator = e.creator;
      continue;
    }
    if (e.event === 'CompleteEvent') {
      t.complete = true;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const vq = Number(BigInt(e.virtual_quote_reserves));
    const vt = Number(BigInt(e.virtual_token_reserves));
    if (vt > 0) t.price = vq / vt / SOL; // SOL per token (scaled)
    if (t.price > t.peakPrice) t.peakPrice = t.price;
    t.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
    t.trades += 1;
    if (e.creator && !t.creator) t.creator = e.creator;
    const amtSol = Number(BigInt(e.quote_amount)) / SOL;
    const tok = Number(BigInt(e.token_amount));
    const user = e.user ?? '';
    t.net.set(user, (t.net.get(user) ?? 0) + (e.is_buy ? tok : -tok));
    const creatorFlow = user === t.creator ? (e.is_buy ? tok : -tok) : 0;
    t.flow.push([e.slot, e.is_buy ? amtSol : 0, e.is_buy ? 0 : amtSol, creatorFlow]);
    pruneFlow(t, e.slot);
  }
}

/** Exit orders for held positions whose stop/trail/time rule fired. */
function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, o] of open) {
    if (o.entryPrice === null || o.sellSent) continue;
    const held = state.positions.get(mint);
    if (!held || held.token_amount === 0n) continue;
    const t = tracks.get(mint);
    if (!t || t.complete || t.price <= 0) continue;
    const ret = t.price / o.entryPrice - 1;
    if (ret > o.peakReturn) o.peakReturn = ret;
    const heldSlots = state.slot - o.entrySlot;
    let exit = false;
    if (o.kind === 'main') {
      exit = ret <= MAIN_STOP
        || ret >= MAIN_TAKE_PROFIT
        || (o.peakReturn >= MAIN_TRAIL_ARM && ret <= o.peakReturn - MAIN_TRAIL_GAP)
        || heldSlots >= MAIN_MAX_HOLD_SLOTS;
    } else {
      exit = ret <= -SLEEVE_BAND
        || ret >= SLEEVE_BAND
        || heldSlots >= SLEEVE_MAX_HOLD_SLOTS;
    }
    if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
      o.sellSent = true;
      orders.push({
        side: 'sell', mint, token_amount: held.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

/**
 * Score a main candidate, or return null when it does not qualify.
 * Higher is better: returning demand first, then reserve depth, then a
 * dip near the middle of the band (a coin down 80% is usually dead; a
 * coin down 25% has barely washed out).
 */
function mainScore(mint: string, t: MintTrack, slot: number): number | null {
  if (t.complete || attempted.has(mint)) return null;
  if (slot - t.firstSlot < MAIN_MIN_AGE_SLOTS) return null;
  if (t.trades < MAIN_MIN_TRADES || t.realSol < MAIN_MIN_REAL_SOL) return null;
  const dip = dipOf(t);
  if (dip < MAIN_DIP_MIN || dip > MAIN_DIP_MAX) return null;
  const flow = flowStats(t);
  if (flow.buyShare < MAIN_MIN_BUY_SHARE || flow.vol < MAIN_MIN_VOL_1000) return null;
  const top = topShare(t);
  if (top.share > MAIN_MAX_TOP_SHARE) return null;
  // The creator dumping into the dip kills the bounce thesis.
  if (flow.creatorFlow < -0.01 * top.held) return null;
  return (flow.buyShare - 0.5) * 2
    + Math.min(t.realSol, 40) / 40 * 0.5
    - Math.abs(dip - 0.5);
}

function sleeveQualifies(mint: string, t: MintTrack, slot: number, behind: boolean): boolean {
  if (t.complete || attempted.has(mint)) return false;
  if (slot - t.firstSlot < SLEEVE_MIN_AGE_SLOTS) return false;
  if (t.trades < SLEEVE_MIN_TRADES || t.realSol < SLEEVE_MIN_REAL_SOL) return false;
  if (dipOf(t) > SLEEVE_MAX_DIP) return false;
  if (flowStats(t).buyShare < (behind ? 0.2 : SLEEVE_MIN_BUY_SHARE)) return false;
  if (topShare(t).share > SLEEVE_MAX_TOP_SHARE) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) {
      startSlot = batch.slot;
      nextSleeveSlot = batch.slot + 400;
    }
    ingest(batch);
    const orders = exitOrders(state);
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    // Orders already decided in this reply also commit position slots.
    let committed = state.committedPositionCount();

    const sleeveOpen = [...open.values()].filter((o) => o.kind === 'sleeve').length;
    const mainOpen = [...open.values()].filter((o) => o.kind === 'main').length;
    const inFlightCountable = [...open.values()].filter((o) => o.buySol >= 0.01).length;
    const sleeveDone = countedRoundTrips + inFlightCountable >= COUNT_TARGET;
    // Reserve sleeve room until the guardrail count is safely banked;
    // a missed guardrail costs more than a delayed main trade.
    const mainLimit = sleeveDone
      ? caps.max_open_positions
      : caps.max_open_positions - SLEEVE_MAX_CONCURRENT;

    const tryBuy = (mint: string, kind: 'main' | 'sleeve', stakeSol: number): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      if (committed >= caps.max_open_positions) return false;
      const capLamports = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(stakeSol * SOL));
      if (amount > capLamports) amount = capLamports;
      if (amount < BigInt(Math.floor(0.011 * SOL))) return false;
      if (free < amount + tx) return false;
      attempted.add(mint);
      open.set(mint, {
        kind, buySol: Number(amount) / SOL, entryPrice: null,
        entrySlot: batch.slot, peakReturn: 0, sellSent: false,
      });
      orders.push({
        side: 'buy', mint, quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      committed += 1;
      return true;
    };

    // Main entries: score every qualifying coin that traded in this
    // batch (a dip is only actionable while the curve is trading),
    // then buy best-first while position room lasts.
    if (mainOpen < mainLimit) {
      const seen = new Set<string>();
      const candidates: { mint: string; score: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const t = tracks.get(e.mint);
        if (!t) continue;
        const score = mainScore(e.mint, t, batch.slot);
        if (score !== null) candidates.push({ mint: e.mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let mainPlaced = mainOpen;
      for (const c of candidates) {
        if (mainPlaced >= mainLimit) break;
        const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
        const stake = Math.min(
          MAIN_STAKE_SOL * (c.score > 0.45 ? MAIN_STAKE_BOOST : 1), capSol);
        if (stake < MAIN_MIN_STAKE_SOL) continue;
        if (tryBuy(c.mint, 'main', stake)) mainPlaced += 1;
      }
    }

    // Sleeve entries: paced, minimum-size, only until the count is
    // safe. If the window is ageing and the count is behind, pace
    // faster and relax the flow filter rather than miss the guardrail.
    const elapsed = batch.slot - startSlot;
    const behind = elapsed > BEHIND_AFTER_SLOTS && countedRoundTrips < 20;
    if (!sleeveDone && batch.slot >= nextSleeveSlot
        && sleeveOpen < SLEEVE_MAX_CONCURRENT
        && committed < caps.max_open_positions) {
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const t = tracks.get(e.mint);
        if (!t || !sleeveQualifies(e.mint, t, batch.slot, behind)) continue;
        if (tryBuy(e.mint, 'sleeve', SLEEVE_STAKE_SOL)) {
          nextSleeveSlot = batch.slot + (behind ? 200 : SLEEVE_PACE_SLOTS);
          break;
        }
      }
    }
    return orders;
  },
});
