import { createHash } from 'node:crypto'
import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { PaymentEvents } from '@baseworks/pay/events'
import type {
  PaymentFields, PaymentRefund, PaymentRefundRow, PaymentRefundStatus, PaymentRow, Provider, PaymentStatus, RefundStatus,
} from '@baseworks/pay'
import { generateShortId } from '@baseworks/core'
import {
  compareDocumentDate, compareDocumentOrder, documentDateFromMs, documentDateToMs, parseDocumentDate, periodOf, resolveDocumentDate, todayUtc,
} from '@baseworks/core/document-date'
import type { EmitAudit } from '@baseworks/auth/principal'

/**
 * The payment-collection domain over foldbase. Per-org (tenant = org id). A charge
 * is an **idempotent append**: its stream id is derived from the caller's
 * idempotency_key, so re-charging with the same key re-targets the same stream, the
 * version-0 append conflicts, and the existing payment is returned (never a double
 * charge). A charge resolves synchronously against a provider. Money = integer cents.
 */

/**
 * Who caused a write, and the request it belongs to: `auditOf(c, { org_id })`
 * from `@baseworks/auth/hono` in a route. Every store function that writes
 * takes one; none invents an actor (workspace ADR 0004 §6).
 */
export type Audit = EmitAudit

export class StoreError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code); this.name = 'StoreError'
  }
}

const orNull = (s: string): string | null => (s === '' ? null : s)

/**
 * The business date of a row (workspace ADR 0010). One recorded before 1.2.0 holds none: its day is that of the instant
 * it was recorded, in UTC, worked out here and never written back.
 */
const documentDateOf = (r: PaymentRow): string => r.document_date || documentDateFromMs(r.created_at)

/** `from` / `to`: calendar days, both included, compared with `document_date`. */
export interface DateRange { from?: string; to?: string }

/** Refuses a window that is not one (`from` after `to`, or not a day). */
function checkRange({ from, to }: DateRange): DateRange {
  const r = {
    ...(from !== undefined ? { from: parseDocumentDate(from) } : {}),
    ...(to !== undefined ? { to: parseDocumentDate(to) } : {}),
  }
  periodOf(todayUtc(), r)
  return r
}

const DAY_MS = 86_400_000
/** The window over rows that hold their day. */
const dayBounds = (r: DateRange) => [
  ...(r.from !== undefined ? [{ document_date: { gte: r.from } }] : []),
  ...(r.to !== undefined ? [{ document_date: { lte: r.to } }] : []),
]
/** The same window over rows from before 1.2.0, whose day is that of `created_at`: as the instants those days span. */
const legacyBounds = (r: DateRange) => [
  ...(r.from !== undefined ? [{ created_at: { gte: documentDateToMs(parseDocumentDate(r.from)) } }] : []),
  ...(r.to !== undefined ? [{ created_at: { lt: documentDateToMs(parseDocumentDate(r.to)) + DAY_MS } }] : []),
]

const toPayment = (r: PaymentRow): PaymentFields => ({
  id: r.id, short_id: r.short_id, customer_id: r.customer_id, customer_name: orNull(r.customer_name),
  amount_cents: r.amount_cents, currency: r.currency, invoice_id: orNull(r.invoice_id),
  provider: r.provider, provider_ref: r.provider_ref, status: r.status,
  failure_reason: orNull(r.failure_reason), idempotency_key: r.idempotency_key,
  refunded_cents: r.refunded_cents ?? 0, refund_status: r.refund_status ?? 'none',
  document_date: documentDateOf(r), created_at: r.created_at,
})

const toRefund = (r: PaymentRefundRow): PaymentRefund => ({
  id: r.refund_id, amount_cents: r.amount_cents, status: r.status, document_date: r.document_date,
  reason: orNull(r.reason), created_at: r.created_at,
})

/** What the payment's refunds come to: only `succeeded` ones count. */
function refundTotals(amount_cents: number, refunds: Iterable<{ amount_cents: number; status: RefundStatus }>): { refunded_cents: number; refund_status: PaymentRefundStatus } {
  let refunded_cents = 0
  for (const r of refunds) if (r.status === 'succeeded') refunded_cents += r.amount_cents
  return { refunded_cents, refund_status: refunded_cents === 0 ? 'none' : refunded_cents >= amount_cents ? 'refunded' : 'partially_refunded' }
}

const PAYMENT_REFUND_STATUSES = ['none', 'partially_refunded', 'refunded'] as const

/** A refund the provider has settled one way or the other. A `pending` arriving after it is late news and changes nothing. */
const SETTLED: ReadonlySet<RefundStatus> = new Set(['succeeded', 'failed', 'canceled'])

/** Run a charge through a provider. Synchronous for the built-in providers:
 *  `manual` records money collected out-of-band; `mock` simulates a gateway.
 *  `simulateFailure` (a test hook) forces a decline. Real gateways plug in here. */
