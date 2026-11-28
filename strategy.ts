// FirstLight — a launch sniper for the agent-fun/replay/v2 harness.
//
// Why this shape (from the dev window's own tape, not from any other entry):
// batch-end prices carry no momentum edge — every TP/SL pair tried on
// batch-end closes loses, because the spikes that make momentum pay are
// intra-slot and invisible by the time a reply can fill. What does survive
// to batch-end is the launch itself: a coin's first few slots show whether
// its creator bought a sane amount, whether a crowd or a cluster piled in,
// and whether the creator has already started selling. So this bot buys
// launches, not pumps: it watches each coin from its CreateEvent, enters
// only in the first few slots when the opening tape looks organic, sizes
// one small stake per coin, and gets out fast — take profit, stop loss, a
// max hold, and an immediate exit the moment the creator sells.
//
//   Entry (age <= 3 slots since creation, real reserve 1.0-30 SOL):
//     - the creator's own early buys total at most 0.5 SOL;
//     - 1..3 distinct non-creator buyers so far (a launch bundled by many
//       wallets in its first slots is a dump in waiting);
//     - the creator has not sold anything;
//     - no single non-creator sell larger than 50% of the reserve.
//   Exit: +15% take-profit, -12% stop loss, max hold 3 slots, a trailing
//     stop armed at +10% with a -20% pullback exit, a dead-coin exit when
//     the real reserve collapses under 0.3 SOL while under water (a dead
//     coin's price reverts to its creation price, so a -12% stop can never
//     fire on it), and an immediate exit the moment the creator sells.
//   One shot per coin, no re-entry, no pyramid by default.
//
// Everything is deterministic: every decision is a pure function of the
// events the harness delivered. No clock, no randomness, no network, no
// state outside this file. One buy per mint per batch; sells are always for
// the full position (shrunk only when the AMM quote-out would top the real
// reserve and the whole sell would be rejected).

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since creation) at which a first buy may be decided. */
  maxAgeSlots: number;
  /** Real SOL reserve window at decision time (SOL). */
  minRealSol: number;
  maxRealSol: number;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Distinct non-creator buyers seen before entry: at least / at most. */
  minBuyers: number;
  maxBuyers: number;
  /** Creator's own buys in the opening slots, at most (SOL). */
  maxDevBuySol: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve
   *  before it, at most. */
  maxBigSellBps: number;
  /** Take-profit vs average cost (bps). */
  takeProfitBps: number;
  /** Stop loss vs average cost (bps, negative). */
  stopLossBps: number;
  /** Trailing stop arms once PnL reaches this (bps). */
  trailArmBps: number;
  /** Sell when price falls this far below the peak (bps). */
  trailDropBps: number;
  /** Never hold past this many slots (unless the trailing stop is armed). */
  maxHoldSlots: number;
  /** A coin whose real reserve has collapsed below this (SOL) is dead:
   *  exit at once when under water instead of waiting out the hold. */
  deadRealSol: number;
  /** Backstop stale exit: held longer than this many slots... */
  staleSlots: number;
  /** ...with PnL below this (bps), sell. */
  stalePnlBps: number;
  /** Slippage allowed on buys (bps). Wide: a pump that runs in the 2-slot
   *  latency must still fill, or the bot only ever buys the slow coins. */
  buySlippageBps: number;
  /** Slippage allowed on sells (bps). Wide open: a sell rejected for
   *  slippage on a dumping coin is a position ridden to zero. */
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 3,
  minRealSol: 1.0,
  maxRealSol: 30,
  stakeSol: 0.2,
  minBuySol: 0.005,
  minBuyers: 1,
  maxBuyers: 3,
  maxDevBuySol: 0.5,
  maxBigSellBps: 5000,
  takeProfitBps: 1500,
  stopLossBps: -1200,
  trailArmBps: 1000,
  trailDropBps: 2000,
  maxHoldSlots: 3,
  deadRealSol: 0.3,
  staleSlots: 40000,
  stalePnlBps: 500,
  buySlippageBps: 10000,
  sellSlippageBps: 10000,
};

