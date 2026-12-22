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