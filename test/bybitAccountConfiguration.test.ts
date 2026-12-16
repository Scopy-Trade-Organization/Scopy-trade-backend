import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { getFuturesContext } from "../src/services/futuresExchangeService.js";
import { executeTrade } from "../src/services/tradeExecutionService.js";
import { previewTradeWithDependencies } from "../src/controllers/tradeController.js";
import { TradeRiskError } from "../src/services/tradeRiskService.js";
import { encryptCredentials, http } from "../src/services/exchangeConnectionService.js";
import { Trade } from "../src/models/tradeModel.js";
import { ExchangeConnection } from "../src/models/exchangeConnectionModel.js";

const TEST_API_KEY = "bybit-test-api-key-secret-value";
const TEST_API_SECRET = "bybit-test-api-secret-value";
const TEST_PASSPHRASE = "bybit-test-passphrase-value";

function mockBybitContextRequests(
  t: any,
  overrides: {
    positions?: Array<{ positionIdx?: any; size?: string }>;
    marginMode?: string | null;
    unifiedMarginStatus?: number | null;
    coins?: Array<{
      coin: string;
      equity: string;
      walletBalance: string;
      totalPositionIM?: string;
      totalOrderIM?: string;
      locked?: string;
      collateralSwitch?: boolean;
    }>;
  },
) {
  t.mock.method(http, "get", async () => ({ data: { retCode: 0, time: Date.now() } }));
  t.mock.method(http, "request", async (config: any) => {
    const pathname = new URL(config.url).pathname;
    if (pathname === "/v5/position/list") {
      return {
        data: {
          retCode: 0,
          result: {
            list: overrides.positions ?? [{ positionIdx: 0, size: "0" }],
          },
        },
      };
    }
    if (pathname === "/v5/order/realtime") {
      return { data: { retCode: 0, result: { list: [] } } };
    }
    if (pathname === "/v5/market/instruments-info") {
      return {
        data: {
          retCode: 0,
          result: {
            list: [
              {
                symbol: "BTCUSDT",
                status: "Trading",
                settleCoin: "USDT",
                quoteCoin: "USDT",
                contractType: "LinearPerpetual",
                lotSizeFilter: {
                  qtyStep: "0.001",
                  minOrderQty: "0.001",
                  maxOrderQty: "100",
                  maxMktOrderQty: "100",
                  minNotionalValue: "5",
                },
                priceFilter: { tickSize: "0.1" },
                leverageFilter: {
                  minLeverage: "1",
                  maxLeverage: "100",
                  leverageStep: "1",
                },
              },
            ],
          },
        },
      };
    }
    if (pathname === "/v5/account/wallet-balance") {
      return {
        data: {
          retCode: 0,
          result: {
            list: [
              {
                totalAvailableBalance: "1000",
                coin: overrides.coins ?? [
                  {
                    coin: "USDT",
                    equity: "1000",
                    walletBalance: "1000",
                    totalPositionIM: "0",
                    totalOrderIM: "0",
                    locked: "0",
                    collateralSwitch: true,
                  },
                ],
              },
            ],
          },
        },
      };
    }
    if (pathname === "/v5/account/info") {
      return {
        data: {
          retCode: 0,
          result: {
            marginMode: overrides.marginMode,
            unifiedMarginStatus: overrides.unifiedMarginStatus ?? 5,
          },
        },
      };
    }
    if (pathname === "/v5/account/fee-rate") {
      return {
        data: { retCode: 0, result: { list: [{ takerFeeRate: "0.00055" }] } },
      };
    }
    if (pathname === "/v5/market/risk-limit") {
      return {
        data: {
          retCode: 0,
          result: {
            list: [
              {
                symbol: "BTCUSDT",
                riskLimitValue: "2000000",
                isLowestRisk: 1,
                maxLeverage: "100",
                maintenanceMargin: "0.005",
                initialMargin: "0.01",
                mmDeduction: "0",
              },
            ],
          },
        },
      };
    }
    throw new Error(`Unexpected Bybit path ${pathname}`);
  });
}

