// Clean Pump.fun 6H paper-trading bot (fresh v7).
//
// Idea: pump.fun winners are power-law. Most newborn curves die; a few absorb
// one-sided buy flow and run to curve completion. So this bot spends tiny
// probes on newborn curves that ignite instantly (real reserve already
// several SOL within a few slots, flow almost all buys), then ladders adds
// into the ones that keep absorbing flow while the position is near or above
// cost, sized as a fixed share of the curve's real reserve (the per-batch
// order cap is 1% of real reserve, so adds stay just under it). Exits:
// harvest near completion, a wide trailing stop once the position has run,
// a hard stop, a flow-reversal exit, and a time exit. A pacer buys small
// probes if the distinct-coin guardrail pace falls behind.
//
// Deterministic: decisions depend only on batch contents and slot numbers.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunable parameters (swept with grade-local; see HANDOFF) ----
const P = {
  probeSol: 0.015, // initial probe size
  probeAgeSlots: 3, // newborn window for a probe
  probeRealMin: 5, // real SOL reserve window at probe time
  probeRealMax: 15,
  probeFlowMin: 12, // net buy flow (SOL) over the flow window
  probeBuyShare: 0.85, // buys / gross flow over the flow window
  flowWindow: 180, // slots of flow history
  addEverySlots: 2, // minimum spacing between adds on one mint
  addRatioMin: 1.0, // only add while value/cost inside [min, max]
  addRatioMax: 8,
  addFlowMin: 2, // net flow needed to add
  addRealMin: 10, // real reserve needed to add
  addFracOfReal: 0.0095, // add size as share of real reserve
  posCapFloorSol: 9, // per-position cost cap: max(floor, frac * equity)
  posCapEquityFrac: 0.6,
  harvestReal: 75, // sell everything once real reserve reaches this
  stopRatio: 0.8, // hard stop on value/cost
  trailArmRatio: 1.2, // trailing stop arms once value/cost reaches this
  trailFrac: 0.4, // exit when value falls this far below peak value
  timeExitSlots: 2500, // max holding time from first fill slot
  reversalFlow: -3, // net flow below this (and ratio < 1) exits
  buySlippageBps: 100,
  sellSlippageBps: 1000,
  waveRealMin: 30, // second-wave momentum probe: real reserve window (0 = off)
  waveRealMax: 65,
  waveAgeSlots: 60,
  waveFlowMin: 25,
  addBoost: 0, // add size multiplier growth per unit of value/cost above 1
  pacerSol: 0.012, // guardrail pacer probe size
  pacerTargetDistinct: 26, // distinct round-trip coins wanted per window
  pacerWindowSlots: 36000,
};

const SOL = 1e9;

interface MintInfo {
  createdSlot: number | null;
  flow: Array<[number, number, number]>; // [slot, netSol, grossSol]
  probed: boolean;
  firstFillSlot: number | null;
  peakRatio: number;
  trailArmed: boolean;
  lastAddSlot: number;
  exitRetryAt: number;
  exitPending: boolean;
}

const infos = new Map<string, MintInfo>();
const newborns: string[] = [];
let distinctDone = new Set<string>();
let startSlot: number | null = null;

function info(mint: string): MintInfo {
  let m = infos.get(mint);
  if (!m) {
    m = {
      createdSlot: null,
      flow: [],
      probed: false,
      firstFillSlot: null,
      peakRatio: 0,
      trailArmed: false,
      lastAddSlot: -1e9,
      exitRetryAt: 0,
      exitPending: false,
    };
    infos.set(mint, m);
  }
  return m;
}

