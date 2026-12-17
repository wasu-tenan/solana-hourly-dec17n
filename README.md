# Solana Hourly — Breadth-Gated Trend Allocator

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/wasu-tenan/solana-hourly-dec17n/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/wasu-tenan/solana-hourly-dec17n/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

A causal, deterministic hourly trading bot for the make.fun `solana-bars-1h`
replay: 7 Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
long only, 25% max weight per symbol, scored on net PnL over a 72-hour
forward window against an equal-weight buy-and-hold baseline.

## Strategy

- **Starter basket** — 35% across the liquid majors (SOL, WETH, JITOSOL, RAY)
  for the first few bars, so a cold start does not miss an immediate rally.
- **Breadth regime filter** — exposure scales from 10% to 95% with the share
  of symbols above their slow (24h) EMA with positive 18h momentum; cash is
  the position when the tape falls.
- **Volatility-scaled selection** — top 4 names by a vol-normalised blend of
  18h momentum and 8h/24h EMA trend, sized inverse to 24h realised vol,
  capped at 25% each.
- **Washout rider** — a 10% mean-reversion slot for a >1.6σ 3-hour drop whose
  trend is intact, only while breadth is not collapsing.
- **Drawdown brake** — exposure scales down beyond a 6% equity drawdown.
- **Fee discipline** — rebalance every 6 bars, 5% weight quantisation, 4%
  no-trade band; at 15 bps a side, hourly churn is a tax, not alpha.

No parameters were fitted bar-by-bar to the dev window; the design uses a
handful of round numbers chosen for robustness on an unseen 72-hour window.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  vendored byte-identical as the kit instructs.

## Local check

Grade on the kit's dev window with the kit CLI:

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo>
```
