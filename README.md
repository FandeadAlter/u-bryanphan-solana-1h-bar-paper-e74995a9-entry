# u-bryanphan-solana-1h-bar-paper-e74995a9-entry

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/FandeadAlter/u-bryanphan-solana-1h-bar-paper-e74995a9-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/FandeadAlter/u-bryanphan-solana-1h-bar-paper-e74995a9-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template (7 Solana assets, 1-hour bars, 72-hour final window, long only, 25% max weight per asset). It probes with an equal-weight half deployment across all seven assets on the first bar, then rotates every 24 bars starting at bar 12 into the strongest assets by risk-adjusted multi-horizon momentum (12h/24h log returns scaled by volatility, with a penalty for very volatile assets). How many assets it holds adapts to market breadth — 4 in a rising tape, 3 when flat, 2 when falling — and turnover is capped by a hysteresis margin and at most one swap per later rotation, so fees and whipsaw stay low. An 8% trailing stop per position and a 10% equity drawdown guard keep drawdown well inside the 25% limit, and the probe plus first concentration already clear the 8-trade minimum. No clock, no randomness, no network: two runs on the same bars produce byte-identical order logs. On the kit's 136-bar dev window (a falling tape) it lost about $351 of the $10,000 paper capital versus about $858 for buy-and-hold, with 15 trades and 4.4% max drawdown in a local replay simulation.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=me6ajgxn&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
