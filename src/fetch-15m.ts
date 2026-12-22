// Step 1b: download 5 years of 1d and 4h candles for BTC, ETH and SOL from Binance public market data.
// No API key needed. Writes CSV files into the data folder.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT"];
const INTERVALS = ["15m"];
const YEARS = 5;
const LIMIT = 1000;
const HOSTS = ["https://api.binance.com", "https://data-api.binance.vision"];

type Kline = [number, string, string, string, string, string, number, ...unknown[]];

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
  console.log("Retrying: " + lastError); await sleep(5000); return getKlines(path);
}

async function download(symbol: string, interval: string, startMs: number, endMs: number): Promise<string[]> {
  const rows: string[] = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const path = `/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${cursor}&endTime=${endMs}&limit=${LIMIT}`;
    const batch = await getKlines(path);
    if (batch.length === 0) break;
    for (const k of batch) {
      if (k[6] > Date.now()) continue; // skip the candle that has not closed yet
      rows.push([new Date(k[0]).toISOString(), ...k.slice(1, 6).map(Number)].join(","));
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
    for (const interval of INTERVALS) {
      process.stdout.write(`Downloading ${symbol} ${interval} ... `);
      const rows = await download(symbol, interval, startMs, endMs);
      const file = join(dataDir, `${symbol}-${interval}-5y.csv`);
      writeFileSync(file, ["time,open,high,low,close,volume", ...rows].join("\n"));
      console.log(`${rows.length} candles, first ${rows[0]?.slice(0, 10)}, last ${rows[rows.length - 1]?.slice(0, 16)}`);
    }
  }
  console.log("Done. Files are in " + dataDir);
}

main().catch((err) => {
  console.error("Download failed: " + (err as Error).message);
  process.exit(1);
});