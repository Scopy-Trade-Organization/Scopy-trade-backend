import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import User from "../src/models/userModel.js";
import { Trade } from "../src/models/tradeModel.js";
import { Transaction } from "../src/models/transactionModel.js";
import { Earning } from "../src/models/earningModel.js";
import { settlementAmount, settlementShares } from "../src/helpers/settlement.js";
import { profitSplit } from "../src/helpers/usdt.js";
import { migrateTradeStorage, obsoleteTradeFields } from "../scripts/migrate-trade-storage.js";

let database: MongoMemoryReplSet;
before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60000 }] });
  await mongoose.connect(database.getUri());
  await Promise.all([User.init(), Trade.init(), Transaction.init(), Earning.init()]);
});
after(async () => { await mongoose.disconnect(); await database?.stop(); });

test("settlement is 20% of profitable copy P&L, split 50/50 with exact USDT rounding", () => {
  assert.deepEqual(profitSplit("100"), { platformFee: "20.000000", platformShare: "10.000000", proTraderShare: "10.000000" });
  assert.deepEqual(settlementShares("20"), { platformShare: "10.000000", proTraderShare: "10.000000" });
  // A single micro-unit cannot be divided; the platform retains the remainder.
  assert.deepEqual(settlementShares("0.000003"), { platformShare: "0.000002", proTraderShare: "0.000001" });
  assert.equal(settlementAmount("12.345678").toString(), "12.345678");
  assert.throws(() => settlementAmount("0.0000001"));
  assert.throws(() => settlementAmount("-1"));
  const user = new User({ settlementOwed: "12.345678" });
  assert.equal(user.settlementOwed.toString(), "12.345678");
  assert.equal(Trade.schema.path("signalId"), undefined);
  for (const field of obsoleteTradeFields) assert.equal(Trade.schema.path(field), undefined);
});

test("storage migration preserves money, notes, invoice membership and existing credits; reruns are safe", async () => {
  const legacyId = new mongoose.Types.ObjectId(), migratedId = new mongoose.Types.ObjectId(), missingId = new mongoose.Types.ObjectId();
  await User.collection.insertMany([
    { _id: legacyId, email: "old@example.com", traderID: "old", settlementOwedUnits: 12345678, proBalanceUnits: 6000000 },
    { _id: migratedId, email: "new@example.com", traderID: "new", settlementOwed: settlementAmount("2.000000"), settlementOwedUnits: 99000000 },
    { _id: missingId, email: "missing@example.com", traderID: "missing" },
  ]);
  const signalId = new mongoose.Types.ObjectId(), sourceId = new mongoose.Types.ObjectId(), copyId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();
  await mongoose.connection.db!.collection("signals").insertOne({ _id: signalId, notes: "Original trade notes" });
  await Trade.collection.insertMany([
    { _id: sourceId, userId: legacyId, signalId, exchangeConnectionId: connectionId, tradeOrigin: "pro", status: "closed" },
    { _id: copyId, userId: legacyId, signalId: new mongoose.Types.ObjectId(), exchangeConnectionId: connectionId, sourceTradeId: sourceId,
      tradeOrigin: "copy", status: "closed", platformFee: "12.345678", feeStatus: "pending", proTraderCreditStatus: "pending", settlementInvoicePending: true },
    ...["0.100000", "0.200000"].map(platformFee => ({ userId: missingId, signalId: new mongoose.Types.ObjectId(), exchangeConnectionId: new mongoose.Types.ObjectId(), tradeOrigin: "copy", feeStatus: "pending", platformFee })),
  ]);
  await Trade.collection.createIndex({ signalId: 1, exchangeConnectionId: 1 }, { unique: true });
  const invoice = await Transaction.create({ userId: legacyId, type: "settlement", settlementRecordKind: "invoice", status: "COMPLETED", units: 12345678, tradeIds: [copyId] });
  const earning = await Earning.create({ userId: legacyId, tradeId: copyId, status: "COMPLETED", units: 6172839 });
  const preview = await migrateTradeStorage();
  assert.equal(preview.applied, false);
  assert.equal(preview.balances, 2);
  assert.equal((await User.collection.findOne({ _id: legacyId }))?.settlementOwed, undefined);
  assert.equal((await Trade.collection.findOne({ _id: sourceId }))?.notes, undefined);
  const result = await migrateTradeStorage(true);
  assert.equal(result.balances, 2);
  assert.equal((await User.findById(legacyId).lean())?.settlementOwed.toString(), "12.345678");
  assert.equal((await User.findById(migratedId).lean())?.settlementOwed.toString(), "2.000000");
  assert.equal((await User.findById(missingId).lean())?.settlementOwed.toString(), "0.300000");
  assert.equal((await User.collection.findOne({ _id: legacyId }))?.settlementOwedUnits, undefined);
  const source = await Trade.collection.findOne({ _id: sourceId });
  assert.equal(source?.notes, "Original trade notes");
  assert.equal(source?.signalId, undefined);
  assert.equal((await Transaction.findById(invoice._id).lean())?.tradeIds[0]?.toString(), copyId.toString());
  assert.equal((await Earning.findById(earning._id).lean())?.units, 6172839);
  assert.equal((await User.findById(legacyId).lean())?.proBalanceUnits, 6000000);
  assert.ok(!(await Trade.collection.indexes()).some(index => "signalId" in index.key));
  assert.deepEqual(await migrateTradeStorage(true), { applied: true, balances: 0, notes: 0, obsoleteIndexes: [] });
});

test("migration refuses an unproven legacy credit before changing any balances", async () => {
  const userId = new mongoose.Types.ObjectId(), tradeId = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: userId, email: "review@example.com", traderID: "review", settlementOwedUnits: 1000000 });
  await Trade.collection.insertOne({ _id: tradeId, userId, tradeOrigin: "copy", proTraderCreditStatus: "credited" });
  await assert.rejects(migrateTradeStorage(true), /marked credited without an earning record/);
  const user = await User.collection.findOne({ _id: userId });
  assert.equal(user?.settlementOwed, undefined);
  assert.equal(user?.settlementOwedUnits, 1000000);
});
