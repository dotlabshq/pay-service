import { pageOf } from '../lib/paging.js'
import { Hono, type Context } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { requireOrg } from '@baseworks/org/hono'
import { createCustomersClient, CustomersError } from '@baseworks/customers'
import { documentDate, DocumentDateError } from '@baseworks/core/document-date'
import { auditOf, requireAuth } from '../lib/auth.js'
import { permit, type OrgAccess } from '../lib/org.js'
import { readInvoice } from '../lib/invoice.js'
import { alwaysReady, type Readiness } from '../lib/ready.js'
import type { PaymentFields } from '@baseworks/pay'
import { StoreError, type Store } from '../store.js'

const Charge = z.object({
  customer_id: z.string().min(1),
  amount_cents: z.number().int().positive(),
  currency: z.string().length(3),
  invoice_id: z.string().min(1).optional(),
  provider: z.enum(['manual', 'mock', 'stripe']).optional(),
  idempotency_key: z.string().min(1),
  document_date: documentDate(z),
  simulate_failure: z.boolean().optional(),
  status: z.enum(['succeeded', 'failed']).optional(),
  provider_ref: z.string().optional(),
  failure_reason: z.string().optional(),
})

/**
 * The wire is snake_case (ADR 0003). Until 0.3.0 this service spoke camelCase,
 * and callers that still do (an older @baseworks/pay, stripe-service on it) are
 * read the way they meant: the old names are renamed on the way in. Answers are
 * snake_case only. To be removed once no caller sends them.
 */
const LinkInvoice = z.object({ invoice_id: z.string().min(1) })

/** The longest refund id: a provider's prefix and its own id, with room to spare. */
const REFUND_ID_MAX = 200

/** A refund made at the provider (1.3.0). snake_case only: no caller ever spoke camelCase to this route. */
const Refund = z.object({
  amount_cents: z.number().int().positive(),
  currency: z.string().length(3),
  status: z.enum(['succeeded', 'pending', 'failed', 'canceled']),
  document_date: documentDate(z),
  reason: z.string().max(500).optional(),
  provider: z.enum(['manual', 'mock', 'stripe']).optional(),
})

const OLD_NAMES: Record<string, string> = {
  customerId: 'customer_id', amountCents: 'amount_cents', invoiceId: 'invoice_id', idempotencyKey: 'idempotency_key',
  simulateFailure: 'simulate_failure', providerRef: 'provider_ref', failureReason: 'failure_reason',
}
function renamed(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const key = OLD_NAMES[k] ?? k
    if (key in out && key !== k) continue // the new name wins when both are sent
    out[key] = v
  }
  return out
}
const snakeBody = <T extends z.ZodTypeAny>(schema: T) => zValidator('json', z.preprocess(renamed, schema) as unknown as T)

