import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { Trade } from "../src/models/tradeModel.js";
import { ExchangeConnection } from "../src/models/exchangeConnectionModel.js";
import User from "../src/models/userModel.js";
import { cachedBitgetEntry, recordEntryFill, submitRecordedClose, unfilledTradeFilter } from "../src/services/tradeFillService.js";
import { closeTradeOrder } from "../src/services/tradeService.js";
import { readEntry } from "../src/services/tradeProtectionService.js";
import { processTradeClose } from "../src/services/profitSharingService.js";
import { TradeMonitorService } from "../src/services/tradeMonitorService.js";
import type { ExchangeId } from "../src/types/index.js";
import { ExchangeRequestError, type ExchangeRequest } from "../src/services/exchangeApiService.js";
import { encryptCredentials, http } from "../src/services/exchangeConnectionService.js";
import { updateProTrade } from "../src/controllers/proTraderDashboardController.js";

let database: MongoMemoryReplSet;
before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60000 }] });
  await mongoose.connect(database.getUri());
  await Trade.init();
  for (const key of ["GMAIL_SENDER_EMAIL", "GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"]) process.env[key] = "test-only";
  test.mock.method(axios, "post", async () => ({ data: { access_token: "test-token", expires_in: 3600 } }));
});
after(async () => { await new Promise(resolve => setImmediate(resolve)); await mongoose.disconnect(); await database?.stop(); });

function entry(exchange: ExchangeId, filled = "0.6", pending = false) {
  const common = { createdTime: "1000", cTime: "1000", side: exchange === "bybit" ? "Buy" : "buy" };
  return exchange === "bybit" ? { ...common, orderId: "entry", qty: "1", cumExecQty: filled, avgPrice: "100", orderStatus: pending ? "PartiallyFilled" : "Cancelled" }
    : exchange === "okx" ? { ...common, ordId: "entry", sz: "1", accFillSz: filled, avgPx: "100", state: pending ? "partially_filled" : "canceled" }
    : { ...common, orderId: "entry", qty: "1", cumExecQty: filled, avgPrice: "100", orderStatus: pending ? "partially_filled" : "cancelled", symbol: "BTCUSDT", category: "USDT-FUTURES" };
}

test("definitively rejected closes can retry; uncertain submissions retain their identity", async () => {
  for (const code of ["40019", "25212", "timeout"]) {
    const trade = await fixture();
    await Trade.updateOne({ _id: trade._id }, { $set: { exchangeCloseClientOrderId: "close-client" } });
    const error = code === "timeout" ? new Error("Timeout") : new ExchangeRequestError("Request rejected.",
      { method: "POST", endpoint: "/api/v3/trade/place-order", exchangeCode: code });
    await assert.rejects(submitRecordedClose(String(trade._id), "close-client", async () => { throw error; }), candidate => candidate === error);
    assert.equal((await Trade.findById(trade._id).lean())?.exchangeCloseClientOrderId, code === "40019" ? null : "close-client");
  }
});

test("Bitget expired terminal order is reconciled from persisted fills without losing its entry price", async () => {
  const trade = await fixture();
  await recordEntryFill(String(trade._id), "bitget", entry("bitget"));
  const stored = (await Trade.findById(trade._id).lean())!;
  const api: ExchangeRequest = async (_method, path) => {
    if (path.endsWith("order-info")) throw new ExchangeRequestError("Missing order.", { method: "GET", endpoint: path, exchangeCode: "25204" });
    return { data: { list: [] } };
  };
  const result = await readEntry("bitget", api, "BTCUSDT", "entry", undefined, undefined, cachedBitgetEntry(stored));
  assert.equal(result.filled, true); assert.equal(result.price, "100");
  assert.equal(result.pending, false);
  await assert.rejects(readEntry("bitget", api, "BTCUSDT", "entry"), { code: "ORDER_REVIEW_REQUIRED" });
});

