import type { DocumentDate } from '@baseworks/core/document-date'
import type { Provider, PaymentStatus, RefundStatus, PaymentRefundStatus } from './events.js'
export type { Provider, PaymentStatus, RefundStatus, PaymentRefundStatus } from './events.js'
export type { DocumentDate } from '@baseworks/core/document-date'

// ── read-model row (snake_case) ───────────────────────────────────────────────
export interface PaymentRow {
  id: string
  short_id: string
  customer_id: string
  customer_name: string
  amount_cents: number
  currency: string
  invoice_id: string
  provider: Provider
  provider_ref: string
  status: PaymentStatus
  failure_reason: string
  idempotency_key: string
  /** NULL for a payment recorded before 1.2.0. */
  document_date: string | null
  /** NULL for a payment no refund was ever recorded on before 1.3.0's first one: read as 0. */
  refunded_cents: number | null
  /** NULL as above: read as `none`. */
  refund_status: PaymentRefundStatus | null
  created_at: number
}

/** A row of `read_payment_refunds` (1.3.0): one per refund, keyed by a hash of the provider's refund id. */
export interface PaymentRefundRow {
  id: string
  payment_id: string
  refund_id: string
  amount_cents: number
  currency: string
  status: RefundStatus
  document_date: string
  reason: string
  provider: Provider
  created_at: number
  updated_at: number
}

// ── REST DTO (snake_case, like the row) ───────────────────────────────────────
// The wire was camelCase before service 0.3.0 / client 0.3.0. The old names are
// still on the objects this client returns, as deprecated aliases (not
// enumerable, so JSON and equality see the snake_case record only).
export interface PaymentFields {
  id: string
  short_id: string
  customer_id: string
  customer_name: string | null
  amount_cents: number
  currency: string
  invoice_id: string | null
  provider: Provider
  provider_ref: string
  status: PaymentStatus
  failure_reason: string | null
  idempotency_key: string
  /**
   * The business date (1.2.0, workspace ADR 0010): the day the money was collected, `YYYY-MM-DD`. Lists are filtered
   * and ordered by it. For a payment recorded before 1.2.0 it is the UTC day of `created_at`.
   */
  document_date: string
  /**
   * The sum of the payment's `succeeded` refunds, in cents (1.3.0). 0 for a payment with none, and for every payment
   * recorded before. pay only records refunds made at the provider: it never moves money.
   */
  refunded_cents: number
  /**
   * `none`, `partially_refunded` (some, less than the amount) or `refunded` (all of it) (1.3.0). The payment's own
   * `status` stays `succeeded`: the money was collected, and some or all of it was given back afterwards.
   */
  refund_status: PaymentRefundStatus
  /** When it was recorded (epoch millis): audit, and the order inside one day. */
  created_at: number
}

/** A refund of a payment, as `GET /payments/:ref` answers it in `refunds` (1.3.0), ordered by `(document_date, created_at, id)`. */
export interface PaymentRefund {
  /** The refund id it is recorded under: the provider's (`stripe:re_…`) or `manual:…`. */
  id: string
  amount_cents: number
  status: RefundStatus
  /** The day of the refund, `YYYY-MM-DD`; never before the payment's own. */
  document_date: string
  reason: string | null
  /** When it was first recorded (epoch millis): audit. */
  created_at: number
}

/**
 * What `PUT /payments/:ref/refunds/:refund_id` takes (1.3.0). A provider's refund (an id not prefixed `manual:`) is a
 * service's alone; a person needs `payment.refund_record` (admin), records `manual:` refunds only, on a payment no
 * provider collected.
 */
export interface RecordRefundInput {
  /** Integer cents, greater than zero. Fixed by the first write: another amount later is `409 refund_mismatch`. */
  amount_cents: number
  /** The payment's currency; another is refused (`400 currency_mismatch`). */
  currency: string
  /** `pending` never overwrites a final status; between final statuses the last write wins. */
  status: RefundStatus
  /**
   * The day of the refund, `YYYY-MM-DD`. Absent: today in UTC for a new refund, the date it already has for a known
   * one. A future day is refused, and so is a day before the payment's (`400 date_before_payment`).
   */
  document_date?: DocumentDate | string
  reason?: string
  /** Who made the refund. Absent: `manual` for a `manual:` refund, the payment's provider otherwise. Only a service names another than `manual`. */
  provider?: Provider
}

/** What `PUT /payments/:ref/refunds/:refund_id` answers: the refund as recorded, and the payment with all its refunds. */
export interface RecordRefundResult {
  refund: PaymentRefund
  payment: Payment
}

