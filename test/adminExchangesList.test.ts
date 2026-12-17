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

test("listExchangeConnections uses default page=1 and limit=20 when omitted and clamps page exceeding total pages", async t => {
  const adminId = new mongoose.Types.ObjectId();
  let capturedSkip = -1;
  let capturedLimit = -1;

  t.mock.method(ExchangeConnection, "countDocuments", async () => 25);
  t.mock.method(ExchangeConnection, "find", () => ({
    select() { return this; },
    sort() { return this; },
    skip(n: number) { capturedSkip = n; return this; },
    limit(n: number) { capturedLimit = n; return this; },
    populate() { return this; },
    lean: async () => [],
  }) as any);

  const defaultRes = createMockRes();
  await listExchangeConnections({ admin: adminId, query: {} } as any, defaultRes as any);
  assert.equal(defaultRes.statusCode, 200);
  assert.equal(defaultRes.body.page, 1);
  assert.equal(defaultRes.body.limit, 20);
  assert.equal(defaultRes.body.pages, 2);
  assert.equal(capturedSkip, 0);
  assert.equal(capturedLimit, 20);

  const clampedRes = createMockRes();
  await listExchangeConnections({ admin: adminId, query: { page: "99", limit: "10" } } as any, clampedRes as any);
  assert.equal(clampedRes.statusCode, 200);
  assert.equal(clampedRes.body.page, 3);
  assert.equal(clampedRes.body.pages, 3);
  assert.equal(capturedSkip, 20);
  assert.equal(capturedLimit, 10);
});

test("listExchangeConnections rejects fractional, non-numeric, Infinity, non-positive, and >100 pagination with 400 before querying MongoDB", async t => {
  const adminId = new mongoose.Types.ObjectId();
  let dbCalled = false;

  t.mock.method(ExchangeConnection, "countDocuments", async () => {
    dbCalled = true;
    return 0;
  });
  t.mock.method(ExchangeConnection, "find", () => {
    dbCalled = true;
    return {} as any;
  });

  const invalidQueries = [
    { page: "1.5" },
    { limit: "2.5" },
    { page: "Infinity" },
    { limit: "Infinity" },
    { page: "abc" },
    { limit: "abc" },
    { page: "0" },
    { page: "-1" },
    { limit: "0" },
    { limit: "-5" },
    { limit: "101" },
    { page: "" },
    { limit: "" },
    { page: ["1", "2"] },
  ];

  for (const query of invalidQueries) {
    const res = createMockRes();
    await listExchangeConnections({ admin: adminId, query } as any, res as any);
    assert.equal(res.statusCode, 400, `Expected 400 for query ${JSON.stringify(query)}, got ${res.statusCode}`);
    assert.equal(res.body.success, false);
  }

  assert.equal(dbCalled, false, "MongoDB must not be queried on invalid pagination parameters");
});