interface MintStats {
  /** Slot of its CreateEvent; -1 when first seen through a trade. */
  createdSlot: number;
  /** The coin's creator wallet (CreateEvent.creator / TradeEvent.creator). */
  creator: string;
  /** Creator's own buys so far, in SOL. */
  devBuySol: number;
  /** The creator has sold at least once. */
  creatorSold: boolean;
  /** Distinct non-creator buyers seen so far. */
  buyers: Set<string>;
  /** Largest single non-creator sell, as bps of the real reserve before it. */
  bigSellBps: number;
  /** Latest real SOL reserve, in SOL. */
  realSol: number;
  trades: number;
  complete: boolean;
}

interface Held {
  peakPrice: number;
  entrySlot: number;
}

export function createStrategy(params: Params): Bot {
  const mintStats = new Map<string, MintStats>();
  const held = new Map<string, Held>();
  const entered = new Set<string>();
  const lastExitPrice = new Map<string, number>();
  /** Mints with a sell order in flight: never send a second sell for one. */
  const sellPending = new Map<string, number>();
  /** Mints whose last sell was rejected/failed: do not retry until this slot. */
  const sellCooldownUntil = new Map<string, number>();

  function priceOf(state: BotState, mint: string): number | null {
    const c = state.curves.get(mint);
    if (c === undefined) return null;
    if (c.virtual_token_reserves <= 0n) return null;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  function statsFor(mint: string, creator: string, slot: number): MintStats {
    let s = mintStats.get(mint);
    if (s === undefined) {
      s = {
        createdSlot: -1,
        creator,
        devBuySol: 0,
        creatorSold: false,
        buyers: new Set<string>(),
        bigSellBps: 0,
        realSol: 0,
        trades: 0,
        complete: false,
      };
      mintStats.set(mint, s);
    }
    return s;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const p = params;
      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let slots = caps.max_open_positions - state.committedPositionCount();

      // 0. Resolve sells decided on earlier batches: a fill for one of our
      //    sells (client ids never start with '_'; the harness's own closes
      //    do) clears the in-flight mark. If the position is gone the exit
      //    completed; if it is still held the sell was rejected/failed and
      //    the exit must be retried (after a short cooldown).
      for (const f of batch.fills) {
        if (f.side !== 'sell' || f.client_id.startsWith('_')) continue;
        const exitPrice = sellPending.get(f.mint);
        if (exitPrice === undefined) continue;
        sellPending.delete(f.mint);
        if (f.status === 'rejected' || f.status === 'failed') {
          sellCooldownUntil.set(f.mint, state.slot + 500);
        }
        if (!state.positions.has(f.mint)) {
          lastExitPrice.set(f.mint, exitPrice);
          held.delete(f.mint);
        }
      }

      // 1. Fold this batch's events into per-mint launch tape.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const s = statsFor(e.mint, e.creator, e.slot);
          if (s.createdSlot === -1) s.createdSlot = e.slot;
          s.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const s = statsFor(e.mint, e.creator, e.slot);
          if (s.createdSlot === -1) s.createdSlot = e.slot;
          const sol = Number(e.sol_amount) / 1e9;
          if (e.user === s.creator) {
            if (e.is_buy) s.devBuySol += sol;
            else s.creatorSold = true;
          } else {
            if (e.is_buy) s.buyers.add(e.user);
            else {
              const before = s.realSol > 0 ? s.realSol : Number(e.real_sol_reserves) / 1e9;
              if (before > 0) {
                const bps = Math.floor((sol / before) * 10_000);
                if (bps > s.bigSellBps) s.bigSellBps = bps;
              }
            }
          }
          s.trades += 1;
          s.realSol = Number(e.real_sol_reserves) / 1e9;
        } else {
          const s = mintStats.get(e.mint);
          if (s !== undefined) s.complete = true;
        }
      }

      // 2. Exits first: they free a slot and cash for new entries.
      for (const [mint, pos] of state.positions) {
        if (sellPending.has(mint)) continue;
        const coolUntil = sellCooldownUntil.get(mint);
        if (coolUntil !== undefined && state.slot < coolUntil) continue;
        const price = priceOf(state, mint);
        if (price === null) continue;
        const h = held.get(mint);
        const costPerToken = Number(pos.cost_lamports) / Number(pos.token_amount);
        const pnlBps = Math.floor(((price - costPerToken) / costPerToken) * 10_000);
        let peak = price;
        if (h !== undefined) {
          peak = Math.max(h.peakPrice, price);
          h.peakPrice = peak;
        }
        const peakBps = Math.floor(((peak - costPerToken) / costPerToken) * 10_000);
        const heldSlots = h !== undefined ? state.slot - h.entrySlot : 0;
        const curve = state.curves.get(mint);
        const realSol = curve !== undefined ? Number(curve.real_quote_reserves) / 1e9 : Infinity;
        const s = mintStats.get(mint);
        const armed = peakBps >= p.trailArmBps;
        let sell = false;
        if (pnlBps <= p.stopLossBps) sell = true;
        else if (pnlBps >= p.takeProfitBps) sell = true;
        else if (armed && price <= peak * (1 - p.trailDropBps / 10_000)) sell = true;
        else if (heldSlots > p.maxHoldSlots && !armed) sell = true;
        else if (heldSlots > p.staleSlots && pnlBps < p.stalePnlBps) sell = true;
        else if (realSol < p.deadRealSol && pnlBps < 0) sell = true;
        else if (s !== undefined && s.creatorSold) sell = true;
        if (sell) {
          if (orders.length >= caps.max_orders_per_batch) break;
          // A sell whose AMM quote-out tops the real SOL reserve is
          // rejected whole, so shrink it to half the reserve instead —
          // the reserve can keep shrinking in the 2-slot latency, and a
          // half-size sell still fills. A position whose whole quote-out
          // would not even cover the transaction fee is dust: leave it for
          // the harness to write off at flatten instead of spamming sells.
          let amount = BigInt(pos.token_amount);
          if (curve !== undefined && curve.virtual_token_reserves > 0n && curve.real_quote_reserves > 0n) {
            const vq = curve.virtual_quote_reserves;
            const vt = curve.virtual_token_reserves;
            const rq = curve.real_quote_reserves;
            const qOut = (amount * vq) / (vt + amount);
            const fees = (qOut * 125n) / 10_000n;
            if (qOut <= fees + state.txFeeLamports()) continue;
            if (qOut > rq) {
              const target = rq / 2n;
              if (target < vq) {
                const partial = (target * vt) / (vq - target);
                if (partial > 0n && partial < amount) amount = partial;
              }
            }
          }
          if (amount <= 0n) continue;
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlippageBps });
          sellPending.set(mint, price);
        }
      }

      // 3. Fresh entries, in event order, one buy per mint, only while the
      //    launch is still young.
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        const mint = e.mint;
        if (entered.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        if ([...state.pending.values()].some((po) => po.order.mint === mint && po.order.side === 'buy')) continue;
        if (slots <= 0) break;
        if (orders.length >= caps.max_orders_per_batch) break;
        const s = mintStats.get(mint);
        if (s === undefined || s.complete) continue;
        const age = s.createdSlot === -1 ? 0 : state.slot - s.createdSlot;
        if (age > p.maxAgeSlots) continue;
        if (s.realSol < p.minRealSol || s.realSol > p.maxRealSol) continue;
        if (s.creatorSold) continue;
        if (s.devBuySol > p.maxDevBuySol) continue;
        if (s.buyers.size < p.minBuyers || s.buyers.size > p.maxBuyers) continue;
        if (s.bigSellBps > p.maxBigSellBps) continue;
        const cap = state.maxBuyLamports(mint);
        // First buys size at the full cap: the harness measures the cap
        // against reserves net of our own earlier fills, and a first buy
        // has no earlier fills on its mint, so the cap is exact. (An add
        // after a winning exit would need a margin; this bot never adds.)
        let amount = cap;
        const stake = BigInt(Math.floor(p.stakeSol * 1e9));
        if (amount > stake) amount = stake;
        if (amount < BigInt(Math.floor(p.minBuySol * 1e9))) continue;
        if (free < amount + tx) continue;
        const price = priceOf(state, mint);
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        entered.add(mint);
        free -= amount + tx;
        slots -= 1;
        held.set(mint, { peakPrice: price ?? 0, entrySlot: state.slot });
      }

      return orders;
    },
  };
}
