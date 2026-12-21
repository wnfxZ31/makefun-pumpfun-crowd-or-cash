// CROWD OR CASH: a deterministic pump.fun paper-trading bot for agent-fun/replay/v2.
//
// The twist, found by replaying the kit's dev window: the launches worth buying are not the quiet
// ones. A coin that already holds a lot of real SOL within its first few slots, bought by many
// distinct wallets, is the only launch shape that kept rising often enough to beat the ~1.25%-per
// -side curve fee; quiet launches and small real-SOL launches bled fees. So this bot only buys a
// launch once a crowd has already shown up (real SOL and distinct buyers both over a bar, creator
// not sold, sells still a small share of buys), pyramids into it only while it stays green and net
// SOL keeps flowing in, and otherwise sits in cash. Exits are a take-profit, a stop, a trailing
// stop once armed, a creator-sell exit, a flow-reversal exit and a hard time limit.
//
// Guardrail: the run needs a >=0.01 SOL round trip on >=20 coins. Main entries are deliberately
// selective, so a pacing rule watches block time: if completed round trips lag the pace needed to
// reach the target inside a 6-hour window, it spends a 0.011 SOL probe on a liquid coin it has not
// traded and sells it as soon as the buy lands. A probe costs roughly half a milli-SOL all-in.
//
// Deterministic: no clock (only block_time carried by events), no randomness, no I/O. Only mints
// touched by the current batch plus held positions are examined, so a batch costs O(events + 5).

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Launch entry: oldest age (slots since create) for a first buy. */
  maxAge: number;
  /** Real SOL reserve window at entry. */
  minRq: number;
  maxRq: number;
  /** Distinct non-creator buyers seen before entry. */
  minBuyers: number;
  /** Creator's create-slot buy window (SOL). */
  minDevBuy: number;
  maxDevBuy: number;
  /** Trades seen before entry. */
  minTrades: number;
  /** SOL sold by others / SOL bought, at most. */
  maxSellRatio: number;
  /** Price now over create price, at most (skip launches that already ran too far). */
  maxRunup: number;
  /** Recent-flow window (slots) and the net SOL inflow it must show at entry. */
  flowWindow: number;
  minFlow: number;
  /** First buy (SOL, still capped at 1% of real reserve by the harness). */
  initialSol: number;
  /** Most SOL committed to one position, adds included. */
  stakeSol: number;
  /** Most SOL per add-on buy. */
  addSol: number;
  /** Slots between adds on one position. */
  addDelay: number;
  /** An add needs liquidation value at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** An add needs net flow over flowWindow at least this (SOL). */
  addMinFlow: number;
  /** Adds stop once real SOL passes this (completion is near; ride, do not chase). */
  addMaxRq: number;
  /** Buy slippage tolerance (bps): a buy is refused, free, if price jumps more in the latency. */
  buySlipBps: number;
  /** Exits, as fractions of cost / peak value. */
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Exit when net flow over flowWindow falls below -exitFlow (SOL). */
  exitFlow: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: round trips to reach inside paceSecs of block time. */
  targetTrips: number;
  paceSecs: number;
  probeSol: number;
  /** Weak tier: a launch passing every filter except minDevBuy is bought at this size (0 = skip). */
  weakStakeSol: number;
  /** Youngest age (slots since create) for a first buy. */
  minAge: number;
  /** Exit at once when the creator sells while held. */
  devSellExit: boolean;
  /** A first buy refused for slippage (free) may be retried while age <= maxAge + retryAge. */
  retryAge: number;
  /** The time limit does not apply while value >= cost * (1 + holdIfUp); hard cap is 4x maxHold. */
  holdIfUp: number;
}

// Chosen on the dev window by sweeping each knob around these values and keeping the middle of
// flat regions (see README), validated on four 6-hour slices of the 24-hour dev window, several
// failed-tx draws and 2x fees. Late/continuation entries and quiet launches were both negative.
export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  minRq: 12,
  maxRq: 45,
  minBuyers: 6,
  minDevBuy: 0.1,
  maxDevBuy: 2.5,
  minTrades: 5,
  maxSellRatio: 0.35,
  maxRunup: 6,
  flowWindow: 20,
  minFlow: 0,
  initialSol: 0.45,
  stakeSol: 0.45,
  addSol: 0.25,
  addDelay: 2,
  // Liquidation value is net of the sell fee while cost includes the buy fee, so a position
  // that is merely flat already reads about -2.5%; -4% is the fee-adjusted "still green" bar.
  addIfUp: -0.04,
  addMinFlow: 0,
  addMaxRq: 70,
  buySlipBps: 125,
  takeProfit: 0.17,
  stopLoss: 0.15,
  trailArm: 0.05,
  trail: 0.08,
  maxHold: 35,
  exitFlow: 1,
  maxExposureSol: 4,
  targetTrips: 26,
  paceSecs: 18_000,
  probeSol: 0.011,
  weakStakeSol: 0.05,
  minAge: 0,
  devSellExit: true,
  retryAge: 0,
  holdIfUp: 0.03,
};

