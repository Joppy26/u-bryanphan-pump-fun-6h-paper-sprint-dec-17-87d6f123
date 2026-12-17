// SPDX-License-Identifier: MIT
// Pump.fun 6H Paper Sprint (Dec 17) entry: "second wave, small ticket, paced guardrail".
//
// Protocol: agent-fun/replay/v2. One JSON line in (hello, then batch, then done), exactly one
// JSON reply line out per batch, echoing seq. Self-contained: no imports, no network, no files,
// no clock, no randomness, no keys. Deterministic for a given input stream.
//
// Why this shape (from the kit's dev window, analysed offline before writing this):
//  - Most bonding-curve coins decay; naive momentum and dip-buying both lost after the ~1.25%
//    per-side curve fees plus tx fees, and losses grew with stake and trade count.
//  - The prize needs net PnL > 0 after fees AND the guardrail (>= 20 distinct coins with a
//    >= 0.01 SOL round trip, max drawdown <= 50%). So the bot trades small, selectively, and
//    treats trade count as a pacing target rather than maximising activity.
//  - Order cap is 1% of a coin's real SOL reserve, so a >= 0.01 SOL ticket needs real reserves
//    above ~1 SOL: by construction every entry is already a coin with some demand. The edge
//    sought is continuation of a broad second wave (many distinct buyers, low sell share,
//    positive recent net buying), exited mechanically before the usual decay.
//
// Two lanes share the position cap:
//  A) Core: stricter filters, stake up to 0.06 SOL, wider exits to keep the right tail.
//  B) Pacer: only when completed+open round trips fall behind the pace needed for the
//     guardrail, weaker filters at near-minimum stake (0.013-0.02 SOL) so filling the
//     guardrail costs as little expected PnL as possible.
// One entry per mint ever (distinct-coin guardrail), never add to a position, sell the whole
// position on exit. Curve completion / end-of-data flattening is the harness's job.
// Revision pass after a synthetic protocol test fixed: in-flight buy stakes not reserved in
// free cash, held-lane state deleted before the buy fill arrived, and a missing price
// (price = 0) false-triggering the stop-loss as a -100% return.

type Json = Record<string, unknown>;

const SOL = 1_000_000_000n;
const MIN_TICKET = 13_000_000n; // 0.013 SOL: clears the 0.01 round-trip floor with margin
const CORE_MAX_STAKE = 50_000_000n; // 0.05 SOL
const PACER_MAX_STAKE = 20_000_000n; // 0.02 SOL
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500; // exit certainty beats a few bps when a coin is falling
const RECENT_WINDOW_SLOTS = 750;
const TARGET_ROUND_TRIPS = 28; // guardrail is 20; aim above it for rejects/failures
const EXPECTED_WINDOW_SLOTS = 100_000; // ~6h at the dev window's slot rate; pacing only

interface Coin {
  createdSlot: number;
  buyers: Set<string>;
  buyVol: bigint;
  sellVol: bigint;
  recent: { slot: number; net: bigint }[];
  recentNet: bigint;
  price: number; // virtual_quote / virtual_token, lamports per token unit (float is fine)
  realReserve: bigint;
  lastTradeSlot: number;
  complete: boolean;
  entered: boolean;
}

