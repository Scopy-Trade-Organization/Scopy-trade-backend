import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { setProWithdrawalBalance } from "../scripts/set-pro-withdrawal-balance.js";
import User from "../src/models/userModel.js";
import AuditLog from "../src/models/auditLogModel.js";
import { Earning } from "../src/models/earningModel.js";

let replica: MongoMemoryReplSet;
before(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replica.getUri());
  await Promise.all([User.init(), AuditLog.init(), Earning.init()]);
});
after(async () => { await mongoose.disconnect(); await replica?.stop(); });

test("preview is read-only; applying sets an exact balance and audits without changing earnings", async () => {
  const id = new mongoose.Types.ObjectId(), email = `${id}@example.com`;
  await User.collection.insertOne({ _id: id, email, traderID: String(id), role: "ProTrader", proBalanceUnits: 1_000_000 });
  await Earning.create({ userId: id, tradeId: new mongoose.Types.ObjectId(), units: 1_000_000, status: "COMPLETED" });
  const preview = await setProWithdrawalBalance({ email: email.toUpperCase(), amount: "25.123456" });
  assert.equal(preview.applied, false);
  assert.equal(preview.previousAvailable, "1.000000");
  assert.equal(preview.available, "25.123456");
  assert.equal((await User.findById(id).lean())?.proBalanceUnits, 1_000_000);
  assert.equal(await AuditLog.countDocuments({ userId: id }), 0);
  await setProWithdrawalBalance({ userId: String(id), amount: "25.123456", apply: true, reason: "Withdrawal test" });
  assert.equal((await User.findById(id).lean())?.proBalanceUnits, 25_123_456);
  const audit = await AuditLog.findOne({ userId: id }).lean();
  assert.equal(audit?.details.previousUnits, 1_000_000);
  assert.equal(audit?.details.changeUnits, 24_123_456);
  assert.equal(audit?.details.reason, "Withdrawal test");
  await setProWithdrawalBalance({ userId: String(id), amount: "0", apply: true, reason: "Reset test balance" });
  assert.equal((await User.findById(id).lean())?.proBalanceUnits, 0);
  assert.equal(await Earning.countDocuments({ userId: id }), 1);
});

test("rejects invalid amounts, missing reason, non-pro users and outstanding network debt", async () => {
  for (const amount of ["-1", "1.0000001", "1e3", "NaN"]) {
    await assert.rejects(setProWithdrawalBalance({ email: "pro@example.com", amount }));
  }
  await assert.rejects(setProWithdrawalBalance({ email: "pro@example.com", amount: "1", apply: true }), /reason/);
  await assert.rejects(setProWithdrawalBalance({ amount: "1" }), /exactly one/);
  const id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: id, email: `${id}@example.com`, traderID: String(id), role: "CopyTrader", proBalanceUnits: 0 });
  await assert.rejects(setProWithdrawalBalance({ userId: String(id), amount: "1", apply: true, reason: "Test" }), /not found/);
  await User.updateOne({ _id: id }, { $set: { role: "ProTrader", proNetworkFeeOwedUnits: 100 } });
  await assert.rejects(setProWithdrawalBalance({ userId: String(id), amount: "1", apply: true, reason: "Test" }), /network fees/);
  assert.equal((await User.findById(id).lean())?.proBalanceUnits, 0);
  assert.equal(await AuditLog.countDocuments({ userId: id }), 0);
});