function runProvider(provider: Provider, shortId: string, simulateFailure: boolean): { status: PaymentStatus; provider_ref: string; failure_reason: string } {
  if (simulateFailure) return { status: 'failed', provider_ref: `${provider}:${shortId}`, failure_reason: 'card_declined' }
  return { status: 'succeeded', provider_ref: `${provider}:${shortId}`, failure_reason: '' }
}

export interface ChargeArgs {
  customer_id: string
  customer_name: string
  amount_cents: number
  currency: string
  invoice_id?: string
  provider: Provider
  idempotency_key: string
  /** The day the money was collected; absent is today in UTC, a future day is refused. */
  document_date?: string
  simulate_failure?: boolean
  /** Record-only outcome for an external provider (stripe). Bypasses runProvider. */
  status?: PaymentStatus
  provider_ref?: string
  failure_reason?: string
}

export interface RefundArgs {
  amount_cents: number
  currency: string
  status: RefundStatus
  /** The day of the refund. Absent: the day it already has, or today in UTC for a new one. */
  document_date?: string
  reason?: string
  /** Who made it. Absent: the day-one value of a known refund, else `default_provider`. */
  provider?: Provider
  /** What a new refund is recorded as made by when `provider` is absent: the route's choice; `payment` is the payment's own provider. */
  default_provider: Provider | 'payment'
}

/** A refund as the payment stream holds it: the last `PaymentRefundRecorded` for its id. */
interface RecordedRefund {
  amount_cents: number; currency: string; status: RefundStatus; document_date: string; reason: string; provider: Provider; created_at: number
}

export type Store = ReturnType<typeof createStore>

