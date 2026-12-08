# Set up settlement payments

## How it works

At 10 USDT owed, a copier gets a settlement invoice, an email, and a dashboard
notification. New copied trades are blocked until payment is confirmed. Existing
positions continue being managed. The server never withdraws from the copier's
exchange account.

The user sends the exact invoice amount in mainnet TRC-20 USDT to your wallet,
including the displayed memo when supported. The server automatically checks
payments with invoice memos. Users can also submit a transaction hash manually,
including for payments without memos.

Withdrawals and settlements use `src/models/transactionModel.ts` in the
`transactions` collection. Settlement invoices have `settlementRecordKind: invoice`.
Permanent payment claims have
`settlementRecordKind: payment`, reference their invoice through `invoiceId`, and
use PROCESSING, CONFIRMED, and REJECTED states. A unique `network` /
`transactionHash` index protects claims. Confirmed claims must never be deleted
or expired.

Pro-trader earnings have their own schema in `src/models/earningModel.ts` and
collection `earnings`, with one unique earning per copied trade. A profitable close
records the pro's share as `PENDING` in the same transaction as the copier's debt.
The pro receives half of the 20% fee (10% of copier profit), rounded down to a
USDT micro-unit per trade. Confirmed settlement changes the earning to
`COMPLETED` and credits the withdrawable balance atomically, exactly once.
The pro finance worker also backfills missing historical earnings and retries
release of collected fees without crediting an existing completed earning twice.
Transaction `type` is
`withdrawal` or `settlement`. Amounts use integer USDT micro-units (`units`):
1 USDT is 1,000,000 units. There are no discriminators or demo finance modes.
The user model stores the total unpaid amount in `settlementOwed` (a Decimal128 USDT amount, such as `12.500000`). Trade close adds fees and confirmed payment subtracts the
invoice amount, each in the same database transaction as the related records.
Summary requests read this stored balance directly. New users start with zero owed.

The invoice document's `_id` is its invoice ID. `address` holds the receiving
wallet, and `transactionId` holds the confirmed blockchain hash. Payment-claim
records store the normalized hash in `transactionHash`.

## 1. Set your receiving wallet

Choose a TRON wallet you control that can receive USDT (TRC-20). Copy its public
receiving address, usually starting with T. Put it in `SYSTEM_WALLET_ADDRESS`.
Do not use an Ethereum or BNB Chain address.

Receiving and verifying payments does not require a wallet private key. Remove
withdrawal permissions from copier exchange API keys; only trading permissions
are needed. Existing invoices keep their original wallet address if you change
this setting later.

## 2. Get your TronGrid API key

TronGrid lets your backend read blockchain data. Its API key is separate from a
wallet private key and cannot sign payments.

