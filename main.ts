// Hourly SOL/USDC paper bot for the solana-bars-1h replay.
//
// Idea, in plain terms: stay mostly invested so a rising market is not missed, pull
// exposure down in a confirmed downtrend, and lean a little toward whichever symbols
// have been strongest over the last 12 hours. The final window is only 72 hourly
// bars with no warm-up history, so the bot starts at 82% invested equally across the
// universe on the first bar (close to buy-and-hold) and only then lets the trend
// signal move exposure. Exposure is a continuous function of one signal, not a
// switch: signal = 2 * (EMA6/EMA24 of an equal-weight index - 1) + 24h index
// return. Exposure rises fast when that signal is positive (0.45 + 14 * signal)
// and falls more slowly when it is negative (0.45 + 5.5 * signal), with a small
// bounce bonus while a downtrend is already turning up over 6 hours and a hard cut
// after a sharp 3-hour drop. Weights inside the exposure tilt by exp(2 * 12h
// return), capped at the per-symbol weight cap.
//
// Turnover control matters more than signal cleverness at 15 bps a side: decisions
// are checked every second bar, a rebalance only fires when some symbol is more
// than 5% of equity away from its target, and trades under 1.5% of equity are
// skipped. That hysteresis is deliberate. Chasing every small exposure change
// across seven symbols costs more in fees than it earns.
//
// Protocol: agent-fun/bars-replay/v1, one JSON line per message on stdin, one
// reply line per batch on stdout. Orders decided on a bar fill at the next bar's
// open. Sell proceeds do not fund buys in the same reply, so buys are sized
// against cash on hand and any remainder is picked up at the next check.

import { createInterface } from 'node:readline';

const INIT_EXPOSURE = 0.82;
const BASE_EXPOSURE = 0.45;
const K_UP = 14;
const K_DOWN = 5.5;
const BOUNCE = 1;
const TILT = 2;
const BAND = 0.05;
const MIN_TRADE_FRAC = 0.015;
const CHECK_EVERY = 2;
const MAX_SLIPPAGE_BPS = 250;

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface BarMsg { symbol: string; c: string }
interface PositionMsg { symbol: string; qty: string }
interface HelloMsg {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface BatchMsg {
  type: 'batch';
  seq: number;
  bars: BarMsg[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] };
}
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

let hello: HelloMsg | null = null;
let orderSeq = 0;
let tradableAge = -1;
// Normalized closes per symbol (first close = 1), appended once per bar batch.
const history = new Map<string, number[]>();
const firstClose = new Map<string, number>();
const latestClose = new Map<string, number>();

function emaLast(values: number[], period: number): number {
  const a = 2 / (period + 1);
  let e = values[0]!;
  for (const v of values) e = a * v + (1 - a) * e;
  return e;
}

function capWeights(raw: Map<string, number>, exposure: number, cap: number): Map<string, number> {
  const weights = new Map<string, number>();
  const pool = new Map(raw);
  for (const s of raw.keys()) weights.set(s, 0);
  let remaining = exposure;
  for (let iter = 0; iter < 12 && pool.size > 0 && remaining > 1e-12; iter++) {
    let total = 0;
    for (const v of pool.values()) total += v;
    if (total <= 0) break;
    const capped: string[] = [];
    for (const [s, v] of pool) {
      if (weights.get(s)! + (remaining * v) / total >= cap) capped.push(s);
    }
    if (capped.length === 0) {
      for (const [s, v] of pool) weights.set(s, weights.get(s)! + (remaining * v) / total);
      break;
    }
    for (const s of capped) {
      remaining -= cap - weights.get(s)!;
      weights.set(s, cap);
      pool.delete(s);
    }
  }
  return weights;
}

