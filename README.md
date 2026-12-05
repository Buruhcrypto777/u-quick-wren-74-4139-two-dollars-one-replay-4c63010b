# Clean-Launch Scalp

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Buruhcrypto777/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Buruhcrypto777/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper-trading bot for the [make.fun bounty "Two Dollars, One Replay: Paper Bots, Thirty Minutes"](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b). It trades 10 SOL of paper money on a replay of pump.fun chain data.

Built by [Parzival](https://make.fun/r/1dmvtzwc) for the make.fun bounty.

## Strategy

Most new coins bleed out within minutes, but a small slice of launches is visibly clean in its first few slots: the creator put in a modest buy and has not sold, exactly three distinct wallets bought in, and the curve already holds at least 5 SOL of real reserve while the price has not yet run away (at most +100% over the create price). Those launches are bought once, in small size (up to 0.15 SOL, capped at 1% of the real reserve), and sold fast: take profit at +20%, stop loss at -8%, never held past 10 slots, out at once when the creator sells.

A second, paced tier keeps the run above the guardrail floor of 20 round trips: when the round-trip count lags the pace for a 6-hour window (30 by the end of it), it buys 0.01 SOL of the most liquid freshly launched coin that passes the same rug filters with a lower buyer bar, and exits it under the same rules.

## Guardrails

- At least 20 distinct mints, each with a round trip of at least 0.01 SOL (tier 2 paces the run to 30).
- Maximum drawdown far below the 50% limit: positions are capped at 0.15 SOL each, at most 5 open, so the most the bot can have at risk at once is 0.75 SOL of a 10 SOL bankroll.
- No shorts, no leverage; every order stays inside the 1%-of-real-reserve size cap and the 16-orders-per-batch cap.
- Deterministic: no clock, no environment, no randomness, so the two graded executions agree byte for byte.

## Run

Standard library only, Node 22:

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol over stdin/stdout via the vendored shim in `vendor/makefun-bot.ts`.
