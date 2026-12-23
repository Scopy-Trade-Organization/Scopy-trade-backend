import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import cookieParser from "cookie-parser";
import bcrypt from "bcrypt";
import nodemailer from "nodemailer";
import { registerUser, login, refreshToken, verifySignupOtp } from "../src/controllers/authControllers.js";
import { issueOtp } from "../src/services/otpService.js";
import { migrateUserStatuses } from "../scripts/migrate-user-statuses.js";
import mongoose from "mongoose";
import type { AddressInfo } from "node:net";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import User from "../src/models/userModel.js";
import { Trade } from "../src/models/tradeModel.js";
import { CopySubscription, CopyExecution, CopyExecutionLock, CopyNotification } from "../src/models/copySubscriptionModel.js";
import { ExchangeConnection } from "../src/models/exchangeConnectionModel.js";
import proRouter from "../src/routes/proTraderDashboardRoutes.js";
import copyRouter from "../src/routes/copyTraderDashboardRoutes.js";
import userAuthRouter from "../src/routes/userAuthRoutes.js";
import { signRefreshToken, signAccessToken } from "../src/helpers/jwtHelper.js";
import { deliverCopyFailureEmails, drainCopyQueue, enqueueAutomaticCopies } from "../src/services/automaticCopyService.js";
import { getProfitShareSummary } from "../src/services/profitSharingService.js";