1. Visit [TronGrid](https://www.trongrid.io/).
2. Register an account, verify it if requested, and log in.
3. Open the console's **API Keys** / API key list page.
4. Create a key named something like `scopytrade-backend`.
5. Copy that key into your backend environment as `TRON_PRO_API_KEY`.
6. Check the console's current request quota. If you restrict allowed APIs,
   permit TRC-20 account history and the `/walletsolidity/` transaction and
   receipt endpoints. See [TRON confirmation semantics](https://developers.tron.network/docs/confirmation-semantics).
7. Restart the backend after saving your environment settings.

Production requests need a working API key. Anonymous access can be limited or
rejected. If you do not have a key yet, keep automatic verification disabled.
Invoices, email, and notifications still work, but hash verification also needs
working blockchain API access.

Official reference: [TronGrid API keys](https://developers.tron.network/reference/select-network).

## 3. Configure the backend environment

Set these in your real `.env` or hosting provider settings. Editing `.env.example`
alone does not configure the application.

```dotenv
SYSTEM_WALLET_ADDRESS=YOUR_PUBLIC_TRON_ADDRESS
TRON_FULL_HOST=https://api.trongrid.io
TRON_PRO_API_KEY=YOUR_TRONGRID_KEY
SETTLEMENT_AUTO_VERIFY_ENABLED=true
FRONTEND_URL=https://YOUR_FRONTEND_DOMAIN

GMAIL_CLIENT_ID=YOUR_EXISTING_GMAIL_CLIENT_ID
GMAIL_CLIENT_SECRET=YOUR_EXISTING_GMAIL_CLIENT_SECRET
GMAIL_REFRESH_TOKEN=YOUR_EXISTING_GMAIL_REFRESH_TOKEN
GMAIL_SENDER_EMAIL=YOUR_AUTHORIZED_SENDER_EMAIL
GMAIL_SENDER_NAME=SCopyTrade

ENABLE_TEMPORARY_TEST_ENDPOINTS=false
PRO_PAYOUT_LIVE_ENABLED=false
```

Use `TRON_FULL_HOST` for both settlement verification and pro payouts. The network
and mainnet USDT contract are fixed in code. Exchange trading uses one
`EXCHANGE_MODE` setting; `testnet` selects the test/simulated environment for all
exchanges and `live` selects real accounts. `BITGET_API_URL` is the single Bitget
REST override. Authentication uses `JWT_SECRET` for both token kinds; access and
refresh tokens retain their separate types and expiration settings.

Keep your existing MongoDB, authentication, encryption, and exchange settings.
All email uses Google SMTP. Set `SMTP_USER` to the full Gmail or Google Workspace
address and `SMTP_PASS` to a [Google App Password](https://support.google.com/accounts/answer/185833)
after enabling 2-Step Verification. Use `SMTP_HOST=smtp.gmail.com` and
`SMTP_PORT=465` for TLS, or `587` for required STARTTLS. `SMTP_FROM_NAME` defaults
to `SCopyTrade`; `SMTP_FROM_EMAIL` defaults to `SMTP_USER` and may also be a
configured Gmail sending alias. These settings replace the old `GMAIL_*` OAuth
variables. See `.env.example` for all email settings.

`PRO_PAYOUT_LIVE_ENABLED` controls outgoing pro-trader withdrawals only. Leave it
false until you configure `TRON_COMPANY_PRIVATE_KEY` and fund that wallet with
USDT and TRX. There are no simulated payouts or demo-credit endpoints.

## 4. Deploy

1. Back up your database and stop all old backend instances.
2. Use MongoDB Atlas or another replica set; database transactions require it.
3. Run `npm run build` in the backend and deploy the matching frontend changes.
4. Start the backend with `npm start`.

The server creates transaction, earning, and notification indexes before accepting
requests. The database account needs permission to create those indexes.

## 5. Paying an invoice

The copier dashboard has a **Get payment details** button that fetches the amount,
receiving wallet, unique memo, and payment verification form. The **Settlements**
sidebar page also shows paginated invoice history, payment statuses, and confirmed
transaction hashes at `/dashboard/copy-trader/settlements`.
The transaction-hash field and **Verify payment** button are visible separately
for unpaid invoices, so returning users can submit a payment without reopening
the payment instructions. The overdue notice across the copier dashboard links
directly to this page.
Users should send the **exact** amount on TRON and attach that memo as actual
transaction metadata when their wallet supports it. A note saved only inside a wallet app is not a blockchain
memo. Keep enough TRX in the sending wallet for network fees.

Settlement users pay all network, gas, and exchange withdrawal fees separately.
The full invoice amount must arrive at the company wallet. If an exchange
deducts its transfer fee from the amount sent, increase the exchange withdrawal
so that the receiving amount still exactly matches the invoice. Network fees
do not reduce the settlement debt or earn payment credit.

Invoice creation runs immediately after a profitable copied trade closes. The
existing trade record is marked for an invoice check in the same transaction as
the fee. The retry worker checks only marked trades at startup and every 15 minutes,
with failed checks deferred for at least 15 minutes. It does not scan CopyTrader accounts. Successful checks below
the threshold also clear the marker. Existing accounts are not backfilled by a
periodic sweep; dashboard access still checks for a required invoice.

Invoice creation saves the in-app notification and immediately attempts its email.
Failed emails remain on the existing notification record for recovery at startup
and every 15 minutes. Repeated invoice checks do not resend delivered emails or
bypass a failed email's 15-minute retry delay.

The separate blockchain scanner runs at startup and every minute when
`SETTLEMENT_AUTO_VERIFY_ENABLED=true`. Submitted transaction hashes are still
verified immediately. Invoice retries and email delivery do not depend on that setting.
The dashboard refreshes payment state every 30 seconds and the notification bell
every minute. There are no push notifications or notification WebSockets.

If automatic detection misses the payment, paste its 64-character transaction
hash into **Verify payment**. Verification checks confirmed execution, the USDT
contract, recipient, exact amount, invoice creation time, and any existing memo. A transfer
cannot be used twice.

If a wallet or exchange omitted the memo, submit the hash directly. No wallet
signature or routine admin approval is required. The first account that claims
the hash and passes verification receives credit. A public memo-less transaction
cannot establish which Scopy Trade user initiated it. An existing nonempty memo
must match the invoice. Wrong memos, partial payments, overpayments, and
wrong-network payments are rejected; exact amounts remain required.

Claims are created atomically before blockchain verification. Concurrent claims
are protected by the unique database index. Failures leave REJECTED records and
can be retried; PROCESSING leases expire after two minutes to recover interrupted
requests. Claim tokens prevent an older request from confirming after takeover.
CONFIRMED records remain permanently unavailable to other invoices. Repeating a
successful submission for the same invoice is idempotent. Previously confirmed
invoice hashes remain protected by the existing transaction index and lookup.

The invoice stays fixed if more trades close. Those later fees may produce a
second invoice if they reach 10 USDT. Confirmed payment credits each pro earning
once. Dashboard notifications are stored even if email delivery fails; failed
emails retry.

The pro dashboard and earnings page distinguish total copier earnings from unpaid
settlement earnings and the current withdrawable balance. `GET
/api/pro-trader/dashboard/finance` returns `copierEarnings` (pending + settled),
`pendingSettlement`, `settledEarnings`, `rankBonuses`, and
`availableForWithdrawal` (current balance after withdrawals, refunds, and network
fees). Existing `earned` includes copier earnings plus credited rank bonuses;
`available` remains an alias for the current balance. All amounts are USDT strings.

Wallet changes and withdrawals require email OTP verification. Changing a wallet
imposes no 24-hour withdrawal hold. Request an address-bound code through `POST
/api/pro-trader/dashboard/wallet/request-otp` with `{ address }`, then save through
`POST /api/pro-trader/dashboard/wallet` with `{ address, otp }`. Withdrawals use
`POST /api/pro-trader/dashboard/withdraw/quote` with `{ amount }` and an
`Idempotency-Key` header, followed by `POST /api/pro-trader/dashboard/withdraw`
with `{ amount, otp }` and the same key to confirm. The quote endpoint emails a
code bound to the wallet, amount, fee quote, and request key. The old
`/withdraw/request-otp` endpoint is a compatibility alias that also emails a code.
Quotes still expire,
require the saved wallet and sufficient settled funds, and use server-calculated
network fees. Live payout configuration is still required to send funds.

### Manually set a pro trader's withdrawal balance

Run from the backend directory. The script loads `MONGO_URI` from `.env`.
Preview a target available balance without writing:

```powershell
npm run pro:set-withdrawal-balance -- --email pro@example.com --amount 25
```

Apply it with an audit reason:

```powershell
npm run pro:set-withdrawal-balance -- --email pro@example.com --amount 25 --apply --reason "Withdrawal flow test"
```

Use `--user-id <MongoDB-user-ID>` instead of `--email` if preferred. The amount is
the exact target USDT balance, not an increment; zero resets the available balance.
Up to six decimal places are supported. Every applied adjustment records its
previous balance, new balance, delta, and reason in the audit log, atomically with
the balance update. Copier earnings and pending withdrawals are unchanged.
The output includes the previous balance so you can restore it after testing.
Outstanding network debt must be reconciled before setting a positive balance.
The script sets a database balance; actual payouts still require a funded company
wallet and live payout configuration.

## 6. Verify the installation

Run `npm test` and `npm run build` in the backend. Tests use an isolated MongoDB
replica set and mocked receipts; they send no payments or emails. The first test
run may download MongoDB's test binary. Build the frontend as usual too.

Use staging users to check that reaching 10 USDT creates one invoice, blocks new
copies, sends email, and updates the bell. Final live acceptance needs a deliberate
mainnet payment and working Gmail/TronGrid credentials. Testnet tokens are not
accepted as real USDT.

Main endpoints:

- `GET /api/copy-trader/dashboard/profit-share`: totals and current invoice.
- `GET /api/copy-trader/dashboard/settlements?page=1`: the authenticated copier's invoice history (20 per page), excluding payment-claim records.
- `POST /api/copy-trader/dashboard/profit-share/verify`: accepts `settlementId`,
  `transactionHash`.
- `GET /api/copy-trader/dashboard/notifications`: notices and unread count.
- `PATCH /api/copy-trader/dashboard/notifications/:id/read`: mark a notice read.
- `GET /api/admin/dashboard/settlements`: settlement inspection.

These use normal authentication and existing CSRF protection for writes. The old
settlement approval route only returns the invoice; it cannot withdraw money.
The obsolete temporary simulator routes have been removed.

The automatic scanner checks up to 20 invoices per run and five pages of 200
transfers per invoice, persisting each fully processed page's fingerprint and
fixed timestamp window on the invoice. Subsequent runs and restarts resume that
window instead of starting over. A failed page is replayed. A rejected expired
provider cursor restarts only the same window; payment claims prevent duplicate
credit. Invoice scan leases coordinate backend instances.

Once a window is drained, the scanner advances with a one-minute overlap and a
two-minute indexing delay allowance. Longer TronGrid indexing delays or repeated
provider cursor expiry can still delay or miss automatic discovery; manual hash
verification remains available for every valid payment. Memo-less transfers are
never automatically assigned. Monitor provider quotas and worker logs.

Deployment must stop older backend instances before starting the corrected
version. Index creation deliberately fails if existing data assigns one trade
fee to multiple invoices; reconcile those historical inconsistencies before
restarting. Do not remove unique indexes to bypass an initialization failure.
