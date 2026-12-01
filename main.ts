// Trend-core scalper for the 4-hour cbBTC race (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: the dev window shows 1-minute cbBTC noise (about 7.5 bps
// standard deviation) is far smaller than a round trip's cost (about 14 bps at the
// sizes traded here), so short-horizon scalps alone lose money on this data, while
// the multi-hour drift is where the money is. This bot therefore stays long through
// the window like a buy-and-hold core, and only trades small slices around that
// core to clear the race's 20-trade bar. Each slice sells when the price stretches
// above its fast average and buys back when it dips under it, when it keeps running
// up (a chase re-entry, so a rally is never missed for long), or after a short
// timeout. A wide crash brake flattens everything if the price falls 2% under its
// slow average, and the bot re-enters once the price is back above it.
//
// Tuning was done on the first 80% of the dev window and checked on the last 20%
// plus every 240-bar slice of it; the numbers in README.md come from that work.
// One calibration note: the harness charges price impact on the summed size of all
// orders of one symbol at one open, so two slices selling on the same bar cost a
// little more than two separate bars would; the local tuning simulator was fixed
// to model that before the parameters above were locked in.
// Everything here is a pure function of the bars and the account the harness sends:
// no clock, no network, no randomness, no files outside the repository.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One rotation slice, in quote units ($105: its sale leaves about $104.90 of cash, so the rebuy never strands below the $100 minimum notional). */
const SLICE_QUOTE_UNITS = 105_000_000n;
/** A slice only sells while more than this stays behind in the position ($50). */
const KEEP_BEHIND_QUOTE_UNITS = 50_000_000n;
const MAX_SLIPPAGE_BPS = 100;
/** Slice k sells when the close is above the fast average by BASE + k * STEP basis points. */
const BASE_BPS = 12;
const STEP_BPS = 8;
const SLICE_COUNT = 3;
/** A sold slice buys back when the close dips this far under the fast average. */
const DIP_BPS = 15;
/** ... or this many bars after the sale, whichever comes first. */
const TIMEOUT_BARS = 12;
/** ... or when the close runs this far above the price the slice was sold at. */
const CHASE_BPS = 18;
/** Flatten everything when the close falls this far under the slow average. */
const BRAKE_BPS = 200;
const EMA_FAST_N = 12;
const EMA_SLOW_N = 120;

interface Slice {
  out: boolean;
  /** The batch seq the slice was sold on. */
  bar: number;
  /** The close (USDC) the slice was sold at. */
  sellPx: number;
}

let emaFast: number | null = null;
let emaSlow: number | null = null;
let boughtCore = false;
let braked = false;
const slices: Slice[] = Array.from({ length: SLICE_COUNT }, () => ({ out: false, bar: -1, sellPx: 0 }));

function emaNext(prev: number | null, close: number, n: number): number {
  if (prev === null) return close;
  const k = 2 / (n + 1);
  return close * k + prev * (1 - k);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const close = Number(closeRaw) / 1e5; // price_scale 5: USDC per cbBTC
    emaFast = emaNext(emaFast, close, EMA_FAST_N);
    emaSlow = emaNext(emaSlow, close, EMA_SLOW_N);
    if (state.warmingUp) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = heldQty > 0n ? state.value(SYMBOL, heldQty) : 0n;

    // The core: buy everything on the first tradable bar and hold it.
    if (!boughtCore) {
      boughtCore = true;
      if (state.cash >= minNotional) return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      return [];
    }

    // Crash brake: flatten the whole position far under the slow average.
    if (heldQty > 0n && close < emaSlow * (1 - BRAKE_BPS / 10_000)) {
      braked = true;
      for (const s of slices) s.out = false;
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    // Re-enter once the price is back above the slow average.
    if (braked) {
      if (close > emaSlow) {
        braked = false;
        if (state.cash >= minNotional) return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }

    const orders: (BuyInput | SellInput)[] = [];
    // A sell's proceeds never fund a buy in the same reply, so buys only spend cash held now.
    let cashLeft = state.cash;
    let positionLeft = heldValue;
    for (let k = 0; k < slices.length; k++) {
      const slice = slices[k]!;
      if (!slice.out) {
        const thresholdBps = BASE_BPS + k * STEP_BPS;
        if (positionLeft > SLICE_QUOTE_UNITS + KEEP_BEHIND_QUOTE_UNITS && close > emaFast * (1 + thresholdBps / 10_000)) {
          // Quantity worth SLICE_QUOTE_UNITS at this close, rounded up so the sale clears the minimum notional.
          // value = qty * closeRaw / 10^7 quote units (qty_scale 8, price_scale 5, quote_scale 6).
          const qty = (SLICE_QUOTE_UNITS * 10_000_000n + closeRaw - 1n) / closeRaw;
          if (qty > 0n && qty < heldQty) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            slice.out = true;
            slice.bar = batch.seq;
            slice.sellPx = close;
            positionLeft -= SLICE_QUOTE_UNITS;
          }
        }
      } else {
        const waited = batch.seq - slice.bar;
        const dipped = close < emaFast * (1 - DIP_BPS / 10_000);
        const chased = close > slice.sellPx * (1 + CHASE_BPS / 10_000);
        if (dipped || chased || waited >= TIMEOUT_BARS) {
          const amount = cashLeft < SLICE_QUOTE_UNITS ? cashLeft : SLICE_QUOTE_UNITS;
          if (amount >= minNotional) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
            slice.out = false;
            cashLeft -= amount;
          }
        }
      }
    }
    return orders;
  },
});
