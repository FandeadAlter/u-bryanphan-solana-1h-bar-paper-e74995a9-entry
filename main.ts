// Cross-sectional momentum rotation with a volatility filter and drawdown guards,
// for the solana-bars-1h template (7 assets, 1h bars, 72h final window, long only,
// max 25% weight per asset, 10bps fee + 5bps slippage, fills at the next bar's open).
//
// Design, tuned on the kit's dev window (136 bars) plus rolling 72h slices and a
// mirrored-return uptrend stress, against the buy-and-hold house baseline:
//   1. Probe: on the first tradable bar, buy every asset with 40% of equity in
//      equal slices. Partial exposure from bar 0 keeps upside participation while
//      leaving room to concentrate once there is a signal; full initial exposure
//      was buy-and-hold with extra churn, zero exposure lost too much in uptrends.
//   2. Rotate every 24 bars starting at bar 12 (bars 12, 36, 60 in a 72h window):
//      rank assets by a multi-horizon momentum score (12h/24h log returns,
//      0.4/0.6) divided by sqrt(12h volatility) -- risk-adjusted, but only mildly,
//      so strong movers are not filtered out. Assets with hourly volatility
//      above 2.5% take a score penalty. The number held adapts to breadth
//      (median 12h/24h return across the universe): 4 in a rising tape (full
//      deployment at the 25% cap), 3 when flat, 2 when falling (half in cash).
//   3. Turnover control: the first rotation sells every non-target; later
//      rotations swap at most one position, and only when the challenger beats
//      the incumbent's score by a hysteresis margin. Frequent rebalancing
//      (every 4-12 bars) and zero hysteresis both lost to fees and whipsaw in
//      backtests. Buys top targets up toward 25% of equity pro-rata to their
//      deficit, so kept positions are resized once, not churned.
//   4. Guards: an 8% trailing stop from each position's peak close (with an
//      18-bar re-entry cooldown), and a one-shot equity drawdown guard that
//      cuts the weakest position if equity falls 10% from its peak -- both far
//      inside the 25% max-drawdown guardrail.
//   5. Trade-count floor: the probe (7 buys) plus the first concentration
//      (>=3 sells) already clears the 8-trade minimum; a forced swap late in
//      the window covers pathological cases where fills were rejected.
//
// Deterministic: no clock, no randomness, no network; ties break by symbol name.
// Orders use wide max_slippage_bps like the house baselines so intended trades
// fill at the next open instead of being rejected on an hourly gap.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_FRACTION = 0.4; // share of equity deployed in the equal-weight probe
const FIRST_ROTATION = 12; // first rotation bar (tradable-bar index)
const ROTATION_PERIOD = 24; // bars between rotations
const HYSTERESIS = 1.0; // score margin a challenger must clear to displace an incumbent
const TRAILING_STOP = 0.08; // sell if close falls this far below the position's peak close
const STOP_COOLDOWN = 18; // bars before a stopped-out asset can rank again
const DD_GUARD = 0.10; // cut weakest position if equity falls this far from its peak
const VOL_PENALTY_AT = 0.025; // hourly stdev above which the score is penalised
const TARGET_WEIGHT = 0.25; // per-asset target weight (the template's cap)
const MAX_SLIPPAGE_BPS = 10_000;

const closes = new Map<string, number[]>(); // float closes per symbol, by batch
const peakClose = new Map<string, number>(); // peak close since a position was opened
const cooldownUntil = new Map<string, number>(); // tradable-bar index per symbol
let equityPeak = 0;
let ddCutDone = false;
let concentrated = false;
let ordersSent = 0;
let pendingTargets: string[] | null = null; // targets to buy/top-up on the next bar

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (bar === undefined || meta === undefined) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

/** Risk-adjusted multi-horizon momentum score per symbol (higher is stronger). */
function scores(state: BarsState, tradableIdx: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const p = closes.get(symbol) ?? [];
    if (p.length <= 12) continue;
    let mom = 0;
    let wsum = 0;
    for (const [h, w] of [[12, 0.4], [24, 0.6]] as const) {
      if (w > 0 && p.length > h) {
        mom += w * Math.log(p[p.length - 1]! / p[p.length - 1 - h]!);
        wsum += w;
      }
    }
    if (wsum === 0) continue;
    mom /= wsum;
    const rets: number[] = [];
    for (let i = Math.max(1, p.length - 12); i < p.length; i++) rets.push(Math.log(p[i]! / p[i - 1]!));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
    let score = (mom / Math.sqrt(vol * Math.sqrt(12) + 0.01)) * Math.sqrt(0.1) * 10;
    if (vol > VOL_PENALTY_AT) score -= 0.5;
    if ((cooldownUntil.get(symbol) ?? -1) > tradableIdx) score -= 5;
    out.set(symbol, score);
  }
  return out;
}

/** Symbols ranked best-first by score; ties break by symbol name. */
function ranked(score: Map<string, number>): string[] {
  return [...score.keys()].sort((a, b) => {
    const d = score.get(b)! - score.get(a)!;
    return d !== 0 ? d : a < b ? -1 : 1;
  });
}

