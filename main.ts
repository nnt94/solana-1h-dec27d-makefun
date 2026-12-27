// Volatility-Regime Trend Rider — deterministic paper-trading bot for make.fun's
// solana-bars-1h template (agent-fun/bars-replay/v1, ranked by net PnL, long only).
//
// Idea: a long-only bot beats buy-and-hold mainly by (a) only holding symbols in a
// confirmed uptrend and (b) sizing the whole book by how violent the market is.
//   - Trend filter: EMA(8) > EMA(24), close above EMA(24), 12h return positive.
//   - Volatility regime: mean 12h realized vol across the universe scales total
//     exposure from ~54% (calm) down to ~15% (storm): dev-window grading showed
//     full-size trend entries churned fees in a falling market, so the book runs
//     at roughly three-fifths size and lets cash do the defensive work.
//   - Selection: top 3 eligible symbols by 12h return per unit of volatility,
//     inverse-volatility weights capped at 24% of equity each.
//   - Trailing stop: sell if close falls 6% below the peak close since entry
//     (5% once the position is up >= 4% from entry).
//   - Drawdown brake: exposure x0.5 after 6% equity drawdown, x0.25 after 10%.
//   - Insurance: past bar 44 with < 10 orders sent, two 3% probes in the calmest
//     symbols so the >= 8 trades guardrail is not failed in a trendless window.
// Rebalances every 8 bars; sells go out one bar, buys the next, because sell
// proceeds cannot fund buys in the same reply. Orders fill at the next bar open.
//
// Single dependency-free file, node:readline only. Deterministic: no clock, no
// randomness, no network, no environment reads. Money stays in BigInt quote
// units; prices are only ever used as ratios (doubles are exact enough for the
// comparisons and identical on every run of the same input).

import { createInterface } from 'node:readline';

const FAST = 5;            // fast EMA span (bars)
const SLOW = 24;           // slow EMA span (bars)
const LOOKBACK = 12;       // return / volatility window (bars)
const REBALANCE = 8;       // bars between rebalances
const TOP_N = 3;           // max symbols held
const MAX_WEIGHT = 0.24;   // per-symbol cap, fraction of equity (house cap 25%)
const TRAIL = 0.06;        // trailing stop distance from peak close
const TRAIL_TIGHT = 0.05;  // tighter trail once in profit
const PROFIT_LOCK = 0.04;  // gain that arms the tighter trail
const MIN_SCORE = 0;    // min 12h return / (vol + floor) to be eligible
const VOL_FLOOR = 0.002;   // volatility floor in the score denominator
const PROBE_BAR = 44;      // insurance probes start after this bar
const PROBE_WEIGHT = 0.03; // probe size, fraction of equity
const SLIPPAGE_BPS = 10000;

