// Step 6: read live prices, apply the trend rules and report the signal for each coin.
// Uses public prices only. This file has no code that places orders.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contractsFor, evaluate, type Candle } from "./strategy.ts";

const PRICES = process.env.PRICE_API ?? "https://api.india.delta.exchange";
const TELEGRAM = process.env.TELEGRAM_API ?? "https://api.telegram.org";
const SYMBOLS = ["BTCUSD", "ETHUSD", "SOLUSD"];
const ACCOUNT_INR = 100000;
const INR_PER_USD = 85; // the rate Delta shows on the demo wallet: 200 USD = 17,000 INR
const RISK = 0.005; // 0.5 percent of the account per trade
const HOUR = 3600;

type Json = Record<string, any>;

function readEnv(): Record<string, string> {
  const file = join(process.cwd(), ".env");
  const env: Record<string, string> = {};
  if (!existsSync(file)) return env;
  for (const line of readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0 && !line.trim().startsWith("#")) env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return env;
}

async function getJson(url: string, init: RequestInit = {}): Promise<Json> {
  const headers = { Accept: "application/json", "User-Agent": "delta-bot", ...(init.headers as Record<string, string>) };
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(15000) });
  const body = (await res.json()) as Json;
  if (!res.ok || body.success === false || body.ok === false) {
    throw new Error(`HTTP ${res.status} ${JSON.stringify(body.error ?? body.description ?? body)}`);
  }
  return body;
}

async function closedCandles(symbol: string, resolution: string, seconds: number, count: number): Promise<Candle[]> {
  const now = Math.floor(Date.now() / 1000);
  const url = `${PRICES}/v2/history/candles?resolution=${resolution}&symbol=${symbol}&start=${now - (count + 2) * seconds}&end=${now}`;
  const rows = ((await getJson(url)).result as Json[]).map((c) => ({
    time: Number(c.time), open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close),
  }));
  const closed = rows.filter((c) => c.time + seconds <= now).sort((a, b) => a.time - b.time).slice(-count);
  if (closed.length < count) throw new Error(`only ${closed.length} of ${count} ${resolution} candles returned`);
  for (let i = 1; i < closed.length; i++) {
    if (closed[i].time - closed[i - 1].time !== seconds) throw new Error(`gap in the ${resolution} candles, signal skipped`);
  }
  if (now - closed[closed.length - 1].time >= 2 * seconds) throw new Error(`${resolution} candles are out of date, signal skipped`);
  return closed;
}

const show = (n: number) => n.toFixed(n < 1000 ? 2 : 0);

async function report(symbol: string): Promise<string> {
  const [h4, daily, product] = await Promise.all([
    closedCandles(symbol, "4h", 4 * HOUR, 80),
    closedCandles(symbol, "1d", 24 * HOUR, 60),
    getJson(`${PRICES}/v2/products/${symbol}`),
  ]);
  const s = evaluate(h4, daily);
  const contractValue = Number(product.result.contract_value);
  const riskUsd = (ACCOUNT_INR / INR_PER_USD) * RISK;
  const contracts = contractsFor(riskUsd, s.stopDistance, contractValue);
  const lines = [
    `${symbol}: ${s.side === "NONE" ? "no signal" : s.side + " SIGNAL"}`,
    `  4h close ${show(s.close)}, long above ${show(s.upper)}, short below ${show(s.lower)}`,
    `  daily trend ${s.dailyClose > s.dailyAverage ? "UP, longs only" : "DOWN, shorts only"} (close ${show(s.dailyClose)}, 50 day average ${show(s.dailyAverage)})`,
    `  stop distance ${show(s.stopDistance)}, size ${contracts} contracts (${show(contracts * contractValue * s.close)} USD), risk ${show(contracts * contractValue * s.stopDistance)} USD`,
  ];
  if (s.side !== "NONE") {
    const stop = s.side === "LONG" ? s.close - s.stopDistance : s.close + s.stopDistance;
    lines.push(`  first stop ${show(stop)}`);
  }
  if (contracts === 0) lines.push("  account too small for 1 contract at this stop, trade would be skipped");
  return lines.join("\n");
}

async function main() {
  const parts: string[] = [];
  for (const symbol of SYMBOLS) {
    try {
      parts.push(await report(symbol));
    } catch (err) {
      parts.push(`${symbol}: ERROR ${(err as Error).message}`);
      process.exitCode = 1;
    }
  }
  const text = "Trend signals, live prices, no orders placed\n\n" + parts.join("\n\n");
  console.log(text);

  const env = readEnv();
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    await getJson(`${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
    });
    console.log("\nSent to Telegram.");
  } else {
    console.log("\nTelegram is not set up yet.");
  }
}

main().catch((err) => {
  console.error("Stopped: " + (err as Error).message);
  process.exitCode = 1;
});