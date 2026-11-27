// Pump.fun Sharpe Sprint — clean paper scalper (written fresh for this competition).
//
// Idea: hourly Sharpe rewards many small, consistent, low-variance wins, not one
// moonshot. So this bot only buys *fresh* bonding curves that already show a
// short, controlled rise with buy-dominated flow, risks a fixed small slice
// (0.05 SOL) per coin, and exits fast: +10% take-profit, -4% stop-loss, a
// trailing stop once a trade is nicely green, and a hard time stop so no coin
// can sit and bleed variance for hours. At most 5 open positions, at most 2
// new buys per batch, and a cooldown after every exit so the same mint is
// never chased twice in a row.
//
// Determinism: no clock, no randomness, no environment reads. Candidates are
// sorted by mint before selection, and all state is a pure function of the
// harness batches, so two runs produce byte-identical action logs.
//
// Price of a mint = virtual_quote_reserves / virtual_token_reserves (SOL per
// token), taken from the curve's latest reserves. Entry cost basis comes from
// the harness-reported position (cost_lamports / token_amount), which already
// includes the buy-side fees, so take-profit / stop-loss are measured on what
// we actually paid.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState } from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
const BUY_LAMPORTS = 50_000_000n; // 0.05 SOL per entry (>> 0.01 SOL round-trip minimum)
const MAX_NEW_BUYS_PER_BATCH = 2;
const SLIPPAGE_BPS = 500;

// Entry filters.
const MIN_TRADES = 6; // need a little history before trusting a mint
const LOOKBACK_TRADES = 5; // momentum measured over the last 5 trades
const MOMENTUM_MIN = 0.02; // price up at least 2% over the lookback
const MOMENTUM_MAX = 0.20; // ...but no more than 20%: never chase a vertical top
const FLOW_WINDOW = 8; // last 8 trades on the mint
const FLOW_BUYS_MIN = 6; // at least 6 of the last 8 trades must be buys
const MAX_AGE_SLOTS = 30000; // only coins created within the last ~30k slots
const MIN_REAL_SOL = 5; // real SOL reserve must cover our 0.05 SOL buy at the 1% cap
const COOLDOWN_SLOTS = 3000; // wait after an exit before re-entering the same mint
const RETRY_SLOTS = 500; // wait after a rejected/failed buy attempt

// Exits.
const TAKE_PROFIT = 0.1; // +10% on cost basis
const STOP_LOSS = -0.04; // -4% on cost basis
const TRAIL_ARM = 0.06; // trailing stop arms once +6% in the green
const TRAIL_DROP = 0.04; // ...then exit if it gives back 4 points from its peak
const MAX_HOLD_SLOTS = 20000; // hard time stop (~70 min of slots)

// ------------------------------------------------------------------ per-mint tape
interface Tape {
  createdSlot: number | null;
  firstSeenSlot: number;
  trades: number;
  prices: number[]; // last FLOW_WINDOW trade prices, oldest first
  buys: boolean[]; // last FLOW_WINDOW trade sides, oldest first
  lastTradeSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  peakRet: number;
}

const tapes = new Map<string, Tape>();
const openTrades = new Map<string, OpenTrade>();
const lastExitSlot = new Map<string, number>();
const lastBuyAttemptSlot = new Map<string, number>();

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return null;
  if (c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      firstSeenSlot: slot,
      trades: 0,
      prices: [],
      buys: [],
      lastTradeSlot: slot,
    };
    tapes.set(mint, t);
  }
  return t;
}