test("fill quantity survives an unavailable price; closure cannot invent P&L from the requested price", async () => {
  const trade = await fixture();
  await recordEntryFill(String(trade._id), "bitget", entry("bitget", "0.4", true));
  await recordEntryFill(String(trade._id), "bitget", { ...entry("bitget"), avgPrice: "" });
  const stored = await Trade.findById(trade._id).lean();
  assert.equal(stored?.status, "filled"); assert.equal(stored?.entryFilledQuantity, "0.6");
  assert.equal(stored?.entryFillPrice, null);
  await assert.rejects(processTradeClose(String(trade._id), "102", "manual"), /Actual entry fill price is missing/);
  assert.equal((await Trade.findById(trade._id).lean())?.realizedPnl, null);
});
function envelope(exchange: ExchangeId, row: any) {
  return exchange === "bybit" ? { result: { list: [row] } } : exchange === "okx" ? { data: [row] } : { data: row };
}
async function fixture(tradeOrigin: "pro" | "copy" = "pro") {
  const userId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: userId, email: `${userId}@example.com`, traderID: String(userId), settlementOwed: mongoose.Types.Decimal128.fromString("0.000000") });
  return Trade.create({ userId, tradeOrigin, pair: "BTCUSDT", direction: "buy", quantity: "1", entryPrice: "100", tp: "110", sl: "95",
    exchangeConnectionId: new mongoose.Types.ObjectId(), exchangeOrderId: "entry", status: "pending" });
}

test("parameter refresh retains the private stream and replaces all old order aliases", async t => {
  const trade = await fixture();
  await ExchangeConnection.create({ _id: trade.exchangeConnectionId, userId: trade.userId, exchange: "bitget" });
  await Trade.updateOne({ _id: trade._id }, { $set: { exchangeOrderId: "new-entry", tp: "112", sl: "96", exchangeProtectionOrderIds: ["new-tp", "new-sl"] } });
  const monitor = new TradeMonitorService() as any;
  const stale = { tradeId: String(trade._id), exchangeOrderId: "entry" };
  const other = { tradeId: "another-trade" };
  const socket = { close() { assert.fail("A parameter refresh must not close the stream"); } };
  const connection = { connectionId: String(trade.exchangeConnectionId), exchange: "bitget", isConnected: true, ws: socket,
    activeTrades: new Map([["entry", stale], ["old-tp", stale], ["old-sl", stale], ["another-entry", other]]) };
  monitor.connections.set(connection.connectionId, connection);
  t.mock.method(monitor, "reconcileEntryOrder", async () => {});
  await monitor.startMonitoring(String(trade._id));
  assert.equal(connection.ws, socket);
  assert.equal(connection.isConnected, true);
  assert.deepEqual([...connection.activeTrades.keys()], ["another-entry", "new-entry", "new-tp", "new-sl"]);
  assert.equal(connection.activeTrades.get("new-entry").tp, "112");
  assert.equal(connection.activeTrades.get("new-sl").sl, "96");
  const stored = await Trade.findById(trade._id).lean();
  assert.equal(stored?.monitoringStatus, "connected");
  assert.equal(stored?.wsMonitoringActive, true);
});

test("stopping a trade removes every protection alias and preserves other trades' stream", async () => {
  const trade = await fixture();
  const monitor = new TradeMonitorService() as any;
  const tracked = { tradeId: String(trade._id) };
  const other = { tradeId: "another-trade" };
  let closed = 0;
  const connection = { ws: { close() { closed++; } }, isConnected: true,
    activeTrades: new Map([["entry", tracked], ["tp", tracked], ["sl", tracked], ["another-entry", other]]) };
  monitor.connections.set("connection", connection);
  await monitor.stopMonitoring(String(trade._id));
  assert.deepEqual([...connection.activeTrades.keys()], ["another-entry"]);
  assert.equal(closed, 0);
  connection.activeTrades.delete("another-entry");
  connection.activeTrades.set("entry", tracked);
  connection.activeTrades.set("tp", tracked);
  await monitor.stopMonitoring(String(trade._id));
  assert.equal(closed, 1);
  assert.equal(monitor.connections.size, 0);
});

