# Changelog

## 1.3.0

pay-service and `@baseworks/pay`: a refund made at the provider is recorded on its payment. Additive: no caller has to
change, no event history is rewritten. **pay never moves money and never calls a provider**: it writes down what the
provider did. Billing does nothing automatically with a refund, and there is no credit note yet.

> **No rollback below 1.3.0 once a `PaymentRefundRecorded` event is written.** An older service does not fold it: the
> payment would read as never refunded, and its invoice as paid.

**Deploy the service before stripe-service 1.6.0 or a caller of `recordRefund()`:** an older service answers the route
with 404 and ignores `refund_status` (the whole list is answered).

- `PUT /payments/:ref/refunds/:refund_id` `{ amount_cents, currency, status: succeeded | pending | failed | canceled,
  document_date?, reason?, provider? }`, permission **`payment.refund_record`** (min role `member`, access `write`;
  registered with org-service at boot; a service is not asked, as for every route). An upsert keyed by the provider's
  refund id (`stripe:re_…`, unique per org): the same body writes nothing, a changed status, amount, date or reason
  updates it, and a `pending` after the refund settled changes nothing. Decided on the payment's stream at the version
  read, so concurrent refunds never both count. Refused: `409 not_refundable` (only a succeeded payment),
  `409 refund_exceeds_payment` (succeeded refunds over the amount), `409 refund_on_other_payment`,
  `400 currency_mismatch`, `400 date_before_payment`, and a future or impossible `document_date`. Absent, the date is
  today in UTC for a new refund and the one it has for a known one. A person may only record a `manual` refund; naming
  another provider is a service's (403).
- Every payment answers `refunded_cents` (sum of succeeded refunds) and `refund_status` (`none`, `partially_refunded`,
  `refunded`). **Its own `status` stays `succeeded`.** `GET /payments/:ref` adds `refunds: [{ id, amount_cents, status,
  document_date, reason, created_at }]`; list rows carry the two totals only. Payments from before read `0` / `none`.
- `GET /payments?refund_status=` (`none` includes every older payment; `400 invalid_refund_status`). Paging unchanged.
- Event `PaymentRefundRecorded` (snake_case, audit envelope; it carries the payment's totals after it). The read model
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
