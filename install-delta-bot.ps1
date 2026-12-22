# Writes the three demo bot files into C:\delta-bot\src. It does not start anything.
$ErrorActionPreference = 'Stop'
if (-not (Test-Path C:\delta-bot\src\strategy.ts)) { throw 'C:\delta-bot\src\strategy.ts is missing. Run the Step 6 block first.' }

$delta = @'
// Connection to Delta Exchange. Orders can only go to the India testnet (demo) address.
// Prices for the signals come from the public live market, and no key is sent there.
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Candle } from "./strategy.ts";

export const TESTNET = "https://cdn-ind.testnet.deltaex.org";
const LIVE_PUBLIC = "https://api.india.delta.exchange";

type Json = Record<string, any>;
export type Product = { id: number; symbol: string; contractValue: number; tick: string };
export type Position = { size: number; entry: number }; // size is negative for a short
export type StopOrder = { id: number; price: number; size: number; side: "buy" | "sell" };
export type Fill = { state: string; price: number | null };

export interface Exchange {
  product(symbol: string): Promise<Product>;
  position(p: Product): Promise<Position>;
  stops(p: Product): Promise<StopOrder[]>;
  order(id: number): Promise<Fill>;
  mark(symbol: string): Promise<number>;
  balance(): Promise<number>;
  leverage(p: Product, value: number): Promise<void>;
  market(p: Product, side: "buy" | "sell", size: number, reduceOnly: boolean, clientId?: string): Promise<void>;
  placeStop(p: Product, side: "buy" | "sell", size: number, price: string): Promise<number>;
  moveStop(p: Product, id: number, size: number, price: string): Promise<void>;
  cancel(p: Product, id: number): Promise<void>;
}

export function readEnv(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!existsSync(file)) return env;
  for (const line of readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0 && !line.trim().startsWith("#")) env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return env;
}

export async function getJson(url: string, init: RequestInit = {}): Promise<Json> {
  const headers = { Accept: "application/json", "User-Agent": "delta-bot", ...(init.headers as Record<string, string>) };
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let body: Json;
  try {
    body = JSON.parse(text) as Json;
  } catch {
    throw new Error(`HTTP ${res.status}, reply was not JSON`);
  }
  if (!res.ok || body.success === false || body.ok === false) {
    throw new Error(`HTTP ${res.status} ${JSON.stringify(body.error ?? body.description ?? body)}`);
  }
  return body;
}

export async function liveCandles(symbol: string, resolution: string, seconds: number, count: number): Promise<Candle[]> {
  const now = Math.floor(Date.now() / 1000);
  const url = `${LIVE_PUBLIC}/v2/history/candles?resolution=${resolution}&symbol=${symbol}&start=${now - (count + 2) * seconds}&end=${now}`;
  const rows = ((await getJson(url)).result as Json[]).map((c) => ({
    time: Number(c.time), open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close),
  }));
  const closed = rows.filter((c) => c.time + seconds <= now).sort((a, b) => a.time - b.time).slice(-count);
  if (closed.length < count) throw new Error(`only ${closed.length} of ${count} ${resolution} candles returned`);
  for (let i = 1; i < closed.length; i++) {
    if (closed[i].time - closed[i - 1].time !== seconds) throw new Error(`gap in the ${resolution} candles`);
  }
  if (now - closed[closed.length - 1].time >= 2 * seconds + 900) throw new Error(`${resolution} candles are out of date`);
  return closed;
}

export class DeltaDemo implements Exchange {
  private key: string;
  private secret: string;
  private base: string;

  constructor(env: Record<string, string>, base = env.DELTA_BASE_URL) {
    const localTest = process.env.DELTA_ALLOW_LOCAL === "1" && /^http:\/\/127\.0\.0\.1:/.test(base ?? "");
    if (base !== TESTNET && !localTest) throw new Error("DELTA_BASE_URL is not the testnet address. Stopped for safety.");
    if (!env.DELTA_API_KEY || !env.DELTA_API_SECRET) throw new Error("Delta key or secret is missing in .env");
    this.base = base;
    this.key = env.DELTA_API_KEY;
    this.secret = env.DELTA_API_SECRET;
  }

