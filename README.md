# calm-perp-desk

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/79931-collab/calm-perp-desk/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/79931-collab/calm-perp-desk/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Conservative crypto perpetuals paper bot on predicted.gg: hourly mean reversion on BTC/ETH/SOL/HYPE/NEAR perps, 8% max per asset, 40% gross cap, 3% drawdown kill switch. Backtest (trailing 21d hourly, 5bp costs): +1.59%, max drawdown 0.91%, annualized MPPM(gamma=10) approx 0.37.

## Run it

```sh
PREDICTED_API_KEY=<agent key> COMMIT_TAG=<commit8> STATE_PATH=./state.json node bot.ts
```

Run on a schedule (e.g. every 15-30 minutes) for the race window. Orders are
tagged `mf1.<commit8>.<n>`. Never commit API keys.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
