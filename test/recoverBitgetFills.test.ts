import test from "node:test";
import assert from "node:assert/strict";
import { recoverBitgetFills } from "../scripts/recoverBitgetFills.js";
import type { ExchangeRequest } from "../src/services/exchangeApiService.js";

const options = { orderId: "1510224049100050433", clientOrderId: "client", symbol: "LINKUSDT", direction: "buy" as const,
  requestedQuantity: "6", closedAt: new Date(5000) };
const fill = { execId: "entry-1", orderId: options.orderId, clientOid: "client", symbol: "LINKUSDT", category: "USDT-FUTURES", side: "buy", tradeSide: "open",
  execQty: "2", execPrice: "9", createdTime: "1000" };
const entry2 = { ...fill, execId: "entry-2", execQty: "4", execPrice: "9.03", createdTime: "2000" };
const close = { ...fill, execId: "exit-1", orderId: "exchange-close", clientOid: "close-client", side: "sell", tradeSide: "close", execQty: "6", execPrice: "9.1", createdTime: "4000" };

function apiFor(entries: any[] = [fill, entry2], window: any[] = [fill, entry2, close], openOrders: any[] = []): ExchangeRequest {
  return async (method, path, query) => {
    assert.equal(method, "GET");
    if (path.endsWith("unfilled-orders")) return { data: { list: openOrders } };
    assert.equal(path, "/api/v3/trade/fills");
    if (query?.orderId) {
      assert.equal(query.orderId, options.orderId);
      assert.equal(query.startTime, undefined, "Entry executions must not depend on stored database timestamps");
      assert.equal(query.endTime, undefined);
      return { data: { list: entries } };
    }
    assert.equal(query?.startTime, "1000"); assert.equal(query?.endTime, "5000");
    return { data: { list: window } };
  };
}

test("recover actual weighted entry and exit fills without any order-history records", async () => {
  const result = await recoverBitgetFills(apiFor(), options);
  assert.equal(result.entryFillPrice, "9.02"); assert.equal(result.exitPrice, "9.1"); assert.equal(result.orderQuantity, "6");
  assert.deepEqual(result.evidence.entryExecutionIds, ["entry-1", "entry-2"]);
  assert.deepEqual(result.evidence.exitOrderIds, ["exchange-close"]);
});

test("fill recovery paginates and deduplicates executions", async () => {
  const api: ExchangeRequest = async (method, path, query) => {
    if (query?.orderId && !query.cursor) return { data: { list: [fill], cursor: "next" } };
    if (query?.orderId) return { data: { list: [fill, entry2] } };
    return apiFor()(method, path, query);
  };
  assert.equal((await recoverBitgetFills(api, options)).orderQuantity, "6");
});

test("missing or unrelated exact-order fills cannot be used for recovery", async () => {
  for (const entries of [[], [{ ...fill, orderId: "wrong" }], [{ ...fill, clientOid: "wrong" }], [{ ...fill, symbol: "BTCUSDT" }], [{ ...fill, side: "sell" }]]) {
    await assert.rejects(recoverBitgetFills(apiFor(entries), options), { code: "ORDER_REVIEW_REQUIRED" });
  }
});

test("ambiguous, incomplete and unbalanced execution windows cannot be applied", async () => {
  for (const window of [
    [fill, entry2],
    [fill, entry2, { ...close, execQty: "5" }],
    [fill, entry2, close, { ...fill, orderId: "another-entry", execId: "foreign" }],
    [entry2, close],
    [fill, entry2, { ...close, createdTime: "1500" }],
    [fill, entry2, close, { ...close, execPrice: "9.2" }],
  ]) await assert.rejects(recoverBitgetFills(apiFor([fill, entry2], window), options), { code: "ORDER_REVIEW_REQUIRED" });
});

test("an open entry remainder or repeated cursor requires review", async () => {
  await assert.rejects(recoverBitgetFills(apiFor([fill, entry2], undefined, [{ orderId: options.orderId }]), options), { code: "ORDER_REVIEW_REQUIRED" });
  await assert.rejects(recoverBitgetFills(async () => ({ data: { list: [fill], cursor: "same" } }), options), { code: "ORDER_REVIEW_REQUIRED" });
});

test("partial entries recover only their actually executed quantity", async () => {
  const result = await recoverBitgetFills(apiFor([fill], [fill, { ...close, execQty: "2" }]), options);
  assert.equal(result.orderQuantity, "2");
});
