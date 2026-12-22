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
      if (signal.side !== "NONE") return this.open(p, signal, last); // open() marks the candle as used
      this.state.lastCandle[symbol] = last.time;
      this.save();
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
      this.state.lastCandle[p.symbol] = candle.time;
      this.save();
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
    this.state.lastCandle[p.symbol] = candle.time; // from here on this candle can never open a second trade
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