/** The camelCase names a payment had before 0.3.0. Read the snake_case ones. */
export interface PaymentAliases {
  /** @deprecated Read `short_id`. */
  readonly shortId: string
  /** @deprecated Read `customer_id`. */
  readonly customerId: string
  /** @deprecated Read `customer_name`. */
  readonly customerName: string | null
  /** @deprecated Read `amount_cents`. */
  readonly amountCents: number
  /** @deprecated Read `invoice_id`. */
  readonly invoiceId: string | null
  /** @deprecated Read `provider_ref`. */
  readonly providerRef: string
  /** @deprecated Read `failure_reason`. */
  readonly failureReason: string | null
  /** @deprecated Read `idempotency_key`. */
  readonly idempotencyKey: string
  /** @deprecated Read `created_at`. */
  readonly createdAt: number
}

/**
 * The invoice a payment settles, as invoice-service shows it now (1.1.0). Read, never stored here.
 * `source`, `external_refs` and `payment_status` are null when the invoice-service in use does not answer them yet.
 */
export interface PaymentInvoice {
  id: string
  number: number | null
  /** The number to show (invoice 2.0): the external one if there is one, else the internal one. Null from an older invoice-service. */
  display_number: string | null
  /** The invoice date (invoice 2.0), `YYYY-MM-DD`; null while a draft, and from an older invoice-service. */
  document_date: string | null
  source: 'local' | 'stripe' | 'manual' | null
  external_refs: Array<{ system: string; id: string; number?: string; url?: string; pdf_url?: string; account_id?: string; livemode?: boolean }> | null
  total_cents: number
  currency: string
  /** `partially_refunded` and `refunded` come from invoice-service 2.1 (a paid invoice whose payment was given back). */
  payment_status: 'unpaid' | 'partially_paid' | 'paid' | 'partially_refunded' | 'refunded' | 'not_due' | null
}

/** What `GET /payments/:ref` adds (1.1.0): the invoice, or `{ id }` and `invoice_unavailable` when invoice-service could not answer. */
export interface PaymentWithInvoice {
  invoice?: PaymentInvoice | { id: string } | null
  invoice_unavailable?: boolean
}

/** What `GET /payments/:ref` adds (1.3.0): every refund recorded on the payment. Lists do not carry it. */
export interface PaymentWithRefunds {
  refunds?: PaymentRefund[]
}

export type Payment = PaymentFields & PaymentAliases & PaymentWithInvoice & PaymentWithRefunds

export interface ChargeFields {
  /** Customer ref (id / short_id / external_id) — resolved via customers-service. */
  customer_id: string
  amount_cents: number
  currency: string
  /** Optional invoice-service ref this payment settles. */
  invoice_id?: string
  /** Provider to charge against (default `manual`). */
  provider?: Provider
  /** Idempotency key — unique per org; re-charging with the same key is a no-op. */
  idempotency_key: string
  /**
   * The day the money was collected, `YYYY-MM-DD` (1.2.0). Absent: today in UTC. A future day is refused.
   * A pay-service older than 1.2.0 ignores it.
   */
  document_date?: DocumentDate | string
  /** Test hook: force the provider to decline (records a `failed` payment). */
  simulate_failure?: boolean
  /** Record-only outcome for an EXTERNAL provider (e.g. stripe, confirmed off-band).
   *  When set, the provider isn't "run" — the given result is recorded as-is.
   *  Only a realm service may set `status`, `provider_ref` and `failure_reason`. */
  status?: PaymentStatus
  provider_ref?: string
  failure_reason?: string
}

/** @deprecated The camelCase spelling of `ChargeFields`; still accepted until the last caller has moved. */
export interface ChargeFieldsDeprecated {
  customerId: string
  amountCents: number
  currency: string
  invoiceId?: string
  provider?: Provider
  idempotencyKey: string
  simulateFailure?: boolean
  status?: PaymentStatus
  providerRef?: string
  failureReason?: string
}

export type ChargeInput = ChargeFields | ChargeFieldsDeprecated

const CHARGE_NAMES: Record<string, keyof ChargeFields> = {
  customerId: 'customer_id', amountCents: 'amount_cents', invoiceId: 'invoice_id', idempotencyKey: 'idempotency_key',
  simulateFailure: 'simulate_failure', providerRef: 'provider_ref', failureReason: 'failure_reason',
}

/** A charge as the wire spells it: snake_case, whichever spelling the caller used (snake_case wins when both). */
export function chargeBody(input: ChargeInput): ChargeFields {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    const key = CHARGE_NAMES[k] ?? k
    if (key !== k && key in out) continue
    out[key] = v
  }
  return out as unknown as ChargeFields
}

/** What a payment looks like to a caller that still reads the old names. */
export function withAliases(p: PaymentFields): Payment {
  const o = { ...p } as Payment
  const alias: Array<[keyof PaymentAliases, keyof PaymentFields]> = [
    ['shortId', 'short_id'], ['customerId', 'customer_id'], ['customerName', 'customer_name'], ['amountCents', 'amount_cents'],
    ['invoiceId', 'invoice_id'], ['providerRef', 'provider_ref'], ['failureReason', 'failure_reason'],
    ['idempotencyKey', 'idempotency_key'], ['createdAt', 'created_at'],
  ]
  for (const [old, name] of alias) Object.defineProperty(o, old, { value: p[name], enumerable: false })
  return o
}
