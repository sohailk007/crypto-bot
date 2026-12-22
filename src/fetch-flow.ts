// Step 4: download 5 years of 4h candles with order-flow columns for BTC, ETH and SOL.
// Extra columns from Binance: quote volume, number of trades, taker buy volume (aggressive buys).
// No API key needed. Writes CSV files into the data folder.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT"];
const INTERVAL = "4h";
const YEARS = 5;
const LIMIT = 1000;
const HOSTS = ["https://api.binance.com", "https://data-api.binance.vision"];

// openTime, open, high, low, close, volume, closeTime, quoteVolume, trades, takerBuyBase, takerBuyQuote, ignore
type Kline = [number, string, string, string, string, string, number, string, number, string, string, string];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getKlines(path: string): Promise<Kline[]> {
  let lastError = "";
  for (const host of HOSTS) {
    try {
      const res = await fetch(host + path);
      if (res.ok) return (await res.json()) as Kline[];
      lastError = `${host} returned ${res.status}`;
    } catch (err) {
      lastError = `${host} failed: ${(err as Error).message}`;
    }
  }
  throw new Error(lastError);
}

async function download(symbol: string, startMs: number, endMs: number): Promise<string[]> {
  const rows: string[] = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const path = `/api/v3/klines?symbol=${symbol}&interval=${INTERVAL}&startTime=${cursor}&endTime=${endMs}&limit=${LIMIT}`;
    const batch = await getKlines(path);
    if (batch.length === 0) break;
    for (const k of batch) {
      if (k[6] > Date.now()) continue; // skip the candle that has not closed yet
      rows.push([new Date(k[0]).toISOString(), k[1], k[2], k[3], k[4], k[5], k[7], k[8], k[9]].join(","));
    }
    cursor = batch[batch.length - 1][0] + 1;
    await sleep(250);
  }
  return rows;
}

async function main() {
  const dataDir = join(process.cwd(), "data");
  mkdirSync(dataDir, { recursive: true });
  const endMs = Date.now();
  const startMs = endMs - YEARS * 365 * 24 * 60 * 60 * 1000;

  for (const symbol of SYMBOLS) {
    process.stdout.write(`Downloading ${symbol} ${INTERVAL} with flow columns ... `);
    const rows = await download(symbol, startMs, endMs);
    const file = join(dataDir, `${symbol}-4h-5y-flow.csv`);
    writeFileSync(file, ["time,open,high,low,close,volume,quote_volume,trades,taker_buy_volume", ...rows].join("\n"));
    console.log(`${rows.length} candles, first ${rows[0]?.slice(0, 10)}, last ${rows[rows.length - 1]?.slice(0, 16)}`);
  }
  console.log("Done. Files are in " + dataDir);
}

main().catch((err) => {
  console.error("Download failed: " + (err as Error).message);
  process.exit(1);
});