function mockDbModelsForTradeEndpoints(t: any) {
  process.env.EXCHANGE_ENCRYPTION_KEY = "1".repeat(64);
  process.env.EXCHANGE_MODE = "live";
  const userId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();
  const sourceTradeId = new mongoose.Types.ObjectId();
  const encrypted = encryptCredentials("bybit", {
    apiKey: TEST_API_KEY,
    apiSecret: TEST_API_SECRET,
    passphrase: TEST_PASSPHRASE,
  });

  const connectionDoc = {
    _id: connectionId,
    userId,
    exchange: "bybit",
    isActive: true,
    encryptedApiKey: encrypted.apiKey,
    encryptedApiSecret: encrypted.apiSecret,
    encryptedPassphrase: encrypted.passphrase,
  };

  const sourceTradeDoc = {
    _id: sourceTradeId,
    pair: "BTCUSDT",
    direction: "buy" as const,
    entryPrice: "100000",
    entryFillPrice: null,
    tp: "101000",
    sl: "99500",
    tradeOrigin: "pro",
    protectionStatus: "confirmed",
    status: "pending",
  };

  t.mock.method(ExchangeConnection, "findOne", () => ({
    lean: async () => connectionDoc,
  }) as any);
  t.mock.method(ExchangeConnection, "findOneAndUpdate", async () => connectionDoc as any);
  t.mock.method(ExchangeConnection, "updateOne", async () => ({ matchedCount: 1 }) as any);
  t.mock.method(Trade, "findOne", (filter: any) => ({
    lean: async () => (filter?._id ? sourceTradeDoc : null),
  }) as any);
  t.mock.method(Trade, "exists", async () => null);

  return { userId, connectionId, sourceTradeId };
}

function assertNoSensitiveCredentials(payload: unknown) {
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes(TEST_API_KEY), "API key must not appear in response");
  assert.ok(!serialized.includes(TEST_API_SECRET), "API secret must not appear in response");
  assert.ok(!serialized.includes(TEST_PASSPHRASE), "Passphrase must not appear in response");
}

test("Bybit Hedge Mode reports positionMode=hedge and checks.oneWayMode=false", async t => {
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 1, size: "0" }, { positionIdx: 2, size: "0" }],
  });

  await assert.rejects(
    () =>
      getFuturesContext("bybit", { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }, "BTCUSDT"),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "UNSUPPORTED_ACCOUNT_MODE");
      const cfg = err.details?.accountConfiguration;
      assert.equal(cfg.positionMode, "hedge");
      assert.deepEqual(cfg.positionIndices, [1, 2]);
      assert.equal(cfg.checks.oneWayMode, false);
      assert.ok(cfg.missingRequirements.some((m: string) => m.includes("Hedge Mode")));
      assertNoSensitiveCredentials(cfg);
      return true;
    },
  );
});

test("Bybit One-Way Mode with Cross Margin (REGULAR_MARGIN) reports UNSUPPORTED_MARGIN_MODE and exact config", async t => {
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "REGULAR_MARGIN",
    unifiedMarginStatus: 5,
  });

  await assert.rejects(
    () =>
      getFuturesContext("bybit", { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }, "BTCUSDT"),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "UNSUPPORTED_MARGIN_MODE");
      const cfg = err.details?.accountConfiguration;
      assert.equal(cfg.positionMode, "one_way");
      assert.equal(cfg.checks.oneWayMode, true);
      assert.equal(cfg.marginMode, "cross");
      assert.equal(cfg.rawMarginMode, "REGULAR_MARGIN");
      assert.equal(cfg.checks.isolatedMargin, false);
      assert.equal(cfg.checks.singleUsdtCollateral, true);
      assert.ok(cfg.missingRequirements.some((m: string) => m.includes("REGULAR_MARGIN")));
      assertNoSensitiveCredentials(cfg);
      return true;
    },
  );
});

test("Bybit One-Way Mode with Portfolio Margin (PORTFOLIO_MARGIN) reports UNSUPPORTED_ACCOUNT_MODE without misreporting Hedge Mode", async t => {
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "PORTFOLIO_MARGIN",
    unifiedMarginStatus: 5,
  });

  await assert.rejects(
    () =>
      getFuturesContext("bybit", { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }, "BTCUSDT"),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "UNSUPPORTED_ACCOUNT_MODE");
      const cfg = err.details?.accountConfiguration;
      assert.equal(cfg.positionMode, "one_way");
      assert.equal(cfg.checks.oneWayMode, true);
      assert.equal(cfg.marginMode, "portfolio");
      assert.equal(cfg.rawMarginMode, "PORTFOLIO_MARGIN");
      assert.equal(cfg.checks.isolatedMargin, false);
      assert.ok(cfg.missingRequirements.some((m: string) => m.includes("PORTFOLIO_MARGIN")));
      assert.ok(!cfg.missingRequirements.some((m: string) => m.includes("Hedge Mode")));
      assertNoSensitiveCredentials(cfg);
      return true;
    },
  );
});

