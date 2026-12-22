// Trend system rules, the same as the 5 year backtest. Pure calculations: no network, no orders.
export type Candle = { time: number; open: number; high: number; low: number; close: number }; // time = open time, Unix seconds
export type Side = "LONG" | "SHORT" | "NONE";

export const RULES = { breakoutBars: 55, atrBars: 14, atrMultiple: 3, dailyBars: 50 };

export type Signal = {
  side: Side;
  close: number;
  upper: number; // highest high of the previous 55 candles
  lower: number; // lowest low of the previous 55 candles
  atr: number;
  stopDistance: number;
  dailyClose: number;
  dailyAverage: number;
};

function averageTrueRange(candles: Candle[], bars: number): number {
  let sum = 0;
  for (let i = candles.length - bars; i < candles.length; i++) {
    const c = candles[i];
    const previous = candles[i - 1].close;
    sum += Math.max(c.high - c.low, Math.abs(c.high - previous), Math.abs(c.low - previous));
  }
  return sum / bars;
}

// h4 and daily hold closed candles only, oldest first. The last h4 candle is the one being judged.
export function evaluate(h4: Candle[], daily: Candle[]): Signal {
  const { breakoutBars, atrBars, atrMultiple, dailyBars } = RULES;
  if (h4.length < breakoutBars + 1) throw new Error(`need ${breakoutBars + 1} closed 4h candles, got ${h4.length}`);
  if (daily.length < dailyBars) throw new Error(`need ${dailyBars} closed daily candles, got ${daily.length}`);

  const last = h4[h4.length - 1];
  const before = h4.slice(-(breakoutBars + 1), -1);
  const upper = Math.max(...before.map((c) => c.high));
  const lower = Math.min(...before.map((c) => c.low));
  const atr = averageTrueRange(h4, atrBars);
  const dailyClose = daily[daily.length - 1].close;
  const dailyAverage = daily.slice(-dailyBars).reduce((sum, c) => sum + c.close, 0) / dailyBars;

  let side: Side = "NONE";
  if (last.close > upper && dailyClose > dailyAverage) side = "LONG";
  else if (last.close < lower && dailyClose < dailyAverage) side = "SHORT";
  return { side, close: last.close, upper, lower, atr, stopDistance: atrMultiple * atr, dailyClose, dailyAverage };
}

// Whole contracts only, always rounded down, so the planned risk is never exceeded.
export function contractsFor(riskUsd: number, stopDistance: number, contractValue: number): number {
  return Math.floor(riskUsd / (stopDistance * contractValue));
}