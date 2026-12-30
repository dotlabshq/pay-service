# Changelog

## 1.5.1

- The image upgrades busybox (CVE-2026-124747 in the base image's 1.38.0-r9).
- The node:22-alpine base image moves to digest `83d923b`.
- `@hono/zod-validator` ^0.9.1 (from ^0.4.3).
- No change to the service.

## 1.5.0

Workspace ADR 0014 and Flect RFC-0023: inside a realm a service is reached by its name. A minor: a
deployment that sets its addresses keeps working unchanged. The client `@baseworks/pay` is unchanged.

**Needs:** `@baseworks/auth` 3.1.0.

- **The image defaults the other services to their names**: `AUTH_SERVICE_URL=http://auth:3000`, `ORG_SERVICE_URL=http://org:3000`, `CUSTOMERS_SERVICE_URL=http://customers:3000`, `INVOICE_SERVICE_URL=http://invoice:3000`, `FOLDBASE_SERVICE_URL=http://foldbase:3001`. In a compose file
  and in a Flect scope (RFC-0023) the service name is the host name, so a realm sets no addresses. Any of them
  can still be set; a value that is present but empty means that service is not there.
- **auth's settings have defaults** (from `@baseworks/auth` 3.1): `AUTH_URL` is `<AUTH_SERVICE_URL>/api`,
  `AUTH_JWKS_URI` is under it, `AUTH_ISSUER` is `APP_PUBLIC_URL`. Set `APP_PUBLIC_URL`, or the issuer is not
  checked (a warning at boot says so).

- Tried locally in containers on 2026-12-14 with no address settings at all.

## 1.4.0

Workspace ADR 0013, step 3, stage 1: no shared secret in pay, its foldbase token from auth, and service callers named
per action. A minor: every setting a running realm has keeps working; what is deprecated goes in 2.0.

**Needs:** `@baseworks/auth` 3.0 (realm tokens are verified through `AUTH_JWKS_URI` only; `JWT_SECRET` is not read, as
in every realm already signed by auth-service with `AUTH_SIGNING_KEY`); org-service 0.12 or later (the manifest now
carries `services`). Only without `FOLDBASE_TOKEN`: auth-service 2.9.0 or later listing pay for the foldbase audience
(`AUTH_SERVICE_AUDIENCES=foldbase=…,pay`), and foldbase 0.6.0 verifying through auth's JWKS (`FOLDBASE_JWKS_URI`,
`FOLDBASE_JWT_ISSUER`). Only with `SERVICE_PRIVATE_KEY`: auth-service 2.10.0 with pay's public key in `AUTH_SERVICE_KEYS`.

- **Identity.** pay's own token (registering with org-service) comes from `serviceIdentity()` in
  `@baseworks/auth/service-token`: `SERVICE_PRIVATE_KEY` (a key pair, method B) when set, else
  `PAY_SERVICE_CLIENT_SECRET` (method A), as before. The `JWT_SECRET` fallback that signed pay's token locally is gone
  (removed from `@baseworks/auth` in 3.0); nothing in pay's code reads `JWT_SECRET` (a test checks).
- **foldbase token.** `FOLDBASE_TOKEN` is **deprecated**: set, it is used as before and the boot logs one line saying
  so. Unset, pay asks auth for a token for audience `foldbase` with the same credential, per request through the
  foldbase client and renewed before it ends (five minutes at most). Neither a token nor a credential: no token, for a
  foldbase without auth, as before.
- **Boot.** The projections are registered with foldbase in the background, retried (1 s doubling to 30 s) until it
  works, instead of awaited before serving: a realm starts in no fixed order and auth may not be up yet. Until then
  the API answers `503 { error: "not_ready" }` with `Retry-After: 5`, never a 500. `/healthz` stays 200 (liveness;
  a platform must not restart a service that waits for auth) and adds `ready: true|false`; the new `/readyz` answers
  200 when ready and the same 503 before.
- **Service callers (ADR 0013 D6).** A service calling as itself is no longer passed on every route. Each action in
  `PAY_ACTIONS` names who may: `payment.read` stripe and `product`, `payment.charge`, `payment.link_invoice` and
  `payment.refund_record` stripe. pay decides it locally, asking nobody. A name matches the caller's client id, the
  name with `-service`, or a realm mapping `SERVICE_CALLERS=<name>:<client id>,…`. `product` is the realm's product
  backend, a role: it matches only what the realm maps to it (`SERVICE_CALLERS=product:driptab`), so a realm whose
  product reads payments as itself adds that entry (until then its calls are logged). **Stage 1:** a call the list does
  not name is still allowed, and logged as one JSON line `event: service_call_not_listed` (`caller`, `action`,
  `route`, `org_id`). `ENFORCE_SERVICE_ACTIONS=1` refuses it: `403 { error: "forbidden", reason:
  "service_not_allowed", permission }`. 2.0 refuses by default. The manifest sent to org-service carries the same
  `services`, so the registry shows the rule. Rules about data are unchanged.
