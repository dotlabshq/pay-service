/**
 * pay-service 1.2.0 (workspace ADR 0010): every payment has one `document_date`, lists filter and order by it, and a
 * payment recorded before reads as the UTC day it was recorded on.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { assertDocumentDateContract, type ContractRecord } from '@baseworks/core/testing'
import { readPayments } from '@baseworks/pay/projections'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type J = Record<string, any>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
let n = 0

const json = async (res: Response) => (await res.json()) as J
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'pay-service', role: 'admin' })
const body = (extra: J = {}) => ({ customer_id: 'cus-1', amount_cents: 500, currency: 'EUR', idempotency_key: `dd-${++n}`, ...extra })
const charge = async (extra: J = {}) => {
  const res = await app.post('/api/payments', body(extra))
  const got = await json(res)
  if (res.status !== 201) throw Object.assign(new Error(JSON.stringify(got)), { status: res.status })
  return got['payment'] as J
}
const list = async (qs = '') => (await json(await app.get(`/api/payments${qs ? `?${qs}` : ''}`)))['payments'] as J[]
const get = async (ref: string) => (await json(await app.get(`/api/payments/${ref}`)))['payment'] as J
const at = (day: string, time = '12:00:00') => Date.parse(`${day}T${time}Z`)

/** A payment as written before 1.2.0: no `document_date`; camelCase as before 0.3.0, or snake_case. */
async function old(id: string, created_at: number, spelling: 'camel' | 'snake' = 'snake', extra: J = {}) {
  const payload = spelling === 'camel'
    ? { customerId: 'cus-1', customerName: 'Acme', amountCents: 500, currency: 'EUR', invoiceId: '', provider: 'manual', providerRef: `manual:${id}`, status: 'succeeded', failureReason: '', idempotencyKey: `k-${id}`, shortId: `s-${id}`, at: created_at }
    : { customer_id: 'cus-1', customer_name: 'Acme', amount_cents: 500, currency: 'EUR', invoice_id: '', provider: 'manual', provider_ref: `manual:${id}`, status: 'succeeded', failure_reason: '', idempotency_key: `k-${id}`, short_id: `s-${id}`, at: created_at }
  await raw().append(id, 0, [{ type: 'PaymentCharged', streamId: id, actor: 'test', payload: { ...payload, ...extra } }], { streamType: 'payment' })
}

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); restore = fakeOrgService({ [orgId]: 'owner' }, { customers: { 'cus-1': { id: 'cus-1', name: 'Acme' } } }) })
afterEach(() => { restore(); vi.useRealTimers() })

describe('the document date contract', () => {
  it('holds for payments', async () => {
    // The test's back door: no event of the service changes `created_at`, so the read model learns one more rule.
    await new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId })
      .putProjection({ ...readPayments.def, on: { ...readPayments.def.on, TestCreatedAtSet: { op: 'upsert', set: { created_at: '$.created_at' } } } })
    const window = async (w: { from?: string; to?: string }) => {
      const all: J[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const qs = new URLSearchParams({ ...(w.from ? { from: w.from } : {}), ...(w.to ? { to: w.to } : {}), limit: '2', offset: String(offset) })
        const page = await json(await app.get(`/api/payments?${qs}`))
        all.push(...(page['payments'] as J[]))
        offset = page['next_offset'] as number | null
      }
      return all as unknown as ContractRecord[]
    }
    await assertDocumentDateContract({
      create: async (input) => (await charge(input)) as unknown as ContractRecord,
      list: window,
      // pay has no report of its own: what was collected in a period is the sum of its payments
      read_period: async (p) => {
        const rows = (await window(p)) as unknown as J[]
        return { ids: rows.map((r) => r['id']).sort(), total_cents: rows.reduce((sum, r) => sum + (r['amount_cents'] as number), 0) }
      },
      set_created_at: async (id, created_at) => {
        const { version } = await raw().streamVersion(id)
        await raw().append(id, version, [{ type: 'TestCreatedAtSet', streamId: id, actor: 'test', payload: { created_at } }], { streamType: 'payment' })
      },
    }, { order: 'desc', is_refusal: (e) => (e as { status?: number }).status === 400 })
  }, 60_000)
})

