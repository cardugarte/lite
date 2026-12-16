# Alby Lite

A minimal Lightning address server. Each address pays either a wallet reached
through [NWC](https://nwc.dev) or a Spark wallet that stays on the user's
device.

This process is the LNURL server. It does **not** run Breez's LNURL server. It
serves the small part of the Breez management API the Breez SDK needs (register,
recover, availability) on its own public domain, so the unmodified SDK on the
device can claim `username@<LNURL domain>` by calling Lite directly. For Spark
receives Lite holds only a **minter** wallet seed, used to create invoices that
pay the receiver's identity key, and a webhook that settles them. When a webhook
is lost, Lite settles the invoice from the Spark Service Provider's (SSP) list of
the minter's receive requests at the moment someone asks for its status; see
[ADR 0014](https://github.com/cardugarte/travelsats.ar/blob/development/docs/adr/0014-unified-wallet.md).

## Contents

- [Routes](#routes)
- [How a Spark address gets bound](#how-a-spark-address-gets-bound)
- [Configuration](#configuration)
- [CORS](#cors)
- [Settlement and detection events](#settlement-and-detection-events)
- [Zaps (NIP-57)](#zaps-nip-57)
- [Operations](#operations)
- [Development](#development)
- [Deployment](#deployment)

## Routes

### Public LNURL (any origin)

| Route | Purpose |
|-------|---------|
| `GET /.well-known/lnurlp/:username` | LNURL-pay request. The address in the metadata is `username@<LNURL domain>`; the callback uses `BASE_URL`. |
| `GET /lnurlp/:username/callback` | Mints an invoice that expires after `INVOICE_EXPIRY_SECS` (default 300). Spark users get a Spark invoice for their identity key, NWC users an NWC invoice. With a `nostr` zap request, see [Zaps](#zaps-nip-57). |
| `GET /lnurlp/:username/verify/:payment_hash` | LUD-21 verification, see [Verify](#verify-lud-21). |
| `GET /.well-known/nostr.json` | NIP-05. |

### Public management API: `/lnurlpay/*`

Called by the Breez SDK on the device. Authorization is the SDK's signature
(proof of the Spark key) plus a [binding intent](#how-a-spark-address-gets-bound)
(proof of the account). There is no secret, no npub header, and no cookie.

| Route | Result |
|-------|--------|
| `POST /lnurlpay/:pubkey` | Register. Needs a valid signature and a matching intent. `200 {lnurl, lightning_address}`. |
| `DELETE /lnurlpay/:pubkey` | Unregister. Always refused for the owning key (`409`); `404` for any other key. The username belongs to the account, so switch destination instead. |
| `POST /lnurlpay/:pubkey/recover` | The address bound to the key, or `404`. |
| `POST /lnurlpay/:pubkey/available` | `{available: bool}` for a username and this key. |
| `GET /lnurlpay/:pubkey/metadata` | Always `{"metadata":[]}`, uncached. Keeps the SDK sync loop quiet. |

Rules that matter to clients:

- Every error body is a **JSON string** (for example `"invalid username"`),
  because the SDK shows it verbatim. It is not the `{"status":"ERROR"}` envelope.
- Lite never answers `401` here (the SDK reads it as "Invalid api key"). The
  status set is `200`, `204` (preflight), `400`, `403`, `404`, `409`, `413`, `500`.
- Bodies are capped at 4 KiB (`413`). Nothing touches the database before the
  signature verifies.
- The signed domain is the host of `BASE_URL`, never the request `Host` header.
- `Authorization` is never read or logged. Transfer and registration quota are
  not implemented (`404`).

### Secret routes: `/users`

User writes are authorized by one credential: the registration secret in the
`X-Travelsats-Registration` header. `Origin`, `Authorization`, and cookies never
authorize anything. Account routes also take the account's Nostr key in
`X-Travelsats-Nostr-Pubkey` (64 hex), read only after the secret passes. Errors
are `{"status":"ERROR","reason":"..."}` with a non-2xx status. These routes
carry no CORS headers.

| Route | Body | Result |
|-------|------|--------|
| `POST /users` | `{connectionSecret, nostrPubkey, username?}` | Creates an NWC account. `200 {lightningAddress}`. `409` for a taken username, an account that already has an address, or a name another account is registering. A body with `sparkIdentityPubkey` is a `400`: Spark addresses are bound only through the signed register. A spend-capable or unreadable NWC grant is a `400` and creates no row (see below). |
| `POST /users/binding-intents` | `{username, sparkPubkey}` | Creates the intent for the asserted account. `200 {expiresAt}`. `409` reasons: `name already taken`, `account holds a different username`, `pubkey already holds an address`, `name is being registered`. |
| `POST /users/nwc-bind` | `{connectionSecret}` | Moves the asserted account to NWC in place. `200 {lightningAddress}`; `404 user not found`; `409 name is being registered`. A spend-capable or unreadable NWC grant is a `400` and does not write the row (see below). |
| `DELETE /users` | none | Removes the asserted account, its invoices, and its intents. `200 {removed: 0 or 1}`. |

Statuses before the route logic: `503` when the server secret is not set, `403`
when the header is missing or wrong, `400 missing or invalid npub assertion`
for the account routes.

`POST /users` and `POST /users/nwc-bind` read the connection grant after the
format check and before writing `connection_secret`. `get_info.methods` is the
grant when that list is non-empty. Kind 13194 is used only when `get_info`
returns no list. The two lists are never merged. Alby Hub advertises
`pay_invoice` on the service info event even for a receive-only app connection,
so that event is not consulted once `get_info` has returned methods.

A list that contains `pay_invoice`, `pay_keysend`, any `multi_pay_*` method,
`settle_hold_invoice`, `create_connection`, or any other `pay_*` method is
refused with HTTP 400 and `code` `NWC_SPENDING_NOT_ALLOWED`. When neither
source returns a list, the same request is refused with `code`
`NWC_CAPABILITIES_UNAVAILABLE`. An empty list is not a receive-only proof.
The row is not written, and the connection string is not logged.

```json
{"status":"ERROR","reason":"This connection can spend from your wallet. Create a receive-only connection that can only make and look up invoices, then try again.","code":"NWC_SPENDING_NOT_ALLOWED"}
```

Methods that do not move funds (`get_balance`, `get_budget`, `list_transactions`,
`make_hold_invoice`, `cancel_hold_invoice`, `sign_message`, `notifications`,
and the receive set `make_invoice`, `lookup_invoice`, `get_info`) do not by
themselves refuse the write.

### Scanning stored NWC grants

`deno task nwc:scan` runs inside Lite. It selects rows with `destination = nwc`,
decrypts each secret with the server's `ENCRYPTION_KEY`, and resolves methods
with the same rule as the bind. It prints one JSON line per row that rule
would refuse:

```json
{"id":1,"nostrPubkey":"<64 hex>","offendingMethods":["pay_invoice"]}
```

`offendingMethods` lists the spending methods. An empty array means the grant
could not be read. Receive-only rows are omitted. The command prints nothing
else: no connection string and no secret. It does not insert, update, or
delete. It needs the same `DATABASE_URL`, `ENCRYPTION_KEY`, and `BASE_URL` as
the server.

### Spark receive webhook

`POST /spark/webhook`: HMAC-SHA256 of the raw body in `X-Spark-Signature` (hex),
keyed with `SPARK_WEBHOOK_SECRET`. See [Settlement](#settlement-and-detection-events).

### Verify (LUD-21)

`GET /lnurlp/:username/verify/:payment_hash` follows the **invoice**, not the
credential currently on the user row:

| Invoice | Check |
|---------|-------|
| Already settled | Cached preimage, no lookup. |
| Minted by Spark | The stored preimage first. When the webhook has not settled it, one lookup in the SSP list settles it if the SSP proves the payment ([Reconciling a lost webhook](#reconciling-a-lost-webhook)). Never the NWC wallet, whatever the owner's destination is now, and never the SDK. |
| Minted by NWC, owner still on NWC | One NWC `lookupInvoice` with the current secret. A preimage is cached through the write-once path only when the wallet also reports the invoice settled (a positive `settled_at` or a `state` of `settled`) and its SHA-256 is the payment hash. A preimage alone is not proof: NIP-47 makes it optional "if unpaid", and the wallet knows it before anyone pays. Without a settlement the invoice's own expiry decides between `pending` and `expired`. |
| Minted by NWC, owner now on Spark | Cached data only. |

The same hash rule guards the NWC `payment_received` notification: a preimage whose
SHA-256 is not the notification's payment hash settles nothing and publishes no
zap. Either way Lite logs `nwc_preimage_mismatch` (warn, with the payment hash,
never the preimage).

A hash that does not exist, or belongs to another username, answers
`{"status":"ERROR","reason":"Not found"}` with HTTP 200, as LUD-21 requires.

```json
{ "status": "OK", "settled": true, "preimage": "...", "pr": "lnbc...", "payment_status": "paid" }
```

`status` stays the LNURL envelope (`OK` or `ERROR`) and `settled` keeps its
LUD-21 meaning. `payment_status` is the additive field with Lite's three
answers for an invoice it minted:

| `payment_status` | Meaning |
|------------------|---------|
| `paid` | `settled` is `true`: a proven preimage is stored. |
| `pending` | Not paid yet, **or Lite could not learn the state**: the wallet is unreachable, the lookup failed, or the wallet reported the invoice settled with a preimage that does not hash to the payment hash. Never "not paid", and never an HTTP error. |
| `expired` | The invoice's own expiry has passed and nothing proves a payment. |

The expiry is read from the stored BOLT11 (its timestamp plus its `x` field, or
the BOLT11 default of 3600 seconds when there is none), so invoices minted
before `INVOICE_EXPIRY_SECS` keep the expiry they were minted with. An invoice
whose BOLT11 cannot be decoded has no known expiry and is never `expired`. A
lookup that fails, or contradicts itself, is `pending` even past the expiry. A
payment that is proven later still answers `paid`.

## How a Spark address gets bound

The SDK calls Lite from the browser without a session, so account ownership is
proven **before** the SDK signs, by a binding intent:

1. The app, with the user's session, calls `POST /users/binding-intents` using
   the registration secret and the session's npub. Lite stores a single-use
   intent `{username, npub, spark pubkey}` for 600 seconds. There is one active
   intent per username and one per npub; another account cannot displace an
   unexpired intent.
2. The device runs the SDK's `registerLightningAddress`. Lite verifies the
   signature and the timestamp (plus or minus 600 seconds), then in **one
   transaction**: locks the matching intent, claims the signed statement
   (single use, kept until the statement expires), applies the row table, and
   consumes the intent. Any non-2xx outcome rolls everything back, so a refused
   request burns neither the statement nor the intent.
3. One row per account holds exactly one credential, enforced by the database
   (`destination` is `nwc` or `spark`). Register moves an NWC row to Spark in
   place (same id, username, and address); `POST /users/nwc-bind` moves it back.
   Register by the same key is a no-op; by a new key (after a lost seed) it
   rotates the key on the same row.

`POST /users` and `POST /users/nwc-bind` refuse a name another account holds an
unexpired intent for, so a Spark signup in progress cannot be taken through NWC.

## Configuration

Names only; set secrets in the environment, never in the repository. Copy
`.env.example` to `.env` for local runs.

| Variable | Required | Meaning |
|----------|----------|---------|
| `BASE_URL` | yes | Payer-facing origin. Its host (lowercase, default port dropped) is the **LNURL domain** that is signed and published. Dev: `https://lite-dev.travelsats.ar`. Prod: `https://travelsats.ar`. |
| `DATABASE_URL` | yes | Postgres connection string. Migrations run at startup. |
| `ENCRYPTION_KEY` | yes | Key that encrypts NWC connection secrets in the database (`deno task db:generate:key`). |
| `TRAVELSATS_REGISTRATION_SECRET` | yes | Authorizes `/users` writes. Same value as the app's. Unset or blank answers `503`. Also derives the key that signs [settlement notices](#settlement-notice-to-the-app). Generate with `openssl rand -hex 32`. |
| `LITE_ADMIN_TOKEN` | admin | Authorizes `/admin/reserved-usernames`. Compared in constant time to `Authorization: Bearer`. Unset or blank answers `401`. Any assignable name can be assigned to any 64-hex pubkey. |
| `USERNAME_AVAILABILITY_RATE_LIMIT` | no | Max `GET /usernames/:username/availability` requests per IP. Default 50, the PWA `user_profile` tier. |
| `USERNAME_AVAILABILITY_RATE_WINDOW_SECONDS` | no | Sliding window for that limit. Default 60. |
| `APP_ORIGINS` | dev only | Comma-separated browser origins allowed on `/lnurlpay/*`; the first one is also where [settlement notices](#settlement-notice-to-the-app) go. Dev: `https://dev.travelsats.ar`. Unset (prod): the `BASE_URL` origin. |
| `VERCEL_PROTECTION_BYPASS` | dev only | Lets [settlement notices](#settlement-notice-to-the-app) through Vercel Deployment Protection, which otherwise answers every unauthenticated request to the dev app with a `302` to a Vercel login page. When set and not blank, each notice carries `x-vercel-protection-bypass: <value>`. The value is the Vercel project's "Protection Bypass for Automation" secret. Leave it unset in production: no header is sent. Never logged. |
| `SPARK_WEBHOOK_URL` | prod | Absolute URL registered with the minter webhook. Default `${BASE_URL}/spark/webhook`. Set it explicitly in prod, where `BASE_URL` is the app and not Lite's own origin (Fly origin plus `/spark/webhook`). Compared as an exact string. |
| `SPARK_WEBHOOK_SECRET` | with minter | HMAC secret registered with the minter webhook. |
| `SPARK_MINTER_MNEMONIC` | with minter | Seed of the **minter** wallet only. Distinct per environment. Not a user seed. Its identity also signs the authentication that lets Lite read the minter's receive requests from the SSP. |
| `BREEZ_API_KEY` | with minter | Server-side Breez API key for the minter. Never ship it in a client bundle. |
| `SPARK_MINTER_DATABASE_URL` | no | Connection string for the minter's own storage. Default: `DATABASE_URL` with the search path pinned to the `breez_minter` schema. See [Minter storage](#minter-storage). |
| `INVOICE_EXPIRY_SECS` | no | Seconds an invoice Lite mints stays payable, for Spark (`expirySecs`) and NWC (`make_invoice` `expiry`). Default 300, the limit the app's payment countdown shows. A whole number from 1 to 4294967295; anything else stops Lite at startup. Without an explicit expiry the Spark SDK mints 30-day invoices. |
| `NOSTR_NIP57_PRIVATE_KEY` | no | Zapper key, see [NIP-57](https://github.com/nostr-protocol/nips/blob/master/57.md). It signs every zap receipt, and its public key is the `nostrPubkey` the well-known answer advertises. Without it no address advertises zaps and no receipt is published. |
| `NOSTR_ZAP_RELAYS` | no | Comma-separated relay URLs (`wss://...`) every zap receipt is also published to, on top of the well-known public relays the zap request names. Trusted: used as configured. For example the app's own relay. Unset: the request's well-known public relays only. |
| `LOG_LEVEL` | no | Log detail. |
| `PORT` | no | Listen port. Default 8080. |
| `LITE_TEST_DATABASE_URL` | tests | Disposable Postgres for `deno task test:integration`. Never a real database. |

The minter needs `BREEZ_API_KEY`, `SPARK_MINTER_MNEMONIC`, and
`SPARK_WEBHOOK_SECRET` together; without all three Lite runs with NWC only,
with no webhook and no SSP lookup. The SSP session itself needs no Breez API
key.

## CORS

CORS is mounted per route prefix, not globally:

| Prefix | CORS |
|--------|------|
| `/.well-known/lnurlp/*`, `/lnurlp/*`, `/.well-known/nostr.json` | Any origin (payers' wallets). No in-process rate limit. |
| `/usernames/*` | Any origin. `GET /:username/availability` is 50 requests per 60 seconds per IP (`Fly-Client-IP`, else the last `X-Forwarded-For` hop). Over the limit: `429` and `Retry-After`. |
| `/admin/reserved-usernames` | None. `Authorization: Bearer` plus `LITE_ADMIN_TOKEN`. |
| `/lnurlpay/*` | Only `APP_ORIGINS`, no credentials, preflight cached 600 seconds. Mounted **before** the 4 KiB body cap, so a preflight is answered first and a `413` still carries the allow-origin header. Writes allow `Content-Type, Authorization, User-Agent`; the metadata route also allows `X-Breez-Signature` and `X-Breez-Timestamp` (their values are never read). |
| `/users/*`, `/spark/webhook` | None. |

`/ping` and `/robots.txt` carry no CORS headers.

## Settlement and detection events

A preimage alone is not proof of payment. A Spark invoice settles from two
sources, and both apply the same rule: the transfer completed (`request_status`
is `SUCCEEDED` and `status` is `TRANSFER_COMPLETED`), the invoice was minted by
Spark, the SHA-256 of the preimage matches its payment hash, and the receiver
key, when present, equals the key the invoice was minted for (case-insensitive).
The write is conditional on a missing preimage (write-once) and `settled_at` is
the server clock; a payload timestamp is ignored.

- **The webhook** is the fast path: `POST /spark/webhook`, below.
- **The SSP list** settles an invoice the webhook did not, when its status is
  asked: [Reconciling a lost webhook](#reconciling-a-lost-webhook).

| Webhook outcome | Status |
|-----------------|--------|
| Bad or missing HMAC | `401` |
| Body is not JSON | `400` |
| Another event type | `200` |
| Preimage missing or not 64 hex | `400` |
| A status field absent or `null` | `503` (the SSP retries; the payload shape is unexpected) |
| Present non-success status | `200`, no write |
| No invoice for the hash | `503` (the invoice row may commit later) |
| NWC-minted invoice, or receiver key mismatch | `200`, no write |
| Valid | `200`, settled once; a repeat is `200` and changes nothing |
| Database error | `500` |

### Reconciling a lost webhook

A paid Spark invoice whose webhook never arrived is settled the next time its
status is asked, on `GET /lnurlp/:username/verify/:payment_hash`. There is no
cron and no queue.

1. Lite authenticates to the SSP GraphQL API as the minter's own Spark identity:
   `get_challenge`, a signature from the SDK signer handle (compact, converted to
   DER), `verify_challenge`. The session lasts about 600 seconds and is cached;
   a refused session is renewed once. No Breez API key is involved.
2. It lists `current_user.user_requests(types: [LIGHTNING_RECEIVE])`, newest
   first, 100 records a page, following the cursor. It stops when it finds the
   invoice's payment hash, when a page holds entries older than the invoice's
   creation minus one hour, when the list ends, or after 10 pages.
3. It turns the record into the webhook's payload and applies the rule above.
   The SHA-256 of the record's preimage must also be the hash that was asked
   about. The write is the webhook's write-once update, so a webhook that
   arrives later changes nothing.

What Lite cannot learn is `pending`, never "not paid": an SSP, signer or
database failure, or a scan that ran out of pages (an invoice older than the
newest 1,000 or so receive requests). An invoice is `expired` only when the
scan finished without proof, or there was nothing to ask, and its own expiry has
passed. One lookup runs per payment hash at a time, and a lookup that finished
less than 5 seconds ago is answered from memory, failures included, so a slow or
failing SSP is not hammered.

The SSP API is not documented. The field names and the authentication flow were
observed on mainnet on 2026-10-04; [ADR 0014](https://github.com/cardugarte/travelsats.ar/blob/development/docs/adr/0014-unified-wallet.md) records them, the fallback
(minting through the Spark SDK and querying the request by id), and the halt
condition if the list stops serving this.

## Zaps (NIP-57)

`GET /.well-known/lnurlp/:username` advertises `allowsNostr` and `nostrPubkey`
for NWC and Spark addresses when `NOSTR_NIP57_PRIVATE_KEY` is set. A destination
that cannot produce receipts does not advertise them.

The callback takes the zap request in `nostr`. Lite checks it the way NIP-57
Appendix D asks: kind 9734, a valid id and signature, exactly one `p` tag, at
most one `e` tag, a `relays` tag, and an `amount` tag equal to the callback
`amount`. A request that fails answers `{"status":"ERROR","reason":"..."}`.
Every hash and receipt is made from the exact string the payer sent (read once,
URL-decoded once), never from a re-serialized event.

The invoice commits to that string:

| Destination | Commitment |
|-------------|------------|
| NWC | `make_invoice` with `description_hash` = SHA-256 of the raw zap request. |
| Spark | The Breez SDK cannot set a description hash, so the raw zap request is the invoice **description**. A BOLT11 description holds 639 bytes at most; a longer request answers `Zap request too long for this wallet` and nothing is minted. |

After minting, Lite decodes the invoice it got back. If it does not carry the
commitment (an NWC wallet that ignores `description_hash`, a changed Spark
description) the answer is an error, and the invoice is neither returned nor
stored. The raw request is kept as `invoices.metadata.nostr_raw`.

When the invoice is paid, Lite publishes a kind 9735 receipt signed by the
`nostrPubkey` key: tags `p`, `e`, `a` and `k` copied from the request, `P` (the
request's author), `bolt11`, `description` (the raw request) and `preimage`. It
goes to the request's `relays` that are well-known public relays and to
`NOSTR_ZAP_RELAYS`. The request's relays are chosen by the payer, and the relay
pool resolves a name again when it connects, so checking a name's addresses
first cannot stop a host that answers public, then private (DNS rebinding).
Lite therefore keeps a payer-named relay only when it is `wss://` on the
default port, without credentials, and its hostname is one of the built-in
`KNOWN_PUBLIC_RELAYS` in `src/zaps/zapper.ts` (`relay.damus.io`, `nos.lol`,
`relay.primal.net`, `relay.nostr.band`, `relay.snort.social`, `nostr.wine`,
`nostr.mom`); it publishes to that relay's canonical URL. Every other
payer-named relay is dropped without a lookup. `NOSTR_ZAP_RELAYS` is the
operator's and trusted, so it is used as configured. The connections are
closed after each publish. NWC publishes on `payment_received`. Spark publishes from
the write that settles the invoice, the webhook or the verify-time
reconciliation, whichever settles it first. The settlement is write-once, so
there is one receipt per invoice. Publishing never delays or fails a
settlement, and a failed publish is logged (`zap_receipt_publish_failed`,
`zap_receipt_failed`) and not retried.

### Settlement notice to the app

The first time Lite records an invoice as settled, it tells the Travelsats app
with one signed `POST`, so a payment is noticed with the app closed. The notice
is only a cue: the app re-verifies through `GET /lnurlp/:username/verify/:payment_hash`,
so it carries no authority and the app answers the same for a hash it does not
know.

- **Where it fires.** From the conditional settlement write in `src/db/db.ts`
  (`markInvoiceSettled` for NWC, `settleSparkInvoice` for Spark), which every
  path ends in: the NWC `payment_received` notification, the NWC lookup done by
  verify, the Spark webhook and the Spark reconcile. Only the write that
  actually records the settlement notifies; a repeat write does not.
- **Which invoices.** Only invoices the app minted for a booking. Lite's
  `minted_by` column holds the wallet kind (`nwc` or `spark`), not the caller,
  and the app mints through the public LNURL-pay callback, so Lite recognizes a
  booking invoice by the description the app sends as the callback `comment`
  (it ends with ` | travelsats.ar`; stored as the description and
  `metadata.comment`). A zap (a stored zap request) is never reported, and a tip
  carries no such description. A payer who types the same suffix only causes a
  harmless extra re-verify.
- **Request.** `POST <origin>/api/lightning/settlement-notice` with the body
  `{"payment_hash":"<64 lowercase hex>"}` and nothing else, plus
  `X-Travelsats-Timestamp` (unix seconds) and `X-Travelsats-Signature`
  (lowercase hex). The key is `HMAC-SHA256(TRAVELSATS_REGISTRATION_SECRET,
  "settlement-notice-v1")` and the signature is
  `HMAC-SHA256(key, "<timestamp>.<raw body>")`; the raw secret never signs.
- **Target and configuration.** The origin is the first
  `APP_ORIGINS` entry that is an http(s) origin (unset, `APP_ORIGINS` is the
  `BASE_URL` origin, which is the app in production). With no such origin, or
  with `TRAVELSATS_REGISTRATION_SECRET` unset, nothing is sent. Dev only, the
  optional `VERCEL_PROTECTION_BYPASS` adds the `x-vercel-protection-bypass`
  header so the notice passes Vercel Deployment Protection on the dev app (the
  secret comes from the Vercel project's Protection Bypass for Automation).
  Unset or blank, no header is sent; the value is never logged.
- **Delivery.** After the write, never awaited, never failing the settlement.
  Each request has a 2 second deadline. A network error, timeout, redirect or
  `5xx` is retried in place, 3 attempts in all with 250 ms and 500 ms of backoff
  (under 7 seconds in the worst case); a `4xx` is final. Redirects are never
  followed: a `302` to a login page is a failed attempt, never a delivery. Then it gives up with one
  `settlement_notice_failed` line. There is no queue and no stored retry state;
  a lost notice is recovered by the app's own read-time reconcile.

### Log events

Webhook failures and settlements Lite could not confirm show up as structured
log events (the `event` field):

| Event | Level | When |
|-------|-------|------|
| `spark_webhook_unknown_invoice` | error | The hash matches no invoice (`503`). |
| `spark_webhook_status_absent` | error | A status field is absent (`503`). The first one per process also carries the redacted payload. |
| `spark_webhook_receiver_mismatch` | warn | NWC-minted invoice or receiver key mismatch. |
| `spark_webhook_non_success` | warn | Present terminal non-success status. |
| `spark_webhook_receiver_key_absent` | warn | The payload has no receiver key; once per process, with the redacted payload. |
| `spark_settlement_reconciled` | info | Verify settled an invoice from the SSP list, so its webhook was lost or late. `write` is `settled`, or `already_settled` when the webhook won the race. |
| `spark_reconcile_failed` | warn | The SSP lookup could not finish (`errorName`, plus `kind` and `http_status` for an SSP error). At most one a minute; `suppressed` counts those held back. |
| `spark_reconcile_hash_mismatch` | warn | The SSP record carried a preimage that hashes to another invoice. Nothing was settled. |
| `spark_settlement_missing` | warn | Verify saw a Spark invoice unsettled more than 5 minutes after creation, and Lite could not ask the SSP or the SSP could not answer. Once per payment hash per process, at most 1,000 hashes tracked. |
| `settlement_notice_sent` | info | The app accepted a settlement notice (`attempts` says how many tries it took). |
| `settlement_notice_failed` | warn | A settlement notice was given up on after its bounded retries, or on a `4xx`. Carries the payment hash and `attempts`, never the secret or the signature. |
| `zap_receipt_publish_failed` | error | A zap receipt reached none of its relays. Carries the event id, payment hash and relays, never the preimage. |
| `zap_receipt_failed` | error | The receipt could not be built or published (`errorName` only). The settlement stands. |
| `nwc_preimage_mismatch` | warn | An NWC lookup that reported the invoice settled, or a notification, carried a preimage that does not hash to the payment hash. |

The webhook rows above also appear with `source: "ssp_list"` when the SSP list,
not the webhook, was the source. No log entry holds a preimage, the HMAC secret,
a signature header value, an SSP session token, or a challenge or signature.

The minter also logs `spark_webhook_registered`, `spark_webhook_already_registered`,
`spark_webhook_stale`, and `spark_minter_balance` at connect. The balance must
stay constant across restarts: if it rises while the device's balance does not,
funds are being credited to the minter, so stop and investigate.

## Minter storage

The minter keeps its Breez SDK state (wallet sync data, payments) in Postgres,
in the `breez_minter` schema of the same database. The SDK creates its own
tables there on first connect; migration `0005` only creates the empty schema.
Nothing lives on the container filesystem, so a redeploy never loses it.

Lite derives the minter's connection string from `DATABASE_URL`: other
parameters (such as `sslmode`) are kept, and `options=-c search_path=breez_minter`
is added (merged into an existing `options` value). Set
`SPARK_MINTER_DATABASE_URL` only to point the minter somewhere else; it is then
used exactly as given.

The minter connects in the background at startup. A failed connect is logged
as `spark minter warmup failed` (error name and a message with no secrets) and
the server keeps serving; minting retries the connect on first use.

**Do not expose `breez_minter` through PostgREST.** On Supabase only the schemas
listed in the API settings are exposed, and that list must not include
`breez_minter` (or `public` tables of Lite). The schema holds a wallet's sync
state and must stay server-side.

## Operations

### Webhook registration

On connect the minter lists its webhooks: it registers one only when none has
exactly the configured URL, removes same-URL duplicates beyond the first, and
logs `spark_webhook_stale` with the ids of webhooks that point elsewhere. Stale
ones are **not** deleted, because two environments might share a seed by
mistake. Remove them by hand with the SDK's `unregisterWebhook`, using the minter
seed and the ids from the log. Lite has no command for this.

### SSP reconcile

If `spark_reconcile_failed` repeats, read its `kind`. `auth` points at the
minter mnemonic (it must be the environment's own minter seed); `graphql` or
`shape` means the SSP API changed; `network` and `http` are the SSP being
unreachable or overloaded. Meanwhile verify answers `pending`, never an error,
and the webhook settles as before. If the list stops serving the minter's
receive requests, follow the fallback and the halt condition in
[ADR 0014](https://github.com/cardugarte/travelsats.ar/blob/development/docs/adr/0014-unified-wallet.md).

### Rotating `SPARK_WEBHOOK_SECRET`

The secret is stored with the registered webhook, so changing the variable alone
makes every delivery fail HMAC. Unregister the old webhook id (from the
`spark_webhook_already_registered` log) with the SDK, set the new secret, then
restart Lite so it registers a fresh webhook.

### Rotating `TRAVELSATS_REGISTRATION_SECRET`

Change it on Lite and on the app together; until both match, `/users` writes
answer `403`.

### Manual database rollback

The migration is not reversible by the migrator. To go back to the previous
image, run `drizzle/rollback/0004_down.sql` first (it is not in the migration
journal), then redeploy. It drops the four constraints and both partial unique
indexes, makes `destination` and `minted_by` nullable again, and recreates the
empty legacy table. The new tables and columns stay; the old code ignores them.
Never drop `users` or `invoices`.

### Deployment checks

After deploying, confirm in the logs that the migration applied, the webhook is
registered (or already registered), and `spark_minter_balance` is logged. Then
probe, replacing `<PUBKEY>` with any 66-hex compressed key:

```sh
# Forged Origin does not authorize anything: 403
curl -X POST "$BASE_URL/users" -H 'Origin: https://travelsats.ar' -d '{}'

# Preflight from an app origin: allow-origin and Authorization/User-Agent, no X-Breez headers
curl -i -X OPTIONS "$BASE_URL/lnurlpay/<PUBKEY>" \
  -H 'Origin: https://dev.travelsats.ar' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,authorization,user-agent'

# Oversized body from an app origin: 413 that still carries allow-origin
curl -i -X POST "$BASE_URL/lnurlpay/<PUBKEY>/recover" \
  -H 'Origin: https://dev.travelsats.ar' -H 'content-type: application/json' \
  --data-binary "$(head -c 5120 /dev/zero | tr '\0' x)"
```

A signed webhook delivery can be reproduced against a seeded invoice with an
HMAC of the exact body:

```sh
BODY='{"type":"SPARK_LIGHTNING_RECEIVE_FINISHED","payment_preimage":"<64 hex>","request_status":"SUCCEEDED","status":"TRANSFER_COMPLETED"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SPARK_WEBHOOK_SECRET" -hex | cut -d' ' -f2)
curl -X POST "$BASE_URL/spark/webhook" -H "X-Spark-Signature: $SIG" -d "$BODY"
```

## Development

- [Install Deno](https://docs.deno.com/runtime/manual/getting_started/installation/)
- Copy `.env.example` to `.env`
- Run in dev mode: `deno task dev`

### Creating a new migration

- Edit the schema (`./src/db/schema.ts`)
- Create the migration files: `deno task db:generate`
- The migration will automatically happen when the app starts.

Drizzle has no builder for check constraints or partial indexes, so those live
in the migration SQL only. After hand-editing a migration, run
`deno task db:generate` again: it must report no schema changes.

### Running Tests

- Unit tests need no database and no network: `deno task test`
- Integration tests run the migrations and the repository against a real
  Postgres. Point `LITE_TEST_DATABASE_URL` at a **disposable** server (each test
  creates and drops its own database):
  `LITE_TEST_DATABASE_URL=postgres://user:pass@localhost:5432/postgres deno task test:integration`.
  The suite skips itself, and says so, when the variable is unset.
- Type check: `deno check src/main.ts src/app.ts`

## Deployment

### Run with Deno

`deno task start`

### Docker (from Alby's Container Registry)

`docker run -p 8080:8080 --pull always ghcr.io/getalby/lite:latest`

### Docker (from source)

`docker run -p 8080:8080 $(docker build -q .)`

### Deploy on Fly

Make sure to update the `app` name and `BASE_URL` in fly.toml, then run:

- `fly launch`

_When launching, make sure to include a postgres database when setting up the app, then update your app environment variables with `fly secrets set`._