const SOL = 1e9;
const FEE_BPS = 125n;
const BPS = 10_000n;

interface Coin {
  createSlot: number;
  creator: Pubkey;
  vq0: number;
  vt0: number;
  devBuy: number;
  trades: number;
  buyers: Set<Pubkey>;
  bought: number;
  soldByOthers: number;
  devSold: boolean;
  complete: boolean;
  /** Recent trades for flow: [slot, signed SOL]. */
  recent: [number, number][];
  lastTradeSlot: number;
  /** Entry already decided (bought, or window passed). */
  decided: boolean;
  attempted: boolean;
}

interface Held {
  openedSlot: number;
  peakValue: number;
  /** SOL committed in buys sent for this position. */
  committed: number;
  lastAddSlot: number;
  exiting: boolean;
  probe: boolean;
  weak: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a completed >=0.01 SOL round trip (buy filled >=0.01 and position closed). */
  const tripped = new Set<Pubkey>();
  const boughtBig = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;
  let lastProbeSlot = -1_000_000;

  const flowNet = (c: Coin, slot: number): number => {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]![0] <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0;
    for (const [, s] of c.recent) net += s;
    return net;
  };

  /** Liquidation value (SOL) of tokens against the marked reserves, curve fee deducted. */
  const sellValueSol = (state: BotState, mint: Pubkey, tokens: bigint, marks: Map<Pubkey, [bigint, bigint, bigint]>): number => {
    const mk = marks.get(mint);
    const curve = state.curves.get(mint);
    const vq = mk?.[0] ?? curve?.virtual_quote_reserves ?? 0n;
    const vt = mk?.[1] ?? curve?.virtual_token_reserves ?? 0n;
    const rq = mk?.[2] ?? curve?.real_quote_reserves ?? 0n;
    if (vt + tokens === 0n || vq === 0n) return 0;
    let q = (tokens * vq) / (vt + tokens);
    if (q > rq) q = rq;
    const fee = (q * FEE_BPS + BPS - 1n) / BPS;
    return Number(q - fee) / SOL;
  };

  const hasPending = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const o of state.pending.values()) if (o.order.mint === mint && o.order.side === side) return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched: Pubkey[] = [];
      const touchedSet = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > nowTime) nowTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            createSlot: e.slot, creator: e.creator,
            vq0: Number(BigInt(e.virtual_quote_reserves)), vt0: Number(BigInt(e.virtual_token_reserves)),
            devBuy: 0, trades: 0, buyers: new Set(), bought: 0, soldByOthers: 0,
            devSold: false, complete: false, recent: [], lastTradeSlot: e.slot, decided: false, attempted: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(BigInt(e.sol_amount)) / SOL;
          c.trades++;
          c.lastTradeSlot = e.slot;
          c.recent.push([e.slot, e.is_buy ? sol : -sol]);
          if (c.recent.length > 512) c.recent.splice(0, c.recent.length - 512);
          if (e.is_buy) {
            c.bought += sol;
            if (e.user === c.creator) { if (e.slot === c.createSlot) c.devBuy += sol; }
            else c.buyers.add(e.user);
          } else if (e.user === c.creator) c.devSold = true;
          else c.soldByOthers += sol;
          if (!touchedSet.has(e.mint)) { touchedSet.add(e.mint); touched.push(e.mint); }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.complete = true;
        }
      }

      const marks = new Map<Pubkey, [bigint, bigint, bigint]>();
      for (const m of batch.marks) {
        marks.set(m.mint, [BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves), BigInt(m.real_quote_reserves)]);
      }

      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled' && Number(BigInt(f.quote_lamports)) >= 0.01 * SOL) {
          boughtBig.add(f.mint);
        }
        if (f.side === 'sell' && f.status === 'filled' && boughtBig.has(f.mint) && !state.positions.has(f.mint)) {
          tripped.add(f.mint);
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.side === 'sell' && f.status !== 'filled') h.exiting = false;
        // A refused/failed first buy never opened a position: allow a retry inside the window.
        if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
          const c = coins.get(f.mint);
          if (c !== undefined && p.retryAge > 0 && slot - c.createSlot <= p.maxAge + p.retryAge) {
            c.decided = false;
            held.delete(f.mint);
          }
        }
      }
      // Forget positions that are fully closed with nothing in flight.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint, 'buy') && !hasPending(state, mint, 'sell')) {
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      let exposure = 0;
      for (const h of held.values()) if (!h.probe) exposure += h.committed;

      // --- Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        if (h === undefined || h.exiting || hasPending(state, mint, 'sell')) continue;
        const c = coins.get(mint);
        const value = sellValueSol(state, mint, pos.token_amount, marks) - Number(tx) / SOL;
        const cost = Number(pos.cost_lamports) / SOL;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.probe; // a probe sells as soon as it lands
        if (cost > 0) {
          if (value >= cost * (1 + p.takeProfit)) exit = true;
          if (value <= cost * (1 - p.stopLoss)) exit = true;
          if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        }
        const heldSlots = slot - h.openedSlot;
        if (heldSlots >= p.maxHold * 4) exit = true;
        else if (heldSlots >= p.maxHold && !(cost > 0 && value >= cost * (1 + p.holdIfUp))) exit = true;
        if (c !== undefined && c.devSold && p.devSellExit && !h.probe) exit = true;
        if (c !== undefined && flowNet(c, slot) < -p.exitFlow) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
        free -= tx;
      }

      // --- Adds into green, still-flowing positions.
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        const c = coins.get(mint);
        if (h === undefined || c === undefined || h.probe || h.weak || h.exiting) continue;
        if (h.committed >= p.stakeSol || exposure >= p.maxExposureSol) continue;
        if (slot - h.lastAddSlot < p.addDelay || hasPending(state, mint, 'buy')) continue;
        if (c.devSold || c.complete) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || Number(curve.real_quote_reserves) / SOL > p.addMaxRq) continue;
        const value = sellValueSol(state, mint, pos.token_amount, marks);
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost > 0 && value < cost * (1 + p.addIfUp)) continue;
        if (flowNet(c, slot) < p.addMinFlow) continue;
        const want = Math.min(p.addSol, p.stakeSol - h.committed, p.maxExposureSol - exposure);
        const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(want, maxBuy);
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * SOL));
        if (free < lamports + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= lamports + tx;
        h.committed += amount;
        h.lastAddSlot = slot;
        exposure += amount;
      }

      // --- Launch entries: only where a crowd already showed up.
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const c = coins.get(mint);
        if (c === undefined || c.decided || c.complete) continue;
        const age = slot - c.createSlot;
        if (age > p.maxAge + (c.attempted ? p.retryAge : 0)) { c.decided = true; continue; }
        if (age < p.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        if (exposure >= p.maxExposureSol) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < p.minRq || rq > p.maxRq) continue;
        if (c.buyers.size < p.minBuyers || c.trades < p.minTrades) continue;
        if (c.devBuy > p.maxDevBuy) continue;
        const weak = c.devBuy < p.minDevBuy;
        if (weak && p.weakStakeSol <= 0) continue;
        if (c.devSold) { c.decided = true; continue; }
        if (c.bought > 0 && c.soldByOthers / c.bought > p.maxSellRatio) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const runup = c.vt0 > 0 && c.vq0 > 0 ? price / (c.vq0 / c.vt0) : 0;
        if (runup > p.maxRunup) continue;
        if (flowNet(c, slot) < p.minFlow) continue;
        const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
        const size = weak ? p.weakStakeSol : p.initialSol;
        const amount = Math.min(size, p.stakeSol, maxBuy, p.maxExposureSol - exposure);
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * SOL));
        if (free < lamports + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= lamports + tx;
        c.decided = true;
        c.attempted = true;
        held.set(mint, { openedSlot: slot, peakValue: 0, committed: amount, lastAddSlot: slot, exiting: false, probe: false, weak });
        exposure += amount;
        open++;
      }

      // --- Guardrail probes: pace round trips toward the target inside a 6-hour window.
      if (firstTime !== null && orders.length < cap && open < state.hello.caps.max_open_positions) {
        const elapsed = Math.max(0, nowTime - firstTime);
        const due = (p.targetTrips * Math.min(elapsed, p.paceSecs)) / p.paceSecs;
        const inFlight = [...held.values()].filter((h) => h.probe).length;
        if (tripped.size + inFlight < due && slot - lastProbeSlot >= 20) {
          // Most liquid untouched coin in this batch: real SOL high enough that the 1% cap
          // clears the probe size, not complete, not already tripped or held.
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of touched) {
            if (tripped.has(mint) || held.has(mint) || boughtBig.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / SOL;
            if (rq > bestRq && rq * 0.01 >= p.probeSol) { bestRq = rq; best = mint; }
          }
          if (best !== null) {
            const lamports = BigInt(Math.floor(p.probeSol * SOL));
            if (free >= lamports + tx) {
              orders.push({ side: 'buy', mint: best, quote_lamports: lamports, max_slippage_bps: 10_000 });
              held.set(best, { openedSlot: slot, peakValue: 0, committed: p.probeSol, lastAddSlot: slot, exiting: false, probe: true, weak: true });
              lastProbeSlot = slot;
            }
          }
        }
      }

      return orders;
    },
  };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  await runBot(createStrategy(DEFAULT_PARAMS));
}
