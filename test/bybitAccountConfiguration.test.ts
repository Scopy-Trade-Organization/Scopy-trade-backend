import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  getFuturesContext,
  refreshAvailableFuturesBalance,
} from "../src/services/futuresExchangeService.js";
import { executeTrade } from "../src/services/tradeExecutionService.js";
import { previewTradeWithDependencies } from "../src/controllers/tradeController.js";
import { planTrade } from "../src/services/tradePlanningService.js";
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
      bonus?: string;
      spotBorrow?: string;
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

test("Bybit Isolated + One-Way Mode with non-USDT collateral enabled is compatible and sizes strictly from USDT", async t => {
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

  const ctx = await getFuturesContext(
    "bybit",
    { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
    "BTCUSDT",
  );
  assert.equal(ctx.availableBalance, "1000");
  assert.equal(ctx.accountBalance, "1000");
  assert.equal(ctx.marginMode, "isolated");
  assert.equal(ctx.accountConfiguration?.positionMode, "one_way");
  assert.equal(ctx.accountConfiguration?.marginMode, "isolated");
  assert.equal(ctx.accountConfiguration?.checks.oneWayMode, true);
  assert.equal(ctx.accountConfiguration?.checks.isolatedMargin, true);
  assert.equal(ctx.accountConfiguration?.checks.usdtBalanceAvailable, true);
  assert.equal(ctx.accountConfiguration?.compatibility.accountCompatible, true);
  assert.equal(ctx.accountConfiguration?.compatibility.tradeReady, true);
  assert.equal(ctx.accountConfiguration?.usdtAvailableBalance, "1000");
  assert.deepEqual(ctx.accountConfiguration?.missingRequirements, []);
  assertNoSensitiveCredentials(ctx);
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

  // Cross Margin failure exposes sanitized accountConfiguration on both executeTrade and previewTrade
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "REGULAR_MARGIN",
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
  assert.equal(execOutcome.body.code, "UNSUPPORTED_MARGIN_MODE");
  assert.equal(execOutcome.body.accountConfiguration?.positionMode, "one_way");
  assert.equal(execOutcome.body.accountConfiguration?.marginMode, "cross");
  assert.equal(execOutcome.body.accountConfiguration?.checks.isolatedMargin, false);
  assert.equal(execOutcome.body.accountConfiguration?.compatibility.accountCompatible, false);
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
  assert.equal(failPreviewBody.code, "UNSUPPORTED_MARGIN_MODE");
  assert.equal(failPreviewBody.accountConfiguration?.positionMode, "one_way");
  assert.equal(failPreviewBody.accountConfiguration?.checks.isolatedMargin, false);
  assertNoSensitiveCredentials(failPreviewBody);

  // Valid Isolated + One-Way configuration (even with ETH collateral) returns 200 and accountConfiguration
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
  assert.equal(okPreviewBody.preview.accountConfiguration?.checks.usdtBalanceAvailable, true);
  assert.equal(okPreviewBody.preview.accountConfiguration?.compatibility.accountCompatible, true);
  assert.equal(okPreviewBody.preview.accountConfiguration?.compatibility.tradeReady, true);
  assert.equal(okPreviewBody.preview.balance, "1000");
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

test("Bybit Isolated + One-Way sizing uses verified USDT only and is identical with multiple non-USDT assets (collateral on or off)", async t => {
  process.env.EXCHANGE_MODE = "live";
  const usdtOnlyCoin = [
    {
      coin: "USDT",
      equity: "1000",
      walletBalance: "1000",
      totalPositionIM: "0",
      totalOrderIM: "0",
      locked: "0",
      collateralSwitch: true,
    },
  ];
  const multiAltcoins = (collateralSwitch: boolean) => [
    ...usdtOnlyCoin,
    { coin: "LINK", equity: "5", walletBalance: "5", collateralSwitch },
    { coin: "SUI", equity: "40", walletBalance: "40", collateralSwitch },
    { coin: "CAKE", equity: "10", walletBalance: "10", collateralSwitch },
    { coin: "ATOM", equity: "5", walletBalance: "5", collateralSwitch },
    { coin: "WLD", equity: "15", walletBalance: "15", collateralSwitch },
    { coin: "JUP", equity: "30", walletBalance: "30", collateralSwitch },
    { coin: "PYTH", equity: "50", walletBalance: "50", collateralSwitch },
  ];

  const planArgs = {
    pair: "BTCUSDT",
    direction: "buy" as const,
    entry: "100000",
    sl: "99500",
    tp: "101000",
  };

  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: usdtOnlyCoin,
  });
  const usdtOnlyPlan = await planTrade(
    "bybit",
    { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
    planArgs,
    { getCurrentPrice: async () => ({ price: "100000", raw: {} }) },
  );

  for (const collateralEnabled of [true, false]) {
    mockBybitContextRequests(t, {
      positions: [{ positionIdx: 0, size: "0" }],
      marginMode: "ISOLATED_MARGIN",
      unifiedMarginStatus: 5,
      coins: multiAltcoins(collateralEnabled),
    });
    const multiAssetPlan = await planTrade(
      "bybit",
      { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
      planArgs,
      { getCurrentPrice: async () => ({ price: "100000", raw: {} }) },
    );

    assert.equal(multiAssetPlan.sizing.availableBalance, usdtOnlyPlan.sizing.availableBalance);
    assert.equal(multiAssetPlan.sizing.riskAmount, usdtOnlyPlan.sizing.riskAmount);
    assert.equal(multiAssetPlan.sizing.positionQuantity, usdtOnlyPlan.sizing.positionQuantity);
    assert.equal(multiAssetPlan.sizing.orderQuantity, usdtOnlyPlan.sizing.orderQuantity);
    assert.equal(multiAssetPlan.context.accountConfiguration?.compatibility.accountCompatible, true);
    assert.equal(multiAssetPlan.context.accountConfiguration?.compatibility.tradeReady, true);
  }
});

test("Bybit Isolated + One-Way rejects when total equity is high due to altcoins but USDT is insufficient", async t => {
  process.env.EXCHANGE_MODE = "live";
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [
      {
        coin: "USDT",
        equity: "2.00",
        walletBalance: "2.00",
        totalPositionIM: "0",
        totalOrderIM: "0",
        locked: "0",
        collateralSwitch: true,
      },
      { coin: "LINK", equity: "10", walletBalance: "10", collateralSwitch: true },
      { coin: "SUI", equity: "50", walletBalance: "50", collateralSwitch: true },
    ],
  });

  await assert.rejects(
    () =>
      planTrade(
        "bybit",
        { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
        {
          pair: "BTCUSDT",
          direction: "buy",
          entry: "100000",
          sl: "99500",
          tp: "101000",
        },
        { getCurrentPrice: async () => ({ price: "100000", raw: {} }) },
      ),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "MINIMUM_QUANTITY");
      return true;
    },
  );
});

