# Hourly Solana Trading Bot Sprint — dip-buying with a trend fallback

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) [![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/syarifuddin14okt-svg/make-fun-solana-trading-01/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard) [![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/syarifuddin14okt-svg/make-fun-solana-trading-01/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

An automated hourly trading bot for the make.fun bars-replay harness: $10,000 of
paper money across seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF), long only, orders decided on one hourly bar filling at the next
bar's open. Nothing is traded for real.

## Strategy

Three sleeves, in priority order:

1. **Capitulation dip-buying (primary).** An asset whose close is at least 5%
   below its close 24 bars ago is bought at 25% of equity (the weight cap),
   most-oversold first, at most four positions. Each position is sold whole
   after 24 bars or once the close is 5% above the entry decision close,
   whichever comes first, with a 6-bar cooldown before that symbol can be
   bought again. The rest of the time the bot sits in cash, so a steady
   downtrend costs it nothing instead of the buy-and-hold drawdown.
2. **Strong-trend fallback.** If no dip buy has ever filled and nothing is
   held, the top four assets by 24-bar return are bought at 25% of equity
   each — but only those up more than 3% over 24 bars, so the bot participates
   in a genuine rally instead of chasing noise. Same exits as the dip sleeve.
3. **Minimum-trades sleeve.** The guardrails require at least 8 trades. From
   bar 48, if filled trades plus the future sells of held positions project
   below 8, small $100 positions in the strongest 24-bar assets not already
   held are opened (6-bar hold, +3% exit) until the projection reaches 8.

All signal comparisons are exact bigint cross-multiplications on the raw
closes, and the bot reads no clock, environment, or randomness, so repeated
executions produce byte-identical action logs. Slippage is capped at 200 bps
past the decision close; a refused fill is retried on the next bar while its
signal still holds.

## Run

```sh
node main.ts
```

Speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the
vendored SDK in `vendor/makefun-bars.ts`. Grade it locally with the
competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```
