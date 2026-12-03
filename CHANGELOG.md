# Changelog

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