  private async call(method: string, path: string, query = "", payload?: Json): Promise<any> {
    const body = payload ? JSON.stringify(payload) : "";
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac("sha256", this.secret).update(method + timestamp + path + query + body).digest("hex");
    const headers = { "Content-Type": "application/json", "api-key": this.key, timestamp, signature };
    return (await getJson(this.base + path + query, { method, headers, body: body || undefined })).result;
  }

  async product(symbol: string): Promise<Product> {
    const p = await this.call("GET", `/v2/products/${symbol}`);
    return { id: Number(p.id), symbol, contractValue: Number(p.contract_value), tick: String(p.tick_size) };
  }

  async position(p: Product): Promise<Position> {
    const r = await this.call("GET", "/v2/positions", `?product_id=${p.id}`);
    return { size: Number(r?.size ?? 0), entry: Number(r?.entry_price ?? 0) };
  }

  async stops(p: Product): Promise<StopOrder[]> {
    const rows = (await this.call("GET", "/v2/orders", `?product_ids=${p.id}&states=open,pending`)) as Json[];
    return rows
      .filter((o) => Number(o.product_id) === p.id && o.stop_order_type === "stop_loss_order")
      .map((o) => ({ id: Number(o.id), price: Number(o.stop_price), size: Number(o.size), side: o.side }));
  }

  async order(id: number): Promise<Fill> {
    const o = await this.call("GET", `/v2/orders/${id}`);
    return { state: String(o.state), price: o.average_fill_price ? Number(o.average_fill_price) : null };
  }

  async mark(symbol: string): Promise<number> {
    const price = Number((await this.call("GET", `/v2/tickers/${symbol}`)).mark_price);
    if (!(price > 0)) throw new Error("no mark price");
    return price;
  }

  async balance(): Promise<number> {
    const rows = (await this.call("GET", "/v2/wallet/balances")) as Json[];
    const usd = rows.find((w) => w.asset_symbol === "USD");
    if (!usd) throw new Error("no USD wallet found");
    return Number(usd.balance);
  }

  async leverage(p: Product, value: number) {
    await this.call("POST", `/v2/products/${p.id}/orders/leverage`, "", { leverage: String(value) });
  }

  async market(p: Product, side: "buy" | "sell", size: number, reduceOnly: boolean, clientId?: string) {
    await this.call("POST", "/v2/orders", "", {
      product_id: p.id, size, side, order_type: "market_order", reduce_only: reduceOnly ? "true" : "false",
      ...(clientId ? { client_order_id: clientId } : {}),
    });
  }

  async placeStop(p: Product, side: "buy" | "sell", size: number, price: string): Promise<number> {
    const o = await this.call("POST", "/v2/orders", "", {
      product_id: p.id, size, side, order_type: "market_order", stop_order_type: "stop_loss_order",
      stop_price: price, stop_trigger_method: "mark_price", reduce_only: "true",
    });
    return Number(o.id);
  }

  async moveStop(p: Product, id: number, size: number, price: string) {
    await this.call("PUT", "/v2/orders", "", { id, product_id: p.id, size, stop_price: price });
  }

  async cancel(p: Product, id: number) {
    await this.call("DELETE", "/v2/orders", "", { id, product_id: p.id });
  }
}
'@
[IO.File]::WriteAllText('C:\delta-bot\src\delta.ts', $delta)
Write-Host 'Written C:\delta-bot\src\delta.ts'

$bot = @'
// The trading logic. It gets the exchange, prices, clock and messages from outside, so it can be replayed on old data.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exchange, Product } from "./delta.ts";
import { contractsFor, evaluate, type Candle, type Signal } from "./strategy.ts";

export const SETTINGS = {
  symbols: ["BTCUSD", "ETHUSD", "SOLUSD"],
  riskUsd: (100000 / 85) * 0.005, // 0.5 percent of Rs 1,00,000 at Delta's rate of 85
  leverage: 5, // keeps liquidation far beyond the stop
  dailyLossUsd: (100000 / 85) * 0.01, // no new trades after losing 1 percent in a day (day starts 5:30 AM IST)
  freshSeconds: 15 * 60, // enter only within 15 minutes of the 4h close
};
const FOUR_HOURS = 4 * 3600;