test("Bybit Isolated available USDT deducts existing position margin (totalPositionIM) and open order margin (totalOrderIM) without double-counting", async t => {
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [
      {
        coin: "USDT",
        equity: "1000",
        walletBalance: "1000",
        totalPositionIM: "350",
        totalOrderIM: "150",
        locked: "50",
        collateralSwitch: true,
      },
      { coin: "BTC", equity: "1", walletBalance: "1", collateralSwitch: true },
    ],
  });

  const ctx = await getFuturesContext(
    "bybit",
    { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
    "BTCUSDT",
  );
  assert.equal(ctx.availableBalance, "450");
  assert.equal(ctx.accountConfiguration?.usdtAvailableBalance, "450");
  assert.equal(ctx.accountConfiguration?.checks.usdtBalanceAvailable, true);
});

test("Bybit rejects zero USDT even when non-USDT holdings exist", async t => {
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [
      {
        coin: "USDT",
        equity: "0",
        walletBalance: "0",
        totalPositionIM: "0",
        totalOrderIM: "0",
        locked: "0",
        collateralSwitch: true,
      },
      { coin: "BTC", equity: "2", walletBalance: "2", collateralSwitch: true },
    ],
  });

  await assert.rejects(
    () =>
      getFuturesContext(
        "bybit",
        { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
        "BTCUSDT",
      ),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "INVALID_EXCHANGE_RULES");
      const cfg = err.details?.accountConfiguration;
      assert.equal(cfg?.checks.oneWayMode, true);
      assert.equal(cfg?.checks.isolatedMargin, true);
      assert.equal(cfg?.checks.usdtBalanceAvailable, false);
      assert.equal(cfg?.compatibility.accountCompatible, true);
      assert.equal(cfg?.compatibility.tradeReady, false);
      return true;
    },
  );
});

test("Bybit fails safely on unknown margin mode, missing/malformed USDT balance, timeout, and unexpected response shape", async t => {
  // 1. Unknown margin mode
  for (const unknownMode of [null, undefined, "UNKNOWN_MODE"]) {
    mockBybitContextRequests(t, {
      positions: [{ positionIdx: 0, size: "0" }],
      marginMode: unknownMode as any,
      unifiedMarginStatus: 5,
    });
    await assert.rejects(
      () =>
        getFuturesContext(
          "bybit",
          { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
          "BTCUSDT",
        ),
      (err: unknown) => {
        assert.ok(err instanceof TradeRiskError);
        assert.equal(err.code, "UNSUPPORTED_ACCOUNT_MODE");
        assert.equal(err.details?.accountConfiguration?.marginMode, "unknown");
        return true;
      },
    );
  }

  // 2. Missing USDT entry
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [{ coin: "BTC", equity: "1", walletBalance: "1", collateralSwitch: true }],
  });
  await assert.rejects(
    () =>
      getFuturesContext(
        "bybit",
        { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
        "BTCUSDT",
      ),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "BALANCE_UNAVAILABLE");
      assert.equal(err.details?.accountConfiguration?.checks.usdtBalanceAvailable, false);
      return true;
    },
  );

  // 3. Malformed USDT walletBalance
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [
      {
        coin: "USDT",
        equity: "100",
        walletBalance: "not-a-number",
        totalPositionIM: "0",
        totalOrderIM: "0",
        locked: "0",
        collateralSwitch: true,
      },
    ],
  });
  await assert.rejects(
    () =>
      getFuturesContext(
        "bybit",
        { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
        "BTCUSDT",
      ),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "INVALID_EXCHANGE_RULES");
      return true;
    },
  );

  // 4. API timeout / incomplete response
  t.mock.method(http, "get", async () => {
    throw new Error("timeout of 8000ms exceeded");
  });
  await assert.rejects(
    () =>
      getFuturesContext(
        "bybit",
        { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
        "BTCUSDT",
      ),
  );

  // 5. Unexpected response structure (positions result.list is not an array)
  t.mock.method(http, "get", async () => ({ data: { retCode: 0, time: Date.now() } }));
  t.mock.method(http, "request", async () => ({
    data: { retCode: 0, result: { list: null } },
  }));
  await assert.rejects(
    () =>
      getFuturesContext(
        "bybit",
        { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
        "BTCUSDT",
      ),
    (err: unknown) => {
      assert.ok(err instanceof TradeRiskError);
      assert.equal(err.code, "INVALID_EXCHANGE_RESPONSE");
      return true;
    },
  );
});

