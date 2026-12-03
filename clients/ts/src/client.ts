import { chargeBody, withAliases, type Payment, type PaymentFields, type ChargeInput } from './types.js'

export type {
  Payment, PaymentFields, PaymentAliases, PaymentInvoice, PaymentWithInvoice, Provider, PaymentStatus, PaymentRow, ChargeInput, ChargeFields, ChargeFieldsDeprecated, DocumentDate,
} from './types.js'

export interface PayClientOptions {
  /** Base URL of pay-service (e.g. PAY_SERVICE_URL). */
  base_url?: string
  /** Bearer token — the caller's identity JWT. */
  token?: string
  /** Active org id — sent as X-Org-Id (pay is org-scoped, tenant = org). */
  org_id?: string
  /** @deprecated Read `base_url`. Accepted until the last caller has moved. */
  baseUrl?: string
  /** @deprecated Read `org_id`. Accepted until the last caller has moved. */
  orgId?: string
  fetch?: typeof fetch
}

/** The list's filters. All combine with AND. */
export interface ListPaymentsOptions {
  status?: string
  invoice_id?: string
  customer_id?: string
  /** @deprecated Read `customer_id`. */
  customerId?: string
  /** Only payments dated this day or later (`document_date`, `YYYY-MM-DD`; 1.2.0). */
  from?: string
  /** Only payments dated this day or earlier (`document_date`, `YYYY-MM-DD`; 1.2.0). */
  to?: string
  limit?: number
  offset?: number
}

/** Thrown on any non-2xx response from pay-service. */
export class PayError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code)
    this.name = 'PayError'
  }
}

export interface HttpClient {
  api<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>
  get<T>(path: string, headers?: Record<string, string>): Promise<T>
  post<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  patch<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  del<T>(path: string, headers?: Record<string, string>): Promise<T>
}

/** Typed HTTP client for pay-service (payment collection). */
/**
 * Paths here are the service's own — `/payments`, not `/v1/payments`. A gateway
 * publishes the service at `/v1/<name>` and strips that prefix (ADR-042 §4), so
 * the client says what the service serves and `baseUrl` says where it is.
 */
export class PayClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  constructor(private readonly opts: PayClientOptions) {
    const base = opts.base_url ?? opts.baseUrl
    if (!base) throw new Error('PayClient needs base_url')
    this.baseUrl = base.replace(/\/$/, '')
    this.fetchImpl = opts.fetch ?? globalThis.fetch
  }

  withOrg(orgId: string): PayClient {
    return new PayClient({ ...this.opts, org_id: orgId, orgId })
  }

  private headers(json: boolean, extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {}
    if (json) h['Content-Type'] = 'application/json'
    if (this.opts.token) h['Authorization'] = `Bearer ${this.opts.token}`
    const org = this.opts.org_id ?? this.opts.orgId // deprecated spelling, read until the last caller has moved
    if (org) h['X-Org-Id'] = org
    return { ...h, ...extra }
  }

  async api<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(body !== undefined, extra),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    if (res.status === 204) return null as T
    const text = await res.text()
    const data = text ? (JSON.parse(text) as unknown) : undefined
    if (!res.ok) {
      const e = (data ?? {}) as { error?: string | { code?: string; message?: string }; message?: string }
      const code = typeof e.error === 'string' ? e.error : e.error?.code ?? 'error'
      const msg = typeof e.error === 'object' ? e.error?.message : e.message
      throw new PayError(res.status, code, msg)
    }
    return data as T
  }

  get http(): HttpClient {
    return {
      api: this.api.bind(this),
      get: <T>(p: string, h?: Record<string, string>) => this.api<T>('GET', p, undefined, h),
      post: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('POST', p, b, h),
      patch: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('PATCH', p, b, h),
      del: <T>(p: string, h?: Record<string, string>) => this.api<T>('DELETE', p, undefined, h),
    }
  }

  /**
   * Charge a customer against a provider. Idempotent by `idempotency_key`.
   * The camelCase spelling of the input is still accepted and is sent as snake_case.
   */
  async charge(input: ChargeInput): Promise<Payment> {
    return withAliases((await this.api<{ payment: PaymentFields }>('POST', '/payments', chargeBody(input))).payment)
  }
  async list(opts: ListPaymentsOptions = {}): Promise<Payment[]> {
    return (await this.listPage(opts)).payments
  }
  /** One page (default and at most 1000) and `next_offset` (null on the last page): pass it back as `offset`. */
  async listPage(opts: ListPaymentsOptions = {}): Promise<{ payments: Payment[]; next_offset?: number | null }> {
    const q = new URLSearchParams()
    if (opts.status) q.set('status', opts.status)
    if (opts.invoice_id) q.set('invoice_id', opts.invoice_id)
    const customer = opts.customer_id ?? opts.customerId // deprecated spelling
    if (customer) q.set('customer', customer)
    if (opts.from !== undefined) q.set('from', opts.from)
    if (opts.to !== undefined) q.set('to', opts.to)
    if (opts.limit !== undefined) q.set('limit', String(opts.limit))
    if (opts.offset !== undefined) q.set('offset', String(opts.offset))
    const qs = q.toString()
    const { payments, next_offset } = await this.api<{ payments: PaymentFields[]; next_offset?: number | null }>('GET', `/payments${qs ? `?${qs}` : ''}`)
    return { payments: payments.map(withAliases), next_offset }
  }
  async get(ref: string): Promise<Payment> {
    return withAliases((await this.api<{ payment: PaymentFields }>('GET', `/payments/${encodeURIComponent(ref)}`)).payment)
  }
  /**
   * Say which invoice a payment settles (1.1.0; permission `payment.link_invoice`). Once: the same invoice again
   * changes nothing, another one is refused with `409 already_linked`.
   */
  async linkInvoice(ref: string, invoice_id: string): Promise<Payment> {
    return withAliases((await this.api<{ payment: PaymentFields }>('PATCH', `/payments/${encodeURIComponent(ref)}/invoice`, { invoice_id })).payment)
  }
}

export function createPayClient(opts: PayClientOptions): PayClient {
  return new PayClient(opts)
}
