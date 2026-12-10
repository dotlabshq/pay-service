import { defineProjection, type PolicyDef } from '@baseworks/foldbase'
import { PaymentEvents } from './events.js'

/**
 * Read model registered on boot (idempotent). Projection names have NO `read_`
 * prefix (foldbase adds it → table `read_payments`). The row is keyed by the payment
 * stream id (= the idempotency hash), so a duplicate charge collapses to one row.
 * Tenant = org id.
 */
export const readPayments = defineProjection('payments', PaymentEvents, (on) => ({
  PaymentCharged: on.PaymentCharged.upsert((e) => ({
    customer_id: e.customer_id,
    customer_name: e.customer_name,
    amount_cents: e.amount_cents,
    currency: e.currency,
    invoice_id: e.invoice_id,
    provider: e.provider,
    provider_ref: e.provider_ref,
    status: e.status,
    failure_reason: e.failure_reason,
    idempotency_key: e.idempotency_key,
    short_id: e.short_id,
    // events before 1.2.0 have none: NULL, which the service reads as the day the payment was recorded
    document_date: e.document_date ?? null,
    created_at: e.at,
  })),
  // Only the link changes; every other column of the row stays.
  PaymentInvoiceLinked: on.PaymentInvoiceLinked.upsert((e) => ({
    invoice_id: e.invoice_id,
  })),
  // 1.3.0: the totals the event carries. Rows from before have NULL here, which the service reads as 0 and `none`.
  PaymentRefundRecorded: on.PaymentRefundRecorded.upsert((e) => ({
    refunded_cents: e.refunded_cents,
    refund_status: e.refund_status,
  })),
}))

/**
 * One row per refund (1.3.0), keyed by `refund_key` (a hash of the provider's refund id), so a refund recorded again or
 * changed lands on the same row. Table `read_payment_refunds`.
 */
export const readPaymentRefunds = defineProjection('payment_refunds', PaymentEvents, (on) => ({
  PaymentRefundRecorded: on.PaymentRefundRecorded.upsert((e) => ({
    payment_id: e.payment_id,
    refund_id: e.refund_id,
    amount_cents: e.amount_cents,
    currency: e.currency,
    status: e.status,
    document_date: e.document_date,
    reason: e.reason,
    provider: e.provider,
    created_at: e.created_at,
  }), { key: (e) => e.refund_key }),
}))

export const PROJECTIONS = [readPayments, readPaymentRefunds] as const

export const POLICIES: PolicyDef[] = [{ name: 'payments', role: 'admin' }, { name: 'payment_refunds', role: 'admin' }]
