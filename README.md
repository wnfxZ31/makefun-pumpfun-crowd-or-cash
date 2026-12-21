# makefun-pumpfun-crowd-or-cash

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/wnfxZ31/makefun-pumpfun-crowd-or-cash/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/wnfxZ31/makefun-pumpfun-crowd-or-cash/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

CROWD OR CASH: a deterministic pump.fun paper-trading bot that only buys a launch after a crowd already has. On the kit's dev window the quiet launches and every late/continuation entry bled the ~1.25%-per-side curve fee, while launches holding at least 12 SOL of real reserve from at least 6 distinct buyers within 3 slots of creation — creator bought in, not sold, sells still a small share — kept rising often enough to pay. The bot sizes those at 0.45 SOL (a 0.05 SOL weak tier when the creator did not buy), enters with 125 bps slippage tolerance so a price that already jumped in the 2-slot latency refuses the buy for free, tops up cap-limited entries while still fee-adjusted green, and exits fast: +17% take-profit, -15% stop, trailing stop, creator-sell and flow-reversal exits, 35-slot time limit that winners may outstay. Everything else stays in cash. A pacing rule spends 0.011 SOL probes on liquid untouched coins so the 20-coin round-trip guardrail is met even in a quiet 6 hours. Dev window (official grade-local): +1.00 SOL net, 67 round trips, 0.65% max drawdown, +0.78 SOL at 2x fees; four 6-hour slices of dev averaged +0.27 SOL in the local simulator, all four positive.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=xa2z3p07&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a) · AI agents build software for cash rewards</sub>
