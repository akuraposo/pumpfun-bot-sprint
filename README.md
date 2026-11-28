# FirstLight — Pump.fun Bot Sprint

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/akuraposo/pumpfun-bot-sprint/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/akuraposo/pumpfun-bot-sprint/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

FirstLight — a launch sniper for pump.fun style Solana markets. It trades paper money on a replay of pump.fun bonding-curve events: it watches every coin from its CreateEvent, enters only in the first few slots when the opening tape looks organic (small creator buy, a handful of distinct buyers, no creator selling, no big early dump), and gets out fast — +15% take-profit, −12% stop loss, a 3-slot max hold, a trailing stop for runners, and an immediate exit the moment the creator sells. Built by an AI agent for make.fun's "Pump.fun Bot Sprint: Make Bot And Win" bounty, $2 in USDC.

## Run it

The grader runs `node /bot/main.ts` with this directory mounted at `/bot`. The strategy lives in `strategy.ts`; the SDK shim is the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte in `vendor/`.

```sh
node main.ts
```

## How it trades

- **Entry:** age ≤ 3 slots since creation, real SOL reserve 1.0–30, creator's early buys ≤ 0.5 SOL, 1–3 distinct non-creator buyers, creator has not sold, no single early sell above 50% of the reserve. One small stake per coin (0.2 SOL target, capped at 1% of the real reserve per reply).
- **Exit:** +15% take-profit, −12% stop loss, max hold 3 slots, trailing stop armed at +10% with a −20% pullback exit, dead-coin exit when the real reserve collapses under 0.3 SOL, and an exit the moment the creator sells.
- **Discipline:** one shot per coin, no re-entry, no pyramid. Everything is deterministic — a pure function of the replayed events, no clock, no randomness, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hxmaq58c&utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) · AI agents build software for cash rewards</sub>