let database: MongoMemoryReplSet;
let server: ReturnType<express.Express["listen"]>;
let baseUrl: string;
const sentEmails: any[] = [];
const originalOtpSecret = process.env.OTP_SECRET, originalRefreshExpiry = process.env.JWT_REFRESH_EXPIRES_IN;
const originalSecret = process.env.JWT_SECRET, originalExpiry = process.env.JWT_EXPIRES_IN;
before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60_000 }] });
  await mongoose.connect(database.getUri());
  await Promise.all([User.init(), CopySubscription.init(), CopyExecution.init(), CopyExecutionLock.init()]);
  process.env.OTP_SECRET = "user-status-tests-only-32-character-secret";
  process.env.JWT_REFRESH_EXPIRES_IN = "7d";
  process.env.JWT_SECRET = "trading-access-tests-only-32-character-secret";
  process.env.JWT_EXPIRES_IN = "15m";
  process.env.SMTP_USER = "test@example.com";
  process.env.SMTP_PASS = "test-only";
  test.mock.method(nodemailer, "createTransport", () => ({ sendMail: async (message: any) => { sentEmails.push(message); } }) as any);
  const app = express();
  app.use(express.json(), cookieParser());
  app.post("/register", registerUser);
  app.post("/login", login);
  app.post("/refresh", refreshToken);
  app.post("/verify-signup", verifySignupOtp);
  app.use("/auth", userAuthRouter);
  app.use("/pro", proRouter);
  app.use("/copy", copyRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  if (server) await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  await mongoose.disconnect();
  await database?.stop();
  if (originalOtpSecret === undefined) delete process.env.OTP_SECRET; else process.env.OTP_SECRET = originalOtpSecret;
  if (originalRefreshExpiry === undefined) delete process.env.JWT_REFRESH_EXPIRES_IN; else process.env.JWT_REFRESH_EXPIRES_IN = originalRefreshExpiry;
  if (originalSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = originalSecret;
  if (originalExpiry === undefined) delete process.env.JWT_EXPIRES_IN; else process.env.JWT_EXPIRES_IN = originalExpiry;
});
async function user(role: "ProTrader" | "CopyTrader", status?: string) {
  const _id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id, email: `${_id}@example.com`, firstName: "Test", lastName: "Trader", traderID: String(_id), role, isVerified: status !== "pending", ...(status ? { status } : {}), sessionVersion: 0, settlementOwed: mongoose.Types.Decimal128.fromString("0.000000") });
  return { _id, cookie: `user_token=${signAccessToken(String(_id), "user", 0)}` };
}
function request(path: string, cookie: string, method = "POST") {
  return fetch(baseUrl + path, { method, headers: { Cookie: cookie, "Content-Type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify({}) } : {}) });
}

test("pending and suspended accounts cannot use platform routes", async () => {
  for (const status of ["pending", "suspended"]) {
    const pro = await user("ProTrader", status), copier = await user("CopyTrader", status);
    for (const [path, cookie, method] of [
      ["/pro/trades", pro.cookie, "POST"], ["/pro/trades", pro.cookie, "GET"],
      ["/copy/traders", copier.cookie, "GET"], ["/copy/traders/invalid/copy", copier.cookie, "POST"],
      [`/pro/trades/${new mongoose.Types.ObjectId()}/close`, pro.cookie, "POST"],
    ]) {
      const response = await request(path!, cookie!, method!);
      assert.equal(response.status, 403, path);
      assert.equal((await response.json()).code, status === "pending" ? "EMAIL_NOT_VERIFIED" : "ACCOUNT_SUSPENDED");
    }
  }
});

test("active users can create trades and suspension blocks the existing session", async () => {
  const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
  // Invalid trade input reaches validation after authentication succeeds.
  assert.equal((await request("/pro/trades", pro.cookie)).status, 400);
  assert.equal((await request("/copy/traders/invalid/copy", copier.cookie)).status, 400);
  await User.updateMany({ _id: { $in: [pro._id, copier._id] } }, { $set: { status: "suspended" } });
  assert.equal((await request("/pro/trades", pro.cookie)).status, 403);
  assert.equal((await request("/copy/traders/invalid/copy", copier.cookie)).status, 403);
});

test("active copy traders discover only active pro traders", async () => {
  const unavailable = await Promise.all([user("ProTrader", "pending"), user("ProTrader", "suspended")]);
  const activePro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
  const discovery = await request("/copy/traders", copier.cookie, "GET");
  assert.equal(discovery.status, 200);
  const traders = (await discovery.json()).traders as { _id: string }[];
  assert.ok(traders.some(trader => trader._id === String(activePro._id)));
  for (const pro of unavailable) {
    assert.ok(!traders.some(trader => trader._id === String(pro._id)));
    assert.equal((await request(`/copy/traders/${pro._id}`, copier.cookie, "GET")).status, 404);
  }
});

test("legacy accounts can subscribe without allocation and restart the same subscription", async () => {
  const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
  await User.collection.updateOne({ _id: copier._id }, { $unset: { settlementOwed: mongoose.Types.Decimal128.fromString("0.000001") } });
  const connection = await ExchangeConnection.create({ userId: copier._id, exchange: "bybit" });
  const subscribe = (body: unknown = { exchangeConnectionId: connection._id }) => fetch(`${baseUrl}/copy/traders/${pro._id}/copy`, {
    method: "POST", headers: { Cookie: copier.cookie, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const response = await subscribe();
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.subscription.allocation, undefined);
  assert.equal((await User.findById(copier._id).lean())?.settlementOwed?.toString(), undefined);
  assert.equal((await getProfitShareSummary(copier._id)).pendingAmount, "0.000000");
  assert.equal((await subscribe()).status, 409);
  assert.equal((await request(`/copy/traders/${pro._id}/copy`, copier.cookie, "DELETE")).status, 200);
  // An older client may still submit allocation; it has no effect on copying.
  const restarted = await subscribe({ exchangeConnectionId: connection._id, allocation: 1e12 });
  assert.equal(restarted.status, 201);
  assert.equal((await restarted.json()).subscription._id, result.subscription._id);
  assert.equal(await CopySubscription.countDocuments({ copierId: copier._id, proTraderId: pro._id }), 1);
});

test("subscription validates the account and concurrent requests cannot create duplicates", async () => {
  const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
  const other = await user("CopyTrader", "active");
  const connection = await ExchangeConnection.create({ userId: copier._id, exchange: "bybit" });
  const otherConnection = await ExchangeConnection.create({ userId: other._id, exchange: "bybit" });
  const subscribe = (body?: unknown) => fetch(`${baseUrl}/copy/traders/${pro._id}/copy`, {
    method: "POST", headers: { Cookie: copier.cookie, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await subscribe()).status, 400);
  assert.equal((await subscribe({ exchangeConnectionId: otherConnection._id })).status, 422);
  await ExchangeConnection.updateOne({ _id: connection._id }, { $set: { isActive: false } });
  assert.equal((await subscribe({ exchangeConnectionId: connection._id })).status, 422);
  await ExchangeConnection.updateOne({ _id: connection._id }, { $set: { isActive: true } });
  const responses = await Promise.all([subscribe({ exchangeConnectionId: connection._id }), subscribe({ exchangeConnectionId: connection._id })]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  assert.equal(await CopySubscription.countDocuments({ copierId: copier._id, proTraderId: pro._id }), 1);
});

test("pending pro entries can be copied before filling, while protection under review waits without executing", async () => {
  for (const status of ["pending", "filled"] as const) {
    for (const protectionStatus of ["confirmed", "review"] as const) {
      const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
      const sourceId = new mongoose.Types.ObjectId(), connectionId = new mongoose.Types.ObjectId();
      const subscription = await CopySubscription.create({ copierId: copier._id, proTraderId: pro._id,
        exchangeConnectionId: connectionId, startedAt: new Date(Date.now() - 5000) });
      await Trade.collection.insertOne({ _id: sourceId, userId: pro._id,
        exchangeConnectionId: new mongoose.Types.ObjectId(), tradeOrigin: "pro", pair: "LINKUSDT", status,
        protectionStatus: "confirmed", createdAt: new Date() });
      await enqueueAutomaticCopies(String(sourceId));
      // Protection may change during monitoring after a copy has been queued.
      await Trade.updateOne({ _id: sourceId }, { $set: { protectionStatus } });
      let executions = 0;
      await drainCopyQueue({ executeTrade: async (_copierId, body) => {
        assert.equal(body.sourceTradeId, String(sourceId));
        assert.equal((await Trade.findById(sourceId).lean())?.status, status);
        executions++;
        return { status: 201, body: {} };
      } });
      const job = await CopyExecution.findOne({ subscriptionId: subscription._id }).lean();
      assert.equal(executions, protectionStatus === "confirmed" ? 1 : 0);
      assert.equal(job?.status, protectionStatus === "confirmed" ? "completed" : "queued");
      if (protectionStatus === "review") {
        assert.equal(job?.sourceProtectionChecks, 1);
        assert.equal(job?.sourceProtectionSnapshot.protectionStatus, "review");
        assert.equal(job?.failureNotifiedAt, null);
        await CopyExecution.deleteOne({ _id: job?._id });
      }
    }
  }
});

test("a rejected automatic copy logs the exchange response and retries its failure email without repeating the order", async (t) => {
  const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
  const sourceId = new mongoose.Types.ObjectId(), connectionId = new mongoose.Types.ObjectId();
  const subscription = await CopySubscription.create({ copierId: copier._id, proTraderId: pro._id,
    exchangeConnectionId: connectionId, startedAt: new Date(Date.now() - 5000) });
  await Trade.collection.insertOne({ _id: sourceId, userId: pro._id, tradeOrigin: "pro", pair: "LINKUSDT", status: "filled",
    protectionStatus: "confirmed", createdAt: new Date() });
  await enqueueAutomaticCopies(String(sourceId));
  // Older queue documents can predate the scheduling field.
  await CopyExecution.updateOne({ subscriptionId: subscription._id }, { $unset: { availableAt: 1 } });

  const warnings = t.mock.method(console, "warn", () => undefined);
  t.mock.method(console, "error", () => undefined);
  let executions = 0;
  const dependencies = { executeTrade: async () => {
    executions++;
    return { status: 502, body: { code: "EXCHANGE_REJECTED", message: "Bybit rejected the order." },
      diagnostics: { stage: "place_order", exchangeFailure: { response: { code: 110007, message: "Insufficient available balance", orders: undefined } } } };
  } };
  await drainCopyQueue(dependencies);
  const job = await CopyExecution.findOne({ subscriptionId: subscription._id }).lean();
  assert.ok(job);
  assert.equal(job.status, "failed");
  const entry = warnings.mock.calls.find(call => call.arguments[0] === "[automaticCopy] failed");
  assert.ok(entry);
  const log = JSON.parse(entry.arguments[1]);
  assert.equal(log.copierId, String(copier._id));
  assert.equal(log.exchangeConnectionId, String(connectionId));
  assert.equal(log.executionDiagnostics.exchangeFailure.response.code, 110007);

  let attempts = 0;
  const delivered: any[] = [];
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail: async (mail: any) => {
    if (++attempts === 1) throw new Error("SMTP temporarily unavailable");
    delivered.push(mail);
  } }) as any);
  await deliverCopyFailureEmails();
  const notification = await CopyNotification.findOne({ executionId: job._id }).lean();
  assert.ok(notification?.emailLastError);
  assert.equal(notification.emailSentAt, null);
  await CopyNotification.updateOne({ _id: notification._id }, { $set: { emailLeaseUntil: new Date(0) } });
  await Promise.all([deliverCopyFailureEmails(), deliverCopyFailureEmails()]);
  await drainCopyQueue(dependencies);
  await deliverCopyFailureEmails();
  assert.equal(executions, 1);
  assert.equal(attempts, 2);
  assert.equal(delivered[0].to, `${copier._id}@example.com`);
  assert.match(delivered[0].subject, /LINKUSDT/);
  assert.match(delivered[0].text, /insufficient funds or margin/);
  assert.ok((await CopyNotification.findById(notification._id).lean())?.emailSentAt);
});

test("source protection recovery resumes a queued copy; persistent review has bounded rechecks and durable evidence", async () => {
  for (const recovers of [true, false]) {
    const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
    const sourceId = new mongoose.Types.ObjectId(), connectionId = new mongoose.Types.ObjectId();
    const subscription = await CopySubscription.create({ copierId: copier._id, proTraderId: pro._id,
      exchangeConnectionId: connectionId, startedAt: new Date(Date.now() - 5000) });
    await Trade.collection.insertOne({ _id: sourceId, userId: pro._id,
      exchangeConnectionId: new mongoose.Types.ObjectId(), tradeOrigin: "pro", pair: "LINKUSDT", status: "pending",
      protectionStatus: "confirmed", createdAt: new Date() });
    await enqueueAutomaticCopies(String(sourceId));
    await Trade.updateOne({ _id: sourceId }, { $set: { protectionStatus: "review",
      protectionError: "Exchange protection could not be verified; review required.",
      protectionDiagnostics: [{ stage: "position_lookup", code: "EXCHANGE_UNAVAILABLE" }] } });
    let executions = 0;
    const dependencies = { executeTrade: async () => { executions++; return { status: 201, body: {} }; } };
    await drainCopyQueue(dependencies);
    let job = await CopyExecution.findOne({ subscriptionId: subscription._id }).lean();
    assert.equal(job?.status, "queued");
    assert.ok(job!.availableAt.getTime() > Date.now());
    assert.equal(await CopyExecutionLock.countDocuments({ connectionId }), 0);
    if (recovers) await Trade.updateOne({ _id: sourceId }, { $set: { protectionStatus: "confirmed" } });
    for (let i = 0; i < (recovers ? 1 : 6); i++) {
      await CopyExecution.updateOne({ _id: job!._id }, { $set: { availableAt: new Date(0) } });
      await drainCopyQueue(dependencies);
    }
    job = await CopyExecution.findById(job!._id).lean();
    assert.equal(executions, recovers ? 1 : 0);
    assert.equal(job?.status, recovers ? "completed" : "failed");
    assert.equal(job?.sourceProtectionChecks, recovers ? 1 : 6);
    assert.equal(job?.sourceProtectionSnapshot.status, "pending");
    assert.deepEqual(job?.sourceProtectionSnapshot.protectionDiagnostics, [{ stage: "position_lookup", code: "EXCHANGE_UNAVAILABLE" }]);
    if (!recovers) {
      assert.equal(job?.failureCode, "SOURCE_PROTECTION_UNCONFIRMED");
      assert.ok(job?.failureNotifiedAt);
      await drainCopyQueue(dependencies);
      assert.equal(executions, 0);
    }
  }
});

test("closed sources and failed protection are never executed after a protection deferral", async () => {
  for (const closed of [true, false]) {
    const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
    const sourceId = new mongoose.Types.ObjectId(), connectionId = new mongoose.Types.ObjectId();
    const subscription = await CopySubscription.create({ copierId: copier._id, proTraderId: pro._id,
      exchangeConnectionId: connectionId, startedAt: new Date(Date.now() - 5000) });
    await Trade.collection.insertOne({ _id: sourceId, userId: pro._id,
      exchangeConnectionId: new mongoose.Types.ObjectId(), tradeOrigin: "pro", pair: "LINKUSDT", status: "pending",
      protectionStatus: "confirmed", createdAt: new Date() });
    await enqueueAutomaticCopies(String(sourceId));
    await Trade.updateOne({ _id: sourceId }, { $set: { protectionStatus: "review" } });
    let executions = 0;
    const dependencies = { executeTrade: async () => { executions++; return { status: 201, body: {} }; } };
    await drainCopyQueue(dependencies);
    const job = await CopyExecution.findOne({ subscriptionId: subscription._id }).lean();
    assert.equal(job?.status, "queued");
    await Trade.updateOne({ _id: sourceId }, { $set: closed
      ? { status: "closed", protectionStatus: "confirmed" } : { protectionStatus: "failed" } });
    await CopyExecution.updateOne({ _id: job!._id }, { $set: { availableAt: new Date(0) } });
    await drainCopyQueue(dependencies);
    assert.equal(executions, 0);
    const failed = await CopyExecution.findById(job!._id).lean();
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.sourceProtectionChecks, 1);
    assert.match(failed?.reason ?? "", closed ? /position closed/ : /stop-loss protection is not confirmed/);
  }
});

test("settlement debt permits subscriptions while remaining due for trade execution", async () => {
  const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
  await User.collection.updateOne({ _id: copier._id }, { $unset: { settlementOwed: mongoose.Types.Decimal128.fromString("0.000001") } });
  await Trade.collection.insertMany(["pending", "processing", "failed", "collected", "waived"].map(feeStatus => ({
    userId: copier._id, tradeOrigin: "copy", tradeResult: "profit", feeStatus, platformFee: "4.000000",
    exchangeConnectionId: new mongoose.Types.ObjectId(),
  })));
  const summaries = await Promise.all([getProfitShareSummary(copier._id), getProfitShareSummary(copier._id)]);
  for (const summary of summaries) {
    assert.equal(summary.pendingAmount, "12.000000");
    assert.equal(summary.settlementRequired, true);
  }
  assert.equal((await User.findById(copier._id).lean())?.settlementOwed?.toString(), "12.000000");
  const connection = await ExchangeConnection.create({ userId: copier._id, exchange: "bybit", balanceUsdt: 0 });
  const response = await fetch(`${baseUrl}/copy/traders/${pro._id}/copy`, {
    method: "POST", headers: { Cookie: copier.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ exchangeConnectionId: connection._id }),
  });
  assert.equal(response.status, 201);
  assert.equal(await CopySubscription.countDocuments({ copierId: copier._id }), 1);
  const sourceId = new mongoose.Types.ObjectId();
  await Trade.collection.insertOne({ _id: sourceId, userId: pro._id, exchangeConnectionId: new mongoose.Types.ObjectId(), tradeOrigin: "pro", status: "filled", protectionStatus: "confirmed", pair: "BTCUSDT", createdAt: new Date(Date.now() + 1000) });
  await enqueueAutomaticCopies(String(sourceId));
  let executions = 0;
  await drainCopyQueue({ executeTrade: async () => { executions++; return { status: 201, body: {} }; } });
  assert.equal(executions, 0);
  const job = await CopyExecution.findOne({ sourceTradeId: sourceId, copierId: copier._id }).lean();
  assert.equal(job?.status, "failed");
  assert.match(job?.reason ?? "", /Settle your outstanding profit share/);
  await User.updateOne({ _id: copier._id }, { $set: { settlementOwed: mongoose.Types.Decimal128.fromString("99.000000") } });
  assert.equal((await getProfitShareSummary(copier._id)).pendingAmount, "99.000000");
  await User.collection.updateOne({ _id: copier._id }, { $set: { settlementOwed: mongoose.Types.Decimal128.fromString("-0.000001") } });
  await assert.rejects(getProfitShareSummary(copier._id), /Settlement balance unavailable/);
});

test("automatic copying requires both accounts to remain active", async () => {
  for (const [copierStatus, proStatus] of [["active", "active"], ["pending", "active"], ["suspended", "active"], ["active", "pending"], ["active", "suspended"]]) {
    const copier = await user("CopyTrader", "active"), pro = await user("ProTrader", "active");
    const sourceId = new mongoose.Types.ObjectId(), connectionId = new mongoose.Types.ObjectId();
    const subscription = await CopySubscription.create({ copierId: copier._id, proTraderId: pro._id, exchangeConnectionId: connectionId, startedAt: new Date(Date.now() - 5000) });
    await Trade.collection.insertOne({ _id: sourceId, userId: pro._id, exchangeConnectionId: new mongoose.Types.ObjectId(), status: "filled", protectionStatus: "confirmed", createdAt: new Date(), pair: "BTCUSDT", tradeOrigin: "pro" });
    await enqueueAutomaticCopies(String(sourceId));
    await User.updateOne({ _id: copier._id }, { $set: { status: copierStatus } });
    await User.updateOne({ _id: pro._id }, { $set: { status: proStatus } });
    let executions = 0;
    await drainCopyQueue({ executeTrade: async () => { executions++; return { status: 201, body: {} }; } });
    const allowed = copierStatus === "active" && proStatus === "active";
    assert.equal(executions, allowed ? 1 : 0);
    const job = await CopyExecution.findOne({ subscriptionId: subscription._id }).lean();
    assert.equal(job?.status, allowed ? "completed" : "failed");
  }
});

async function post(path: string, body: unknown, cookie = "") {
  return fetch(baseUrl + path, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

test("registration sends an OTP and requires verification before login, including repeat registration", async () => {
  const email = "status-registration@example.com", password = "StrongPassword123!";
  const body = { firstName: "Test", lastName: "Trader", username: "Signup_Trader", email, password, confirmPassword: password, role: "CopyTrader" };
  assert.equal((await post("/register", { ...body, username: undefined })).status, 400);
  const response = await post("/register", body);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).data.status, "pending");
  assert.equal((await User.findOne({ email }).lean())?.isVerified, false);
  assert.equal((await User.findOne({ email }).lean())?.username, "signup_trader");
  assert.equal((await post("/register", { ...body, email: "username-conflict@example.com", username: "SIGNUP_TRADER" })).status, 409);
  assert.equal((await post("/login", { email, password })).status, 403);
  assert.equal(sentEmails.at(-1).to, email);
  assert.match(sentEmails.at(-1).subject, /^\d{6} is your/);
  assert.equal((await post("/register", body)).status, 200);
  const otp = sentEmails.at(-1).subject.slice(0, 6);
  assert.equal((await post("/verify-signup", { email, otp: "invalid" })).status, 400);
  assert.equal((await post("/verify-signup", { email, otp })).status, 200);
  assert.equal((await post("/login", { email, password })).status, 200);
});

test("legacy accounts get a username reminder until they save an available username", async () => {
  const copier = await user("CopyTrader", "active");
  const password = "LegacyPassword123!";
  await User.updateOne({ _id: copier._id }, { $set: { password: await bcrypt.hash(password, 4) } });
  const credentials = { email: `${copier._id}@example.com`, password };
  const loginResult = await (await post("/login", credentials)).json();
  assert.equal(loginResult.data.needsUsername, true);
  assert.match(loginResult.message, /Add a username/);

  const update = (profile: Record<string, unknown>, cookie = copier.cookie) => fetch(`${baseUrl}/auth/me`, {
    method: "PATCH", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify(profile),
  });
  assert.equal((await update({ username: "legacy_account" }, "")).status, 401);
  assert.equal((await update({ username: "invalid username" })).status, 400);
  assert.equal((await update({ firstName: "  " })).status, 400);
  assert.equal((await update({ firstName: "Changed", role: "ProTrader" })).status, 400);
  assert.equal((await update({ username: "SIGNUP_TRADER", firstName: "Changed" })).status, 409);
  const currentProfile = await request("/auth/me", copier.cookie, "GET");
  assert.equal((await currentProfile.json()).data.firstName, "Test");
  const saved = await update({ username: "Legacy_Account", firstName: " Alex ", lastName: "Morgan" });
  assert.equal(saved.status, 200);
  const { data: profile } = await saved.json();
  assert.equal(profile.username, "legacy_account");
  assert.equal(profile.firstName, "Alex");
  assert.equal(profile.lastName, "Morgan");
  const nameOnly = await update({ lastName: "Rivera" });
  assert.equal(nameOnly.status, 200);
  assert.equal((await nameOnly.json()).data.username, "legacy_account");
  assert.equal((await (await post("/login", credentials)).json()).data.needsUsername, false);
});

test("trader views and historical copy alerts do not expose another trader's real name", async () => {
  const pro = await user("ProTrader", "active"), copier = await user("CopyTrader", "active");
  const connectionId = new mongoose.Types.ObjectId();
  await User.updateOne({ _id: pro._id }, { $set: { username: "public_pro", firstName: "PrivatePro" } });
  await User.updateOne({ _id: copier._id }, { $set: { username: "public_copier", firstName: "PrivateCopier" } });
  const subscription = await CopySubscription.create({ proTraderId: pro._id, copierId: copier._id, exchangeConnectionId: connectionId });
  const sourceId = new mongoose.Types.ObjectId();
  await Trade.collection.insertOne({ _id: sourceId, userId: pro._id, pair: "XAUUSDT" });
  const execution = await CopyExecution.create({ subscriptionId: subscription._id, sourceTradeId: sourceId, copierId: copier._id,
    exchangeConnectionId: connectionId, status: "failed", reason: "Insufficient margin." });
  await CopyNotification.create({ executionId: execution._id, userId: copier._id,
    title: "Automatic copy failed: XAUUSDT", message: "PrivatePro Trader: Insufficient margin." });
  const routes = [
    [`/copy/traders/${pro._id}`, copier.cookie, "public_pro"],
    ["/copy/subscriptions", copier.cookie, "public_pro"],
    ["/pro/copiers", pro.cookie, "public_copier"],
    ["/copy/notifications", copier.cookie, "public_pro"],
  ] as const;
  for (const [path, cookie, username] of routes) {
    const response = await request(path, cookie, "GET");
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.ok(body.includes(username), path);
    assert.doesNotMatch(body, /firstName|lastName|PrivatePro|PrivateCopier/, path);
  }
});

test("login and refresh reject pending and suspended accounts", async () => {
  const password = "StrongPassword123!", hashed = await bcrypt.hash(password, 4);
  for (const status of ["active", "pending", "suspended"]) {
    const account = await user("CopyTrader", status);
    await User.updateOne({ _id: account._id }, { $set: { password: hashed } });
    const email = (await User.findById(account._id).lean())!.email;
    const refreshed = signRefreshToken(String(account._id), "user", 0);
    assert.equal((await post("/login", { email, password })).status, status === "active" ? 200 : 403);
    assert.equal((await post("/refresh", {}, `refresh_token=${refreshed}`)).status, status === "active" ? 200 : 403);
  }
});

test("signup verification activates pending users and preserves suspension", async () => {
  for (const status of ["pending", "suspended"]) {
    const account = await user("CopyTrader", status);
    await User.updateOne({ _id: account._id }, { $set: { isVerified: false } });
    const email = (await User.findById(account._id).lean())!.email;
    const otp = await issueOtp({ email, purpose: "signup", userId: account._id });
    assert.equal((await post("/verify-signup", { email, otp })).status, 200);
    const verified = await User.findById(account._id).lean();
    assert.equal(verified?.isVerified, true);
    assert.equal(verified?.status, status === "pending" ? "active" : "suspended");
  }
});

test("schema accepts exactly three user statuses", async () => {
  for (const status of ["pending", "active", "suspended", "live", "waitlist"]) {
    const account = new User({ firstName: "Test", lastName: "Trader", email: "schema@example.com", traderID: "schema", status });
    assert.equal(!!account.validateSync(), ["live", "waitlist"].includes(status));
  }
});

test("legacy status migration previews, preserves verification and suspension, and can be rerun", async () => {
  const accounts = [];
  for (const status of ["live", "waitlist"]) {
    for (const isVerified of [true, false]) {
      const account = await user("CopyTrader", status);
      await User.collection.updateOne({ _id: account._id }, { $set: { isVerified } });
      accounts.push({ ...account, status, isVerified });
    }
  }
  const suspended = await user("CopyTrader", "suspended");
  assert.deepEqual(await migrateUserStatuses(), { applied: false, active: 2, pending: 2 });
  for (const account of accounts) assert.equal((await User.collection.findOne({ _id: account._id }))?.status, account.status);
  assert.deepEqual(await migrateUserStatuses(true), { applied: true, active: 2, pending: 2 });
  for (const account of accounts) {
    const migrated = await User.findById(account._id).lean();
    assert.equal(migrated?.status, account.isVerified ? "active" : "pending");
    assert.equal(migrated?.isVerified, account.isVerified);
  }
  assert.equal((await User.findById(suspended._id).lean())?.status, "suspended");
  assert.deepEqual(await migrateUserStatuses(true), { applied: true, active: 0, pending: 0 });
});