interface Held {
  entrySlot: number;
  peakReturn: number;
  lane: 'core' | 'pacer';
  sellPending: boolean;
  lastSellSlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuys = new Map<string, bigint>(); // mint -> stake sent, fill not yet reported
let caps = { maxOpen: 5, maxOrders: 16, orderBps: 100 };
let txFee = 105_000n;
let cash = 10n * SOL;
let firstSlot = -1;
let orderSeq = 0;
let roundTripsDone = 0; // distinct mints with a filled >=0.01 buy and a later filled sell
const boughtBig = new Set<string>();
const soldAfterBuy = new Set<string>();

function asBig(v: unknown): bigint {
  if (typeof v === 'string' && /^[0-9]+$/.test(v)) return BigInt(v);
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return 0n;
}
function asNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
function asStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createdSlot: slot, buyers: new Set(), buyVol: 0n, sellVol: 0n,
      recent: [], recentNet: 0n, price: 0, realReserve: 0n,
      lastTradeSlot: slot, complete: false, entered: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function onHello(msg: Json): void {
  const c = (msg.caps ?? {}) as Json;
  caps = {
    maxOpen: asNum(c.max_open_positions) || 5,
    maxOrders: asNum(c.max_orders_per_batch) || 16,
    orderBps: asNum(c.max_order_bps_of_real_reserve) || 100,
  };
  const f = (msg.fees ?? {}) as Json;
  txFee = asBig(f.base_fee_lamports) + asBig(f.priority_fee_lamports);
  const cap = (msg.capital ?? {}) as Json;
  if (asBig(cap.lamports) > 0n) cash = asBig(cap.lamports);
}

interface Order { side: string; client_id: string; mint: string; max_slippage_bps: number; quote_lamports?: string; token_amount?: string }

function onBatch(msg: Json): Order[] {
  const slot = asNum(msg.slot);
  if (firstSlot < 0) firstSlot = slot;
  const orders: Order[] = [];

  // --- fills: update pending/round-trip bookkeeping
  const fills = Array.isArray(msg.fills) ? (msg.fills as Json[]) : [];
  for (const fill of fills) {
    const mint = asStr(fill.mint);
    if (fill.side === 'buy') pendingBuys.delete(mint);
    if (fill.status !== 'filled') {
      const h = held.get(mint);
      if (h && fill.side === 'sell') h.sellPending = false; // may retry, with backoff below
      continue;
    }
    if (fill.side === 'buy' && asBig(fill.quote_lamports) >= 10_000_000n) boughtBig.add(mint);
    if (fill.side === 'sell' && boughtBig.has(mint) && !soldAfterBuy.has(mint)) {
      soldAfterBuy.add(mint);
      roundTripsDone += 1;
    }
  }

  // --- account: cash + positions are authoritative
  const account = (msg.account ?? {}) as Json;
  cash = asBig(account.cash_lamports);
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  if (Array.isArray(account.positions)) {
    for (const p of account.positions as Json[]) {
      const tokens = asBig(p.token_amount);
      if (tokens > 0n) positions.set(asStr(p.mint), { tokens, cost: asBig(p.cost_lamports) });
    }
  }
  // Keep held[] for a mint whose buy is still in flight: deleting it would lose the lane and
  // entry slot, and the position would be re-adopted next batch as a fresh core position.
  for (const mint of [...held.keys()]) if (!positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
  for (const mint of positions.keys()) {
    if (!held.has(mint)) held.set(mint, { entrySlot: slot, peakReturn: 0, lane: 'core', sellPending: false, lastSellSlot: -1_000_000 });
  }

  // --- marks then events: latest reserves/price per coin, buyer/flow stats
  const applyReserves = (mint: string, vq: unknown, vt: unknown, rq: unknown) => {
    const c = coin(mint, slot);
    const vToken = asBig(vt);
    if (vToken > 0n) c.price = Number(asBig(vq)) / Number(vToken);
    c.realReserve = asBig(rq);
  };
  if (Array.isArray(msg.marks)) {
    for (const m of msg.marks as Json[]) applyReserves(asStr(m.mint), m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  const events = Array.isArray(msg.events) ? (msg.events as Json[]) : [];
  for (const e of events) {
    const mint = asStr(e.mint);
    if (!mint) continue;
    const c = coin(mint, slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = slot;
      applyReserves(mint, e.virtual_quote_reserves, e.virtual_token_reserves, 0n);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    } else if (e.event === 'TradeEvent') {
      applyReserves(mint, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      const amt = asBig(e.quote_amount);
      const net = e.is_buy === true ? amt : -amt;
      if (e.is_buy === true) { c.buyers.add(asStr(e.user)); c.buyVol += amt; } else { c.sellVol += amt; }
      c.recent.push({ slot, net });
      c.recentNet += net;
      c.lastTradeSlot = slot;
      if (!touchedSet.has(mint)) { touchedSet.add(mint); touched.push(mint); }
    }
  }
  // prune rolling window for touched coins
  for (const mint of touched) {
    const c = coins.get(mint)!;
    while (c.recent.length && c.recent[0].slot < slot - RECENT_WINDOW_SLOTS) {
      c.recentNet -= c.recent[0].net;
      c.recent.shift();
    }
  }

  // --- exits first: frees position slots and cash for entries in later batches
  for (const [mint, pos] of positions) {
    if (orders.length >= caps.maxOrders) break;
    const h = held.get(mint)!;
    const c = coins.get(mint);
    if (!c || c.complete || h.sellPending || pos.tokens === 0n || c.price <= 0) continue; // no price yet: ret would read as -100% and false-trigger the stop
    if (slot - h.lastSellSlot < 25) continue; // backoff after a failed/rejected sell
    // Mark-to-cost return; cost includes buy fees, price is pre-sell-fee, so exits trigger
    // slightly late in our favour on take-profit and slightly early on stop-loss. Acceptable.
    const value = c.price * Number(pos.tokens);
    const ret = pos.cost > 0n ? value / Number(pos.cost) - 1 : 0;
    if (ret > h.peakReturn) h.peakReturn = ret;
    const age = slot - h.entrySlot;
    const core = h.lane === 'core';
    const tp = core ? 0.45 : 0.3;
    const sl = core ? -0.22 : -0.18;
    const maxHold = core ? 4500 : 2500;
    const trail = h.peakReturn >= 0.25 && ret <= h.peakReturn - 0.15;
    const stale = slot - c.lastTradeSlot >= 1500 && ret < 0;
    if (ret >= tp || ret <= sl || age >= maxHold || trail || stale) {
      orders.push({ side: 'sell', client_id: `o${++orderSeq}`, mint, token_amount: pos.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      h.sellPending = true;
      h.lastSellSlot = slot;
    }
  }

  // --- entries
  const committed = new Set<string>([...positions.keys(), ...pendingBuys]).size;
  let slotsFree = caps.maxOpen - committed;
  // Pacing: expected round trips by now vs done+open. Behind pace -> pacer lane opens.
  const elapsed = Math.max(0, slot - firstSlot);
  const expected = (TARGET_ROUND_TRIPS * elapsed) / EXPECTED_WINDOW_SLOTS;
  const inFlight = roundTripsDone + committed;
  const behindPace = inFlight < expected - 1 || (elapsed > EXPECTED_WINDOW_SLOTS * 0.6 && inFlight < TARGET_ROUND_TRIPS);
  // Cash does not yet reflect in-flight buys, so reserve their stakes plus tx fees here;
  // reserving only the fees would let later batches over-commit the same cash.
  let freeCash = cash;
  for (const stake of pendingBuys.values()) freeCash -= stake + txFee;

  // Once the guardrail is secured with buffer, stop entering: extra trades are fee drag
  // with negative expectancy in the dev window, so capital preservation wins.
  const entryBudgetLeft = inFlight < TARGET_ROUND_TRIPS + 6;
  for (const mint of touched) {
    if (!entryBudgetLeft || orders.length >= caps.maxOrders || slotsFree <= 0) break;
    const c = coins.get(mint)!;
    if (c.entered || c.complete || positions.has(mint) || pendingBuys.has(mint)) continue;
    const age = slot - c.createdSlot;
    const totalVol = c.buyVol + c.sellVol;
    if (totalVol === 0n) continue;
    const sellShare = Number(c.sellVol) / Number(totalVol);
    const cap = (c.realReserve * BigInt(caps.orderBps)) / 10_000n;

    const coreOk =
      c.realReserve >= 2n * SOL && c.realReserve <= 25n * SOL &&
      age >= 150 && age <= 6000 &&
      c.buyers.size >= 14 && sellShare <= 0.3 &&
      c.recentNet >= (SOL * 3n) / 4n;
    const pacerOk = behindPace &&
      c.realReserve >= 1_300_000_000n && c.realReserve <= 25n * SOL &&
      age <= 9000 && c.buyers.size >= 4 && sellShare <= 0.5 && c.recentNet > 0n;
    if (!coreOk && !pacerOk) continue;

    const maxStake = coreOk ? CORE_MAX_STAKE : PACER_MAX_STAKE;
    const stake = cap < maxStake ? cap : maxStake;
    if (stake < MIN_TICKET) continue; // also guarantees the guardrail ticket size
    if (freeCash < stake + txFee) continue;

    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, mint, quote_lamports: stake.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
    c.entered = true;
    pendingBuys.set(mint, stake);
    held.set(mint, { entrySlot: slot, peakReturn: 0, lane: coreOk ? 'core' : 'pacer', sellPending: false, lastSellSlot: -1_000_000 });
    freeCash -= stake + txFee;
    slotsFree -= 1;
  }
  return orders;
}

// --- stdin line loop (replies only on stdout)
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (!line) continue;
    let msg: Json;
    try { msg = JSON.parse(line) as Json; } catch { continue; }
    if (msg.type === 'hello') onHello(msg);
    else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: asNum(msg.seq), orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
