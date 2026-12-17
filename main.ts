// Solana hourly bars: a causal, cold-start trend/breadth allocator.
//
// The scored window is 72 forward hourly bars with no warm-up, long only,
// 25% max weight per symbol, 10 bps fee + 5 bps modelled slippage per fill,
// and a prize only for beating equal-weight buy-and-hold. So the bot must
// (a) deploy before it has much history, (b) hold cash when the tape is
// falling, (c) concentrate in the strongest names when breadth is healthy,
// and (d) trade rarely enough that fees do not eat the edge.
//
// Design (few, round parameters; nothing fitted bar-by-bar):
//   - Starter basket: for the first few bars, 35% spread over the liquid
//     majors (SOL, WETH, JITOSOL, RAY) so an immediate rally is not missed
//     while indicators are still warming up.
//   - Regime: breadth = share of symbols above their slow EMA with positive
//     18h momentum. Target exposure scales from 10% (breadth <= 15%) to 95%
//     (breadth >= 85%).
//   - Selection: rank by a volatility-normalised blend of 18h momentum and
//     fast/slow EMA trend; hold the top 4 with a positive score, sized
//     inversely to 24h realised volatility, capped at 25% each.
//   - Washout rider: a symbol down more than 1.6 sigma over 3h whose trend
//     is not broken gets a small 10% mean-reversion slot when breadth is
//     not collapsing.
//   - Drawdown brake: exposure scales down once equity is 6% below its
//     peak, to a 25% floor factor, protecting the 25% max-drawdown guardrail.
//   - Cadence: rebalance every 6 bars (hourly churn at 15 bps a side is a
//     tax, not alpha), weights quantised to 5% steps, 4% no-trade band.
//
// Everything is deterministic: no clock, no randomness, no network.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FAST = 8;            // fast EMA span (hours)
const SLOW = 24;           // slow EMA span (hours)
const MOM = 18;            // momentum lookback (hours)
const TOP_K = 4;           // max trend holdings
const MAX_EXPO = 0.95;     // exposure at full breadth
const MIN_EXPO = 0.10;     // exposure at zero breadth
const STARTER = 0.35;      // starter-basket exposure
const WARM_BARS = 3;       // bars traded on the starter basket
const CADENCE = 6;         // rebalance every N bars
const BAND = 0.04;         // no-trade band (fraction of equity)
const QUANT = 0.05;        // target-weight quantisation step
const DIP_Z = -1.6;        // washout trigger, in 3h sigma
const DIP_W = 0.10;        // washout slot weight
const BRAKE_DD = 0.06;     // drawdown where the brake starts
const MAX_WEIGHT = 0.25;   // harness cap per symbol
const SLIP_BPS = 300;      // accept up to 3% move to the next open
const MAJORS = ['SOL', 'WETH', 'JITOSOL', 'RAY'];

const closes = new Map<string, number[]>();
let peakEquity = 0;
let ordersSent = 0;