test("Bybit One-Way Mode with non-USDT collateral enabled reports exact collateral coins without misreporting Hedge Mode", async t => {
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [
      {
        coin: "USDT",
        equity: "1000",
        walletBalance: "1000",
        totalPositionIM: "0",
        totalOrderIM: "0",
        locked: "0",
        collateralSwitch: true,
      },
      {
        coin: "BTC",
        equity: "0.25",
        walletBalance: "0.25",
        collateralSwitch: true,
      },
    ],
  });

  await assert.rejects(
    () =>
      getFuturesContext("bybit", { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }, "BTCUSDT"),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "UNSUPPORTED_ACCOUNT_MODE");
      const cfg = err.details?.accountConfiguration;
      assert.equal(cfg.positionMode, "one_way");
      assert.equal(cfg.marginMode, "isolated");
      assert.equal(cfg.checks.oneWayMode, true);
      assert.equal(cfg.checks.isolatedMargin, true);
      assert.equal(cfg.checks.singleUsdtCollateral, false);
      assert.deepEqual(cfg.nonUsdtCollateralCoins, [
        { coin: "BTC", equity: "0.25", collateralSwitch: true },
      ]);
      assert.ok(cfg.missingRequirements.some((m: string) => m.includes("BTC")));
      assert.ok(!cfg.missingRequirements.some((m: string) => m.includes("Hedge Mode")));
      assertNoSensitiveCredentials(cfg);
      return true;
    },
  );
});

test("Bybit empty or unverifiable position list reports positionMode=unknown rather than inferring One-Way Mode", async t => {
  mockBybitContextRequests(t, {
    positions: [],
    marginMode: "REGULAR_MARGIN",
    unifiedMarginStatus: 5,
  });

  await assert.rejects(
    () =>
      getFuturesContext("bybit", { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }, "BTCUSDT"),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "UNSUPPORTED_MARGIN_MODE");
      const cfg = err.details?.accountConfiguration;
      assert.equal(cfg.positionMode, "unknown");
      assert.deepEqual(cfg.positionIndices, []);
      assert.equal(cfg.checks.oneWayMode, null);
      assert.equal(cfg.marginMode, "cross");
      assertNoSensitiveCredentials(cfg);
      return true;
    },
  );
});

