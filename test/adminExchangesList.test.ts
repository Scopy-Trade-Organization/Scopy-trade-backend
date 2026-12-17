import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { listExchangeConnections } from "../src/controllers/adminDashboardController.js";
import { ExchangeConnection } from "../src/models/exchangeConnectionModel.js";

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

test("listExchangeConnections rejects unauthenticated requests with 401", async () => {
  const res = createMockRes();
  await listExchangeConnections({ query: {} } as any, res as any);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
});

test("listExchangeConnections validates exchange, userId, and isActive filters", async () => {
  const adminId = new mongoose.Types.ObjectId();

  const badExchangeRes = createMockRes();
  await listExchangeConnections(
    { admin: adminId, query: { exchange: "kraken" } } as any,
    badExchangeRes as any,
  );
  assert.equal(badExchangeRes.statusCode, 400);
  assert.equal(badExchangeRes.body.success, false);

  const badUserRes = createMockRes();
  await listExchangeConnections(
    { admin: adminId, query: { userId: "not-an-object-id" } } as any,
    badUserRes as any,
  );
  assert.equal(badUserRes.statusCode, 400);
  assert.equal(badUserRes.body.success, false);

  const badActiveRes = createMockRes();
  await listExchangeConnections(
    { admin: adminId, query: { isActive: "maybe" } } as any,
    badActiveRes as any,
  );
  assert.equal(badActiveRes.statusCode, 400);
  assert.equal(badActiveRes.body.success, false);
});

test("listExchangeConnections applies filters, pagination, and sanitizes credentials and PII", async t => {
  const adminId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();
  const createdAt = new Date("2026-12-01T10:00:00.000Z");

  let capturedFilter: any = null;
  let capturedSelect: string | null = null;
  let capturedSkip: number | null = null;
  let capturedLimit: number | null = null;
  let capturedPopulate: any = null;

  t.mock.method(ExchangeConnection, "countDocuments", async (filter: any) => {
    capturedFilter = filter;
    return 12;
  });

  t.mock.method(ExchangeConnection, "find", () => ({
    select(fields: string) {
      capturedSelect = fields;
      return this;
    },
    sort() {
      return this;
    },
    skip(n: number) {
      capturedSkip = n;
      return this;
    },
    limit(n: number) {
      capturedLimit = n;
      return this;
    },
    populate(opts: any) {
      capturedPopulate = opts;
      return this;
    },
    lean: async () => [
      {
        _id: connectionId,
        userId: {
          _id: userId,
          firstName: "Jane",
          lastName: "Doe",
          email: "jane@example.com",
          password: "hashed-password-secret",
          sessionVersion: 99,
        },
        exchange: "bybit",
        label: "Bybit Main",
        isActive: true,
        createdAt,
        encryptedApiKey: "iv:tag:secret-key",
        encryptedApiSecret: "iv:tag:secret-val",
        encryptedPassphrase: "iv:tag:secret-pass",
        accountInfo: { rawExchangeDump: "sensitive-raw-data" },
      },
    ],
  }) as any);

  const res = createMockRes();
  await listExchangeConnections(
    {
      admin: adminId,
      query: {
        exchange: "BYBIT",
        userId: String(userId),
        isActive: "true",
        page: "2",
        limit: "5",
      },
    } as any,
    res as any,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(capturedFilter, {
    exchange: "bybit",
    userId: String(userId),
    isActive: true,
  });
  assert.equal(capturedSelect, "_id userId exchange label isActive createdAt");
  assert.equal(capturedSkip, 5);
  assert.equal(capturedLimit, 5);
  assert.deepEqual(capturedPopulate, {
    path: "userId",
    select: "firstName lastName email",
  });

  assert.equal(res.body.page, 2);
  assert.equal(res.body.limit, 5);
  assert.equal(res.body.total, 12);
  assert.equal(res.body.pages, 3);
  assert.equal(res.body.exchanges.length, 1);

  const item = res.body.exchanges[0];
  assert.deepEqual(Object.keys(item).sort(), [
    "connectionId",
    "createdAt",
    "exchange",
    "isActive",
    "label",
    "traderEmail",
    "traderName",
    "userId",
  ]);
  assert.equal(item.connectionId, String(connectionId));
  assert.equal(item.userId, String(userId));
  assert.equal(item.traderName, "Jane Doe");
  assert.equal(item.traderEmail, "jane@example.com");
  assert.equal(item.exchange, "bybit");
  assert.equal(item.label, "Bybit Main");
  assert.equal(item.isActive, true);
  assert.equal(item.createdAt, createdAt);

  const serialized = JSON.stringify(res.body);
  assert.ok(!serialized.includes("encryptedApiKey"));
  assert.ok(!serialized.includes("encryptedApiSecret"));
  assert.ok(!serialized.includes("encryptedPassphrase"));
  assert.ok(!serialized.includes("secret-key"));
  assert.ok(!serialized.includes("hashed-password-secret"));
  assert.ok(!serialized.includes("sensitive-raw-data"));
});