function emaLast(xs: number[], span: number): number {
  const a = 2 / (span + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = a * xs[i]! + (1 - a) * e;
  return e;
}

function realisedVol(xs: number[]): number {
  const from = Math.max(1, xs.length - 24);
  const rets: number[] = [];
  for (let i = from; i < xs.length; i++) rets.push(Math.log(xs[i]! / xs[i - 1]!));
  if (rets.length <= 2) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

interface Signal {
  mom: number;
  trend: number;
  vol: number;
  score: number;
  dipZ: number;
  healthy: boolean;
}

function signal(xs: number[]): Signal {
  const n = xs.length;
  const fast = emaLast(xs, FAST);
  const slow = emaLast(xs, SLOW);
  const lb = Math.min(MOM, n - 1);
  const mom = lb > 0 ? xs[n - 1]! / xs[n - 1 - lb]! - 1 : 0;
  const vol = realisedVol(xs);
  const trend = fast / slow - 1;
  const drop3 = n >= 4 ? xs[n - 1]! / xs[n - 4]! - 1 : 0;
  const score = 0.6 * (mom / (vol * Math.sqrt(Math.max(lb, 1)))) + 0.4 * (trend / vol);
  return {
    mom,
    trend,
    vol,
    score,
    dipZ: drop3 / (vol * Math.sqrt(3)),
    healthy: xs[n - 1]! > slow && mom > 0,
  };
}

/** Target weights (fraction of equity) for this rebalance. */
function targetWeights(tradingSeq: number, equity: number): Map<string, number> {
  const out = new Map<string, number>();
  const dd = peakEquity > 0 ? Math.max(0, 1 - equity / peakEquity) : 0;
  const brake = dd <= BRAKE_DD ? 1 : Math.max(0.25, 1 - (dd - BRAKE_DD) * 6);

  if (tradingSeq <= WARM_BARS) {
    const majors = MAJORS.filter((s) => (closes.get(s)?.length ?? 0) > 0);
    if (majors.length === 0) return out;
    const w = (STARTER * brake) / majors.length;
    for (const s of majors) out.set(s, w);
    return out;
  }

  const signals = new Map<string, Signal>();
  let healthy = 0;
  for (const [symbol, xs] of closes) {
    if (xs.length < 2) continue;
    const sig = signal(xs);
    signals.set(symbol, sig);
    if (sig.healthy) healthy++;
  }
  if (signals.size === 0) return out;
  const breadth = healthy / signals.size;
  const regime = Math.min(1, Math.max(0, (breadth - 0.15) / 0.7));
  const exposure = (MIN_EXPO + (MAX_EXPO - MIN_EXPO) * regime) * brake;

  const ranked = [...signals.entries()].sort((a, b) => b[1].score - a[1].score);
  const chosen = ranked
    .filter(([, sig]) => sig.score > 0 && sig.mom > -0.004)
    .slice(0, TOP_K);

  if (chosen.length > 0) {
    const raw = chosen.map(([s, sig]) => [s, 1 / sig.vol] as const);
    const total = raw.reduce((sum, [, w]) => sum + w, 0);
    for (const [s, w] of raw) out.set(s, Math.min(MAX_WEIGHT, (exposure * w) / total));
    // Hand capped excess to names that still have room under the cap.
    let excess = exposure - [...out.values()].reduce((sum, w) => sum + w, 0);
    if (excess > 0.005) {
      const room = [...out.entries()].filter(([, w]) => w < MAX_WEIGHT - 0.001);
      const roomTotal = room.reduce((sum, [, w]) => sum + (MAX_WEIGHT - w), 0);
      if (roomTotal > 0) {
        const add = Math.min(excess, roomTotal);
        for (const [s, w] of room) out.set(s, w + (add * (MAX_WEIGHT - w)) / roomTotal);
        excess -= add;
      }
    }
  }

  // Washout rider: sharp 3h drop, trend intact, breadth not collapsing.
  for (const [symbol, sig] of signals) {
    if (!out.has(symbol) && sig.dipZ <= DIP_Z && sig.trend > -0.02 && breadth >= 0.3) {
      out.set(symbol, Math.min(DIP_W, MAX_WEIGHT) * brake);
    }
  }

  // Quantise to 5% steps so small target wiggles never become trades.
  for (const [symbol, w] of [...out.entries()]) {
    const q = Math.min(MAX_WEIGHT, Math.round(w / QUANT) * QUANT);
    if (q < QUANT - 1e-9) out.delete(symbol);
    else out.set(symbol, q);
  }
  return out;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(price);
      closes.set(bar.symbol, xs);
    }

    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];

    const tradingSeq = state.seq - state.warmupBars;
    // Guardrail insurance: at least 8 trades must happen. If the tape has
    // been so quiet that few orders went out, force late rebalances.
    const forced = tradingSeq >= 54 && ordersSent < 10 && tradingSeq % 3 === 0;
    if (tradingSeq % CADENCE !== 0 && tradingSeq > WARM_BARS && !forced) return [];

    const targets = targetWeights(tradingSeq, equity);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    // Sells first in the reply; their proceeds cannot fund these buys
    // (the harness settles buys against pre-reply cash), so buys below
    // are sized against cashLeft, which starts at the current cash.
    for (const [symbol, position] of state.positions) {
      const value = Number(state.value(symbol, position.qty)) / 1e6;
      const currentWeight = equity > 0 ? value / equity : 0;
      const target = targets.get(symbol) ?? 0;
      if (currentWeight - target > BAND && position.qty > 0n && currentWeight > 0) {
        const sellFraction = (currentWeight - target) / currentWeight;
        const qty = BigInt(Math.floor(Number(position.qty) * sellFraction));
        if (qty > 0n && value * sellFraction * 1e6 >= minNotional) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
        }
      }
    }

    for (const [symbol, target] of targets) {
      const held = state.positions.get(symbol);
      const heldValue = held ? Number(state.value(symbol, held.qty)) / 1e6 : 0;
      const wantUsd = target * equity - heldValue;
      if (wantUsd <= BAND * equity) continue;
      const room = state.weightRoom(symbol);
      let spend = BigInt(Math.floor(wantUsd * 1e6));
      if (spend > cashLeft) spend = cashLeft;
      if (spend > room) spend = room;
      if (spend < BigInt(minNotional)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: SLIP_BPS,
      });
      cashLeft -= spend;
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

// Strategy verified with kit grade-local before submission.