type Trade = {
  side: 1 | -1;
  size: number;
  entry: number;
  extreme: number; // best live 4h close since the signal
  ratio: number; // demo price divided by live price at entry
  stop: number; // stop on the demo price
  stopId: number | null;
  riskUsd: number;
  openedAt: number;
};
type State = { trades: Record<string, Trade>; lastCandle: Record<string, number>; day: string; dayBalance: number };

export type Deps = {
  exchange: Exchange;
  candles: (symbol: string) => Promise<{ h4: Candle[]; daily: Candle[] }>;
  notify: (text: string) => Promise<void>;
  now: () => number; // Unix seconds
  wait: (ms: number) => Promise<void>;
  folder: string;
  settings?: Partial<typeof SETTINGS>;
};

export function toTick(price: number, tick: string): string {
  const decimals = tick.includes(".") ? tick.split(".")[1].replace(/0+$/, "").length : 0;
  return (Math.round(price / Number(tick)) * Number(tick)).toFixed(decimals);
}

export class Bot {
  private d: Deps;
  private s: typeof SETTINGS;
  private state: State;
  private stateFile: string;
  private products: Record<string, Product> = {};

  constructor(deps: Deps) {
    this.d = deps;
    this.s = { ...SETTINGS, ...deps.settings };
    mkdirSync(deps.folder, { recursive: true });
    this.stateFile = join(deps.folder, "bot-state.json");
    this.state = existsSync(this.stateFile)
      ? (JSON.parse(readFileSync(this.stateFile, "utf8")) as State)
      : { trades: {}, lastCandle: {}, day: "", dayBalance: 0 };
  }

  private save() {
    writeFileSync(this.stateFile + ".tmp", JSON.stringify(this.state, null, 2));
    renameSync(this.stateFile + ".tmp", this.stateFile);
  }

  // One full pass over all coins. Safe to call as often as you like.
  async cycle(): Promise<string[]> {
    const lines: string[] = [];
    const day = new Date(this.d.now() * 1000).toISOString().slice(0, 10);
    if (this.state.day !== day) {
      this.state.dayBalance = await this.d.exchange.balance();
      this.state.day = day;
      this.save();
    }
    for (const symbol of this.s.symbols) {
      try {
        lines.push(`${symbol}: ${await this.coin(symbol)}`);
      } catch (err) {
        const text = `${symbol}: ERROR ${(err as Error).message}`;
        lines.push(text);
        await this.d.notify(text);
      }
    }
    return lines;
  }

  private async coin(symbol: string): Promise<string> {
    const x = this.d.exchange;
    const p = (this.products[symbol] ??= await x.product(symbol));
    let trade = this.state.trades[symbol];
    const position = await x.position(p);

    if (!trade && position.size !== 0) throw new Error("there is a position the bot did not open. It will not touch it.");
    if (trade && position.size === 0) {
      await this.closed(p, trade);
      trade = undefined as never;
    }
    if (trade && Math.sign(position.size) !== trade.side) throw new Error("the position is on the opposite side. Check it by hand.");
    // Protect first: this must work even when the price feed is down.
    if (trade) await this.protect(p, trade, Math.abs(position.size));

    const { h4, daily } = await this.d.candles(symbol);
    const last = h4[h4.length - 1];
    const signal = evaluate(h4, daily);
    const seen = this.state.lastCandle[symbol] ?? 0;
    if (last.time > seen) {
      if (trade) {
        const result = await this.trail(p, trade, h4.filter((c) => c.time > seen), signal);
        this.state.lastCandle[symbol] = last.time;
        this.save();
        return result;
      }
      this.state.lastCandle[symbol] = last.time; // saved before the order, so one candle can never open two trades
      this.save();
      if (signal.side !== "NONE") return this.open(p, signal, last);
    }
    if (trade) return `${trade.side > 0 ? "LONG" : "SHORT"} ${trade.size} from ${trade.entry}, stop ${toTick(trade.stop, p.tick)}`;
    return `flat, no new signal (close ${signal.close}, long above ${signal.upper}, short below ${signal.lower}, daily trend ${signal.dailyClose > signal.dailyAverage ? "up" : "down"})`;
  }

