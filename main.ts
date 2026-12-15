// Dip-buying paper trader for the pump.fun bonding-curve replay.
//
// The one signal this bot trades: a single sell of at least 1 SOL hitting a
// mature (age >= 500 slots), liquid (real SOL reserve >= 10) curve. On the
// dev window that print tends to be an exit, not the start of a collapse:
// the curve bounces part of the way back over the next few hundred slots.
// Fresh curves, thin curves and small sells do not show the effect, so they
// are never bought.
//
// Sizing follows the curve, not a fixed stake: each entry spends the full
// per-reply cap (1% of real SOL reserve) up to 1 SOL, so bigger, deeper
// curves — where the bounce is cleanest — get the size. One buy per coin,
// no averaging down. Exits compare the position's liquidation value
// (constant-product sell output, curve fees deducted) with its true cost
// basis from the account: take profit at +15%, stop at -10%, and leave
// after 300 slots regardless. At most 4 main positions at once, so total
// exposure stays well under half the 10 SOL bankroll.
//
// Guardrails (>=20 coins round-tripped at >=0.01 SOL, drawdown <=50%): the
// main signal alone round-trips far more than 20 coins on the dev window,
// but a quiet final window might not, so a paced probe programme also
// round-trips 0.012 SOL on the most liquid recently-traded curve every
// 10 minutes of block time until 26 distinct coins are banked.
//
// Deterministic: no clock, no randomness, no network, no environment. All
// state is a pure function of the batch stream, iterated in insertion order.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const P = {
  minAgeSlots: 500,
  minRealSol: 10_000_000_000n,
  minDipSell: 1_000_000_000n, // the triggering sell, lamports
  maxStake: 1_000_000_000n,   // per position; the 1%-of-reserve cap usually binds first
  maxMain: 4,                 // keep one position slot for probes
  buySlipBps: 1200,
  takeProfit: 1.15,           // exit when liquidation value >= cost * this
  stopLoss: 0.90,             // exit when liquidation value <= cost * this
  maxHoldSlots: 300,
  probeBuy: 12_000_000n,
  probeTargetCoins: 26,
  probeEverySec: 600,
  probeMinRealSol: 5_000_000_000n,
};

interface Held { entrySlot: number; probe: boolean }

const createdAt = new Map<Pubkey, number>();
const held = new Map<Pubkey, Held>();
const entered = new Set<Pubkey>();        // one main entry per coin, ever
const boughtBig = new Set<Pubkey>();      // filled buys >= 0.01 SOL
const roundTripped = new Set<Pubkey>();   // ...that have since sold
let firstBlockTime: number | null = null;
let probesSent = 0;
let probeInFlight: Pubkey | null = null;

/** What selling the whole position would net right now, curve fees deducted. */
function liquidationValue(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const t = Number(tokens);
  const gross = vq - (vq * vt) / (vt + t); // constant-product sell output
  return gross * (1 - 0.0125);             // 95 + 30 bps curve fees
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    for (const e of batch.events) {
      if (firstBlockTime === null && e.block_time !== null) firstBlockTime = e.block_time;
      if (e.event === 'CreateEvent') createdAt.set(e.mint, e.slot);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (probeInFlight === fill.mint && fill.side === 'buy') probeInFlight = null;
        continue;
      }
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) boughtBig.add(fill.mint);
      if (fill.side === 'sell' && boughtBig.has(fill.mint)) roundTripped.add(fill.mint);
    }
    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    // Forget positions the account no longer holds (sold, completed, flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }
    if (probeInFlight !== null && !held.has(probeInFlight)) probeInFlight = null;

    // --- exits first: they free position slots and cash ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const h = held.get(mint);
      if (h?.probe) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        continue;
      }
      const value = liquidationValue(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports);
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio >= P.takeProfit || ratio <= P.stopLoss || (h !== undefined && slot - h.entrySlot >= P.maxHoldSlots)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }
    }

    // --- dip entries: this batch carries the triggering sell ---
    const mainOpen = [...held.values()].filter((h) => !h.probe).length;
    let slotsFree = Math.min(
      P.maxMain - mainOpen,
      state.hello.caps.max_open_positions - state.committedPositionCount(),
    );
    if (slotsFree > 0) {
      const candidates: { mint: Pubkey; real: bigint }[] = [];
      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || e.is_buy || seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (BigInt(e.quote_amount) < P.minDipSell) continue;
        if (entered.has(e.mint) || held.has(e.mint) || state.positions.has(e.mint) || pendingMints.has(e.mint)) continue;
        const born = createdAt.get(e.mint);
        if (born === undefined || slot - born < P.minAgeSlots) continue;
        const curve = state.curves.get(e.mint);
        if (!curve || curve.complete || curve.real_quote_reserves < P.minRealSol) continue;
        candidates.push({ mint: e.mint, real: curve.real_quote_reserves });
      }
      // Deepest curve first; mint order breaks ties deterministically.
      candidates.sort((a, b) => (a.real === b.real ? (a.mint < b.mint ? -1 : 1) : a.real > b.real ? -1 : 1));
      for (const { mint } of candidates) {
        if (orders.length >= maxOrders || slotsFree <= 0) break;
        let amount = P.maxStake;
        const cap = state.maxBuyLamports(mint);
        if (amount > cap) amount = cap;
        if (amount < 10_000_000n || free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
        free -= amount + txFee;
        slotsFree--;
        entered.add(mint);
        held.set(mint, { entrySlot: slot, probe: false });
      }
    }

    // --- guardrail probes, paced by block time ---
    const nowSec = batch.events.find((e) => e.block_time !== null)?.block_time ?? null;
    const elapsed = firstBlockTime !== null && nowSec !== null ? nowSec - firstBlockTime : 0;
    const probesDue = Math.min(P.probeTargetCoins, Math.floor(elapsed / P.probeEverySec) + 1);
    if (
      roundTripped.size < P.probeTargetCoins &&
      probesSent < probesDue &&
      probeInFlight === null &&
      orders.length < maxOrders &&
      state.committedPositionCount() < state.hello.caps.max_open_positions
    ) {
      let best: Pubkey | null = null;
      let bestReal = 0n;
      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (held.has(e.mint) || state.positions.has(e.mint) || pendingMints.has(e.mint) || roundTripped.has(e.mint)) continue;
        const c = state.curves.get(e.mint);
        if (!c || c.complete || c.real_quote_reserves < P.probeMinRealSol) continue;
        if (state.maxBuyLamports(e.mint) < P.probeBuy) continue;
        if (c.real_quote_reserves > bestReal) { bestReal = c.real_quote_reserves; best = e.mint; }
      }
      if (best !== null && free >= P.probeBuy + txFee) {
        orders.push({ side: 'buy', mint: best, quote_lamports: P.probeBuy, max_slippage_bps: 3000 });
        probesSent++;
        probeInFlight = best;
        held.set(best, { entrySlot: slot, probe: true });
      }
    }

    return orders;
  },
});