- **Removed in 2.0** (not now): `FOLDBASE_TOKEN`; allowing an unlisted service call.
- Tests: tokens are ES256, verified through a local JWKS (`@baseworks/auth/testing`); the realm e2e boots foldbase
  0.6.0 with `FOLDBASE_REQUIRE_JWKS=1` against the real auth-service and gives pay no `FOLDBASE_TOKEN`: pay reads and
  writes with a token from auth, once on a client secret and once on a key pair, and foldbase refuses a realm-audience
  token and an HS256 one.

## 1.3.1

- Security: hono 4.13.24, @hono/node-server 1.19.19; advisories GHSA-h7mg-cq63-vhpq (RegExpRouter skips wildcard middleware), GHSA-4m76-xfj5-7975 (`mount()` bypass), GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-3gg2-335m-rxc6 (hono); GHSA-jpvv-r467-5p4w (@hono/node-server, backslash as a path separator). No API change; a request whose path holds a raw backslash is now answered 400.

## 1.3.0

pay-service and `@baseworks/pay`: a refund made at the provider is recorded on its payment. Additive: no caller has to
change, no event history is rewritten. **pay never moves money and never calls a provider**: it writes down what the
provider did. Billing does nothing automatically with a refund, and there is no credit note yet.

> **No rollback below 1.3.0 once a `PaymentRefundRecorded` event is written.** An older service does not fold it: the
> payment would read as never refunded, and its invoice as paid.

**Deploy every instance of 1.3.0 together; an older instance does not fold refund events.** Deploy the service before
stripe-service 1.6.0 or a caller of `recordRefund()`:** an older service answers the route
with 404 and ignores `refund_status` (the whole list is answered).

- `PUT /payments/:ref/refunds/:refund_id` `{ amount_cents, currency, status: succeeded | pending | failed | canceled,
  document_date?, reason?, provider? }`. pay moves no money: it records what the provider did.
  - **Who:** a refund id with a provider prefix (`stripe:re_…`, anything not `manual:`) is created or changed only by a
    `type: 'service'` caller; anyone else gets `403 provider_refund`, also when `provider` is omitted on an update of a
    provider refund. A person records only `manual:` refunds, needs **`payment.refund_record` (min role `admin`, access
    `write`)**, and only on a payment no provider collected (`409 provider_managed`), so a manual refund never blocks or
    rewrites a provider's. A service is not asked about the permission, as on every route.
  - **Unique ids, serialized:** a refund id is claimed through its own stream (`RefundIdClaimed` at expected version 0,
    for good); of two concurrent writes of one id on two payments one wins, the other gets `409 refund_on_other_payment`.
    At most 200 characters (`400 invalid_refund_id`).
  - **One upsert rule (the same in invoice-service):** the amount never changes after the first write (`409
    refund_mismatch`); `pending` never overwrites a final status (`succeeded`, `failed`, `canceled`), and between final
    statuses the last write wins; the same body again writes nothing (an absent `document_date` or `reason` keeps the
    stored one).
  - **Cap:** pending and succeeded refunds together may not exceed the payment (`409 refund_exceeds_payment`), so an
    accepted pending refund can always succeed. Only succeeded refunds count towards `refunded_cents`.
  - Also refused: `409 not_refundable` (only a succeeded payment), `400 currency_mismatch`, `400 date_before_payment`,
    and a future or impossible `document_date`. Absent, the date is today in UTC for a new refund and the stored one for
    a known one. Each decision is made on the payment's stream at the version read.
- Every payment answers `refunded_cents` (sum of succeeded refunds) and `refund_status` (`none`, `partially_refunded`,
  `refunded`). **Its own `status` stays `succeeded`.** `GET /payments/:ref` adds `refunds: [{ id, amount_cents, status,
  document_date, reason, created_at }]`, ordered by `(document_date, created_at, id)`; list rows carry the two totals
  only. Payments from before read `0` / `none`.
