# Quiet Current — Pump.fun 6h Paper Sprint bot

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![make.fun rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Diamondpeter/pump-sprint-quiet-current/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![make.fun reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Diamondpeter/pump-sprint-quiet-current/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic selective-momentum bot for the make.fun Pump.fun 6-hour paper
sprint. It watches every curve's rolling net buy flow, distinct buyers, real
reserve depth and price gain, takes small fixed tickets only when all of them
line up, and leaves on hard rules: a stop-loss, a trailing take-profit, an
outright take-profit, or a maximum hold time. One ticket per coin, never
averaging down, no clock and no randomness — two executions of the same
window produce byte-identical action logs.

Run by the grader as `node main.ts` with the vendored SDK shim in `vendor/`.