function fail(err: unknown): never {
  // a refusal (the store's, or core's about a date) keeps its status and code
  if (err instanceof StoreError || err instanceof DocumentDateError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

/**
 * Payment routes. They are the API: app.ts mounts them under `/api`, and a
 * gateway publishes that at `/v1/pay` by replacing the prefix (workspace ADR
 * 0003), so the service never encodes where it is published.
 *
 * Every request is:
 *   1. authenticated (`requireAuth`: a realm JWT, or an API token exchanged
 *      for one), then
 *   2. bound to an org via `X-Org-Id`, resolved and checked against
 *      org-service by `requireOrg`; the org id is the foldbase tenant. Then
 *   3. allowed or refused by permission: org-service says which of this
 *      service's actions the caller may do there, and the route names the one
 *      it needs. No role is named here.
 * Charges resolve and snapshot the customer against customers-service, with
 * the realm token this request ran on, never the raw Authorization header.
 */
export function payRouter(store: Store, orgBaseUrl: string, customersBaseUrl: string, org: OrgAccess, invoiceBaseUrl?: string, ready: Readiness = alwaysReady('pay-service')) {
  const app = new Hono()
  // Every route here reads or writes foldbase: until the projections are registered, 503 not_ready (never a 500).
  app.use('*', ready.gate())
  app.use('*', requireAuth)
  app.use('*', requireOrg({ base_url: orgBaseUrl }))

  const orgOf = (c: { get: (k: string) => unknown }) => c.get('org_id') as string

  async function resolveCustomer(orgId: string, realmToken: string, ref: string): Promise<{ id: string; name: string }> {
    const customers = createCustomersClient({ base_url: customersBaseUrl, token: realmToken, org_id: orgId })
    try {
      const cust = await customers.get(ref)
      return { id: cust.id, name: cust.name ?? '' }
    } catch (e) {
      if (e instanceof CustomersError && e.status === 404) throw new StoreError(404, 'customer_not_found', `Customer not found: ${ref}`)
      throw new StoreError(502, 'customers_unavailable', (e as Error).message)
    }
  }

  /** The payment with the invoice it settles, read from invoice-service with this request's realm token. */
  async function withInvoice(c: Context, payment: PaymentFields) {
    if (!payment.invoice_id) return { ...payment, invoice: null }
    const read = await readInvoice(invoiceBaseUrl, c.get('realm_token'), orgOf(c), payment.invoice_id)
    return { ...payment, invoice: read.invoice, ...(read.unavailable ? { invoice_unavailable: true } : {}) }
  }

  app.get('/payments', permit(org, 'payment.read'), async (c) => {
    const status = c.req.query('status'); const customer = c.req.query('customer_id') ?? c.req.query('customer')
    const invoice = c.req.query('invoice_id')
    const refundStatus = c.req.query('refund_status')
    const from = c.req.query('from'); const to = c.req.query('to') // days; the store refuses what is not a window
    const limit = Math.max(Math.min(parseInt(c.req.query('limit') ?? '1000', 10) || 1000, 1000), 1)
    const offset = Math.max(parseInt(c.req.query('offset') ?? '0', 10) || 0, 0)
    const page = pageOf(await store.listPayments(orgOf(c), { limit: limit + 1, offset, ...(status ? { status } : {}), ...(customer ? { customer_id: customer } : {}), ...(invoice ? { invoice_id: invoice } : {}), ...(refundStatus ? { refund_status: refundStatus } : {}), ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }), limit, offset)
    return c.json({ payments: page.rows, next_offset: page.next_offset })
  })
  app.get('/payments/:ref', permit(org, 'payment.read'), async (c) => {
    const payment = await store.getPaymentWithRefunds(orgOf(c), c.req.param('ref'))
    if (!payment) return c.json({ error: 'not_found', message: 'Payment not found' }, 404)
    return c.json({ payment: await withInvoice(c, payment) })
  })
  // Say which invoice a payment settles: once, idempotent for the same invoice, 409 `already_linked` for another.
  app.patch('/payments/:ref/invoice', permit(org, 'payment.link_invoice'), snakeBody(LinkInvoice), async (c) => {
    const payment = await store.linkInvoice(orgOf(c), c.req.param('ref'), c.req.valid('json').invoice_id, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ payment: await withInvoice(c, payment) })
  })
  /**
   * Record a refund made at the provider (1.3.0): an upsert keyed by the refund id, idempotent. This service moves no
   * money and calls no provider; it writes down what the provider says it did. In practice the provider's connector
   * (stripe-service, from `charge.refunded`) calls it as a service.
   *
   * A refund id with a provider prefix (`stripe:re_…`, anything that is not `manual:`) is a provider's refund: only a
   * service may create or change it (403 `provider_refund`), as only a service may assert a charge's outcome. A person
   * (an admin: `payment.refund_record`) records only `manual:` refunds, made some other way, and only on a payment no
   * provider collected (409 `provider_managed`), so a manual refund never blocks or rewrites a provider's.
   */
  app.put('/payments/:ref/refunds/:refund_id', permit(org, 'payment.refund_record'), zValidator('json', Refund), async (c) => {
    const body = c.req.valid('json')
    const refund_id = c.req.param('refund_id')
    if (refund_id.length > REFUND_ID_MAX) return c.json({ error: 'invalid_refund_id', message: `refund_id is at most ${REFUND_ID_MAX} characters` }, 400)
    const isManual = refund_id.startsWith('manual:')
    const isService = c.get('principal').kind === 'service'
    if (!isService && (!isManual || (body.provider !== undefined && body.provider !== 'manual'))) {
      return c.json({ error: 'provider_refund', message: 'Only a service may record a provider\'s refund; a person records `manual:` refunds' }, 403)
    }
    const result = await store.recordRefund(orgOf(c), c.req.param('ref'), refund_id, {
      amount_cents: body.amount_cents, currency: body.currency, status: body.status,
      ...(body.document_date !== undefined ? { document_date: body.document_date } : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      ...(body.provider !== undefined ? { provider: body.provider } : {}),
      // a manual refund is `manual`; a provider's refund is the payment's provider's, unless the service says otherwise
      default_provider: isManual ? 'manual' : 'payment',
      caller: isService ? 'service' : 'person',
    }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json(result)
  })
  app.post('/payments', permit(org, 'payment.charge'), snakeBody(Charge), async (c) => {
    const body = c.req.valid('json')
    // The record-only outcome fields (status, provider_ref, failure_reason) assert that
    // an EXTERNAL provider already collected money. Only a realm service (e.g.
    // stripe-service reconciling a webhook) may set them — otherwise a user, an
    // agent or a key could forge a `succeeded` payment in the ledger.
    const isService = c.get('principal').kind === 'service'
    if (!isService && (body.status !== undefined || body.provider_ref !== undefined || body.failure_reason !== undefined)) {
      return c.json({ error: 'forbidden', message: 'status/provider_ref/failure_reason are service-only' }, 403)
    }
    const customer = await resolveCustomer(orgOf(c), c.get('realm_token'), body.customer_id).catch(fail)
    const payment = await store.charge(orgOf(c), {
      customer_id: customer.id, customer_name: customer.name,
      amount_cents: body.amount_cents, currency: body.currency,
      ...(body.invoice_id ? { invoice_id: body.invoice_id } : {}),
      provider: body.provider ?? 'manual', idempotency_key: body.idempotency_key,
      ...(body.document_date !== undefined ? { document_date: body.document_date } : {}),
      ...(body.simulate_failure ? { simulate_failure: true } : {}),
      ...(isService && body.status ? { status: body.status } : {}),
      ...(isService && body.provider_ref ? { provider_ref: body.provider_ref } : {}),
      ...(isService && body.failure_reason ? { failure_reason: body.failure_reason } : {}),
    }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ payment }, 201)
  })

  return app
}