export function createStore(fb: FoldBase) {
  const scoped = (orgId: string) => {
    const t = fb.withTenant(orgId)
    return {
      q: t.withAuth({ uid: 'pay-service', role: 'admin' }),
      payments: t.catalog(PaymentEvents),
    }
  }

  /** Deterministic stream id from the idempotency key → idempotent charge. */
  function paymentStreamId(idempotency_key: string): string {
    return createHash('sha256').update(`payment:${idempotency_key}`).digest('hex')
  }
  async function getPaymentById(orgId: string, id: string): Promise<PaymentFields | null> {
    const { q } = scoped(orgId)
    const res = await q.query<PaymentRow>('payments', { where: { id: { eq: id } }, limit: 1 })
    return res.rows[0] ? toPayment(res.rows[0]) : null
  }
  async function paymentRowByRef(orgId: string, ref: string): Promise<PaymentRow | null> {
    const { q } = scoped(orgId)
    for (const field of ['id', 'short_id', 'idempotency_key'] as const) {
      const res = await q.query<PaymentRow>('payments', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }
  async function getPayment(orgId: string, ref: string): Promise<PaymentFields | null> {
    const r = await paymentRowByRef(orgId, ref); return r ? toPayment(r) : null
  }
  /** The first `count` rows of a query, in as many reads as the read model's page size asks. */
  async function take(orgId: string, and: unknown[], sort: string[], count: number): Promise<PaymentRow[]> {
    const { q } = scoped(orgId)
    const rows: PaymentRow[] = []
    while (rows.length < count) {
      const limit = Math.min(count - rows.length, 10_000)
      const res = await q.query<PaymentRow>('payments', { where: { and } as never, sort, limit, offset: rows.length })
      rows.push(...res.rows)
      if (res.rows.length < limit) break
    }
    return rows
  }

  /**
   * Newest first by (document_date, created_at, id). The read model cannot compare a day with an instant, so rows that
   * hold their day and rows from before 1.2.0 are asked for apart, each as many as the page can need, and put in one
   * order here. Among the older rows the day follows `created_at`, so that order is already theirs.
   */
  async function listPayments(orgId: string, opts: { status?: string; customer_id?: string; invoice_id?: string; refund_status?: string; limit?: number; offset?: number } & DateRange = {}): Promise<PaymentFields[]> {
    const range = checkRange(opts)
    const filters: unknown[] = []
    if (opts.status) filters.push({ status: { eq: opts.status } })
    if (opts.refund_status !== undefined) {
      if (!(PAYMENT_REFUND_STATUSES as readonly string[]).includes(opts.refund_status)) throw new StoreError(400, 'invalid_refund_status', `refund_status is one of ${PAYMENT_REFUND_STATUSES.join(', ')}`)
      // a payment no refund was ever recorded on holds NULL: it is `none`
      filters.push(opts.refund_status === 'none' ? { or: [{ refund_status: { eq: 'none' } }, { refund_status: { eq: null } }] } : { refund_status: { eq: opts.refund_status } })
    }
    if (opts.customer_id) filters.push({ customer_id: { eq: opts.customer_id } })
    if (opts.invoice_id) filters.push({ invoice_id: { eq: opts.invoice_id } })
    const offset = opts.offset ?? 0
    const need = offset + (opts.limit ?? 1000)
    const dated = await take(orgId, [...filters, { document_date: { ne: null } }, ...dayBounds(range)], ['-document_date', '-created_at', '-id'], need)
    const legacy = await take(orgId, [...filters, { document_date: { eq: null } }, ...legacyBounds(range)], ['-created_at', '-id'], need)
    return [...dated, ...legacy].map(toPayment).sort((a, b) => compareDocumentOrder(b, a)).slice(offset, need)
  }
  /** Idempotent charge. A repeated idempotency_key returns the existing payment. */
  async function charge(orgId: string, input: ChargeArgs, audit: Audit): Promise<PaymentFields> {
    if (!Number.isInteger(input.amount_cents) || input.amount_cents <= 0) throw new StoreError(400, 'bad_amount', 'amount_cents must be a positive integer')
    const id = paymentStreamId(input.idempotency_key)
    const existing = await getPaymentById(orgId, id)
    if (existing) return existing
    const document_date = resolveDocumentDate(input.document_date)
    const shortId = generateShortId()
    // External provider (e.g. stripe): the charge already happened off-band, so record
    // the supplied outcome as-is. Built-in providers "run" synchronously.
    const result = input.status
      ? { status: input.status, provider_ref: input.provider_ref ?? `${input.provider}:${shortId}`, failure_reason: input.failure_reason ?? '' }
      : runProvider(input.provider, shortId, input.simulate_failure ?? false)
    const { payments } = scoped(orgId)
    try {
      await payments.emit(id, 0, 'PaymentCharged', {
        customer_id: input.customer_id, customer_name: input.customer_name,
        amount_cents: input.amount_cents, currency: input.currency, invoice_id: input.invoice_id ?? '',
        provider: input.provider, provider_ref: result.provider_ref, status: result.status,
        failure_reason: result.failure_reason, idempotency_key: input.idempotency_key, short_id: shortId, document_date, at: Date.now(),
      }, audit)
    } catch (e) {
      // Concurrent charge with the same key → version-0 conflict → return the winner.
      if (!(e instanceof FoldBaseError && e.status === 409)) throw e
    }
    return (await getPaymentById(orgId, id))!
  }

  /**
   * Say which invoice a payment settles. The pay record is the one source of the link: it is written once, here.
   * The same invoice again changes nothing; a different one is `already_linked`. A payment charged with an
   * `invoice_id` is linked from the start.
   */
  async function linkInvoice(orgId: string, ref: string, invoice_id: string, audit: Audit): Promise<PaymentFields> {
    const { q, payments } = scoped(orgId)
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await paymentRowByRef(orgId, ref)
      if (!row) throw new StoreError(404, 'not_found', 'Payment not found')
      if (row.invoice_id) {
        if (row.invoice_id === invoice_id) return toPayment(row)
        throw new StoreError(409, 'already_linked', `Payment is already linked to invoice ${row.invoice_id}`)
      }
      const { version } = await q.streamVersion(row.id)
      try {
        await payments.emit(row.id, version, 'PaymentInvoiceLinked', { invoice_id, at: Date.now() }, audit)
      } catch (e) {
        if (e instanceof FoldBaseError && e.status === 409) continue // changed meanwhile: read it again and decide
        throw e
      }
      return (await getPaymentById(orgId, row.id))!
    }
    throw new StoreError(409, 'conflict', 'Payment changed concurrently — retry')
  }

  /** Deterministic key of a refund's row, from the provider's id: unique per org, whichever payment it is recorded on. */
  function refundKey(refund_id: string): string {
    return createHash('sha256').update(`refund:${refund_id}`).digest('hex')
  }

  /** The payment's refunds, oldest `document_date` first. */
  async function refundsOf(orgId: string, paymentId: string): Promise<PaymentRefund[]> {
    const { q } = scoped(orgId)
    const res = await q.query<PaymentRefundRow>('payment_refunds', { where: { payment_id: { eq: paymentId } }, sort: ['document_date', 'created_at', 'id'], limit: 10_000 })
    return res.rows.map(toRefund)
  }

  /** One payment with every refund recorded on it: what `GET /payments/:ref` answers. */
  async function getPaymentWithRefunds(orgId: string, ref: string): Promise<(PaymentFields & { refunds: PaymentRefund[] }) | null> {
    const payment = await getPayment(orgId, ref)
    return payment ? { ...payment, refunds: await refundsOf(orgId, payment.id) } : null
  }

  /**
   * Record a refund the provider made (1.3.0). An upsert keyed by the provider's `refund_id`, decided on the payment
   * stream itself: its refunds are folded from the stream's own events and the new one is appended at the version that
   * was read, so two writers never both count against the same total (the loser reads again and decides again).
   *
   * - the same refund again (nothing that would change) writes nothing;
   * - a `pending` arriving after the refund settled (`succeeded`, `failed`, `canceled`) is late news: nothing written;
   * - a changed status, amount, date, reason or provider is a new event on the same refund.
   *
   * Refused: 404 `not_found`; 409 `not_refundable` (the payment did not succeed); 409 `refund_on_other_payment` (that
   * refund id is recorded on another payment); 400 `bad_amount`, `currency_mismatch`, `date_before_payment` (and core's
   * date refusals); 409 `refund_exceeds_payment` (succeeded refunds would come to more than the payment).
   */
  async function recordRefund(orgId: string, ref: string, refund_id: string, input: RefundArgs, audit: Audit): Promise<{ refund: PaymentRefund; payment: PaymentFields & { refunds: PaymentRefund[] } }> {
    if (!Number.isInteger(input.amount_cents) || input.amount_cents <= 0) throw new StoreError(400, 'bad_amount', 'amount_cents must be a positive integer')
    const { q, payments } = scoped(orgId)
    const key = refundKey(refund_id)
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await paymentRowByRef(orgId, ref)
      if (!row) throw new StoreError(404, 'not_found', 'Payment not found')
      const payment = toPayment(row)
      if (payment.status !== 'succeeded') throw new StoreError(409, 'not_refundable', `Only a succeeded payment can be refunded; this one is ${payment.status}`)
      if (input.currency.toUpperCase() !== payment.currency.toUpperCase()) throw new StoreError(400, 'currency_mismatch', `The payment is in ${payment.currency}, the refund in ${input.currency}`)
      const elsewhere = await q.query<PaymentRefundRow>('payment_refunds', { where: { id: { eq: key } }, limit: 1 })
      if (elsewhere.rows[0] && elsewhere.rows[0].payment_id !== row.id) throw new StoreError(409, 'refund_on_other_payment', `Refund ${refund_id} is recorded on another payment`)

      // The refunds as the stream says, and the version they were read at.
      const events = await q.readStream(row.id, { limit: 10_000 })
      const version = events.reduce((v, e) => Math.max(v, e.version), 0)
      const recorded = new Map<string, RecordedRefund>()
      for (const e of events) {
        if (e.type !== 'PaymentRefundRecorded') continue
        const p = e.payload as unknown as RecordedRefund & { refund_id: string }
        recorded.set(p.refund_id, { amount_cents: p.amount_cents, currency: p.currency, status: p.status, document_date: p.document_date, reason: p.reason, provider: p.provider, created_at: p.created_at })
      }
      const before = recorded.get(refund_id)
      const answer = async () => {
        const full = (await getPaymentWithRefunds(orgId, row.id))!
        return { refund: full.refunds.find((r) => r.id === refund_id)!, payment: full }
      }
      // Late news: the refund is settled and this says it is still pending.
      if (before && SETTLED.has(before.status) && input.status === 'pending') return answer()

      const document_date = input.document_date !== undefined || !before ? resolveDocumentDate(input.document_date) : before.document_date
      if (compareDocumentDate(parseDocumentDate(document_date), parseDocumentDate(payment.document_date)) < 0) {
        throw new StoreError(400, 'date_before_payment', `A refund cannot be dated before its payment (${payment.document_date})`)
      }
      const next = {
        amount_cents: input.amount_cents, currency: payment.currency, status: input.status, document_date,
        reason: input.reason ?? before?.reason ?? '', provider: input.provider ?? before?.provider ?? (input.default_provider === 'payment' ? payment.provider : input.default_provider),
      }
      if (before && before.amount_cents === next.amount_cents && before.status === next.status && before.document_date === next.document_date &&
        before.reason === next.reason && before.provider === next.provider) return answer()

      const totals = refundTotals(payment.amount_cents, [...[...recorded.entries()].filter(([id]) => id !== refund_id).map(([, r]) => r), next])
      if (totals.refunded_cents > payment.amount_cents) {
        throw new StoreError(409, 'refund_exceeds_payment', `Succeeded refunds would come to ${totals.refunded_cents} of a payment of ${payment.amount_cents}`)
      }
      const at = Date.now()
      try {
        await payments.emit(row.id, version, 'PaymentRefundRecorded', {
          payment_id: row.id, refund_id, refund_key: key, ...next,
          created_at: before?.created_at ?? at, ...totals, at,
        }, audit)
      } catch (e) {
        if (e instanceof FoldBaseError && e.status === 409) continue // the payment changed meanwhile: read it again and decide
        throw e
      }
      return answer()
    }
    throw new StoreError(409, 'conflict', 'Payment changed concurrently — retry')
  }

  return { charge, listPayments, getPayment, getPaymentWithRefunds, linkInvoice, recordRefund }
}