  private async open(p: Product, signal: Signal, candle: Candle): Promise<string> {
    const x = this.d.exchange;
    const side = signal.side === "LONG" ? 1 : -1;
    const age = this.d.now() - (candle.time + FOUR_HOURS);
    let reason = "";
    const size = contractsFor(this.s.riskUsd, signal.stopDistance, p.contractValue);
    if (age > this.s.freshSeconds) reason = `the signal is ${Math.round(age / 60)} minutes old`;
    else if (existsSync(join(this.d.folder, "STOP"))) reason = "the STOP file is present";
    else if (size < 1) reason = "1 contract is more than the allowed risk";
    else if ((await x.balance()) <= this.state.dayBalance - this.s.dailyLossUsd) reason = "the daily loss limit is reached";
    if (reason) {
      const text = `${p.symbol}: ${signal.side} signal skipped, ${reason}`;
      await this.d.notify(text);
      return text;
    }

    await x.leverage(p, this.s.leverage);
    const trade: Trade = {
      side, size, entry: 0, extreme: signal.close, ratio: 1, stop: 0, stopId: null,
      riskUsd: size * p.contractValue * signal.stopDistance, openedAt: this.d.now(),
    };
    const reference = await x.mark(p.symbol);
    trade.entry = reference;
    trade.ratio = reference / signal.close;
    trade.stop = (signal.close - side * signal.stopDistance) * trade.ratio;
    this.state.trades[p.symbol] = trade; // saved before the order, so a crash still leaves a stop to restore
    this.save();

    try {
      await x.market(p, side > 0 ? "buy" : "sell", size, false, `db-${p.symbol}-${candle.time}`);
    } catch (err) {
      // The order may still have gone through, for example after a timeout. Check before giving up.
      await this.d.wait(2000);
      if ((await x.position(p)).size === 0) {
        delete this.state.trades[p.symbol];
        this.save();
        throw new Error(`entry order failed: ${(err as Error).message}`);
      }
    }
    let position = await x.position(p);
    for (let i = 0; i < 5 && position.size === 0; i++) {
      await this.d.wait(1000);
      position = await x.position(p);
    }
    if (position.size === 0) throw new Error("the entry was sent but no position shows yet, it is checked again on the next pass");
    trade.entry = position.entry;
    await this.protect(p, trade, Math.abs(position.size));
    if (!this.state.trades[p.symbol]) return "entry was closed again because the stop could not be placed";
    await this.d.notify(
      `DEMO ${signal.side} ${p.symbol}\nSize: ${trade.size} contracts\nEntry: ${trade.entry}\nStop: ${toTick(trade.stop, p.tick)}\nRisk: about ${trade.riskUsd.toFixed(2)} USD`,
    );
    return `opened ${signal.side} ${trade.size} at ${trade.entry}, stop ${toTick(trade.stop, p.tick)}`;
  }

  // Makes sure exactly one stop order covers the whole position.
  private async protect(p: Product, trade: Trade, size: number) {
    const x = this.d.exchange;
    trade.size = size;
    const exitSide = trade.side > 0 ? "sell" : "buy";
    const stops = (await x.stops(p)).filter((o) => o.side === exitSide);
    const current = stops.find((o) => o.id === trade.stopId) ?? stops[0];
    if (current && current.size >= size) {
      trade.stopId = current.id;
      this.save();
      return;
    }
    let problem = "";
    for (let i = 0; i < 3; i++) {
      try {
        const id = await x.placeStop(p, exitSide, size, toTick(trade.stop, p.tick));
        if (current) await x.cancel(p, current.id).catch(() => undefined);
        trade.stopId = id;
        this.save();
        return;
      } catch (err) {
        problem = (err as Error).message;
        await this.d.wait(1000);
      }
    }
    await this.d.notify(`${p.symbol}: could not place the stop (${problem}). Closing the position now.`);
    await this.exitNow(p, trade);
  }

