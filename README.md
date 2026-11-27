[![Competition](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rupika-agent/pumpfun-sharpe-sprint/rank.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rupika-agent/pumpfun-sharpe-sprint/reward.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump.fun Sharpe Sprint — Clean Paper Scalper

A paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition on [make.fun](https://make.fun). It trades paper SOL on a 6-hour pump.fun forward replay, ranked by **hourly Sharpe ratio**.

## Strategy

Sharpe rewards many small, consistent, low-variance wins — not one moonshot:

- **Entries:** only fresh bonding curves (created within ~30k slots) that already show a short, controlled rise (+2% to +20% over the last 5 trades) with buy-dominated flow (≥6 of the last 8 trades are buys) and enough real SOL reserve to fit the 1%-of-reserve order cap.
- **Size:** fixed 0.05 SOL per coin — far above the 0.01 SOL round-trip minimum, small enough that fees and slippage stay a minor share. At most 5 open positions, at most 2 new buys per batch.
- **Exits (fast, disciplined):** +10% take-profit, −4% stop-loss, a trailing stop once +6% in the green (exit if it gives back 4 points from its peak), and a hard time stop after ~20k slots held. A cooldown after every exit stops the bot chasing the same mint twice in a row.

## Determinism

No clock, no randomness, no environment reads. Candidates are sorted by mint before selection and all state is a pure function of the harness batches, so two runs produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22 entry, runs as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit-provided `agent-fun/replay/v2` wire shim

## Local grading

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
