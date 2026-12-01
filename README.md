# Trend-core scalper — btc-race-4h-20261201-1000

A trading bot for the make.fun competition `btc-race-4h-20261201-1000`: it trades
Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, long-only, starting
from $1,000 of paper money, speaking `agent-fun/bars-replay/v1`.

## How it works

The dev window shows that 1-minute cbBTC noise (about 7.5 bps standard deviation)
is far smaller than a round trip's cost (about 14 bps at the sizes traded here),
so short-horizon scalps alone lose money on this data, while the multi-hour drift
is where the money is. The bot therefore:

1. **Core — buy and hold.** It buys the full $1,000 on the first tradable bar and
   holds it to the end of the window, capturing the drift.
2. **Rotation slices — trade just enough to clear the bar.** Three slices of $105
   sell when the close stretches above the 12-bar exponential average (by 12, 20,
   and 28 bps) and buy back when the close dips 15 bps under that average, when
   it keeps running 18 bps above the sale price (a chase re-entry, so a rally is
   never missed for long), or after 12 bars. This keeps the bot above the race's
   20-trade minimum in every 240-bar slice of the dev window (23–46 trades).
3. **Crash brake.** If the close falls 200 bps under the 120-bar exponential
   average, the whole position is flattened; the bot re-enters once the price is
   back above that average.

Everything is a pure function of the bars and the account the harness sends: no
clock, no network, no randomness, no files outside the repository. The only
dependency is the kit's protocol shim, vendored byte-for-byte in `vendor/`.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, copied
  byte-for-byte from the competition kit (`sdk/makefun-bars.ts`).
- `LICENSE` — MIT.

## Local results

Full-window numbers are from the kit's own grader
(`grade-local --driver process`); the window splits and per-slice counts are from
a local Python replica of the documented fill model, which reproduces the
grader's full-window PnL to within $0.39 (sim +$7.98 vs grader +$8.37) and its
trade count exactly (207).

| Metric | Value |
|---|---|
| Net PnL (full 1440-bar dev window, grader) | +$8.37 |
| Net PnL, first 80% (tuning window, sim) | +$1.34 |
| Net PnL, last 20% (hold-out, untouched during selection, sim) | +$3.33 |
| Trades (full window) | 207 |
| Trades per 240-bar slice (min / mean, sim) | 23 / 35.5 |
| Max drawdown | 3.48% |
| Fees paid | $9.45 |
| Rejected orders | 0 |
| Determinism (two grades, action-log sha256) | identical |

Baselines on the same dev window, for comparison: buy-and-hold +$25.32 (1 trade),
momentum +$19.38 (1 trade), hold-cash $0.00, rsi-bollinger −$13.57,
adx-momentum −$53.91, ema-cross −$74.32. Buy-and-hold earns more, but with 1 trade
it cannot meet the race's 20-trade bar; this bot trades the drift for frequency
and still finishes the dev window in profit.

## Reproduce

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
