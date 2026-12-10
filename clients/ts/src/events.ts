import { z } from 'zod'
import { defineAggregate } from '@baseworks/foldbase'

/**
 * Event catalog for pay-service — the **payment collection** capability. A payment
 * is a charge against a provider (`manual` = recorded out-of-band; `mock` = a
 * simulated gateway for local/testing). Real gateways (Stripe, …) plug in as more
 * providers later. MONEY IS INTEGER CENTS. Tenant = org id.
 *
 * Ingest is **idempotent** (like usage metering, ADR-011): a charge's stream id is
 * derived from the caller's `idempotency_key`, so retrying a charge never
 * double-charges. A charge resolves synchronously to `succeeded | failed`.
 *
 * Payload fields are snake_case (0.3.0); events written before are camelCase
 * (`customerId`, `amountCents`, `shortId`, …) and stay so in the log: foldbase reads
 * a snake_case path from a camelCase payload when the snake_case key is absent, so
 * the projection folds both. A release that writes snake_case cannot be rolled back.
 */

export const Provider = z.enum(['manual', 'mock', 'stripe'])
export type Provider = z.infer<typeof Provider>

export const PaymentStatus = z.enum(['succeeded', 'failed'])
export type PaymentStatus = z.infer<typeof PaymentStatus>

/** A refund's state at the provider (1.3.0). Only `succeeded` refunds count towards `refunded_cents`. */
export const RefundStatus = z.enum(['succeeded', 'pending', 'failed', 'canceled'])
export type RefundStatus = z.infer<typeof RefundStatus>

/** What has been given back of a payment (1.3.0). The payment's own `status` stays `succeeded`. */
export const PaymentRefundStatus = z.enum(['none', 'partially_refunded', 'refunded'])
export type PaymentRefundStatus = z.infer<typeof PaymentRefundStatus>

export const PaymentEvents = defineAggregate('payment', {
  PaymentCharged: z.object({
    customer_id: z.string().min(1),      // customers-service ref (resolved)
    customer_name: z.string(),           // snapshot for display
    amount_cents: z.number().int(),
    currency: z.string().length(3),
    invoice_id: z.string(),              // optional invoice-service ref ('' = none)
    provider: Provider,
    provider_ref: z.string(),            // the provider's own id for this charge
    status: PaymentStatus,
    failure_reason: z.string(),          // '' unless status = failed
    idempotency_key: z.string().min(1),  // caller idempotency key (unique per org)
    short_id: z.string().min(1),
    // Added in 1.2.0 (workspace ADR 0010): the business day, `YYYY-MM-DD`. Events before have none: their day is that
    // of `at` in UTC, worked out when they are read, never written back.
    document_date: z.string().optional(),
    at: z.number().int(),
  }),
  // Added in 1.1.0: the payment is said to settle this invoice (once; the pay record is the one source of the link).
  PaymentInvoiceLinked: z.object({
    invoice_id: z.string().min(1),
    at: z.number().int(),
  }),
  // Added in 1.3.0: a refund made at the provider, recorded (created, or its status / amount / date changed). Written
  // with the payment stream's expected version, so the totals it carries are those of every refund before it plus this
  // one: the payment row takes them as they are. pay never moves money: this only says what the provider did.
  PaymentRefundRecorded: z.object({
    payment_id: z.string().min(1),       // the payment stream id (the refunds read model is keyed per refund)
    refund_id: z.string().min(1),        // the provider's id, e.g. `stripe:re_…`; unique per org
    refund_key: z.string().min(1),       // sha256(refund:<refund_id>): the refund's row in read_payment_refunds
    amount_cents: z.number().int(),
    currency: z.string().length(3),
    status: RefundStatus,
    document_date: z.string(),           // the day of the refund, `YYYY-MM-DD`; never before the payment's
    reason: z.string(),                  // '' = none
    provider: Provider,
    created_at: z.number().int(),        // when this refund was first recorded (audit; kept by every later change)
    refunded_cents: z.number().int(),    // the payment's sum of succeeded refunds, after this one
    refund_status: PaymentRefundStatus,  // the payment's refund state, after this one
    at: z.number().int(),
  }),
})

/**
 * The claim on a refund id (1.3.0): a stream of its own per refund id (`sha256(refund:<refund_id>)`), whose first event,
 * written at expected version 0, says which payment the refund belongs to. Only one writer wins it, so one refund id is
 * never recorded on two payments. Not folded into any read model.
 */
export const RefundIdEvents = defineAggregate('payment_refund_id', {
  RefundIdClaimed: z.object({
    refund_id: z.string().min(1),
    payment_id: z.string().min(1),
    at: z.number().int(),
  }),
})