- `GET /payments?refund_status=` (`none` includes every older payment; `400 invalid_refund_status`). Paging unchanged.
- Events `PaymentRefundRecorded` (snake_case, audit envelope; it carries the payment's totals after it) and
  `RefundIdClaimed` (the claim stream, not folded). The read model
  gains `refunded_cents` and `refund_status` on `read_payments` and the table `read_payment_refunds` at boot; no rebuild.
- Client: `recordRefund(ref, refund_id, input)`; `list({ refund_status })`; types `RefundStatus`, `PaymentRefundStatus`,
  `PaymentRefund`, `PaymentRefundRow`, `RecordRefundInput`, `RecordRefundResult`, `PaymentWithRefunds`;
  `PaymentFields.refunded_cents` and `refund_status` are new required fields (test fakes may need them); GraphQL
  `Payment.refundedCents` / `refundStatus`.
- CLI: lists show `REFUNDED` (and `REFUND` wide), `ls --refund-status`; `get` shows the total and the refunds. No
  command records one: the provider's connector does.
- MCP: `pay_list` and `pay_get` show the refund fields, `pay_list` takes `refund_status`. **No tool records a refund.**
- The invoice in `GET /payments/:ref` may answer `payment_status` `partially_refunded` or `refunded` (invoice-service
  2.1); `PaymentInvoice.payment_status` says so.
- Manifest capability `refunds`; `api_version` stays 1.0.

## 1.2.0

pay-service and `@baseworks/pay`: every payment has a document date (workspace ADR 0010). Additive: no caller has to
change, no event history is rewritten.

> **No rollback below 1.2.0 once payments carry `document_date`.** An older service neither answers nor orders by it,
> so a back-dated payment would read as collected on the day it was recorded.

**Deploy the service before a caller or MCP host picks up this client:** an older service ignores `document_date` (the
payment is recorded, undated) and `from` / `to` (the whole list is answered).

- `POST /payments` takes `document_date` (`YYYY-MM-DD`, the day the money was collected). Absent: today in UTC. A future
  day, or anything that is not a calendar day, is `400` and records nothing. The same `idempotency_key` again answers
  the first payment with its own date. In Türkiye "today in UTC" is still yesterday between 00:00 and 03:00: send the day.
- Every answered payment has `document_date` next to `created_at`. The `PaymentCharged` event stores it. A payment
  recorded before reads as the UTC day of its `created_at`, worked out when read.
- `GET /payments` takes `from` / `to` (document dates, both included; `400 invalid_document_date` or
  `invalid_date_range`) and is now newest first by `(document_date, created_at, id)`, was `(created_at, id)`.
  `limit` / `offset` / `next_offset` page across old and new payments.
- The invoice in `GET /payments/:ref` and in the link answer adds `display_number` and `document_date` (invoice 2.0;
  null from an older invoice-service). `number` stays. It is read through `@baseworks/invoice` 2.0.0.
- Client: `charge({ document_date })`, `list({ from, to })`; `Payment.document_date`; GraphQL `Payment.documentDate`.
  New dependency `@baseworks/core` ^0.6.0.
- CLI: `payments charge --document-date`, `payments ls --from --to`; lists and details show the date.
- MCP: `pay_charge` takes `document_date`, `pay_list` takes `from` / `to`.
- The read model gains the column `document_date` at boot; no rebuild.

## 1.1.2

**Deploy the service before a server picks up this client:** against an older service `pay_list` gets up to 1000 payments at once and says `next: null`.

- `GET /payments` takes `limit` (default and max 1000) and `offset`, and answers `next_offset`. Payments created in the
  same millisecond now order by `id`.
- Client: `listPage()`; `list()` takes `limit` / `offset`.
- **MCP:** `pay_list` is paged: `limit` default 100, max 500, `cursor` in, `next` out (was everything up to 1000).

## 1.1.1

- `@baseworks/pay` takes `@baseworks/mcp` 0.3.0: every `pay_*` MCP tool refuses an unknown argument, top-level and nested,
  with a "did you mean" message, where it used to drop it. No API or tool change otherwise; the service code is unchanged.

## 1.1.0 — pay-service and @baseworks/pay (clave #188)

Additive: no caller changes, no event history rewritten, old events fold as before.

- `GET /payments/:ref` embeds `invoice`: `null` (no invoice), or `{ id, number, source, external_refs, total_cents, currency, payment_status }` read from invoice-service's `GET /invoices/:ref` with the request's realm token. `source`, `external_refs` and `payment_status` are null while invoice-service is older than 1.1.0. If invoice-service cannot answer (down, not configured, 404, slow) the payment still answers, with `invoice: { id }` and `invoice_unavailable: true`. New optional env `INVOICE_SERVICE_URL`.
- `PATCH /payments/:ref/invoice` `{ invoice_id }`, new permission `payment.link_invoice` (min role `member`, access `write`): links the payment to an invoice **once**. The same invoice again changes nothing; another one is `409 already_linked`. The pay record is the single source of the payment→invoice link. Event `PaymentInvoiceLinked` (snake_case; a camelCase `invoiceId` payload folds the same).
- `GET /payments?invoice_id=` filter.
- `@baseworks/pay`: `linkInvoice(ref, invoice_id)`, `list({ invoice_id })`, types `PaymentInvoice` and `PaymentWithInvoice`, the `PaymentInvoiceLinked` event and projection.
- Deploy: the manifest gains an action; pay registers it at boot. Until then `payment.link_invoice` is refused to everyone. A release that writes the new event cannot be rolled back past 1.0.0's projection (an older pay ignores unknown events but would not show the link).

## 1.0.0 — the first major on the November 2026 realm

`/api` surface, org-service permissions (`payment.read`, `payment.charge`), audit envelope on every event, snake_case on the wire and in events, MCP tools (`@baseworks/pay/mcp`). See the README.
