import test from "node:test";
import assert from "node:assert/strict";
import { ExchangeRequestError, type ExchangeRequest } from "../src/services/exchangeApiService.js";
import { recoverBitgetEntry } from "../scripts/recoverBitgetEntry.js";

const row = { orderId: "entry", clientOid: "client", symbol: "LINKUSDT", category: "USDT-FUTURES",
  orderStatus: "filled", qty: "6", cumExecQty: "6", avgPrice: "9.044", createdTime: "100000" };
const created = new Date(100000), closed = new Date(200000);
const missing = () => new ExchangeRequestError("Order unavailable.",
  { method: "GET", endpoint: "/api/v3/trade/order-info", exchangeCode: "25204" });

test("missing entry lookup recovers its exact historical fill with bounded pagination", async () => {
  const calls: string[] = [];
  const api: ExchangeRequest = async (method, path, params) => {
    assert.equal(method, "GET"); calls.push(path);
    if (path.endsWith("order-info")) throw missing();
    assert.equal(params?.startTime, "40000");
    assert.equal(params?.endTime, "200000");
    return { data: { list: params?.cursor ? [row] : [{ ...row, orderId: "other" }], cursor: params?.cursor ? "" : "next" } };
  };
  const result = await recoverBitgetEntry(api, "LINKUSDT", "entry", "client", created, closed);
  assert.equal(result.price, "9.044"); assert.equal(result.filled, true);
  assert.equal(calls.length, 3);
});

test("recovery rejects unrelated history and propagates permission failures", async () => {
  for (const change of [{ orderId: "other" }, { clientOid: "other" }, { symbol: "BTCUSDT" }, { category: "SPOT" }]) {
    const api: ExchangeRequest = async (_method, path) => {
      if (path.endsWith("order-info")) throw missing();
      return { data: { list: [{ ...row, ...change }] } };
    };
    await assert.rejects(recoverBitgetEntry(api, "LINKUSDT", "entry", "client", created, closed), { code: "ORDER_REVIEW_REQUIRED" });
  }
  const permission = new ExchangeRequestError("Permission denied.", { method: "GET", endpoint: "/api/v3/trade/order-info", exchangeCode: "40014" });
  let calls = 0;
  await assert.rejects(recoverBitgetEntry(async () => { calls++; throw permission; }, "LINKUSDT", "entry", "client", created, closed), error => error === permission);
  assert.equal(calls, 1);
});

test("available entry details do not require a history request", async () => {
  let calls = 0;
  const result = await recoverBitgetEntry(async () => { calls++; return { data: row }; }, "LINKUSDT", "entry", "client", created, closed);
  assert.equal(result.price, "9.044"); assert.equal(calls, 1);
});

test("history diagnostics distinguish an absent order from a client ID mismatch", async () => {
  for (const orderId of ["entry", "different"]) {
    const api: ExchangeRequest = async (_method, path) => {
      if (path.endsWith("order-info")) throw missing();
      return { data: { list: [{ ...row, orderId, clientOid: "different-client" }] } };
    };
    await assert.rejects(recoverBitgetEntry(api, "LINKUSDT", "entry", "client", created, closed), (error: any) => {
      assert.match(error.message, /UTA history returned 1 rows/);
      assert.match(error.message, orderId === "entry" ? /exchange order ID matches: 1/ : /exchange order ID matches: 0/);
      assert.match(error.message, /client order ID matches: 0/);
      assert.match(error.message, /does not establish that the order was Classic/);
      return error.code === "ORDER_REVIEW_REQUIRED";
    });
  }
});
