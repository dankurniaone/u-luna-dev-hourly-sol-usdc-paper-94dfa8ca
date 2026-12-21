# Hourly SOL/USDC paper bot

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/dankurniaone/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/dankurniaone/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Entry for the [Hourly SOL/USDC Paper Trading Challenge on make.fun](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca). Paper money only, hourly bars, 72-hour final window.

The final window gives no warm-up history, so the bot cannot wait a day for a trend signal to settle. It starts 82% invested, split equally across the seven symbols, which keeps it close to buy-and-hold if the market runs up straight away. From there one signal drives exposure: twice the EMA6/EMA24 gap of an equal-weight index, plus the index's 24-hour return. Exposure is 0.45 + 14 × signal when the signal is positive and 0.45 + 5.5 × signal when it is negative, so it gets fully invested quickly in an uptrend and steps back more gradually in a downtrend. A sharp 3-hour drop cuts exposure to at most 30%, and a 6-hour bounce during a downtrend adds a little back, since the recovery is where defensive bots usually give their gains back. Inside whatever exposure the signal allows, weights lean toward the symbols with the best 12-hour return, capped at 25% each.

Turnover is where hourly bots bleed. At 15 bps a side, rebalancing seven symbols every bar costs more than the signal earns, so this one checks every second bar, only trades when a symbol sits more than 5% of equity away from its target, and skips trades under 1.5% of equity. That hysteresis was worth more in testing than any signal tweak.

On the dev window (136 hourly bars, a broad downtrend) it lost less than buy-and-hold while trading 42 times with a max drawdown around 6%. That says the defense works on that window. It says nothing about the final window, which is a different 72 hours and could just as easily trend up, where the same caution costs money. The parameters were picked for behaviour across sub-windows and synthetic up, down and chop paths, not for the best dev number.

`main.ts` is the whole bot. It speaks the bars-replay line protocol directly, Node standard library only, no dependencies.
