# Trade and settlement storage

`User.settlementOwed` stores the actual USDT amount as MongoDB Decimal128: for example, `12.500000`. Decimal arithmetic and atomic database increments preserve six-place USDT precision. API settlement summaries return decimal strings.

A profitable copied trade owes 20% of its realized profit. That settlement is divided equally between the platform and pro trader. For 100 USDT profit, the copier keeps 80 USDT, owes 20 USDT, and the platform and pro each receive 10 USDT. Losses, breakeven trades, and the pro's own trades owe no settlement. Amounts are rounded to USDT micro-units; an indivisible micro-unit stays with the platform.

| Record | Owns |
| --- | --- |
| Trade | Execution, fill and protection evidence, realized P&L, notes, source trade, settlement amount (`platformFee`) and status (`feeStatus`) |
| User | Outstanding copier debt and available pro balance |
| Transaction | Invoice membership (`tradeIds`), wallet, payment proof, verification claims, payout reservations, fee quotes and signed payout transactions |
| Earning | One confirmed pro credit per copied trade, protected by a unique trade ID |

The historical API name `platformFee` denotes the entire 20% settlement, not just the platform's 10%. `platformShare` and `proTraderShare` are calculated for responses, not stored again on trades. Pro credit status comes from the earning record. Invoice ownership comes from `Transaction.tradeIds`, which has a unique settlement index.

The signal model, signal CRUD, obsolete signal components, and signal-based temporary simulation routes have been removed. Pro trades own their notes and prices; previews and copied trades read the source pro trade directly. Testnet price rebasing now uses `TESTNET_REBASE_TRADE_PRICES`.

Pending settlement status also supplies invoice recovery work; extra retry booleans, timestamps, wallet copies and payment hashes on trades are unnecessary. Verification leases, unique payment hashes, signed transactions and native order IDs remain because they protect concurrent verification and prevent duplicate orders, payouts and credits. Transaction and payout amounts remain native integer micro-units at the blockchain boundary.

## Existing databases

Stop the old backend before migration and keep a database backup. Run from the backend directory with the intended `MONGO_URI` configured:

```sh
npm run migrate:trade-storage
npm run migrate:trade-storage -- --apply
```

The first command validates and reports changes without writing. The second converts legacy balances, copies signal notes onto trades, removes obsolete fields and the unique signal index, and creates the pending-settlement index. It preserves transactions, earnings, source trade references and execution evidence. Repeated runs preserve already migrated decimal balances. Old signal documents are left as historical data and are no longer read by the app.

Run this migration before starting the new backend against an existing database. A fresh database needs no migration. Migration tests use an isolated database; the migration is not automatically run against the configured application database.
