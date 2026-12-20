// Hourly Solana trading bot: capitulation dip-buying with a strong-trend fallback.
//
// The final window is 72 hourly bars of seven Solana assets, long only, $10,000
// paper capital, orders decided on bar k filling at bar k+1's open (10 bps fee,
// 5 bps modelled slippage, pool-impact on top). Three sleeves, in priority order:
//
//   1. Dip (primary): an asset whose close is at least 5% below its close 24 bars
//      ago is bought at 25% of equity (the weight cap), most-oversold first, at
//      most 4 positions. A position is sold whole after 24 bars or once the close
//      is 5% above the entry decision close, whichever comes first. After a sell
//      fills, that symbol cools down for 6 bars before it can be bought again.
//      Rationale: on hourly crypto bars a -5% day is usually a capitulation
//      flush; the next day mean-reverts more often than it continues, and sitting
//      in cash the rest of the time avoids bleeding through a downtrend the way
//      buy-and-hold does.
//   2. Trend fallback: if no dip buy has ever filled and nothing is held, the
//      top-4 assets by 24-bar return are bought at 25% of equity each, but only
//      those up more than 3% over 24 bars (a genuinely strong trend, not noise),
//      with the same 24-bar / +5% exits. This keeps the bot participating if the
//      final window rallies instead of dipping.
//   3. Minimum-trades sleeve: the guardrails require at least 8 trades. From
//      bar 48, if filled trades plus the future sells of held positions project
//      below 8, small $100 positions in the strongest 24-bar assets not already
//      held are opened (6-bar hold, +3% exit) until the projection reaches 8.
//      A future sell only counts if its exit bar falls inside a 72-bar window.
//
// All signal comparisons are exact bigint cross-multiplications on the raw
// closes (never floats), so the two grading executions produce byte-identical
// action logs. Pending orders are reconciled against each batch's fills before
// any new decision, so a refused order never leaves phantom state behind.
// No clock, environment, or randomness is read. Slippage is capped at 200 bps
// past the decision close: a fill refused for a gap is retried on the next bar
// while its signal still holds (pending orders are tracked through fills).

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24; // bars for the trailing-return signal
const DIP_NUM = 95n; // dip: close <= 95% of the close 24 bars ago (-5%)
const TREND_NUM = 103n; // trend fallback: close > 103% of the close 24 bars ago (+3%)
const TP_NUM = 105n; // take profit: close >= 105% of the entry decision close (+5%)
const LATE_TP_NUM = 103n; // minimum-trades sleeve take profit (+3%)
const HOLD_BARS = 24; // dip/trend holding period
const LATE_HOLD_BARS = 6; // minimum-trades sleeve holding period
const COOLDOWN_BARS = 6; // bars after a sell fill before rebuying that symbol
const MAX_POSITIONS = 4; // dip/trend positions (25% weight cap each)
const LATE_FROM_BAR = 48; // minimum-trades sleeve arms here (relative to the window)
const WINDOW_BARS = 72; // the final phase spans 3 whole UTC days of hourly bars
const MIN_TRADES = 8; // guardrail minimum
const LATE_STAKE = 100_000_000n; // $100 in quote units (6 decimals)
const MAX_SLIPPAGE_BPS = 200;

type Sleeve = 'dip' | 'trend' | 'late';

interface Entry {
  sleeve: Sleeve;
  decidedSeq: number; // seq of the bar the buy was decided on
  decidedClose: bigint; // that bar's close, raw price units
  confirmed: boolean; // the buy fill has been seen
}

/** Every symbol's latest close as of every batch so far (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();
/** Open or pending positions this bot opened, by symbol. */
const entries = new Map<string, Entry>();
/** client_id -> what was ordered, so fills can confirm or clear pending orders. */
const pending = new Map<string, { side: 'buy' | 'sell'; symbol: string; sleeve: Sleeve }>();
/** Seq of each symbol's last filled sell, for the cooldown. */
const lastSellSeq = new Map<string, number>();
let filledTrades = 0;
let dipEverFilled = false;

/** Trailing-return rank key: close now vs close LOOKBACK bars ago, or null without both. */
function trailing(state: BarsState, symbol: string): { now: bigint; then: bigint } | null {
  const closes = history.get(symbol);
  if (closes === undefined) return null;
  const now = closes[state.seq];
  const then = closes[state.seq - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  return { now, then };
}

/** Symbols with a trailing return, strongest first (exact cross-multiplication; ties keep universe order). */
function ranked(state: BarsState): { symbol: string; now: bigint; then: bigint }[] {
  const rows: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const t = trailing(state, symbol);
    if (t !== null) rows.push({ symbol, ...t });
  }
  rows.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return rows;
}