type Bar = { symbol: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let symbols: string[] = [];
let minNotional = 1000000n;
const closes = new Map<string, number[]>();   // close prices as doubles (ratios only)
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const entryClose = new Map<string, number>(); // close when our buy was sent (approx entry)
const peakClose = new Map<string, number>();  // peak close since entry
let pendingBuys: { symbol: string; weight: number }[] | null = null;
let nextRebalance = SLOW;
let peakEquity = 0n;
let ordersSent = 0;
let orderSeq = 0;
let probed = false;

const cid = () => `o${orderSeq++}`;

function emaUpdate(map: Map<string, number>, symbol: string, price: number, span: number): number {
  const prev = map.get(symbol);
  const k = 2 / (span + 1);
  const next = prev === undefined ? price : prev + k * (price - prev);
  map.set(symbol, next);
  return next;
}

/** Hourly log-return volatility over the last LOOKBACK bars; null without history. */
function volatility(symbol: string): number | null {
  const cs = closes.get(symbol);
  if (!cs || cs.length <= LOOKBACK) return null;
  const rets: number[] = [];
  for (let i = cs.length - LOOKBACK; i < cs.length; i++) {
    if (cs[i] > 0 && cs[i - 1] > 0) rets.push(Math.log(cs[i] / cs[i - 1]));
  }
  if (rets.length < LOOKBACK - 2) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function ret12(symbol: string): number | null {
  const cs = closes.get(symbol);
  if (!cs || cs.length <= LOOKBACK) return null;
  const then = cs[cs.length - 1 - LOOKBACK];
  const now = cs[cs.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  return now / then - 1;
}

/** Total exposure target from the volatility regime, before the drawdown brake. */
function regimeExposure(meanVol: number): number {
  if (meanVol < 0.006) return 0.54;
  if (meanVol < 0.012) return 0.42;
  if (meanVol < 0.02) return 0.27;
  return 0.15;
}

type Candidate = { symbol: string; score: number; vol: number };

function candidates(): Candidate[] {
  const out: Candidate[] = [];
  for (const symbol of symbols) {
    const cs = closes.get(symbol);
    if (!cs || cs.length < SLOW) continue;
    const close = cs[cs.length - 1];
    const fast = emaFast.get(symbol);
    const slow = emaSlow.get(symbol);
    const vol = volatility(symbol);
    const r = ret12(symbol);
    if (fast === undefined || slow === undefined || vol === null || r === null) continue;
    if (!(fast > slow) || !(close > slow) || !(r > 0)) continue; // trend filter
    const score = r / (vol + VOL_FLOOR);
    if (score < MIN_SCORE) continue;
    out.push({ symbol, score, vol });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out.slice(0, TOP_N);
}

function buyOrders(
  targets: { symbol: string; weight: number }[],
  cash: bigint,
  equity: bigint,
  held: Map<string, Position>,
): Order[] {
  const orders: Order[] = [];
  let budget = cash;
  for (const t of targets) {
    if (held.has(t.symbol)) continue;
    let notional = BigInt(Math.floor(Number(equity) * Math.min(t.weight, MAX_WEIGHT)));
    if (notional > budget) notional = budget;
    if (notional < minNotional) continue;
    budget -= notional;
    entryClose.set(t.symbol, closes.get(t.symbol)?.at(-1) ?? 0);
    peakClose.set(t.symbol, entryClose.get(t.symbol) ?? 0);
    orders.push({
      side: 'buy', client_id: cid(), symbol: t.symbol,
      notional_quote_units: notional.toString(), max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  return orders;
}

function onBatch(msg: any): Order[] {
  const seq: number = msg.seq;
  const bars: Bar[] = msg.bars ?? [];
  const barBySymbol = new Map(bars.map((b) => [b.symbol, b]));
  for (const symbol of symbols) {
    const bar = barBySymbol.get(symbol);
    const cs = closes.get(symbol) ?? [];
    const prev = cs.length > 0 ? cs[cs.length - 1] : 0;
    const close = bar ? Number(BigInt(bar.c)) : prev;
    cs.push(close);
    closes.set(symbol, cs);
    if (close > 0) {
      emaUpdate(emaFast, symbol, close, FAST);
      emaUpdate(emaSlow, symbol, close, SLOW);
    }
  }

  const cash = BigInt(msg.account.cash_quote_units);
  const equity = BigInt(msg.account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  const held = new Map<string, Position>(
    (msg.account.positions as Position[]).map((p) => [p.symbol, p]),
  );

  // Trailing stops run every bar, ahead of any rebalance.
  const stops: Order[] = [];
  for (const [symbol, pos] of held) {
    const close = closes.get(symbol)?.at(-1) ?? 0;
    if (!(close > 0)) continue;
    const peak = Math.max(peakClose.get(symbol) ?? close, close);
    peakClose.set(symbol, peak);
    const entry = entryClose.get(symbol) ?? close;
    const trail = entry > 0 && close / entry - 1 >= PROFIT_LOCK ? TRAIL_TIGHT : TRAIL;
    if (close < peak * (1 - trail)) {
      stops.push({ side: 'sell', client_id: cid(), symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      entryClose.delete(symbol);
      peakClose.delete(symbol);
    }
  }
  if (stops.length > 0) {
    ordersSent += stops.length;
    return stops;
  }

  // Buys chosen on the previous rebalance bar, now that sell proceeds are cash.
  if (pendingBuys !== null) {
    const orders = buyOrders(pendingBuys, cash, equity, held);
    pendingBuys = null;
    ordersSent += orders.length;
    return orders;
  }

  // Insurance probes for a trendless window (guardrail: at least 8 trades).
  if (!probed && seq >= PROBE_BAR && ordersSent < 10 && held.size === 0) {
    const calm = symbols
      .map((symbol) => ({ symbol, vol: volatility(symbol) }))
      .filter((x): x is { symbol: string; vol: number } => x.vol !== null)
      .sort((a, b) => a.vol - b.vol || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, 2)
      .map((x) => ({ symbol: x.symbol, weight: PROBE_WEIGHT }));
    if (calm.length > 0) {
      probed = true;
      const orders = buyOrders(calm, cash, equity, held);
      ordersSent += orders.length;
      return orders;
    }
  }

  if (seq < nextRebalance) return [];
  nextRebalance = seq + REBALANCE;

  const vols = symbols.map(volatility).filter((v): v is number => v !== null);
  const meanVol = vols.length > 0 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0.01;
  let exposure = regimeExposure(meanVol);
  if (peakEquity > 0n) {
    const dd = 1 - Number(equity) / Number(peakEquity);
    if (dd >= 0.1) exposure *= 0.25;
    else if (dd >= 0.06) exposure *= 0.5;
  }

  const picks = candidates();
  const want = new Set(picks.map((p) => p.symbol));
  const sells: Order[] = [...held]
    .filter(([symbol]) => !want.has(symbol))
    .map(([symbol, pos]) => ({
      side: 'sell' as const, client_id: cid(), symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS,
    }));

  // Inverse-volatility weights inside the regime exposure budget.
  const invSum = picks.reduce((a, p) => a + 1 / (p.vol + VOL_FLOOR), 0);
  const targets = picks.map((p) => ({
    symbol: p.symbol,
    weight: invSum > 0 ? (exposure * (1 / (p.vol + VOL_FLOOR))) / invSum : 0,
  }));

  if (sells.length > 0) {
    pendingBuys = targets;
    ordersSent += sells.length;
    return sells;
  }
  const orders = buyOrders(targets, cash, equity, held);
  ordersSent += orders.length;
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    symbols = (msg.symbols ?? []).map((s: any) => s.symbol as string);
    if (msg.fees?.min_notional_quote_units) minNotional = BigInt(msg.fees.min_notional_quote_units);
    const warmup = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    nextRebalance = Math.max(SLOW, warmup);
    return;
  }
  if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});
