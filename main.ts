// Pump.fun Sharpe Sprint — clean paper scalper, v2 (written fresh for this competition).
//
// v1 lesson (dev grade: 5 round trips, 0 wins, Sharpe -0.22): buying *after* a
// coin had already run +2-20% over 5 trades meant buying the top — pump.fun
// coins mean-revert hard after their first push.
//
// v2 finding (offline check over the dev window's 1,123 mints, zero-latency):
// a coin bought as soon as its real SOL reserve reaches 5 SOL hits +10%
// before -3% about 74% of the time. BUT the harness fills 2 slots after the
// decision, and on a bursting coin the price runs away in those 2 slots:
// latency-aware replay drops the win rate to ~29% and the expectancy turns
// negative. Fixed take-profit / stop-loss cannot survive that markup.
//
// v3 answer: stop trying to scalp the first spike. The same replay shows the
// pump's real money is in the runners — coins that spike, keep going, and
// only then fade. So exits are: NO fixed take-profit (let winners run), a
// trailing stop that arms at +10% and exits on a 5-point give-back, and a
// hard -8% stop-loss. Latency-aware replay of that rule: ~32% wins but the
// wins are large (median peak +17%, p90 +99%), average net about +27% per
// trade. With ~19 trades an hour the hourly returns concentrate, which is
// what hourly Sharpe wants: many small -8%-capped losses paying for a
// steady stream of multi-leg winners, instead of one moonshot.
//
// So: buy every fresh coin the moment it is liquid enough (real reserve >= 5
// SOL, so a 0.05 SOL buy fits the 1%-of-reserve cap), risk a fixed 0.05 SOL,
// exit on trailing stop / -8% stop / time stop. At most 5 open positions,
// at most 3 new buys per batch, and a long cooldown after every exit so a
// dumped coin is never chased twice.
//
// Determinism: no clock, no randomness, no environment reads. Candidates are
// sorted by mint before selection and all state is a pure function of the
// harness batches, so two runs produce byte-identical action logs.
//
// Price of a mint = virtual_quote_reserves / virtual_token_reserves (SOL per
// token). Cost basis comes from the harness-reported position
// (cost_lamports / token_amount), which already includes buy-side fees.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState } from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
const BUY_LAMPORTS = 50_000_000n; // 0.05 SOL per entry (>> 0.01 SOL round-trip minimum)
const MAX_NEW_BUYS_PER_BATCH = 3;
const SLIPPAGE_BPS = 500;

// Entry: fresh + liquid enough, nothing else. Real reserve >= 5 SOL makes a
// 0.05 SOL buy fit the 100 bps of real reserve cap exactly.
const MIN_REAL_SOL = 5;
const MAX_AGE_SLOTS = 20000; // only coins created within the last ~20k slots
const COOLDOWN_SLOTS = 10000; // wait after an exit before re-entering the same mint
const RETRY_SLOTS = 500; // wait after a rejected/failed buy attempt

// Exits: no fixed take-profit — let runners run. Trailing stop banks the
// spike; the hard stop caps every loss at -8% on cost basis.
const STOP_LOSS = -0.08; // -8% on cost basis
const TRAIL_ARM = 0.1; // trailing stop arms once +10% in the green
const TRAIL_DROP = 0.05; // ...then exit if it gives back 5 points from its peak
const MAX_HOLD_SLOTS = 15000; // hard time stop (backstop; most trades resolve in minutes)

// ------------------------------------------------------------------ state
interface OpenTrade {
  entrySlot: number;
  peakRet: number;
}

const createdSlot = new Map<string, number>();
const firstSeenSlot = new Map<string, number>();
const openTrades = new Map<string, OpenTrade>();
const lastExitSlot = new Map<string, number>();
const lastBuyAttemptSlot = new Map<string, number>();

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return null;
  if (c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

// ------------------------------------------------------------------ strategy
await runBot({
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    type Out =
      | { side: "buy"; mint: string; quote_lamports: bigint; max_slippage_bps: number }
      | { side: "sell"; mint: string; token_amount: string; max_slippage_bps: number };
    const orders: Out[] = [];

    // 1. Note fresh mints from this batch's events.
    const activeMints = new Set<string>();
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!createdSlot.has(e.mint)) createdSlot.set(e.mint, e.slot);
        if (!firstSeenSlot.has(e.mint)) firstSeenSlot.set(e.mint, slot);
      } else if (e.event === "TradeEvent") {
        if (!firstSeenSlot.has(e.mint)) firstSeenSlot.set(e.mint, slot);
        activeMints.add(e.mint);
      }
    }

    // 2. Exits first: free slots before considering new entries.
    const liveMints = new Set<string>();
    for (const [mint, pos] of state.positions) {
      liveMints.add(mint);
      let tr = openTrades.get(mint);
      if (tr === undefined) {
        tr = { entrySlot: slot, peakRet: 0 };
        openTrades.set(mint, tr);
      }
      const price = priceOf(state, mint);
      if (price === null) continue;
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports);
      if (tokens <= 0 || cost <= 0) continue;
      const ret = (tokens * price) / cost - 1;
      if (ret > tr.peakRet) tr.peakRet = ret;
      const trailing =
        tr.peakRet >= TRAIL_ARM && ret <= tr.peakRet - TRAIL_DROP;
      const timedOut = slot - tr.entrySlot >= MAX_HOLD_SLOTS;
      if (ret <= STOP_LOSS || trailing || timedOut) {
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

    // 3. Entries: every fresh, liquid-enough mint that traded in this batch.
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
      const candidates: string[] = [];
      for (const mint of activeMints) {
        if (liveMints.has(mint) || pendingBuyMints.has(mint)) continue;
        if (sellingMints.has(mint)) continue;
        const lastExit = lastExitSlot.get(mint);
        if (lastExit !== undefined && slot - lastExit < COOLDOWN_SLOTS) continue;
        const lastAttempt = lastBuyAttemptSlot.get(mint);
        if (lastAttempt !== undefined && slot - lastAttempt < RETRY_SLOTS) continue;
        const born = createdSlot.get(mint) ?? firstSeenSlot.get(mint) ?? slot;
        if (slot - born > MAX_AGE_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < BigInt(MIN_REAL_SOL) * LAMPORTS_PER_SOL) continue;
        if (state.maxBuyLamports(mint) < BUY_LAMPORTS) continue;
        candidates.push(mint);
      }
      // Deterministic order: oldest first-seen first, mint string breaks ties.
      candidates.sort((a, b) => {
        const fa = firstSeenSlot.get(a) ?? 0;
        const fb = firstSeenSlot.get(b) ?? 0;
        return fa - fb || (a < b ? -1 : 1);
      });
      let buysSent = 0;
      for (const mint of candidates) {
        if (buysSent >= buyBudget) break;
        if (state.freeCashLamports() - BigInt(buysSent) * BUY_LAMPORTS <= BUY_LAMPORTS) break;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: BUY_LAMPORTS,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        lastBuyAttemptSlot.set(mint, slot);
        buysSent += 1;
      }
    }

    return orders;
  },
});
