import test from "node:test";
import assert from "node:assert/strict";
import { AxiosError } from "axios";
import { recoveryFailure } from "../scripts/recoveryDiagnostics.js";
import { ExchangeRequestError } from "../src/services/exchangeApiService.js";
import { TradeRiskError } from "../src/services/tradeRiskService.js";

test("recovery exposes sanitized exchange rejection details and domain errors", () => {
  const error = new ExchangeRequestError("BITGET rejected the request (code 40019). Parameter category cannot be empty.",
    { method: "GET", endpoint: "/api/v3/trade/order-info", exchangeCode: "40019", parameter: "category" });
  const message = recoveryFailure(error);
  assert.match(message, /EXCHANGE_REJECTED/);
  assert.match(message, /GET \/api\/v3\/trade\/order-info/);
  assert.match(message, /40019/);
  assert.match(message, /parameter: category/);
  assert.equal(recoveryFailure(new TradeRiskError("ORDER_REVIEW_REQUIRED", "Entry unavailable.")), "ORDER_REVIEW_REQUIRED: Entry unavailable.");
});

test("recovery does not print Axios messages, signed headers, or response bodies", () => {
  const error = new AxiosError("secret-in-transport-message");
  error.config = { headers: { "ACCESS-KEY": "secret-api-key", "ACCESS-SIGN": "secret-signature" } } as any;
  error.response = { data: { msg: "secret-in-response" } } as any;
  const message = recoveryFailure(error);
  assert.doesNotMatch(message, /secret/);
  assert.match(message, /Recovery failed/);
});