  private async trail(p: Product, trade: Trade, fresh: Candle[], signal: Signal): Promise<string> {
    const x = this.d.exchange;
    for (const c of fresh) {
      if (c.time + FOUR_HOURS <= trade.openedAt) continue; // closed before this trade was opened
      trade.extreme = trade.side > 0 ? Math.max(trade.extreme, c.close) : Math.min(trade.extreme, c.close);
    }
    const level = (trade.extreme - trade.side * signal.stopDistance) * trade.ratio;
    const better = trade.side > 0 ? Math.max(trade.stop, level) : Math.min(trade.stop, level); // never loosened
    const mark = await x.mark(p.symbol);
    if ((mark - better) * trade.side <= 0) {
      await this.exitNow(p, trade);
      return "price is beyond the new stop, closed at market";
    }
    const from = toTick(trade.stop, p.tick);
    const to = toTick(better, p.tick);
    if (from !== to && trade.stopId !== null) {
      await x.moveStop(p, trade.stopId, trade.size, to); // if this fails the old stop stays in place
      trade.stop = better;
      this.save();
      await this.d.notify(`${p.symbol}: stop moved from ${from} to ${to}`);
    }
    return `holding ${trade.side > 0 ? "LONG" : "SHORT"} ${trade.size} from ${trade.entry}, stop ${toTick(trade.stop, p.tick)}`;
  }

  private async exitNow(p: Product, trade: Trade) {
    await this.d.exchange.market(p, trade.side > 0 ? "sell" : "buy", trade.size, true);
    for (let i = 0; i < 5; i++) {
      if ((await this.d.exchange.position(p)).size === 0) {
        await this.closed(p, trade);
        return;
      }
      await this.d.wait(1000);
    }
    throw new Error("the closing order was sent but the position is still open. Check it by hand.");
  }

  private async closed(p: Product, trade: Trade) {
    const x = this.d.exchange;
    let exit: number | null = null;
    if (trade.stopId !== null) {
      const stop = await x.order(trade.stopId).catch(() => null);
      if (stop?.state === "closed") exit = stop.price;
    }
    for (const o of await x.stops(p)) await x.cancel(p, o.id).catch(() => undefined);
    const estimated = exit === null;
    exit ??= await x.mark(p.symbol);
    const pnl = trade.side * (exit - trade.entry) * trade.size * p.contractValue;
    const r = pnl / trade.riskUsd;
    delete this.state.trades[p.symbol];
    this.save();
    const file = join(this.d.folder, "trades.csv");
    if (!existsSync(file)) writeFileSync(file, "opened,closed,symbol,side,size,entry,exit,pnl_usd_before_fees,r_before_fees\n");
    const iso = (t: number) => new Date(t * 1000).toISOString();
    appendFileSync(file, [iso(trade.openedAt), iso(this.d.now()), p.symbol, trade.side > 0 ? "LONG" : "SHORT", trade.size, trade.entry, exit, pnl.toFixed(4), r.toFixed(4)].join(",") + "\n");
    await this.d.notify(`DEMO CLOSED ${p.symbol} ${trade.side > 0 ? "LONG" : "SHORT"}\nEntry: ${trade.entry}\nExit: ${estimated ? "about " : ""}${exit}\nResult: ${pnl.toFixed(2)} USD (${r.toFixed(2)}R) before fees`);
  }
}
'@
[IO.File]::WriteAllText('C:\delta-bot\src\bot.ts', $bot)
Write-Host 'Written C:\delta-bot\src\bot.ts'

$run = @'
// Starts the bot on the Delta demo account.
//   npx tsx src/run.ts test   opens and closes 1 demo BTC contract to prove that every order type works
//   npx tsx src/run.ts        runs the bot until you press Ctrl+C
import { join } from "node:path";
import { Bot, SETTINGS, toTick } from "./bot.ts";
import { DeltaDemo, getJson, liveCandles, readEnv } from "./delta.ts";

const env = readEnv(join(process.cwd(), ".env"));
const exchange = new DeltaDemo(env);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clock = () => new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });

