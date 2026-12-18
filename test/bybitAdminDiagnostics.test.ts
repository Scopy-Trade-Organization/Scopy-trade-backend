import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { getBybitAccountDiagnosticsWithDependencies } from "../src/controllers/adminDashboardController.js";
import { adminAuthenticate } from "../src/middleware/authenticationMiddleware.js";
import { signAccessToken } from "../src/helpers/jwtHelper.js";
import { previewTradeWithDependencies } from "../src/controllers/tradeController.js";
import { executeTrade } from "../src/services/tradeExecutionService.js";
import {
  getFuturesContext,
  recordBybitConfigurationDiagnosticAudit,
} from "../src/services/futuresExchangeService.js";
import { encryptCredentials, http } from "../src/services/exchangeConnectionService.js";
import { TradeRiskError } from "../src/services/tradeRiskService.js";
import AuditLog from "../src/models/auditLogModel.js";
import { ExchangeConnection } from "../src/models/exchangeConnectionModel.js";
import { Trade } from "../src/models/tradeModel.js";

const TEST_API_KEY = "bybit-admin-diag-api-key-secret";
const TEST_API_SECRET = "bybit-admin-diag-api-secret";
const TEST_PASSPHRASE = "bybit-admin-diag-passphrase";

function createMockRes() {
  const res = {
    statusCode: 0,
    body: null as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function assertNoSensitiveCredentials(payload: unknown) {
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes(TEST_API_KEY), "API key must not leak");
  assert.ok(!serialized.includes(TEST_API_SECRET), "API secret must not leak");
  assert.ok(!serialized.includes(TEST_PASSPHRASE), "Passphrase must not leak");
}

function mockBybitEndpoints(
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
          result: { list: overrides.positions ?? [{ positionIdx: 0, size: "0" }] },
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
                leverageFilter: { minLeverage: "1", maxLeverage: "100", leverageStep: "1" },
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
            marginMode: overrides.marginMode ?? "ISOLATED_MARGIN",
            unifiedMarginStatus: overrides.unifiedMarginStatus ?? 5,
          },
        },
      };
    }
    if (pathname === "/v5/account/fee-rate") {
      return { data: { retCode: 0, result: { list: [{ takerFeeRate: "0.00055" }] } } };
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

test("adminAuthenticate rejects missing token and non-admin user tokens", async () => {
  process.env.JWT_SECRET = "test-jwt-secret-value-for-admin-diagnostics";
  process.env.JWT_EXPIRES_IN = "15m";

  const noCookieRes = createMockRes();
  let nextCalled = false;
  await adminAuthenticate({ cookies: {} } as any, noCookieRes as any, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(noCookieRes.statusCode, 401);

  const userToken = signAccessToken(new mongoose.Types.ObjectId().toString(), "user", 0);
  const wrongRoleRes = createMockRes();
  await adminAuthenticate(
    { cookies: { admin_token: userToken } } as any,
    wrongRoleRes as any,
    () => {
      nextCalled = true;
    },
  );
  assert.equal(nextCalled, false);
  assert.equal(wrongRoleRes.statusCode, 401);
});

test("getBybitAccountDiagnostics rejects unauthenticated requests, non-Bybit connections, and inactive connections", async t => {
  process.env.EXCHANGE_ENCRYPTION_KEY = "1".repeat(64);
  const adminId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();

  const unauthRes = createMockRes();
  await getBybitAccountDiagnosticsWithDependencies(
    { params: { connectionId: String(connectionId) }, query: {} } as any,
    unauthRes as any,
  );
  assert.equal(unauthRes.statusCode, 401);

  t.mock.method(ExchangeConnection, "findById", () => ({
    lean: async () => ({
      _id: connectionId,
      userId: new mongoose.Types.ObjectId(),
      exchange: "bitget",
      isActive: true,
    }),
  }) as any);
  const nonBybitRes = createMockRes();
  await getBybitAccountDiagnosticsWithDependencies(
    { admin: adminId, params: { connectionId: String(connectionId) }, query: {} } as any,
    nonBybitRes as any,
  );
  assert.equal(nonBybitRes.statusCode, 422);
  assert.equal(nonBybitRes.body.code, "UNSUPPORTED_EXCHANGE");

  t.mock.method(ExchangeConnection, "findById", () => ({
    lean: async () => ({
      _id: connectionId,
      userId: new mongoose.Types.ObjectId(),
      exchange: "bybit",
      isActive: false,
    }),
  }) as any);
  const inactiveRes = createMockRes();
  await getBybitAccountDiagnosticsWithDependencies(
    { admin: adminId, params: { connectionId: String(connectionId) }, query: {} } as any,
    inactiveRes as any,
  );
  assert.equal(inactiveRes.statusCode, 409);
});

test("getBybitAccountDiagnostics returns sanitized compatible, incompatible, and unknown Bybit diagnostics", async t => {
  process.env.EXCHANGE_ENCRYPTION_KEY = "1".repeat(64);
  process.env.EXCHANGE_MODE = "live";
  const adminId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();
  const encrypted = encryptCredentials("bybit", {
    apiKey: TEST_API_KEY,
    apiSecret: TEST_API_SECRET,
    passphrase: TEST_PASSPHRASE,
  });

  t.mock.method(ExchangeConnection, "findById", () => ({
    lean: async () => ({
      _id: connectionId,
      userId,
      exchange: "bybit",
      isActive: true,
      encryptedApiKey: encrypted.apiKey,
      encryptedApiSecret: encrypted.apiSecret,
      encryptedPassphrase: encrypted.passphrase,
    }),
  }) as any);

  // 1. Compatible configuration
  mockBybitEndpoints(t, {
    positions: [{ positionIdx: 0, size: "0" }],
    marginMode: "ISOLATED_MARGIN",
    unifiedMarginStatus: 5,
  });
  const okRes = createMockRes();
  await getBybitAccountDiagnosticsWithDependencies(
    { admin: adminId, params: { connectionId: String(connectionId) }, query: {} } as any,
    okRes as any,
    { getFuturesContext: (ex, creds, pair) => getFuturesContext(ex, creds, pair) },
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.compatible, true);
  assert.equal(okRes.body.errorCode, null);
  assert.equal(okRes.body.accountConfiguration.positionMode, "one_way");
  assert.equal(okRes.body.accountConfiguration.checks.oneWayMode, true);
  assert.equal(okRes.body.accountConfiguration.checks.isolatedMargin, true);
  assert.equal(okRes.body.accountConfiguration.checks.singleUsdtCollateral, true);
  assert.equal(okRes.body.accountConfiguration.checks.usdtBalanceAvailable, true);
  assert.equal(okRes.body.accountConfiguration.compatibility.accountCompatible, true);
  assert.equal(okRes.body.accountConfiguration.compatibility.tradeReady, true);
  assertNoSensitiveCredentials(okRes.body);

  // 1b. Compatible Isolated + One-Way + non-USDT collateral enabled
  mockBybitEndpoints(t, {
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
        equity: "0.5",
        walletBalance: "0.5",
        collateralSwitch: true,
      },
    ],
  });
  const multiAssetRes = createMockRes();
  await getBybitAccountDiagnosticsWithDependencies(
    { admin: adminId, params: { connectionId: String(connectionId) }, query: {} } as any,
    multiAssetRes as any,
    { getFuturesContext: (ex, creds, pair) => getFuturesContext(ex, creds, pair) },
  );
  assert.equal(multiAssetRes.statusCode, 200);
  assert.equal(multiAssetRes.body.compatible, true);
  assert.equal(multiAssetRes.body.errorCode, null);
  assert.equal(multiAssetRes.body.accountConfiguration.checks.oneWayMode, true);
  assert.equal(multiAssetRes.body.accountConfiguration.checks.isolatedMargin, true);
  assert.equal(multiAssetRes.body.accountConfiguration.checks.usdtBalanceAvailable, true);
  assert.equal(multiAssetRes.body.accountConfiguration.compatibility.accountCompatible, true);
  assert.equal(multiAssetRes.body.accountConfiguration.compatibility.tradeReady, true);
  assert.equal(multiAssetRes.body.accountConfiguration.usdtAvailableBalance, "1000");
  assert.deepEqual(multiAssetRes.body.accountConfiguration.missingRequirements, []);
  assertNoSensitiveCredentials(multiAssetRes.body);

  // 2. Unknown position mode + Cross Margin
  mockBybitEndpoints(t, {
    positions: [],
    marginMode: "REGULAR_MARGIN",
    unifiedMarginStatus: 5,
  });
  const unknownRes = createMockRes();
  await getBybitAccountDiagnosticsWithDependencies(
    { admin: adminId, params: { connectionId: String(connectionId) }, query: {} } as any,
    unknownRes as any,
    { getFuturesContext: (ex, creds, pair) => getFuturesContext(ex, creds, pair) },
  );
  assert.equal(unknownRes.statusCode, 200);
  assert.equal(unknownRes.body.compatible, false);
  assert.equal(unknownRes.body.errorCode, "UNSUPPORTED_MARGIN_MODE");
  assert.equal(unknownRes.body.accountConfiguration.positionMode, "unknown");
  assert.equal(unknownRes.body.accountConfiguration.checks.oneWayMode, null);
  assert.equal(unknownRes.body.accountConfiguration.marginMode, "cross");
  assert.equal(unknownRes.body.accountConfiguration.checks.isolatedMargin, false);
  assertNoSensitiveCredentials(unknownRes.body);
});

