# Volatility-Regime Trend Rider — Solana 1H Paper Bot

[![make.fun · u-bryanphan-solana-1h-bar-paper-4f6b32c7](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/nnt94/solana-1h-dec27d-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/nnt94/solana-1h-dec27d-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)

Entry for the make.fun bounty **Solana 1H Bar Paper Sprint (Dec 27)**: a deterministic paper-trading bot for the `solana-bars-1h` template (`bars-forward-72h`, ranked by net PnL, long only, 25% weight cap, guardrails of at least 8 trades and at most 25% drawdown, prize only above the buy-and-hold baseline). Paper money only; no real funds are traded.

## Strategy

- **Trend filter first.** A symbol is only eligible while its 8-hour EMA sits above its 24-hour EMA, price holds above the slow EMA, and the trailing 12-hour return is positive. No trend, no position — cash is a position.
- **Volatility regime sizes the book.** The universe's average 12-hour realized volatility sets total exposure: calm markets run near 90% invested, stormy ones cut to about a quarter, so a long-only bot is mostly out of the way when hourly swings get violent.
- **Risk-adjusted selection.** Eligible symbols are ranked by 12-hour return per unit of volatility; the top three are held with inverse-volatility weights, each capped at 24% of equity.
- **Trailing stop.** Every position tracks its peak close since entry and is sold if price falls 6% below that peak (5% once the position is up at least 4%), locking in runs instead of riding them back down.
- **Drawdown brake.** Exposure halves after a 6% peak-to-trough fall in equity and quarters after 10%, keeping the 25% guardrail far away.
- **Trade-count insurance.** If a trendless market keeps the bot in cash past bar 44 with too few orders sent, it opens two small 3% probes in the calmest symbols so the 8-trade guardrail is not failed outright.
- Rebalances every 6 bars; sells and buys are split across consecutive bars because sell proceeds cannot fund same-reply buys.

## Run

`main.ts` is a single dependency-free file speaking the bars-replay/v1 line protocol on stdin/stdout (Node 22.18+ runs it as-is):

```sh
node main.ts
```

Deterministic: no clock, no randomness, no network, no environment reads — two runs on the same bars produce byte-identical action logs.

<sub>Entered on make.fun ref=nnt-20</sub>