test("previewTrade and executeTrade expose sanitized accountConfiguration on failure and preview success", async t => {
  const { userId, connectionId, sourceTradeId } = mockDbModelsForTradeEndpoints(t);

  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [
      {
        coin: "USDT",
        equity: "1000",
        walletBalance: "1000",
        totalPositionIM: "0",
        totalOrderIM: "0",
        locked: "0",
        collateralSwitch: true,
      },
      {
        coin: "ETH",
        equity: "1.5",
        walletBalance: "1.5",
        collateralSwitch: true,
      },
    ],
  });

  const execOutcome = await executeTrade(
    userId,
    {
      exchangeConnectionId: String(connectionId),
      pair: "BTCUSDT",
      direction: "buy",
      entry: "100000",
      tp: "101000",
      sl: "99500",
    },
    true,
    { getCurrentPrice: async () => ({ price: "100000", raw: {} }) },
  );

  assert.equal(execOutcome.status, 422);
  assert.equal(execOutcome.body.code, "UNSUPPORTED_ACCOUNT_MODE");
  assert.equal(execOutcome.body.accountConfiguration?.positionMode, "one_way");
  assert.equal(execOutcome.body.accountConfiguration?.checks.singleUsdtCollateral, false);
  assert.deepEqual(execOutcome.body.accountConfiguration?.nonUsdtCollateralCoins, [
    { coin: "ETH", equity: "1.5", collateralSwitch: true },
  ]);
  assertNoSensitiveCredentials(execOutcome.body);

  let failPreviewStatus = 0;
  let failPreviewBody: any;
  await previewTradeWithDependencies(
    {
      user: userId,
      body: {
        sourceTradeId: String(sourceTradeId),
        exchangeConnectionId: String(connectionId),
      },
    } as any,
    {
      status(code: number) {
        failPreviewStatus = code;
        return this;
      },
      json(payload: any) {
        failPreviewBody = payload;
        return this;
      },
    } as any,
    { getCurrentPrice: async () => ({ price: "100000", raw: {} }) },
  );

  assert.equal(failPreviewStatus, 422);
  assert.equal(failPreviewBody.code, "UNSUPPORTED_ACCOUNT_MODE");
  assert.equal(failPreviewBody.accountConfiguration?.positionMode, "one_way");
  assert.equal(failPreviewBody.accountConfiguration?.checks.singleUsdtCollateral, false);
  assertNoSensitiveCredentials(failPreviewBody);

  // Now simulate a valid Bybit configuration and verify preview success returns accountConfiguration
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
  });

  let okPreviewStatus = 0;
  let okPreviewBody: any;
  await previewTradeWithDependencies(
    {
      user: userId,
      body: {
        sourceTradeId: String(sourceTradeId),
        exchangeConnectionId: String(connectionId),
      },
    } as any,
    {
      status(code: number) {
        okPreviewStatus = code;
        return this;
      },
      json(payload: any) {
        okPreviewBody = payload;
        return this;
      },
    } as any,
    { getCurrentPrice: async () => ({ price: "100000", raw: {} }) },
  );

  assert.equal(okPreviewStatus, 200, JSON.stringify(okPreviewBody));
  assert.equal(okPreviewBody.preview.accountConfiguration?.positionMode, "one_way");
  assert.equal(okPreviewBody.preview.accountConfiguration?.marginMode, "isolated");
  assert.equal(okPreviewBody.preview.accountConfiguration?.checks.oneWayMode, true);
  assert.equal(okPreviewBody.preview.accountConfiguration?.checks.isolatedMargin, true);
  assert.equal(okPreviewBody.preview.accountConfiguration?.checks.singleUsdtCollateral, true);
  assert.ok(
    okPreviewBody.preview.accountConfiguration?.missingRequirements.length === 0,
  );
  assertNoSensitiveCredentials(okPreviewBody);
});

test("Bybit unexpected numeric positionIdx (e.g. 3 or -1) reports positionMode=unknown rather than Hedge Mode", async t => {
  for (const unexpectedIdx of [3, -1]) {
    mockBybitContextRequests(t, {
      positions: [{ positionIdx: unexpectedIdx, size: "0" }],
    });

    await assert.rejects(
      () =>
        getFuturesContext("bybit", { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }, "BTCUSDT"),
      (err: unknown) => {
        assert.ok(err instanceof TradeRiskError);
        assert.equal(err.code, "UNSUPPORTED_ACCOUNT_MODE");
        const cfg = err.details?.accountConfiguration;
        assert.equal(cfg.positionMode, "unknown");
        assert.equal(cfg.checks.oneWayMode, null);
        assert.ok(!cfg.missingRequirements.some((m: string) => m.includes("Hedge Mode")));
        assert.ok(cfg.missingRequirements.some((m: string) => m.includes("unrecognized or missing positionIdx")));
        assertNoSensitiveCredentials(cfg);
        return true;
      },
    );
  }
});

test("Bybit missing or malformed positionIdx (e.g. undefined or string) reports positionMode=unknown rather than One-Way or Hedge Mode", async t => {
  for (const malformedPositions of [
    [{ size: "0" }],
    [{ positionIdx: "0", size: "0" }],
    [{ positionIdx: 0, size: "0" }, { positionIdx: null, size: "0" }],
  ]) {
    mockBybitContextRequests(t, {
      positions: malformedPositions,
    });

    await assert.rejects(
      () =>
        getFuturesContext("bybit", { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET }, "BTCUSDT"),
      (err: unknown) => {
        assert.ok(err instanceof TradeRiskError);
        assert.equal(err.code, "UNSUPPORTED_ACCOUNT_MODE");
        const cfg = err.details?.accountConfiguration;
        assert.equal(cfg.positionMode, "unknown");
        assert.equal(cfg.checks.oneWayMode, null);
        assert.ok(!cfg.missingRequirements.some((m: string) => m.includes("Hedge Mode")));
        assert.ok(cfg.missingRequirements.some((m: string) => m.includes("unrecognized or missing positionIdx")));
        assertNoSensitiveCredentials(cfg);
        return true;
      },
    );
  }
});
