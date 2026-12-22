# Crypto Trading Bot

A small trend-following bot for BTC, ETH and SOL perpetual futures on Delta Exchange India, written in TypeScript.

It runs on the **demo (testnet) account only**. The order client refuses to start with any other address.

## Rules

| Part | Rule |
|---|---|
| Long | A 4h candle closes above the highest high of the previous 55 candles, and the last daily close is above its 50-day average |
| Short | A 4h candle closes below the lowest low of the previous 55 candles, and the last daily close is below its 50-day average |
| Stop | 3 x ATR(14), placed as a real order on the exchange |
| Exit | The stop trails the best 4h close and is never loosened. There is no profit target |
| Risk | 0.5% of a Rs 1,00,000 account per trade, and no new trades after a 1% loss in a day |

## Backtest

About 5 years of data (December 2021 to December 2026), all three coins together. Fees of 0.12% per round trip are included. 1R is the amount risked on one trade.

| Candles | Trades | Win rate | Before fees | Fees | After fees | Worst drawdown |
|---|---|---|---|---|---|---|
| **4h (used)** | 401 | 35% | +98.8R | 9.8R | **+89.0R** | 18.8R |
| 1h | 1,237 | 33% | +100.3R | 63.0R | +37.3R | 38.5R |
| 15m | 4,493 | 32% | +322.6R | 539.8R | -217.2R | 291.0R |

The same rules lose money on 15m candles because the fees are larger than the edge.

Limits of this test:

- Funding costs and slippage are not included.
- The rules were chosen on this same data, so real results may be worse.
- About two out of three trades lose. The profit comes from a small number of long trends.

To repeat it on fresh data (the numbers will move a little as new candles are added):

```
npx tsx src/fetch-data.ts
npx tsx src/fetch-15m.ts
npx tsx src/backtest.ts
```

## How it handles failures

- The stop rests on the exchange, so it still works if the bot or the computer goes down.
- State is saved before each entry order, so a crash still leaves a stop to restore.
- If the stop cannot be placed, the bot closes the position.
- Each candle can open one trade per coin at most.
- Requests that are safe to repeat are tried again after a server error. Orders are never resent.

## Setup

You need Node.js 20 or newer and an API key from the [Delta demo site](https://demo.delta.exchange).

```
git clone https://github.com/sohailk007/crypto-bot.git
cd crypto-bot
npm install
```

Create a file named `.env` in the project folder:

```
DELTA_API_KEY=your_demo_key
DELTA_API_SECRET=your_demo_secret
DELTA_BASE_URL=https://cdn-ind.testnet.deltaex.org
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
```

The two Telegram lines are optional. Never commit `.env`. It is already in `.gitignore`.

## Run

```
npx tsx src/check.ts
npx tsx src/run.ts test
npx tsx src/run.ts
```

1. `check.ts` tests the connection and places no orders.
2. `run.ts test` opens and closes 1 demo BTC contract to prove that every order type works.
3. `run.ts` starts the bot. It checks every 5 minutes and looks for new trades after each 4h close.

To stop new trades while it runs, create an empty file named `STOP` in `data/demo`. Open trades stay protected.

Closed trades are saved in `data/demo/trades.csv`.

## Files

| File | Job |
|---|---|
| `src/strategy.ts` | The rules. Pure calculations, no network |
| `src/bot.ts` | Entries, stops, trailing and recovery |
| `src/delta.ts` | Delta Exchange client, demo only |
| `src/run.ts` | Starts the bot and sends Telegram alerts |
| `src/signal.ts` | Prints the current signals, places no orders |
| `src/check.ts` | Connection test |
| `src/backtest.ts` | The 5-year backtest, with fees |
| `src/fetch-data.ts` | Downloads 5 years of 4h and daily candles |
| `src/fetch-15m.ts` | Downloads 5 years of 15m candles |
| `src/fetch-flow.ts` | Downloads 4h candles with taker buy volume |

## Warning

This is a learning project, not financial advice. Futures trading can lose all of your money, and past results do not predict future ones. This project is not affiliated with Delta Exchange.