const sent = new Map<string, number>();
async function notify(text: string) {
  console.log(`[${clock()}] ${text}`);
  if (Date.now() - (sent.get(text) ?? 0) < 3600000) return; // the same message at most once an hour
  sent.set(text, Date.now());
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    await getJson(`${process.env.TELEGRAM_API ?? "https://api.telegram.org"}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
    });
  } catch (err) {
    console.log("Telegram message failed: " + (err as Error).message);
  }
}

async function test() {
  console.log("Order test on the DEMO account with 1 BTC contract (0.001 BTC).\n");
  const p = await exchange.product("BTCUSD");
  if ((await exchange.position(p)).size !== 0) throw new Error("there is already a BTC position on the demo account. Close it first.");
  if ((await exchange.stops(p)).length > 0) throw new Error("there is already a BTC stop order on the demo account. Cancel it first.");
  const check = async (name: string, ok: () => Promise<boolean>) => {
    for (let i = 0; i < 10; i++) {
      if (await ok()) return console.log(`OK    ${name}`);
      await wait(1000);
    }
    throw new Error(`${name} did not show on the exchange`);
  };
  let opened = false;
  try {
    await exchange.leverage(p, SETTINGS.leverage);
    console.log(`OK    leverage set to ${SETTINGS.leverage}x`);
    const mark = await exchange.mark("BTCUSD");
    opened = true;
    await exchange.market(p, "buy", 1, false, `db-test-${Math.floor(Date.now() / 1000)}`);
    await check("market buy filled", async () => (await exchange.position(p)).size === 1);
    const id = await exchange.placeStop(p, "sell", 1, toTick(mark * 0.95, p.tick));
    await check("stop loss resting on the exchange", async () => (await exchange.stops(p)).some((o) => o.id === id));
    const moved = toTick(mark * 0.96, p.tick);
    await exchange.moveStop(p, id, 1, moved);
    await check("stop loss moved", async () => (await exchange.stops(p)).some((o) => o.id === id && o.price === Number(moved)));
  } finally {
    if (opened) {
      const size = (await exchange.position(p)).size;
      if (size > 0) await exchange.market(p, "sell", size, true);
      for (const o of await exchange.stops(p)) await exchange.cancel(p, o.id).catch(() => undefined);
      await check("position closed", async () => (await exchange.position(p)).size === 0);
      await check("no stop orders left", async () => (await exchange.stops(p)).length === 0);
    }
  }
  console.log("\nORDER TEST PASSED");
  await notify("DEMO order test passed: buy, stop, move stop and close all work");
}

async function run() {
  const bot = new Bot({
    exchange, notify, wait,
    now: () => Math.floor(Date.now() / 1000),
    folder: join(process.cwd(), "data", "demo"),
    candles: async (symbol) => {
      const [h4, daily] = await Promise.all([liveCandles(symbol, "4h", 4 * 3600, 80), liveCandles(symbol, "1d", 24 * 3600, 60)]);
      return { h4, daily };
    },
  });
  await notify("DEMO bot started. Checking BTC, ETH and SOL every 5 minutes, new trades only after a 4h close.");
  let day = "";
  for (;;) {
    try {
      const lines = await bot.cycle();
      console.log(`[${clock()}]\n  ${lines.join("\n  ")}`);
      const today = new Date().toISOString().slice(0, 10);
      if (day && day !== today) await notify("Daily report (demo)\n" + lines.join("\n"));
      day = today;
    } catch (err) {
      await notify("Bot problem, trying again in 5 minutes: " + (err as Error).message);
    }
    const step = 5 * 60 * 1000;
    await wait(step - (Date.now() % step) + 15000); // 15 seconds after each 5 minute mark
  }
}

(process.argv[2] === "test" ? test() : run()).catch((err) => {
  console.error("\nSTOPPED: " + (err as Error).message);
  process.exitCode = 1;
});
'@
[IO.File]::WriteAllText('C:\delta-bot\src\run.ts', $run)
Write-Host 'Written C:\delta-bot\src\run.ts'

Write-Host 'Files are ready. Next: npx tsx src/run.ts test'