describe('charging', () => {
  it('stores the day on the event and answers it next to created_at, everywhere the payment is answered', async () => {
    const p = await charge({ document_date: '2026-03-05', invoice_id: 'inv-1' })
    expect(p).toMatchObject({ document_date: '2026-03-05', created_at: expect.any(Number) })
    expect((await raw().readStream(p['id']) as unknown as J[])[0]!['payload']).toMatchObject({ document_date: '2026-03-05' })
    expect((await get(p['short_id']))['document_date']).toBe('2026-03-05')
    expect((await list())[0]!['document_date']).toBe('2026-03-05')
    const linked = await json(await app.patch(`/api/payments/${p['id']}/invoice`, { invoice_id: 'inv-1' }))
    expect(linked['payment']['document_date']).toBe('2026-03-05')
  })

  it('is today in UTC without one, up to the last second of the day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at('2027-02-01', '23:59:59'))
    expect((await charge())['document_date']).toBe('2027-02-01')
    // 01:00 in Türkiye on 3 February is still 2 February in UTC
    vi.setSystemTime(Date.parse('2027-02-03T01:00:00+03:00'))
    expect((await charge())['document_date']).toBe('2027-02-02')
  })

  it('refuses a future day, a day that does not exist, a time, null and an empty one, and records nothing', async () => {
    for (const document_date of [addDays(todayUtc(), 1), '2026-02-30', '2026-03-05T10:00:00Z', '05.03.2026', '', null, 20260305]) {
      expect((await app.post('/api/payments', body({ document_date }))).status, String(document_date)).toBe(400)
    }
    expect(await list()).toEqual([])
  })

  it('the same key again answers the first payment with its own day', async () => {
    const first = await charge({ idempotency_key: 'same', document_date: '2026-03-05' })
    expect(await charge({ idempotency_key: 'same', document_date: '2026-03-09' })).toEqual(first)
    expect(await charge({ idempotency_key: 'same' })).toEqual(first)
  })
})

describe('payments from before 1.2.0', () => {
  it('read as the UTC day of created_at, in either spelling, and nothing is written back', async () => {
    await old('o-camel', at('2026-03-02', '23:59:59'), 'camel')
    await old('o-snake', at('2026-03-03', '00:00:00'))
    expect((await get('o-camel'))['document_date']).toBe('2026-03-02')
    expect((await get('o-snake'))['document_date']).toBe('2026-03-03')
    expect((await raw().query<J>('payments', {})).rows.map((r) => r['document_date'])).toEqual([null, null])
    expect(await raw().readStream('o-camel')).toHaveLength(1)
    // an idempotent retry of an old charge answers the old payment, with its day
    expect((await json(await app.patch('/api/payments/o-camel/invoice', { invoice_id: 'inv-1' })))['payment']['document_date']).toBe('2026-03-02')
  })
})

describe('lists: from / to, newest first by (document_date, created_at, id)', () => {
  async function world() {
    // old rows, whose day is that of the instant they were recorded; two on one day, one id tie
    await old('o-a', at('2026-03-02', '08:00:00'), 'camel')
    await old('o-b', at('2026-03-02', '20:00:00'))
    await old('o-c1', at('2026-03-04', '00:00:00'))
    await old('o-c2', at('2026-03-04', '00:00:00'))
    // new rows, dated apart from when they were recorded
    await old('n-1', at('2026-06-01'), 'snake', { document_date: '2026-03-01' })
    await old('n-2', at('2026-03-02', '12:00:00'), 'snake', { document_date: '2026-03-02' })
    await old('n-3', at('2026-01-01'), 'snake', { document_date: '2026-03-04' })
    await old('n-4', at('2026-06-02'), 'snake', { document_date: '2026-03-05' })
    return ['n-4', 'o-c2', 'o-c1', 'n-3', 'o-b', 'n-2', 'o-a', 'n-1']
  }

  it('puts old and new rows in one order and pages through them', async () => {
    const want = await world()
    expect((await list()).map((p) => p['id'])).toEqual(want)
    for (const limit of [1, 2, 3, 8]) {
      const seen: string[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const page: J = await json(await app.get(`/api/payments?limit=${limit}&offset=${offset}`))
        expect((page['payments'] as J[]).length).toBeLessThanOrEqual(limit)
        seen.push(...(page['payments'] as J[]).map((p) => p['id']))
        offset = page['next_offset'] as number | null
      }
      expect(seen, `limit ${limit}`).toEqual(want)
    }
  })

  it('from / to are document dates, both included, over old and new rows, with the other filters and paging', async () => {
    await world()
    const ids = async (qs: string) => (await list(qs)).map((p) => p['id'])
    expect(await ids('from=2026-03-02&to=2026-03-02')).toEqual(['o-b', 'n-2', 'o-a'])
    expect(await ids('from=2026-03-04')).toEqual(['n-4', 'o-c2', 'o-c1', 'n-3'])
    expect(await ids('to=2026-03-01')).toEqual(['n-1'])
    expect(await ids('to=9999-12-31&from=0001-01-01')).toHaveLength(8)
    expect(await ids('from=2026-03-02&to=2026-03-04&status=succeeded&customer_id=cus-1&limit=2&offset=2')).toEqual(['n-3', 'o-b'])
    expect(await ids('from=2026-03-02&status=failed')).toEqual([])
  })

  it('refuses a window that is not one', async () => {
    for (const [qs, error] of [['from=2026-03-02&to=2026-03-01', 'invalid_date_range'], ['from=yesterday', 'invalid_document_date'], ['to=2026-02-30', 'invalid_document_date'], ['from=', 'invalid_document_date']] as const) {
      const res = await app.get(`/api/payments?${qs}`)
      expect(res.status, qs).toBe(400)
      expect((await json(res))['error'], qs).toBe(error)
    }
  })
})