test("pro amendments reject entry edits after persisted fill evidence and ignore numeric formatting changes", async t => {
  process.env.EXCHANGE_ENCRYPTION_KEY ??= "ab".repeat(32);
  const trade = await fixture();
  const encrypted = encryptCredentials("bitget", { apiKey: "test-key", apiSecret: "test-secret", passphrase: "test-passphrase" });
  await ExchangeConnection.create({ _id: trade.exchangeConnectionId, userId: trade.userId, exchange: "bitget",
    encryptedApiKey: encrypted.apiKey, encryptedApiSecret: encrypted.apiSecret, encryptedPassphrase: encrypted.passphrase });
  await Trade.updateOne({ _id: trade._id }, { $set: { entryFilledQuantity: "0.2" } });
  // A stale exchange snapshot must not unlock a previously recorded fill.
  t.mock.method(http, "request", async (options: any) => {
    assert.equal(options.method, "GET", "Neither rejected nor unchanged amendments may mutate the exchange");
    return { data: { code: "00000", data: { orderId: "entry", symbol: "BTCUSDT", category: "USDT-FUTURES",
      qty: "1", price: "100", cumExecQty: "0", avgPrice: "0", orderStatus: "live" } } };
  });
  async function request(body: Record<string, unknown>) {
    let status = 200, result: any;
    const res = { status(value: number) { status = value; return this; }, json(value: any) { result = value; return this; } };
    await updateProTrade({ params: { tradeId: String(trade._id) }, user: trade.userId, body } as any, res as any);
    return { status, result };
  }
  const rejected = await request({ entryPrice: 99, tp: 110, sl: 95 });
  assert.equal(rejected.status, 409);
  assert.match(rejected.result.message, /cannot be changed/);
  const unchanged = await request({ entryPrice: "100.00", tp: "110.0", sl: "95.00" });
  assert.equal(unchanged.status, 200);
  assert.match(unchanged.result.message, /unchanged/);
  assert.equal(unchanged.result.trade.entryEditable, false);
});