function flowSums(m: MintInfo, slot: number): [number, number] {
  let net = 0;
  let gross = 0;
  const from = slot - P.flowWindow;
  for (const [s, n, g] of m.flow) {
    if (s >= from) {
      net += n;
      gross += g;
    }
  }
  return [net, gross];
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot === null) startSlot = slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // Fold events into flow history / newborn list.
    for (const e of batch.events) {
      const m = info(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        newborns.push(e.mint);
      } else if (e.event === 'TradeEvent') {
        const amt = Number(BigInt(e.sol_amount)) / SOL;
        m.flow.push([e.slot, e.is_buy ? amt : -amt, amt]);
        if (m.flow.length > 4000) m.flow = m.flow.filter(([s]) => s >= slot - P.flowWindow);
      }
    }
    // Fills: track first fill, distinct round trips, rejected exits.
    for (const f of batch.fills) {
      const m = info(f.mint);
      if (f.status === 'filled' && f.side === 'buy' && m.firstFillSlot === null) {
        m.firstFillSlot = f.slot;
      }
      if (f.status === 'filled' && f.side === 'sell') {
        distinctDone.add(f.mint);
        m.exitPending = false;
      }
      if (f.side === 'sell' && f.status !== 'filled') {
        m.exitPending = false;
        m.exitRetryAt = slot + 10;
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    const realSol = (mint: string): number => {
      const c = state.curves.get(mint);
      return c ? Number(c.real_quote_reserves) / SOL : 0;
    };
    const valueSol = (mint: string): number => {
      const pos = state.positions.get(mint);
      const c = state.curves.get(mint);
      if (!pos || !c || c.virtual_token_reserves === 0n) return 0;
      const price = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
      return (Number(pos.token_amount) * price) / SOL;
    };
    const costSol = (mint: string): number => {
      const pos = state.positions.get(mint);
      return pos ? Number(pos.cost_lamports) / SOL : 0;
    };

    let equitySol = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equitySol += valueSol(mint);
    const posCap = Math.max(P.posCapFloorSol, P.posCapEquityFrac * equitySol);

    const pushBuy = (mint: string, sol: number): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amt = Math.min(sol, capSol);
      if (amt < 0.005 || freeSol < amt + txSol) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amt * SOL)),
        max_slippage_bps: P.buySlippageBps,
      });
      freeSol -= amt + txSol;
      return true;
    };
    const pushSellAll = (mint: string): boolean => {
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount === 0n) return false;
      if (orders.length >= caps.max_orders_per_batch) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      info(mint).exitPending = true;
      return true;
    };

    // ---- exits and adds for held positions ----
    for (const mint of [...state.positions.keys()]) {
      const m = info(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const val = valueSol(mint);
      const cost = costSol(mint);
      const ratio = cost > 0 ? val / cost : 0;
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      if (m.peakRatio >= P.trailArmRatio) m.trailArmed = true;
      const [netFlow] = flowSums(m, slot);
      const heldSlots = m.firstFillSlot === null ? 0 : slot - m.firstFillSlot;

      const wantExit =
        realSol(mint) >= P.harvestReal ||
        ratio <= P.stopRatio ||
        (m.trailArmed && ratio <= m.peakRatio * (1 - P.trailFrac)) ||
        (netFlow < P.reversalFlow && ratio < 1) ||
        heldSlots >= P.timeExitSlots;
      if (wantExit) {
        if (!pendingSell.has(mint) && !m.exitPending && slot >= m.exitRetryAt) pushSellAll(mint);
        continue;
      }

      // Ladder add into a winner that is still absorbing flow.
      if (
        slot - m.lastAddSlot >= P.addEverySlots &&
        !pendingBuy.has(mint) &&
        ratio >= P.addRatioMin &&
        ratio <= P.addRatioMax &&
        netFlow >= P.addFlowMin &&
        realSol(mint) >= P.addRealMin &&
        cost < posCap
      ) {
        const boost = 1 + P.addBoost * Math.max(0, ratio - 1);
        const size = Math.min(P.addFracOfReal * realSol(mint) * boost, posCap - cost);
        if (size >= 0.01 && pushBuy(mint, size)) m.lastAddSlot = slot;
      }
    }

    // ---- probes on igniting newborns ----
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    for (let i = newborns.length - 1; i >= 0 && slotsFree > 0; i--) {
      const mint = newborns[i];
      const m = info(mint);
      if (m.createdSlot === null || slot - m.createdSlot > P.probeAgeSlots) {
        if (m.createdSlot !== null && slot - m.createdSlot > P.probeAgeSlots + 50) {
          newborns.splice(i, 1);
        }
        continue;
      }
      if (m.probed || state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const real = realSol(mint);
      if (real < P.probeRealMin || real > P.probeRealMax) continue;
      const [net, gross] = flowSums(m, slot);
      if (net < P.probeFlowMin) continue;
      const buyShare = gross > 0 ? (gross + net) / (2 * gross) : 0;
      if (buyShare < P.probeBuyShare) continue;
      if (pushBuy(mint, P.probeSol)) {
        m.probed = true;
        slotsFree -= 1;
      }
    }

    // ---- second-wave momentum probes on slightly older igniting curves ----
    if (P.waveRealMin > 0) {
      for (let i = newborns.length - 1; i >= 0 && slotsFree > 0; i--) {
        const mint = newborns[i];
        const m = info(mint);
        if (m.createdSlot === null || slot - m.createdSlot > P.waveAgeSlots) continue;
        if (m.probed || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const real = realSol(mint);
        if (real < P.waveRealMin || real > P.waveRealMax) continue;
        const [net, gross] = flowSums(m, slot);
        if (net < P.waveFlowMin) continue;
        const buyShare = gross > 0 ? (gross + net) / (2 * gross) : 0;
        if (buyShare < P.probeBuyShare) continue;
        if (pushBuy(mint, P.probeSol)) {
          m.probed = true;
          slotsFree -= 1;
        }
      }
    }

    // ---- guardrail pacer: keep distinct-coin pace ahead of the minimum ----
    const elapsed = slot - (startSlot ?? slot);
    const expected = Math.min(
      P.pacerTargetDistinct,
      (P.pacerTargetDistinct * elapsed) / P.pacerWindowSlots,
    );
    const have = distinctDone.size + state.committedPositionCount();
    if (have < expected && slotsFree > 0) {
      for (let i = newborns.length - 1; i >= 0; i--) {
        const mint = newborns[i];
        const m = info(mint);
        if (m.probed || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const real = realSol(mint);
        if (real < 1 || real > 40) continue;
        const [net] = flowSums(m, slot);
        if (net < 0.5) continue;
        if (pushBuy(mint, P.pacerSol)) {
          m.probed = true;
          slotsFree -= 1;
        }
        break;
      }
    }

    return orders;
  },
});
