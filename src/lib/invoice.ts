import { createInvoiceClient } from '@baseworks/invoice'
import type { PaymentInvoice } from '@baseworks/pay'

/**
 * Read the invoice a payment settles from invoice-service, with the request's own realm token (never the raw
 * Authorization header), through `@baseworks/invoice` (2.0: `display_number`, `document_date`). Only
 * `GET /invoices/:ref` is used; a field an older invoice-service does not answer (`source`, `external_refs` and
 * `payment_status` before 1.1.0, `display_number` and `document_date` before 2.0) is null.
 *
 * Reading is best effort: the payment is pay's own record, and an invoice that cannot be read (service down,
 * not configured, 4xx/5xx, the invoice gone, a slow answer) never takes the payment down with it.
 *
 *   INVOICE_SERVICE_URL   invoice-service's own address. Unset: every payment answers `invoice_unavailable`.
 */
export type InvoiceSummary = PaymentInvoice | { id: string }

export async function readInvoice(
  baseUrl: string | undefined, realmToken: string, orgId: string, id: string, fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ invoice: InvoiceSummary; unavailable: boolean }> {
  const unavailable = { invoice: { id }, unavailable: true }
  if (!baseUrl) return unavailable
  try {
    const client = createInvoiceClient({
      base_url: baseUrl, token: realmToken, org_id: orgId,
      fetch: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(4_000) }),
    })
    const inv = await client.get(encodeURIComponent(id))
    if (!inv || typeof inv !== 'object') return unavailable
    return {
      unavailable: false,
      invoice: {
        id: String(inv.id ?? id),
        number: typeof inv.number === 'number' && inv.number > 0 ? inv.number : null,
        display_number: inv.display_number ?? null,
        document_date: inv.document_date ?? null,
        source: inv.source ?? null,
        external_refs: inv.external_refs ?? null,
        total_cents: Number(inv.total_cents ?? 0),
        currency: String(inv.currency ?? ''),
        payment_status: inv.payment_status ?? null,
      },
    }
  } catch {
    return unavailable
  }
}