for (const exchange of ["bybit", "okx", "bitget"] as const) {
  test(`${exchange}: stream persists a partial fill before any follow-up lookup`, async t => {
    const trade = await fixture();
    const monitor = new TradeMonitorService() as any;
    t.mock.method(monitor, "reconcileEntryOrder", async () => {
      const stored = await Trade.findById(trade._id).lean();
      assert.equal(stored?.status, "filled"); assert.equal(stored?.entryFilledQuantity, "0.6");
      assert.equal(stored?.entryFillPrice, "100");
    });
    const tracked = { tradeId: String(trade._id), exchangeOrderId: "entry", pair: "BTCUSDT" };
    const connection = { activeTrades: new Map([["entry", tracked]]) };
    const row = entry(exchange, "0.6", true);
    if (exchange === "bybit") await monitor.handleBybitOrder(connection, row);
    else if (exchange === "okx") await monitor.handleOkxOrder(connection, row);
    else await monitor.handleBitgetMessage(connection, { arg: { instType: "UTA", topic: "order" }, data: [row] });
    await recordEntryFill(String(trade._id), exchange, entry(exchange, "0"));
    const cancelled = await Trade.updateOne({ _id: trade._id, ...unfilledTradeFilter }, { $set: { status: "cancelled" } });
    assert.equal(cancelled.matchedCount, 0);
    assert.equal((await Trade.findById(trade._id).lean())?.entryFilledQuantity, "0.6");
  });

  for (const origin of ["pro", "copy"] as const) {
    test(`${exchange}/${origin}: cancelled entry remainder closes actual exposure and records P&L`, async () => {
      const trade = await fixture(origin);
      let closed = false, posts = 0;
      const api: ExchangeRequest = async (method, path, params) => {
        if (method === "POST") {
          assert.ok(params?.reduceOnly); assert.equal(String(params?.side).toLowerCase(), "sell");
          assert.equal(params?.qty ?? params?.sz, "0.6");
          assert.ok((await Trade.findById(trade._id).lean())?.exchangeCloseClientOrderId);
          closed = true; posts++;
          return exchange === "bybit" ? { result: { orderId: "exit" } } : exchange === "okx" ? { data: [{ ordId: "exit" }] } : { data: { orderId: "exit" } };
        }
        if (path.includes("position/list")) return { result: { list: closed ? [] : [{ size: "0.6", side: "Buy" }] } };
        if (path.includes("account/positions")) return { data: closed ? [] : [{ pos: "0.6", mgnMode: "isolated" }] };
        if (path.includes("current-position")) return { data: { list: closed ? [] : [{ total: "0.6", symbol: "BTCUSDT", category: "USDT-FUTURES", holdMode: "one_way_mode", marginMode: "isolated", posSide: "long" }] } };
        const exit = { ...entry(exchange, "0.6"), orderId: "exit", ordId: "exit", orderStatus: "filled", state: "filled", avgPrice: "102", avgPx: "102" };
        return envelope(exchange, params?.orderId === "exit" || params?.ordId === "exit" ? exit : entry(exchange));
      };
      const result = await closeTradeOrder(exchange, { tradeId: String(trade._id), credentials: { apiKey: "test", apiSecret: "test", passphrase: "test" },
        pair: "BTCUSDT", direction: "buy", quantity: "1", orderId: "entry", status: "pending" }, api);
      assert.equal(result.status, "closed"); assert.equal(result.closedQuantity, "0.6"); assert.equal(result.exitPrice, "102"); assert.equal(posts, 1);
      await Trade.updateOne({ _id: trade._id }, { $set: { quantity: result.closedQuantity } });
      await processTradeClose(String(trade._id), result.exitPrice!, "manual");
      const stored = await Trade.findById(trade._id).lean();
      assert.equal(stored?.status, "closed"); assert.equal(stored?.realizedPnl, "1.200000");
      assert.equal(stored?.tradeResult, "profit"); assert.equal(stored?.exchangeCloseOrderId, "exit");
      assert.equal(stored?.platformFee, origin === "copy" ? "0.240000" : "0.000000");
    });
  }

  test(`${exchange}: contradictory zero-fill response cannot cancel a known filled trade`, async () => {
    const trade = await fixture();
    await recordEntryFill(String(trade._id), exchange, entry(exchange));
    const api: ExchangeRequest = async (method, path) => {
      assert.equal(method, "GET");
      if (path.includes("position/list")) return { result: { list: [] } };
      if (path.includes("account/positions")) return { data: [] };
      if (path.includes("current-position")) return { data: { list: [] } };
      return envelope(exchange, entry(exchange, "0"));
    };
    await assert.rejects(closeTradeOrder(exchange, { tradeId: String(trade._id), credentials: { apiKey: "test", apiSecret: "test" },
      pair: "BTCUSDT", direction: "buy", quantity: "1", orderId: "entry", status: "filled" }, api), { code: "ORDER_REVIEW_REQUIRED" });
    assert.equal((await Trade.findById(trade._id).lean())?.status, "filled");
  });

  test(`${exchange}: terminal entry with missing fill quantity stays unresolved`, async () => {
    const row: any = entry(exchange);
    delete row.cumExecQty; delete row.accFillSz;
    await assert.rejects(readEntry(exchange, async () => envelope(exchange, row), "BTCUSDT", "entry"), { code: "ORDER_REVIEW_REQUIRED" });
  });

  test(`${exchange}: fills arriving during remainder cancellation are included in the close`, async () => {
    let cancelled = false, closed = false;
    const api: ExchangeRequest = async (method, path, params) => {
      if (method === "POST" && path.includes("cancel")) { cancelled = true; return {}; }
      if (method === "POST") {
        assert.equal(params?.qty ?? params?.sz, "0.8");
        assert.ok(params?.reduceOnly); closed = true;
        return exchange === "bybit" ? { result: { orderId: "exit" } } : exchange === "okx" ? { data: [{ ordId: "exit" }] } : { data: { orderId: "exit" } };
      }
      if (path.includes("position/list")) return { result: { list: closed ? [] : [{ size: "0.8", side: "Buy" }] } };
      if (path.includes("account/positions")) return { data: closed ? [] : [{ pos: "0.8", mgnMode: "isolated" }] };
      if (path.includes("current-position")) return { data: { list: closed ? [] : [{ total: "0.8", symbol: "BTCUSDT", category: "USDT-FUTURES", holdMode: "one_way_mode", marginMode: "isolated", posSide: "long" }] } };
      const isExit = params?.orderId === "exit" || params?.ordId === "exit";
      const row = isExit ? { ...entry(exchange, "0.8"), orderId: "exit", ordId: "exit", orderStatus: "filled", state: "filled", avgPrice: "102", avgPx: "102" }
        : entry(exchange, cancelled ? "0.8" : "0.6", !cancelled);
      return envelope(exchange, row);
    };
    const result = await closeTradeOrder(exchange, { credentials: { apiKey: "test", apiSecret: "test" }, pair: "BTCUSDT", direction: "buy", quantity: "1", orderId: "entry", status: "pending" }, api);
    assert.equal(cancelled, true); assert.equal(result.status, "closed"); assert.equal(result.closedQuantity, "0.8");
  });
}
