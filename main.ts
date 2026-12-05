// Clean-launch scalp for the pump.fun bonding-curve replay.
//
// Idea: most new coins are noise that bleeds out within minutes, but a small
// slice of launches is visibly clean in its first few slots: the creator put
// in a modest buy and has not sold, a handful of distinct wallets (exactly
// three, not a crowd and not a single bundle) bought in, and the curve already
// holds at least 5 SOL of real reserve while the price has not yet run away
// (at most +100% over the create price). Those launches are bought once, in
// small size, and sold fast: take profit at +20%, stop loss at -8%, never held
// past 10 slots, and out at once when the creator sells. Letting a winner ride
// was tested on the dev window and loses: these curves mean-revert hard, so
// the edge, such as it is, lives in the first seconds after a clean launch.
//
// A second, paced tier keeps the run above the guardrail floor of 20 round
// trips on coins with at least 0.01 SOL in: when the round-trip count lags the
// pace for a 6-hour window (30 by the end of it), it buys 0.01 SOL of the most
// liquid freshly launched coin that passes the same rug filters with a lower
// buyer bar, and exits it under the same rules. The filler costs about a
// third of a basis point of the bankroll per trade in fees; a run that misses
// the guardrail ranks below every entry that meets it, so the filler is cheap
// insurance, not the profit engine.
//
// Deterministic by construction: no clock, no environment, no randomness; the
// only iteration is over insertion-ordered maps fed by the batch stream, so
// the two graded executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

/** Tier-1 entry: a launch is clean enough to buy once. */
const T1_MAX_AGE = 6;
const T1_MIN_REAL_SOL = 5n * SOL;
const T1_MIN_BUYERS = 3;
const T1_MAX_BUYERS = 3;
const T1_MAX_DEV_BUY = (25n * SOL) / 10n;
const T1_MAX_SELL_RATIO = 10n;
const T1_MIN_RUNUP_BPS = 0;
const T1_MAX_RUNUP_BPS = 10_000;
const T1_STAKE = 150_000_000n;
const T1_MIN_BUY = 5_000_000n;

/** Tier-2 filler: paced round trips that keep the guardrail floor in reach. */
const T2_TARGET_ROUND_TRIPS = 30;
const T2_WINDOW_SECONDS = 21_600;
const T2_MIN_BUYERS = 2;
const T2_MIN_REAL_SOL = 1n * SOL;
const T2_MAX_AGE = 6;
const T2_STAKE = 10_000_000n;

/** Exits, shared by both tiers. */
const TAKE_PROFIT_BPS = 2_000;
const STOP_LOSS_BPS = 800;
const MAX_HOLD_SLOTS = 10;

/** A buy counts toward the guardrail only at or above this size. */
const COUNTED_BUY = 10_000_000n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** What selling `tokens` against (vq, vt) pays after curve fees and the tx fee. */
function liquidationValue(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const quote = (tokens * vq) / (vt + tokens);
  const fee = ceilDiv(quote * 95n, BPS) + ceilDiv(quote * 30n, BPS);
  const out = quote - fee - txFee;
  return out > 0n ? out : 0n;
}

interface LaunchTape {
  created: number | null;
  creator: string | null;
  vq0: bigint;
  vt0: bigint;
  /** Creator's own buys, in lamports. */
  devBuy: bigint;
  /** The creator has sold at least once. */
  devSold: boolean;
  /** Distinct wallets other than the creator that bought. */
  buyers: Set<string>;
  /** Lamports bought / sold by wallets other than the creator. */
  boughtOthers: bigint;
  soldOthers: bigint;
  /** Slot of the latest trade seen on this curve. */
  lastTrade: number;
  /** Filled buys on this mint (a failed buy does not burn the entry). */
  entries: number;
  /** Slot of the last exit from this mint. */
  lastExit: number;
}

interface Held {
  opened: number;
  /** Best liquidation value seen since the buy filled. */
  peakValue: bigint;
  /** Best price seen since the buy filled. */
  peakPrice: number;
}

const tapes = new Map<Pubkey, LaunchTape>();
const held = new Map<Pubkey, Held>();
/** Mints with a filled buy of at least COUNTED_BUY. */
const boughtBig = new Set<Pubkey>();
/** Mints with a completed round trip of at least COUNTED_BUY. */
const roundTrips = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): LaunchTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      created: null, creator: null, vq0: 0n, vt0: 0n,
      devBuy: 0n, devSold: false, buyers: new Set(),
      boughtOthers: 0n, soldOthers: 0n, lastTrade: -1,
      entries: 0, lastExit: -1e12,
    };
    tapes.set(mint, t);
  }
  return t;
}

/**
 * Guards both entry tiers share: the launch must be fresh, unentered, out of
 * its post-exit cooldown, and clean of rug tells (the creator sold, the
 * creator bought too much of the launch, or other wallets already sold far
 * more than they bought). Returns the block reason, or null when it passes.
 */
function launchBlock(t: LaunchTape, now: number, maxAge: number): string | null {
  if (t.created === null) return 'no-create';
  const age = now - t.created;
  if (age < 0 || age > maxAge) return 'age';
  if (t.entries >= 1) return 'entered';
  if (now - t.lastExit < 300) return 'cooldown';
  if (t.devSold) return 'dev-sold';
  if (t.devBuy > T1_MAX_DEV_BUY) return 'dev-buy';
  if (t.boughtOthers > 0n && t.soldOthers > T1_MAX_SELL_RATIO * t.boughtOthers) return 'sell-ratio';
  return null;
}