// ------------------------------------------------------------------ strategy
await runBot({
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    type Out =
      | { side: "buy"; mint: string; quote_lamports: bigint; max_slippage_bps: number }
      | { side: "sell"; mint: string; token_amount: string; max_slippage_bps: number };
    const orders: Out[] = [];

    // 1. Fold this batch's events into the tapes.
    const activeMints = new Set<string>();
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const t = tapeFor(e.mint, slot);
        if (t.createdSlot === null) t.createdSlot = e.slot;
      } else if (e.event === "TradeEvent") {
        const t = tapeFor(e.mint, slot);
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        if (Number.isFinite(price) && price > 0) {
          t.prices.push(price);
          if (t.prices.length > FLOW_WINDOW) t.prices.shift();
          t.buys.push(e.is_buy);
          if (t.buys.length > FLOW_WINDOW) t.buys.shift();
        }
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        activeMints.add(e.mint);
      }
    }

    // 2. Exits first: free slots before considering new entries.
    // Sync open-trade bookkeeping with the harness-reported positions.
    const liveMints = new Set<string>();
    for (const pos of state.positions) {
      const mint = pos.mint;
      liveMints.add(mint);
      let tr = openTrades.get(mint);
      if (tr === undefined) {
        tr = { entrySlot: slot, peakRet: 0 };
        openTrades.set(mint, tr);
      }
      const price = priceOf(state, mint);
      if (price === null) continue;
      const tokens = Number(pos.token_amount);
      if (tokens <= 0) continue;
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const value = tokens * price;
      const ret = value / cost - 1;
      if (ret > tr.peakRet) tr.peakRet = ret;
      const heldSlots = slot - tr.entrySlot;
      const trailing =
        tr.peakRet >= TRAIL_ARM && ret <= tr.peakRet - TRAIL_DROP;
      const timedOut = heldSlots >= MAX_HOLD_SLOTS;
      if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || trailing || timedOut) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        openTrades.delete(mint);
        lastExitSlot.set(mint, slot);
      }
    }
    // Positions that vanished (sold, completed, flattened) leave the book.
    for (const mint of [...openTrades.keys()]) {
      if (!liveMints.has(mint)) {
        openTrades.delete(mint);
        if (!lastExitSlot.has(mint)) lastExitSlot.set(mint, slot);
      }
    }

    // 3. Entries: only mints that traded in this batch, strongest momentum first.
    const pendingBuyMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") pendingBuyMints.add(p.order.mint);
    }
    const sellingMints = new Set<string>();
    for (const o of orders) if (o.side === "sell") sellingMints.add(o.mint);

    const freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    const buyBudget = Math.min(MAX_NEW_BUYS_PER_BATCH, Math.max(0, freeSlots));
    if (buyBudget > 0 && state.freeCashLamports() > BUY_LAMPORTS) {
      const candidates: Array<{ mint: string; mom: number }> = [];
      for (const mint of activeMints) {
        if (liveMints.has(mint) || pendingBuyMints.has(mint)) continue;
        if (sellingMints.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        if (t.trades < MIN_TRADES) continue;
        if (t.prices.length < LOOKBACK_TRADES + 1) continue;
        const lastExit = lastExitSlot.get(mint);
        if (lastExit !== undefined && slot - lastExit < COOLDOWN_SLOTS) continue;
        const lastAttempt = lastBuyAttemptSlot.get(mint);
        if (lastAttempt !== undefined && slot - lastAttempt < RETRY_SLOTS) continue;
        const born = t.createdSlot ?? t.firstSeenSlot;
        if (slot - born > MAX_AGE_SLOTS) continue;
        const now = t.prices[t.prices.length - 1];
        const then = t.prices[t.prices.length - 1 - LOOKBACK_TRADES];
        const mom = now / then - 1;
        if (!(mom >= MOMENTUM_MIN && mom <= MOMENTUM_MAX)) continue;
        let buys = 0;
        for (const b of t.buys) if (b) buys += 1;
        if (buys < FLOW_BUYS_MIN) continue;
        // Liquidity: our buy must fit the 1%-of-real-reserve cap.
        const maxBuy = state.maxBuyLamports(mint);
        if (maxBuy < BUY_LAMPORTS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < BigInt(MIN_REAL_SOL) * LAMPORTS_PER_SOL) continue;
        candidates.push({ mint, mom });
      }
      // Strongest momentum first; mint string breaks ties deterministically.
      candidates.sort((a, b) => b.mom - a.mom || (a.mint < b.mint ? -1 : 1));
      let buysSent = 0;
      for (const c of candidates) {
        if (buysSent >= buyBudget) break;
        if (state.freeCashLamports() - BigInt(buysSent) * BUY_LAMPORTS <= BUY_LAMPORTS) break;
        orders.push({
          side: "buy",
          mint: c.mint,
          quote_lamports: BUY_LAMPORTS,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        lastBuyAttemptSlot.set(c.mint, slot);
        buysSent += 1;
      }
    }

    return orders;
  },
});