/** How many assets to hold, from market breadth (median trailing return). */
function targetCount(state: BarsState): number {
  const lengths = state.hello.symbols.map(({ symbol }) => (closes.get(symbol) ?? []).length);
  const h = Math.min(...lengths) > 24 ? 24 : 12;
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const p = closes.get(symbol) ?? [];
    if (p.length > h) rets.push(Math.log(p[p.length - 1]! / p[p.length - 1 - h]!));
  }
  if (rets.length === 0) return 3;
  rets.sort((a, b) => a - b);
  const med = rets[Math.floor(rets.length / 2)]!;
  return med > 0.005 ? 4 : med > -0.015 ? 3 : 2;
}

/** Buy/top-up orders bringing each target toward TARGET_WEIGHT of equity, pro-rata to deficit. */
function deployOrders(state: BarsState, targets: string[]): OrderInput[] {
  const equity = Number(state.equity);
  const cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const deficits = new Map<string, number>();
  for (const symbol of targets) {
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const deficit = TARGET_WEIGHT * equity - value;
    if (deficit > minNotional) deficits.set(symbol, deficit);
  }
  const total = [...deficits.values()].reduce((a, b) => a + b, 0);
  if (total <= 0 || cash <= minNotional) return [];
  const spend = Math.min(cash, total);
  const orders: OrderInput[] = [];
  for (const [symbol, deficit] of deficits) {
    let amount = BigInt(Math.floor((spend * deficit) / total));
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount >= BigInt(state.hello.fees.min_notional_quote_units)) {
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function sellAll(state: BarsState, symbols: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const held = state.positions.get(symbol);
    if (held !== undefined && held.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peakClose.delete(symbol);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const price = priceOf(state, symbol);
      if (price !== null) series.push(price);
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];
    const idx = batch.seq - state.warmupBars; // tradable-bar index, 0-based
    const equity = Number(state.equity);
    if (equity > equityPeak) equityPeak = equity;

    const finish = (orders: OrderInput[]): OrderInput[] => {
      ordersSent += orders.length;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    };

    // Trailing stops, checked every bar.
    const stopped: string[] = [];
    for (const symbol of state.positions.keys()) {
      const price = priceOf(state, symbol);
      if (price === null) continue;
      const peak = Math.max(peakClose.get(symbol) ?? price, price);
      peakClose.set(symbol, peak);
      if (price < peak * (1 - TRAILING_STOP)) stopped.push(symbol);
    }
    if (stopped.length > 0) {
      for (const symbol of stopped) cooldownUntil.set(symbol, idx + STOP_COOLDOWN);
      return finish(sellAll(state, stopped));
    }

    // One-shot equity drawdown guard: cut the weakest position.
    if (!ddCutDone && equityPeak > 0 && equity < equityPeak * (1 - DD_GUARD) && state.positions.size > 2) {
      const score = scores(state, idx);
      const weak = [...state.positions.keys()].sort(
        (a, b) => (score.get(a) ?? -9) - (score.get(b) ?? -9),
      )[0]!;
      ddCutDone = true;
      cooldownUntil.set(weak, idx + ROTATION_PERIOD);
      return finish(sellAll(state, [weak]));
    }

    // Probe: equal-weight half deployment on the first tradable bar.
    if (idx === 0) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      const slice = (state.cash * BigInt(Math.round(INIT_FRACTION * 100))) / 100n / BigInt(priced.length);
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      return finish(
        priced.map((symbol) => ({
          side: 'buy' as const,
          symbol,
          notional_quote_units: slice,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        })),
      );
    }

    // Buys queued by a rotation whose sells filled at this bar's open.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return finish(deployOrders(state, targets));
    }

    // Trade-count floor: force one swap late if rejections left us under 8 orders.
    if (idx >= 60 && ordersSent < 8 && state.positions.size > 0) {
      const score = scores(state, idx);
      const order = ranked(score);
      const weak = [...state.positions.keys()].sort(
        (a, b) => (score.get(a) ?? -9) - (score.get(b) ?? -9),
      )[0]!;
      const best = order.find((s) => !state.positions.has(s));
      if (best !== undefined) {
        pendingTargets = [best];
        return finish(sellAll(state, [weak]));
      }
      return [];
    }

    if (idx < FIRST_ROTATION || (idx - FIRST_ROTATION) % ROTATION_PERIOD !== 0) return [];

    const score = scores(state, idx);
    const order = ranked(score);
    if (order.length === 0) return [];
    const want = order.slice(0, targetCount(state));

    const outs = [...state.positions.keys()]
      .filter((s) => !want.includes(s))
      .sort((a, b) => (score.get(a) ?? -9) - (score.get(b) ?? -9));
    const sells: string[] = [];
    for (const symbol of outs) {
      if (concentrated && sells.length >= 1) break; // at most one swap per later rotation
      const challengers = want.filter((s) => !state.positions.has(s));
      if (
        concentrated &&
        challengers.length > 0 &&
        (score.get(symbol) ?? -9) > Math.min(...challengers.map((s) => score.get(s)!)) - HYSTERESIS
      ) {
        continue; // incumbent is close enough; avoid churn
      }
      sells.push(symbol);
    }
    concentrated = true;
    if (sells.length > 0) {
      pendingTargets = want;
      return finish(sellAll(state, sells));
    }
    return finish(deployOrders(state, want));
  },
});
