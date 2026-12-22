// Step 5: connection test for Delta Exchange India testnet and Telegram.
// Read only: this file has no code that places, changes or cancels orders.
// Missing settings are asked for once and saved in the .env file.
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

const TESTNET = "https://cdn-ind.testnet.deltaex.org";
const LIVE_PUBLIC = "https://api.india.delta.exchange"; // public prices only, no key is sent here
const TELEGRAM = process.env.TELEGRAM_API ?? "https://api.telegram.org";
const SYMBOLS = ["BTCUSD", "ETHUSD", "SOLUSD"];
const FOUR_HOURS = 4 * 60 * 60;
const ENV_FILE = join(process.cwd(), ".env");

type Env = Record<string, string>;
type Json = Record<string, any>;

function readEnv(): Env {
  const env: Env = {};
  if (!existsSync(ENV_FILE)) return env;
  for (const line of readFileSync(ENV_FILE, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0 && !line.trim().startsWith("#")) env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return env;
}

function saveEnv(env: Env) {
  writeFileSync(ENV_FILE, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
}

async function getJson(url: string, init: RequestInit = {}): Promise<Json> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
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

function publicGet(base: string, path: string, query = "") {
  return getJson(base + path + query, { headers: { Accept: "application/json", "User-Agent": "delta-bot" } });
}

function signedGet(base: string, env: Env, path: string, query = "") {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac("sha256", env.DELTA_API_SECRET).update("GET" + timestamp + path + query).digest("hex");
  return getJson(base + path + query, {
    headers: { Accept: "application/json", "User-Agent": "delta-bot", "api-key": env.DELTA_API_KEY, timestamp, signature },
  });
}

async function lastClosedCandle(base: string, symbol: string) {
  const now = Math.floor(Date.now() / 1000);
  const query = `?resolution=4h&symbol=${symbol}&start=${now - 10 * FOUR_HOURS}&end=${now}`;
  const body = await publicGet(base, "/v2/history/candles", query);
  const closed = (body.result as Json[]).filter((c) => c.time + FOUR_HOURS <= now).sort((a, b) => a.time - b.time);
  if (closed.length === 0) throw new Error("no closed candles returned");
  return closed[closed.length - 1];
}

async function askForMissing(env: Env) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (!env.DELTA_API_KEY) env.DELTA_API_KEY = (await rl.question("Paste the demo Delta API key: ")).trim();
    if (!env.DELTA_API_SECRET) env.DELTA_API_SECRET = (await rl.question("Paste the demo Delta API secret: ")).trim();
    if (!env.DELTA_BASE_URL) env.DELTA_BASE_URL = TESTNET;
    saveEnv(env);
    if (!env.TELEGRAM_BOT_TOKEN) {
      const token = (await rl.question("Paste the Telegram bot token (or press Enter to skip): ")).trim();
      if (token) env.TELEGRAM_BOT_TOKEN = token;
    }
    if (env.TELEGRAM_BOT_TOKEN && !env.TELEGRAM_CHAT_ID) {
      await rl.question("Open your bot in Telegram, press Start, send hi, then press Enter here: ");
      const updates = await getJson(`${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/getUpdates`);
      const messages = (updates.result as Json[]).filter((u) => u.message);
      if (messages.length > 0) env.TELEGRAM_CHAT_ID = String(messages[messages.length - 1].message.chat.id);
      else console.log("No Telegram message found. Send hi to your bot and run this again.");
    }
  } catch (err) {
    console.log("Telegram setup problem: " + (err as Error).message);
  } finally {
    rl.close();
    saveEnv(env);
  }
}

async function step(name: string, run: () => Promise<string>): Promise<boolean> {
  try {
    console.log(`OK    ${name}: ${await run()}`);
    return true;
  } catch (err) {
    const message = (err as Error).message;
    console.log(`FAIL  ${name}: ${message}`);
    if (message.includes("ip_not_whitelisted")) console.log("      Fix: add your current IP to this key on the demo API Keys page.");
    if (/expired/i.test(message)) console.log("      Fix: sync the Windows clock (Settings, Time and language, Sync now).");
    if (/invalid_api_key/i.test(message)) console.log("      Fix: a new key needs 5 minutes. If it still fails, delete .env and run this again.");
    return false;
  }
}

async function main() {
  const env = readEnv();
  await askForMissing(env);
  const base = env.DELTA_BASE_URL;
  const localTest = process.env.DELTA_ALLOW_LOCAL === "1" && base.startsWith("http://127.0.0.1");
  if (base !== TESTNET && !localTest) throw new Error("DELTA_BASE_URL is not the testnet address. Stopped for safety.");
  const live = localTest ? base : LIVE_PUBLIC;

  console.log("\nTesting Delta India testnet. No orders will be placed.\n");
  const results: boolean[] = [];

  results.push(await step("Balance", async () => {
    const body = await signedGet(base, env, "/v2/wallet/balances");
    const wallets = (body.result as Json[]).filter((w) => Number(w.balance) !== 0);
    return wallets.map((w) => `${w.balance} ${w.asset_symbol} (available ${w.available_balance})`).join(", ") || "0";
  }));

  for (const symbol of SYMBOLS) {
    results.push(await step(`${symbol} contract`, async () => {
      const p = (await publicGet(base, `/v2/products/${symbol}`)).result as Json;
      return `id ${p.id}, contract value ${p.contract_value}, tick size ${p.tick_size}`;
    }));
    results.push(await step(`${symbol} last 4h close`, async () => {
      const [demo, real] = await Promise.all([lastClosedCandle(base, symbol), lastClosedCandle(live, symbol)]);
      const gap = ((demo.close / real.close - 1) * 100).toFixed(2);
      return `demo ${demo.close}, live ${real.close}, gap ${gap}%`;
    }));
  }

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    results.push(await step("Telegram", async () => {
      await getJson(`${TELEGRAM}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: "delta-bot is connected (testnet, no orders)" }),
      });
      return "message sent, check your phone";
    }));
  } else {
    console.log("SKIP  Telegram: not set up yet");
  }

  const passed = results.filter(Boolean).length;
  console.log(`\n${passed} of ${results.length} checks passed.`);
  if (passed < results.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Stopped: " + (err as Error).message);
  process.exitCode = 1;
});