function targetWeights(symbols: string[], cap: number): Map<string, number> {
  const equal = new Map(symbols.map((s) => [s, INIT_EXPOSURE / symbols.length]));
  const bars = Math.min(...symbols.map((s) => history.get(s)?.length ?? 0));
  if (bars < 3) return equal;

  const index: number[] = [];
  for (let i = 0; i < bars; i++) {
    let sum = 0;
    for (const s of symbols) sum += history.get(s)![i]!;
    index.push(sum / symbols.length);
  }
  const last = index.length - 1;
  const trend = emaLast(index, 6) / emaLast(index, 24) - 1;
  const ret24 = index[last]! / index[Math.max(0, last - 24)]! - 1;
  const ret6 = index[last]! / index[Math.max(0, last - 6)]! - 1;
  const ret3 = index[last]! / index[Math.max(0, last - 3)]! - 1;
  const signal = 2 * trend + ret24;

  let exposure = BASE_EXPOSURE + (signal > 0 ? K_UP * signal : K_DOWN * signal);
  if (signal < 0 && ret6 > 0) exposure += BOUNCE * ret6;
  if (ret3 < -0.03) exposure = Math.min(exposure, 0.3);
  exposure = Math.max(0, Math.min(1, exposure));
  if (bars < 6 && signal <= 0) exposure = Math.min(exposure, INIT_EXPOSURE + 0.1);

  const lookback = Math.max(1, Math.min(12, bars - 1));
  const raw = new Map<string, number>();
  for (const s of symbols) {
    const h = history.get(s)!;
    const r = h[h.length - 1]! / h[h.length - 1 - lookback]! - 1;
    raw.set(s, Math.exp(TILT * r));
  }
  return capWeights(raw, exposure, cap);
}

function decide(batch: BatchMsg): Order[] {
  if (!hello) return [];
  const warmup = hello.warmup_bars ?? 0;
  if (batch.seq < warmup) return [];
  tradableAge++;
  if (tradableAge % CHECK_EVERY !== 0) return [];

  const symbols = hello.symbols.map((s) => s.symbol).filter((s) => latestClose.has(s));
  if (symbols.length === 0) return [];
  const quoteScale = hello.capital.quote_scale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
  let cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  if (!(equity > 0)) return [];

  const info = new Map(hello.symbols.map((s) => [s.symbol, s]));
  const heldQty = new Map<string, bigint>();
  const heldValue = new Map<string, number>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    heldQty.set(p.symbol, qty);
    const si = info.get(p.symbol);
    const close = latestClose.get(p.symbol);
    // Dollars, to match equity above: qty and price each carry their own scale.
    const value = si && close !== undefined
      ? (Number(qty) * close) / 10 ** (si.qty_scale + si.price_scale)
      : 0;
    heldValue.set(p.symbol, value);
  }

  const cap = hello.caps.max_weight_bps / 10_000;
  const target = targetWeights(symbols, cap);

  let maxDiff = 0;
  for (const s of symbols) {
    const cur = (heldValue.get(s) ?? 0) / equity;
    maxDiff = Math.max(maxDiff, Math.abs((target.get(s) ?? 0) - cur));
  }
  if (tradableAge > 0 && maxDiff <= BAND) return [];

  const minTrade = MIN_TRADE_FRAC * equity;
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 10 ** quoteScale;
  const orders: Order[] = [];

  // Sells first: trim anything above target by more than the minimum trade.
  for (const s of symbols) {
    const cur = heldValue.get(s) ?? 0;
    const want = (target.get(s) ?? 0) * equity;
    const qty = heldQty.get(s) ?? 0n;
    if (cur - want > minTrade && qty > 0n && cur > 0) {
      const frac = Math.min(1, (cur - want) / cur);
      const sellQty = (qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
      if (sellQty > 0n) {
        orders.push({
          side: 'sell', client_id: `o${++orderSeq}`, symbol: s,
          qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }
  // Buys against cash on hand only; sell proceeds land at the next open.
  for (const s of symbols) {
    const cur = heldValue.get(s) ?? 0;
    const want = (target.get(s) ?? 0) * equity;
    let buy = want - cur;
    if (buy <= minTrade) continue;
    buy = Math.min(buy, cash, cap * equity - cur);
    if (buy < Math.max(minTrade, minNotional)) continue;
    cash -= buy;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol: s,
      notional_quote_units: BigInt(Math.floor(buy * 10 ** quoteScale)).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as HelloMsg;
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as BatchMsg;
    for (const bar of batch.bars) {
      const close = Number(BigInt(bar.c));
      if (!firstClose.has(bar.symbol)) {
        firstClose.set(bar.symbol, close);
        history.set(bar.symbol, []);
      }
      latestClose.set(bar.symbol, close);
      history.get(bar.symbol)!.push(close / firstClose.get(bar.symbol)!);
    }
    const orders = decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