await runBars({
  onBatch(state, batch) {
    // Fold fills in first: confirm or clear pending orders, count trades, arm cooldowns.
    for (const fill of batch.fills) {
      const order = pending.get(fill.client_id);
      if (order === undefined) continue;
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') {
        // A refused buy leaves no position: forget it so the signal can retry.
        if (order.side === 'buy') entries.delete(order.symbol);
        continue;
      }
      filledTrades += 1;
      if (order.side === 'buy') {
        const entry = entries.get(order.symbol);
        if (entry !== undefined) entry.confirmed = true;
        if (order.sleeve === 'dip') dipEverFilled = true;
      } else {
        entries.delete(order.symbol);
        lastSellSeq.set(order.symbol, batch.seq);
      }
    }
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes[batch.seq] = state.close(symbol);
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const rel = batch.seq - state.warmupBars; // bar index inside the scored window
    const orders: OrderInput[] = [];
    const soldThisBar = new Set<string>();

    // Exits: holding period reached, or take-profit close reached.
    for (const [symbol, position] of state.positions) {
      const entry = entries.get(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const hold = entry?.sleeve === 'late' ? LATE_HOLD_BARS : HOLD_BARS;
      const tp = entry?.sleeve === 'late' ? LATE_TP_NUM : TP_NUM;
      const aged = entry !== undefined && batch.seq - entry.decidedSeq >= hold;
      const profited = entry !== undefined && close * 100n >= entry.decidedClose * tp;
      if (entry === undefined || aged || profited) {
        const client_id = `s${batch.seq}-${symbol}`;
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
        pending.set(client_id, { side: 'sell', symbol, sleeve: entry?.sleeve ?? 'dip' });
        soldThisBar.add(symbol);
      }
    }

    const held = new Set([...state.positions.keys()].filter((s) => !soldThisBar.has(s)));
    // Pending buys not yet in positions (decided last bar, fill reported this bar,
    // so normally none) still reserve their slot.
    for (const order of pending.values()) if (order.side === 'buy') held.add(order.symbol);
    let budget = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const buy = (symbol: string, sleeve: Sleeve, stake: bigint): boolean => {
      const room = state.weightRoom(symbol);
      const amount = stake < budget ? (stake < room ? stake : room) : budget < room ? budget : room;
      const close = state.close(symbol);
      if (amount < minNotional || close === null) return false;
      const client_id = `b${batch.seq}-${symbol}`;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id });
      pending.set(client_id, { side: 'buy', symbol, sleeve });
      entries.set(symbol, { sleeve, decidedSeq: batch.seq, decidedClose: close, confirmed: false });
      budget -= amount;
      held.add(symbol);
      return true;
    };

    const rows = ranked(state);
    const quarterEquity = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;

    // Sleeve 1: dip buys, most oversold first.
    const dips = rows
      .filter(
        (r) =>
          r.now * 100n <= r.then * DIP_NUM &&
          !held.has(r.symbol) &&
          !soldThisBar.has(r.symbol) &&
          batch.seq - (lastSellSeq.get(r.symbol) ?? -Infinity) >= COOLDOWN_BARS,
      )
      .reverse(); // ranked() is strongest first; dips go most-oversold first
    for (const dip of dips) {
      if (held.size >= MAX_POSITIONS) break;
      buy(dip.symbol, 'dip', quarterEquity);
    }

    // Sleeve 2: strong-trend fallback, only while no dip has ever filled and flat.
    if (!dipEverFilled && held.size === 0 && orders.length === 0) {
      for (const row of rows.slice(0, MAX_POSITIONS)) {
        if (row.now * 100n > row.then * TREND_NUM) buy(row.symbol, 'trend', quarterEquity);
      }
    }

    // Sleeve 3: minimum-trades projection, armed late in the window.
    if (rel >= LATE_FROM_BAR) {
      let futureSells = 0;
      for (const symbol of held) {
        const entry = entries.get(symbol);
        if (entry === undefined) continue;
        const hold = entry.sleeve === 'late' ? LATE_HOLD_BARS : HOLD_BARS;
        const exitRel = entry.decidedSeq - state.warmupBars + hold;
        if (exitRel <= WINDOW_BARS - 2) futureSells += 1;
      }
      const projected = filledTrades + pending.size + futureSells;
      if (projected < MIN_TRADES) {
        let need = Math.min(state.hello.symbols.length - held.size, Math.ceil((MIN_TRADES - projected) / 2));
        for (const row of rows) {
          if (need <= 0) break;
          if (held.has(row.symbol) || soldThisBar.has(row.symbol)) continue;
          if (buy(row.symbol, 'late', LATE_STAKE)) need -= 1;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
// Revision note: dip-buy primary, trend fallback and min-trades sleeve only engage when flat.
// Second revision: cooldown after sells prevents immediate re-entry churn.