test("AuditLog persists sanitized Bybit diagnostics on preview/execution failures and deduplicates repeated identical attempts", async t => {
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

  const createdLogs: any[] = [];
  t.mock.method(AuditLog, "findOne", () => ({
    sort() {
      return this;
    },
    select() {
      return this;
    },
    lean: async () => (createdLogs.length ? createdLogs[createdLogs.length - 1] : null),
  }) as any);
  t.mock.method(AuditLog, "create", async (doc: any) => {
    createdLogs.push(doc);
    return doc;
  });

  mockBybitEndpoints(t, {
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
        coin: "BTC",
        equity: "0.5",
        walletBalance: "0.5",
        collateralSwitch: true,
      },
    ],
  });

  // 1. First failure via executeTrade creates an AuditLog entry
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
  assert.equal(createdLogs.length, 1);
  assert.equal(createdLogs[0].action, "Bybit Account Configuration Rejected");
  assert.equal(String(createdLogs[0].userId), String(userId));
  assert.equal(String(createdLogs[0].targetId), String(connectionId));
  assert.equal(createdLogs[0].details.errorCode, "UNSUPPORTED_MARGIN_MODE");
  assert.equal(createdLogs[0].details.accountConfiguration.positionMode, "one_way");
  assert.equal(createdLogs[0].details.accountConfiguration.checks.isolatedMargin, false);
  assertNoSensitiveCredentials(createdLogs[0]);

  // 2. Repeated identical failure via previewTrade within 5 minutes is deduplicated
  const previewRes = createMockRes();
  await previewTradeWithDependencies(
    {
      user: userId,
      body: {
        sourceTradeId: String(sourceTradeId),
        exchangeConnectionId: String(connectionId),
      },
    } as any,
    previewRes as any,
    { getCurrentPrice: async () => ({ price: "100000", raw: {} }) },
  );
  assert.equal(previewRes.statusCode, 422);
  assert.equal(createdLogs.length, 1, "Identical repeated diagnostic within 5 minutes must be deduplicated");

  // 3. A different configuration error creates a new AuditLog entry
  await recordBybitConfigurationDiagnosticAudit({
    userId,
    exchangeConnectionId: connectionId,
    source: "previewTrade",
    error: new TradeRiskError("UNSUPPORTED_ACCOUNT_MODE", "Portfolio margin unsupported", {
      accountConfiguration: {
        exchange: "bybit",
        symbol: "BTCUSDT",
        positionMode: "one_way",
        marginMode: "portfolio",
        checks: { oneWayMode: true, isolatedMargin: false, singleUsdtCollateral: false, usdtBalanceAvailable: true },
        missingRequirements: ["Margin mode is Portfolio Margin (PORTFOLIO_MARGIN)."],
      },
    }),
  });
  assert.equal(createdLogs.length, 2);
  assert.equal(createdLogs[1].details.errorCode, "UNSUPPORTED_ACCOUNT_MODE");
});
