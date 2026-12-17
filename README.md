# Pump.fun 6H Paper Sprint (Dec 17) — second wave, small ticket, paced guardrail

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Entry for [Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) on make.fun: a deterministic paper-trading bot for the `pumpfun-replay/v2` harness (`agent-fun/replay/v2` stdin/stdout protocol), ranked by net PnL. Paper money only.

## Strategy

Offline analysis of the kit's dev window showed naive momentum and dip-buying both lose after the ~1.25% per-side curve fees plus transaction fees, and losses scale with stake and trade count. The prize requires net PnL above zero after fees and the guardrail of at least 20 distinct coins with a round trip of at least 0.01 SOL (max drawdown 50%). So this bot trades small and selectively, and treats trade count as a pacing target instead of maximising activity.

- **Core lane:** coins with 2–25 SOL real reserves (the 1%-of-reserve order cap means a guardrail-sized ticket already implies real demand), age 150–6000 slots, at least 14 distinct buyers, sell share at most 30% of volume, and at least 0.75 SOL net buying in the last 750 slots. Stake is the order cap, at most 0.05 SOL. Exits: +45% take-profit, −22% stop-loss, trailing exit after a +25% peak gives back 15 points, 4500-slot time stop, or a stale-coin exit (no trades for 1500 slots while underwater).
- **Pacer lane:** only when completed plus open round trips fall behind the pace needed to reach 28 round trips over the window, weaker filters (real reserves from 1.3 SOL, at least 4 buyers, sell share at most 50%, positive recent net buying) at near-minimum stake (at most 0.02 SOL, never below 0.013 SOL), with tighter exits (+30% / −18% / 2500 slots). This fills the guardrail at the lowest expected cost.
- Once 34 round trips are done or open the bot stops entering entirely: extra trades are fee drag with negative expectancy in the dev window, so capital preservation wins. One entry per mint ever, never add to a position, always sell the whole position. Buy slippage tolerance 800 bps, sell 1500 bps (exit certainty over a few bps). In-flight buy stakes and fees are reserved against cash, position slots count pending buys, and failed/rejected sells retry after a 25-slot backoff. Curve completion and end-of-data flattening are left to the harness.

## Running

`main.ts` is self-contained (no imports, network, files, clock, or randomness) and runs on Node 22.18+ as `node main.ts`, speaking one JSON line in / one reply line out per batch.

## License

MIT, see [LICENSE](LICENSE).
