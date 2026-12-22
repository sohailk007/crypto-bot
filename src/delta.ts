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

  // Delta sometimes answers with a short server error. Requests that are safe to repeat are tried 3 times.
  private async call(method: string, path: string, query = "", payload?: Json): Promise<any> {
    const safe = method === "GET" || method === "PUT" || path.endsWith("/leverage");
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.send(method, path, query, payload);
      } catch (err) {
        const refused = /^HTTP 4(?!29)/.test((err as Error).message);
        if (!safe || refused || attempt === 3) throw err;
        await new Promise((r) => setTimeout(r, attempt * 1500));
      }
    }
  }

  private async send(method: string, path: string, query = "", payload?: Json): Promise<any> {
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