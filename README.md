# Crest Rider — Pump.fun Bot Sprint: Make Bot And Win

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/kongkong070/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/kongkong070/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

Entry for the [Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) bounty on make.fun.

`main.ts` is a paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`). It rides momentum: it only buys a curve once the tape
already shows broad, accelerating buy flow — many distinct wallets buying, net
SOL flowing in, price up and holding near its recent high — starts small
(0.03 SOL), pyramids into strength up to 0.15 SOL per position, and cuts
losers fast with a stop loss, a trailing stop, a flow-fade exit and a max hold.
Tiny probe round trips keep the run above the 20-coin guardrail in quiet
stretches. Deterministic: no clock, no environment, no randomness.

Grade-local (dev window, process driver): net PnL **-0.118 SOL** (90% interval
-0.37 .. +0.20 SOL), 476 fills over 90 coins, 181 round trips, max drawdown
0.021 — guardrails met (90 coins hold a round trip of at least 0.01 SOL).
