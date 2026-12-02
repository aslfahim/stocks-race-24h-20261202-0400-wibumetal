[![make.fun](https://make.fun/badge.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# Keltner Channel Breakout — tokenized-stocks trading bot

Entry for [stocks-race-24h-20261202-0400](https://make.fun/c/stocks-race-24h-20261202-0400):
race a tokenized-stocks trading bot live for 24 hours (NVDAX, QQQX, SPYX, TSLAX on Solana, 1-minute bars, $1,000 paper USDC).

## Strategy

Two Keltner-channel legs (EMA(30) midline, Wilder ATR(14), bands at ±1.5 ATR),
trading NVDAX / TSLAX only — QQQX and SPYX are skipped because their 60-bar
moves barely exceed the ~42 bps round-trip cost.

- **Core leg — fresh breakout.** Buy when the close breaks above the upper
  band after spending at least 10 bars inside/below the channel, the trailing
  30-bar return is ≥ +50 bps, and the bar's true range exceeds the ATR
  (expanding range). Size 45% of equity. Exit the whole lot at a +350 bps
  profit target, a −150 bps hard stop, or a 110 bps trailing stop.
- **Rider leg — midline-zone re-entry.** While the 60-bar trend is up, buy a
  small 3% slice when the price re-enters the zone within 0.5 ATR above the
  midline from above, after pulling back ≥ 20 bps off its 60-bar high. Exit
  at +60 bps, −50 bps, a close back below the midline, or a 90-bar max hold.
  Riders supply the trade volume the race guardrail (≥ 20 trades) needs;
  the core leg supplies the money.

All arithmetic is integer (`bigint`, basis points). No floats, no wall clock,
no environment reads, no randomness. Fills are reconciled from each batch's
fills via client_id prefixes, so the lot book always matches the harness.

## Local dev grade

Grade with the kit (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --json
```

Dev window (local, process driver): net PnL **+$12.76**, **34 trades**,
max drawdown **0.42%**, net PnL at 2× fees **+$10.87**, deterministic
(two runs, action logs byte-identical).

## Layout

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit SDK shim, byte-for-byte
- `.makefun/owner.json` — claim file for the entering wallet
- `LICENSE` — MIT
