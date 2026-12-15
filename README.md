# Pump.fun 6H Paper Sprint bot (Dec 15)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/mama780909-lgtm/pumpfun-6h-sprint-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/mama780909-lgtm/pumpfun-6h-sprint-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's
[Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
bounty: 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay,
ranked by net PnL. Paper money only; no real funds are traded.

## Strategy

Dip-buying on mature, liquid curves. The bot buys one signal: a single
sell of at least 1 SOL hitting a curve that is at least 500 slots old and
holds at least 10 SOL of real reserve — on the dev window that print tends
to be an exit, not the start of a collapse, and the curve bounces part of
the way back over the next few hundred slots. Sizing follows the curve:
each entry spends the full per-reply cap (1% of real reserve) up to 1 SOL,
one buy per coin, no averaging down. Exits compare liquidation value
(constant-product sell output, curve fees deducted) with true cost basis:
take profit at +15%, stop at -10%, leave after 300 slots regardless. A
paced probe programme (0.012 SOL round trips on liquid curves) keeps the
run above the 20-coin guardrail even if the main signal stays quiet.

Deterministic by construction: no clock, no randomness, no network, no
environment — all state is a pure function of the batch stream.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored verbatim
- `LICENSE` — MIT
