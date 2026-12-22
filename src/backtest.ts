// Backtest of the bot's rules on 5 years of BTC, ETH and SOL candles, with fees.
//   npx tsx src/fetch-data.ts    4h and daily candles
//   npx tsx src/fetch-15m.ts     15m candles (optional, the 1h candles are built from them)
//   npx tsx src/backtest.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RULES, type Candle } from "./strategy.ts";

const COINS = ["BTCUSDT", "ETHUSDT", "SOLUSDT"];
const FEE = 0.0012; // round trip, as a share of the position value. Funding and slippage are not included.
const WARMUP = 320; // 4h candles skipped at the start, so every average is ready
const HOUR = 3600;
const DAY = 24 * HOUR;

type Result = { time: number; gross: number; fee: number }; // gross and fee are in R, 1R = the amount risked

function read(coin: string, interval: string): Candle[] | null {
  const file = join(process.cwd(), "data", `${coin}-${interval}-5y.csv`);
  if (!existsSync(file)) return null;
  return readFileSync(file, "utf8").trim().split(/\r?\n/).slice(1).map((line) => {
    const [time, open, high, low, close] = line.split(",");
    return { time: Date.parse(time) / 1000, open: Number(open), high: Number(high), low: Number(low), close: Number(close) };
  });
}

function toHourly(m15: Candle[]): Candle[] {
  const hours: (Candle & { count: number })[] = [];
  for (const c of m15) {
    const time = Math.floor(c.time / HOUR) * HOUR;
    const last = hours[hours.length - 1];
    if (last?.time === time) {
      last.high = Math.max(last.high, c.high);
      last.low = Math.min(last.low, c.low);
      last.close = c.close;
      last.count++;
    } else hours.push({ ...c, time, count: 1 });
  }
  return hours.filter((h) => h.count === 4); // complete hours only
}

// 1 when the last CLOSED daily candle is above its average, -1 when below, 0 when unknown.
function dailyTrend(bars: Candle[], daily: Candle[], seconds: number): number[] {
  let d = -1;
  return bars.map((bar) => {
    while (d + 1 < daily.length && daily[d + 1].time + DAY <= bar.time + seconds) d++;
    if (d < RULES.dailyBars - 1) return 0;
    let sum = 0;
    for (let i = d - RULES.dailyBars + 1; i <= d; i++) sum += daily[i].close;
    return Math.sign(daily[d].close - sum / RULES.dailyBars);
  });
}

function averageTrueRanges(bars: Candle[]): number[] {
  const ranges = bars.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)));
  return ranges.map((_, i) => {
    if (i < RULES.atrBars - 1) return NaN;
    let sum = 0;
    for (let k = i - RULES.atrBars + 1; k <= i; k++) sum += ranges[k];
    return sum / RULES.atrBars;
  });
}

function breakout(bars: Candle[], i: number): number {
  let upper = -Infinity;
  let lower = Infinity;
  for (let k = i - RULES.breakoutBars; k < i; k++) {
    upper = Math.max(upper, bars[k].high);
    lower = Math.min(lower, bars[k].low);
  }
  return bars[i].close > upper ? 1 : bars[i].close < lower ? -1 : 0;
}

function backtest(bars: Candle[], daily: Candle[], seconds: number, start: number): Result[] {
  const atr = averageTrueRanges(bars);
  const trend = dailyTrend(bars, daily, seconds);
  const results: Result[] = [];
  let i = Math.max(bars.findIndex((b) => b.time >= start), RULES.breakoutBars);
  while (i < bars.length - 2) {
    const side = breakout(bars, i);
    if (side === 0 || side !== trend[i] || !(atr[i] > 0)) {
      i++;
      continue;
    }
    const entry = bars[i + 1].open; // the candle that gave the signal has closed, so buy at the next open
    const risk = RULES.atrMultiple * atr[i];
    let best = bars[i].close;
    let stop = -side * Infinity;
    let exit: number | null = null;
    let k = i + 1;
    for (; k < bars.length - 1; k++) {
      const level = best - side * RULES.atrMultiple * atr[k - 1]; // uses closed candles only
      stop = side > 0 ? Math.max(stop, level) : Math.min(stop, level); // never loosened
      if (side > 0 ? bars[k].low <= stop : bars[k].high >= stop) {
        exit = side > 0 ? Math.min(stop, bars[k].open) : Math.max(stop, bars[k].open); // a gap fills at the open
        break;
      }
      best = side > 0 ? Math.max(best, bars[k].close) : Math.min(best, bars[k].close);
    }
    if (exit === null) break; // still open when the data ends, so it is not counted
    results.push({ time: bars[i + 1].time, gross: (side * (exit - entry)) / risk, fee: (FEE * entry) / risk });
    i = k;
  }
  return results;
}

function report(name: string, results: Result[]) {
  let gross = 0, fees = 0, wins = 0, total = 0, peak = 0, drawdown = 0;
  for (const r of [...results].sort((a, b) => a.time - b.time)) {
    const net = r.gross - r.fee;
    gross += r.gross;
    fees += r.fee;
    total += net;
    if (net > 0) wins++;
    peak = Math.max(peak, total);
    drawdown = Math.max(drawdown, peak - total);
  }
  const cells = [results.length, `${((100 * wins) / results.length).toFixed(0)}%`, ...[gross, fees, total, drawdown].map((x) => x.toFixed(1))];
  console.log(name.padEnd(14) + cells.map((c) => String(c).padStart(10)).join(""));
}

const all: Record<string, Result[]> = { "4h": [], "1h": [], "15m": [] };
console.log("Results in R. 1R = the amount risked on one trade.\n");
console.log("".padEnd(14) + ["trades", "win rate", "before", "fees", "after", "drawdown"].map((c) => c.padStart(10)).join(""));
for (const coin of COINS) {
  const h4 = read(coin, "4h");
  const daily = read(coin, "1d");
  if (!h4 || !daily) {
    console.error(`No data for ${coin}. Run this first: npx tsx src/fetch-data.ts`);
    process.exit(1);
  }
  const start = h4[WARMUP].time; // the same start date for every candle size
  const m15 = read(coin, "15m");
  const sets: [string, Candle[], number][] = [["4h", h4, 4 * HOUR]];
  if (m15) sets.push(["1h", toHourly(m15), HOUR], ["15m", m15, HOUR / 4]);
  for (const [name, bars, seconds] of sets) {
    const results = backtest(bars, daily, seconds, start);
    all[name].push(...results);
    report(`${coin} ${name}`, results);
  }
}
console.log("");
for (const [name, results] of Object.entries(all)) if (results.length > 0) report(`ALL ${name}`, results);