test("Bybit isolated USDT available balance does not double-count spotBorrow in getFuturesContext, diagnostics, or refreshAvailableFuturesBalance", async t => {
  mockBybitContextRequests(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
    coins: [
      {
        coin: "USDT",
        equity: "1000",
        walletBalance: "1000",
        totalPositionIM: "100",
        totalOrderIM: "50",
        locked: "25",
        bonus: "15",
        spotBorrow: "200",
        collateralSwitch: true,
      },
      {
        coin: "BTC",
        equity: "2.5",
        walletBalance: "2.5",
        spotBorrow: "0.5",
        collateralSwitch: true,
      },
    ],
  });

  // 1000 - 100 - 50 - 25 - 15 = 810 (spotBorrow=200 must NOT be subtracted again)
  const ctx = await getFuturesContext(
    "bybit",
    { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
    "BTCUSDT",
  );
  assert.equal(ctx.availableBalance, "810");
  assert.equal(ctx.accountConfiguration?.usdtAvailableBalance, "810");
  assert.equal(ctx.accountConfiguration?.checks.usdtBalanceAvailable, true);

  const refreshed = await refreshAvailableFuturesBalance(
    "bybit",
    { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
    ctx,
  );
  assert.equal(refreshed, "810");
});

test("Bybit isolated USDT available balance deducts bonus, totalPositionIM, totalOrderIM, and locked independently and together, isolated from non-USDT assets", async t => {
  const cases = [
    {
      name: "bonus only",
      usdt: { walletBalance: "1000", totalPositionIM: "0", totalOrderIM: "0", locked: "0", bonus: "40" },
      expected: "960",
    },
    {
      name: "totalPositionIM only",
      usdt: { walletBalance: "1000", totalPositionIM: "120", totalOrderIM: "0", locked: "0", bonus: "0" },
      expected: "880",
    },
    {
      name: "totalOrderIM only",
      usdt: { walletBalance: "1000", totalPositionIM: "0", totalOrderIM: "80", locked: "0", bonus: "0" },
      expected: "920",
    },
    {
      name: "locked only",
      usdt: { walletBalance: "1000", totalPositionIM: "0", totalOrderIM: "0", locked: "30", bonus: "0" },
      expected: "970",
    },
    {
      name: "all fields combined with empty string bonus fallback rejected safely if non-numeric",
      usdt: { walletBalance: "1000", totalPositionIM: "120", totalOrderIM: "80", locked: "30", bonus: "40", spotBorrow: "100" },
      expected: "730",
    },
    {
      name: "empty string bonus treated as 0",
      usdt: { walletBalance: "500", totalPositionIM: "50", totalOrderIM: "25", locked: "10", bonus: "" },
      expected: "415",
    },
  ];

  for (const tc of cases) {
    mockBybitContextRequests(t, {
      positions: [{ positionIdx: 0, size: "0" }],
      marginMode: "ISOLATED_MARGIN",
      unifiedMarginStatus: 5,
      coins: [
        {
          coin: "USDT",
          equity: tc.usdt.walletBalance,
          ...tc.usdt,
          collateralSwitch: true,
        },
        {
          coin: "ETH",
          equity: "5000",
          walletBalance: "5000",
          totalPositionIM: "100",
          totalOrderIM: "50",
          locked: "25",
          bonus: "10",
          collateralSwitch: true,
        },
      ],
    });

    const ctx = await getFuturesContext(
      "bybit",
      { apiKey: TEST_API_KEY, apiSecret: TEST_API_SECRET },
      "BTCUSDT",
    );
    assert.equal(ctx.availableBalance, tc.expected, `Failed case: ${tc.name}`);
    assert.equal(ctx.accountConfiguration?.usdtAvailableBalance, tc.expected, `Failed diagnostics case: ${tc.name}`);
  }
});