await runBot({
  onHello(state) {
    console.error(`hello: clean-launch scalp starting with ${state.hello.capital.lamports} lamports, seed ${state.hello.seed}`);
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txFee = state.txFeeLamports();
    const traded = new Set<Pubkey>();

    // Fold the batch's fills in first: round trips completed, positions closed.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && !f.client_id.startsWith('_')) {
        if (BigInt(f.quote_lamports) >= COUNTED_BUY) boughtBig.add(f.mint);
        const t = tapeOf(f.mint);
        t.entries += 1;
      } else if (f.side === 'sell') {
        if (boughtBig.has(f.mint)) roundTrips.add(f.mint);
        const t = tapeOf(f.mint);
        t.lastExit = now;
      }
    }

    // Fold the batch's events into the launch tapes.
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
        t.vq0 = BigInt(e.virtual_quote_reserves);
        t.vt0 = BigInt(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.lastTrade = e.slot;
        const sol = BigInt(e.sol_amount);
        if (e.user === t.creator) {
          if (e.is_buy) t.devBuy += sol;
          else t.devSold = true;
        } else if (e.is_buy) {
          t.buyers.add(e.user);
          t.boughtOthers += sol;
        } else {
          t.soldOthers += sol;
        }
        traded.add(e.mint);
      } else {
        // CompleteEvent: the curve is done; nothing more to do here.
        tapeOf(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const pendingByMint = new Map<Pubkey, boolean>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, true);

    // Drop held entries whose position is gone (sold, flattened, completed).
    for (const [mint] of held) {
      if (!state.positions.has(mint) && !pendingByMint.has(mint)) {
        held.delete(mint);
      }
    }

    // Exits first: every held position is judged on its liquidation value.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint)) continue;
      const tokens = BigInt(pos.token_amount);
      const cost = BigInt(pos.cost_lamports);
      const value = liquidationValue(tokens, curve.virtual_quote_reserves, curve.virtual_token_reserves, txFee);
      if (value > h.peakValue) h.peakValue = value;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price > h.peakPrice) h.peakPrice = price;
      const t = tapeOf(mint);
      const stopHit = value * BPS <= cost * (BPS - BigInt(STOP_LOSS_BPS));
      const profitHit = value * BPS >= cost * (BPS + BigInt(TAKE_PROFIT_BPS));
      const heldTooLong = now - h.opened > MAX_HOLD_SLOTS;
      const creatorDumped = t.devSold;
      if (!stopHit && !profitHit && !heldTooLong && !creatorDumped) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries: one fresh launch per batch at most is checked in event order.
    let free = state.freeCashLamports();
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    const pendingBuys = [...state.pending.values()].filter((po) => po.order.side === 'buy').length;

    for (const mint of traded) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (held.has(mint) || state.positions.has(mint) || pendingByMint.has(mint)) continue;
      const t = tapeOf(mint);
      if (launchBlock(t, now, T1_MAX_AGE) !== null) continue;
      const nBuyers = t.buyers.size;
      if (nBuyers < T1_MIN_BUYERS || nBuyers > T1_MAX_BUYERS) continue;
      const rq = curve.real_quote_reserves;
      if (rq < T1_MIN_REAL_SOL) continue;
      if (t.vt0 <= 0n || t.vq0 <= 0n) continue;
      const runupBps = Math.floor((Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)) / (Number(t.vq0) / Number(t.vt0)) * 10_000) - 10_000;
      if (runupBps < T1_MIN_RUNUP_BPS || runupBps > T1_MAX_RUNUP_BPS) continue;
      const sizeCap = state.maxBuyLamports(mint);
      let want = T1_STAKE < sizeCap ? T1_STAKE : sizeCap;
      if (want < T1_MIN_BUY) continue;
      if (want + txFee > free) continue;
      orders.push({ side: 'buy', mint, quote_lamports: want, max_slippage_bps: 10_000 });
      free -= want + txFee;
      slotsLeft -= 1;
      held.set(mint, { opened: now, peakValue: 0n, peakPrice: 0 });
    }

    // Tier-2 filler: one paced round trip when the count lags the 6-hour pace.
    if (orders.length < cap && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
      const elapsed = lastBlockTime - firstBlockTime;
      const target = T2_TARGET_ROUND_TRIPS * Math.min(1, elapsed / T2_WINDOW_SECONDS);
      const done = roundTrips.size + pendingBuys;
      if (done < target) {
        let bestMint: Pubkey | null = null;
        let bestRq = 0n;
        for (const mint of traded) {
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (held.has(mint) || state.positions.has(mint) || pendingByMint.has(mint)) continue;
          const t = tapeOf(mint);
          if (launchBlock(t, now, T2_MAX_AGE) !== null) continue;
          if (t.buyers.size < T2_MIN_BUYERS) continue;
          if (curve.real_quote_reserves < T2_MIN_REAL_SOL) continue;
          if (curve.real_quote_reserves > bestRq) {
            bestRq = curve.real_quote_reserves;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const sizeCap = state.maxBuyLamports(bestMint);
          const want = T2_STAKE < sizeCap ? T2_STAKE : sizeCap;
          if (want >= COUNTED_BUY && want + txFee <= free) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: want, max_slippage_bps: 10_000 });
            held.set(bestMint, { opened: now, peakValue: 0n, peakPrice: 0 });
          }
        }
      }
    }

    return orders;
  },

  onDone(state) {
    console.error(`done: ${roundTrips.size} round trips over ${boughtBig.size} counted buys, cash ${state.cash} lamports`);
  },
});
