/**
 * 1.3.0: a refund made at the provider is recorded on its payment. `PUT /payments/:ref/refunds/:refund_id` is an upsert
 * keyed by the provider's refund id: the same body writes nothing, a changed status or amount updates it, a late
 * `pending` after the refund settled changes nothing. The payment answers `refunded_cents` (succeeded refunds only) and
 * `refund_status`; its own `status` stays `succeeded`. pay moves no money: it writes down what the provider did.
 */
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { PAY_ACTIONS } from '../lib/org.js'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Ev = { type: string; actor?: string; version: number; payload: Record<string, any>; metadata?: { audit?: Record<string, unknown> } }
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
let n = 0

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const CUSTOMERS = { 'cus-1': { id: 'cus-1', name: 'Acme' } }
const as = (role = 'owner') => { restore?.(); restore = fakeOrgService({ [orgId]: role }, { customers: CUSTOMERS }) }
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'pay-service', role: 'admin' })
const refundEvents = async () => ((await raw().readAll({ limit: 10_000 })) as unknown as Ev[]).filter((e) => e.type === 'PaymentRefundRecorded')
const stripe = makeServiceToken('stripe')

async function charge(extra: Record<string, unknown> = {}, token?: string) {
  const res = await app.post('/api/payments', { customer_id: 'cus-1', amount_cents: 5000, currency: 'EUR', idempotency_key: `k-${++n}`, document_date: '2026-03-02', ...extra }, token ? { token } : {})
  expect(res.status).toBe(201)
  return (await json<{ payment: Record<string, any> }>(res)).payment
}
const refund = (ref: string, id: string, body: Record<string, unknown>, token: string = stripe) =>
  app.put(`/api/payments/${encodeURIComponent(ref)}/refunds/${encodeURIComponent(id)}`, { currency: 'EUR', status: 'succeeded', document_date: '2026-03-05', ...body }, { token })
const get = async (ref: string) => (await json<{ payment: Record<string, any> }>(await app.get(`/api/payments/${ref}`))).payment

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); as() })
afterEach(() => restore())

describe('a payment with no refund', () => {
  it('reads refunded_cents 0, refund_status none, and no refunds', async () => {
    const p = await charge()
    expect(p).toMatchObject({ status: 'succeeded', refunded_cents: 0, refund_status: 'none' })
    expect(await get(p['id'])).toMatchObject({ refunded_cents: 0, refund_status: 'none', refunds: [] })
  })
})

describe('PUT /payments/:ref/refunds/:refund_id', () => {
  it('records a refund; the same body again writes nothing and answers the same', async () => {
    const p = await charge()
    const first = await refund(p['id'], 'stripe:re_1', { amount_cents: 2000, reason: 'requested_by_customer' })
    expect(first.status).toBe(200)
    const body = await json(first)
    expect(body['refund']).toEqual({ id: 'stripe:re_1', amount_cents: 2000, status: 'succeeded', document_date: '2026-03-05', reason: 'requested_by_customer', created_at: expect.any(Number) })
    expect(body['payment']).toMatchObject({ id: p['id'], status: 'succeeded', refunded_cents: 2000, refund_status: 'partially_refunded' })
    expect(body['payment']['refunds']).toEqual([body['refund']])

    const again = await refund(p['short_id'], 'stripe:re_1', { amount_cents: 2000, reason: 'requested_by_customer' })
    expect(again.status).toBe(200)
    expect(await json(again)).toEqual(body)
    // with the date and reason left out, it is still the same refund: nothing written
    expect((await refund(p['idempotency_key'], 'stripe:re_1', { amount_cents: 2000, document_date: undefined })).status).toBe(200)
    expect(await refundEvents()).toHaveLength(1)
  })

  it('partial, then full: the payment is refunded and its own status stays succeeded', async () => {
    const p = await charge()
    await refund(p['id'], 'stripe:re_1', { amount_cents: 2000, document_date: '2026-03-04' })
    const full = await json(await refund(p['id'], 'stripe:re_2', { amount_cents: 3000, document_date: '2026-03-06' }))
    expect(full['payment']).toMatchObject({ status: 'succeeded', refunded_cents: 5000, refund_status: 'refunded' })
    const got = await get(p['id'])
    expect(got['status']).toBe('succeeded')
    expect(got['refunds'].map((r: Record<string, unknown>) => [r['id'], r['amount_cents'], r['document_date']])).toEqual([['stripe:re_1', 2000, '2026-03-04'], ['stripe:re_2', 3000, '2026-03-06']])
    // the list rows carry the totals, never the refunds
    const row = (await json<{ payments: Array<Record<string, unknown>> }>(await app.get('/api/payments'))).payments[0]!
    expect(row).toMatchObject({ refunded_cents: 5000, refund_status: 'refunded' })
    expect(row).not.toHaveProperty('refunds')
  })

  it('refuses refunds that would come to more than the payment, and writes nothing', async () => {
    const p = await charge()
    await refund(p['id'], 'stripe:re_1', { amount_cents: 4000 })
    const over = await refund(p['id'], 'stripe:re_2', { amount_cents: 1001 })
    expect(over.status).toBe(409)
    expect((await json(over))['error']).toBe('refund_exceeds_payment')
    expect(await refundEvents()).toHaveLength(1)
  })

  it('pending refunds count toward the cap, so an accepted pending refund can always succeed', async () => {
    const p = await charge()
    await refund(p['id'], 'stripe:re_1', { amount_cents: 3000, status: 'pending' })
    const over = await refund(p['id'], 'stripe:re_2', { amount_cents: 2001, status: 'succeeded' })
    expect(over.status).toBe(409)
    expect((await json(over))['error']).toBe('refund_exceeds_payment')
    expect((await json(await refund(p['id'], 'stripe:re_3', { amount_cents: 2001, status: 'pending' })))['error']).toBe('refund_exceeds_payment')
    // up to the remainder is fine, and then the pending one succeeds
    expect((await refund(p['id'], 'stripe:re_2', { amount_cents: 2000 })).status).toBe(200)
    expect((await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 3000 })))['payment']).toMatchObject({ refunded_cents: 5000, refund_status: 'refunded' })
    // failed and canceled ones hold nothing
    const q = await charge()
    await refund(q['id'], 'stripe:re_f', { amount_cents: 5000, status: 'failed' })
    expect((await refund(q['id'], 'stripe:re_g', { amount_cents: 5000, status: 'pending' })).status).toBe(200)
  })

  it('a failed or canceled refund is listed and not counted', async () => {
    const p = await charge()
    await refund(p['id'], 'stripe:re_1', { amount_cents: 5000, status: 'failed' })
    await refund(p['id'], 'stripe:re_2', { amount_cents: 5000, status: 'canceled' })
    const got = await get(p['id'])
    expect(got).toMatchObject({ refunded_cents: 0, refund_status: 'none' })
    expect(got['refunds'].map((r: Record<string, unknown>) => r['status'])).toEqual(['failed', 'canceled'])
  })

  it('a status changes: pending, then succeeded, counts; a late pending after that changes nothing', async () => {
    const p = await charge()
    const pending = await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 1500, status: 'pending' }))
    expect(pending['payment']).toMatchObject({ refunded_cents: 0, refund_status: 'none' })
    const done = await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 1500, status: 'succeeded' }))
    expect(done['payment']).toMatchObject({ refunded_cents: 1500, refund_status: 'partially_refunded' })
    expect(done['refund']['created_at']).toBe(pending['refund']['created_at']) // the same refund, first recorded then
    const late = await refund(p['id'], 'stripe:re_1', { amount_cents: 1500, status: 'pending' })
    expect(late.status).toBe(200)
    expect((await json(late))['refund']['status']).toBe('succeeded')
    // a succeeded refund that later fails at the provider stops counting
    expect((await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 1500, status: 'failed' })))['payment']).toMatchObject({ refunded_cents: 0, refund_status: 'none' })
    expect((await refundEvents()).map((e) => e.payload['status'])).toEqual(['pending', 'succeeded', 'failed'])
    expect((await get(p['id']))['refunds']).toHaveLength(1)
  })

  it('the amount never changes after the first write: refund_mismatch, whatever the status says', async () => {
    const p = await charge()
    await refund(p['id'], 'stripe:re_1', { amount_cents: 1000, status: 'pending' })
    for (const status of ['pending', 'succeeded', 'failed']) {
      const res = await refund(p['id'], 'stripe:re_1', { amount_cents: 900, status })
      expect(res.status, status).toBe(409)
      expect((await json(res))['error']).toBe('refund_mismatch')
    }
    expect(await refundEvents()).toHaveLength(1)
    expect((await get(p['id']))['refunds'][0]).toMatchObject({ amount_cents: 1000, status: 'pending' })
  })

  it('between final statuses the last write wins; pending never overwrites one', async () => {
    const p = await charge()
    const states: string[] = []
    for (const status of ['failed', 'pending', 'succeeded', 'pending', 'canceled', 'succeeded']) {
      states.push((await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 1000, status })))['refund']['status'])
    }
    expect(states).toEqual(['failed', 'failed', 'succeeded', 'succeeded', 'canceled', 'succeeded'])
    expect((await refundEvents()).map((e) => e.payload['status'])).toEqual(['failed', 'succeeded', 'canceled', 'succeeded'])
    expect(await get(p['id'])).toMatchObject({ refunded_cents: 1000 })
  })

  it('a refund id is at most 200 characters', async () => {
    const p = await charge()
    const long = await refund(p['id'], `stripe:${'x'.repeat(194)}`, { amount_cents: 100 })
    expect(long.status).toBe(400)
    expect((await json(long))['error']).toBe('invalid_refund_id')
    expect((await refund(p['id'], `stripe:${'x'.repeat(193)}`, { amount_cents: 100 })).status).toBe(200)
  })

  it('only a succeeded payment can be refunded', async () => {
    const failed = await charge({ simulate_failure: true })
    const res = await refund(failed['id'], 'stripe:re_1', { amount_cents: 100 })
    expect(res.status).toBe(409)
    expect((await json(res))['error']).toBe('not_refundable')
  })

  it('refuses another currency, a refund id recorded on another payment, an unknown payment and a bad amount', async () => {
    const p = await charge()
    expect(await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 100, currency: 'USD' }))).toMatchObject({ error: 'currency_mismatch' })
    expect((await refund(p['id'], 'stripe:re_1', { amount_cents: 100, currency: 'eur' })).status).toBe(200)
    const other = await charge()
    expect(await json(await refund(other['id'], 'stripe:re_1', { amount_cents: 100 }))).toMatchObject({ error: 'refund_on_other_payment' })
    expect((await refund('nope', 'stripe:re_9', { amount_cents: 100 })).status).toBe(404)
    for (const amount_cents of [0, -1, 1.5]) expect((await refund(p['id'], 'stripe:re_9', { amount_cents })).status).toBe(400)
    expect((await refund(p['id'], 'stripe:re_9', { amount_cents: 1, status: 'refunded' })).status).toBe(400)
    expect(await refundEvents()).toHaveLength(1)
  })
})

describe('the refund\'s document date (ADR 0010)', () => {
  it('absent is today in UTC; a future day and a day before the payment are refused', async () => {
    const today = todayUtc()
    const p = await charge({ document_date: addDays(today, -10) })
    const res = await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 100, document_date: undefined }))
    expect(res['refund']['document_date']).toBe(today)
    const future = await refund(p['id'], 'stripe:re_2', { amount_cents: 100, document_date: addDays(today, 1) })
    expect(future.status).toBe(400) // refused at the door, as a charge's future day is
    expect(JSON.stringify(await json(future))).toMatch(/not in the future/)
    const early = await refund(p['id'], 'stripe:re_2', { amount_cents: 100, document_date: addDays(today, -11) })
    expect(early.status).toBe(400)
    expect((await json(early))['error']).toBe('date_before_payment')
    expect((await refund(p['id'], 'stripe:re_2', { amount_cents: 100, document_date: '2026-02-30' })).status).toBe(400)
    // the same day as the payment is fine
    expect((await refund(p['id'], 'stripe:re_2', { amount_cents: 100, document_date: addDays(today, -10) })).status).toBe(200)
  })

  it('a known refund keeps its date when a later call leaves it out, and takes a new one when sent', async () => {
    const p = await charge()
    await refund(p['id'], 'stripe:re_1', { amount_cents: 100, status: 'pending', document_date: '2026-03-03' })
    const kept = await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 100, document_date: undefined }))
    expect(kept['refund']).toMatchObject({ status: 'succeeded', document_date: '2026-03-03' })
    const moved = await json(await refund(p['id'], 'stripe:re_1', { amount_cents: 100, document_date: '2026-03-04' }))
    expect(moved['refund']['document_date']).toBe('2026-03-04')
  })
})

describe('GET /payments?refund_status=', () => {
  it('filters by refund state, pages as before, and refuses an unknown state', async () => {
    const none = await charge()
    const partial = await charge()
    const full = await charge()
    await refund(partial['id'], 'stripe:re_p', { amount_cents: 100 })
    await refund(full['id'], 'stripe:re_f', { amount_cents: 5000 })
    const ids = async (q: string) => (await json<{ payments: Array<{ id: string }>; next_offset: number | null }>(await app.get(`/api/payments?${q}`)))
    expect((await ids('refund_status=none')).payments.map((p) => p.id)).toEqual([none['id']])
    expect((await ids('refund_status=partially_refunded')).payments.map((p) => p.id)).toEqual([partial['id']])
    expect((await ids('refund_status=refunded')).payments.map((p) => p.id)).toEqual([full['id']])
    expect((await ids('refund_status=refunded&status=succeeded&customer_id=cus-1')).payments).toHaveLength(1)
    const paged = await ids('limit=2')
    expect(paged.payments).toHaveLength(2)
    expect(paged.next_offset).toBe(2)
    const bad = await app.get('/api/payments?refund_status=all')
    expect(bad.status).toBe(400)
    expect((await json(bad))['error']).toBe('invalid_refund_status')
  })
})

describe('who may record a refund', () => {
  it('a viewer and a read-only token are refused, naming payment.refund_record; nothing is written', async () => {
    const p = await charge()
    as('viewer')
    const viewer = await refund(p['id'], 'r-1', { amount_cents: 100 }, makeToken('u-viewer'))
    expect(viewer.status).toBe(403)
    expect(await json(viewer)).toMatchObject({ error: 'forbidden', permission: 'payment.refund_record' })
    as('owner')
    const readOnly = signHs256Jwt({ sub: 'u-ro', type: 'human', access: ['read'] }, JWT_SECRET, 3600)
    expect(await json(await refund(p['id'], 'r-1', { amount_cents: 100 }, readOnly))).toMatchObject({ error: 'forbidden', permission: 'payment.refund_record' })
    expect(await refundEvents()).toEqual([])
  })

  it('payment.refund_record needs an admin: a member is refused', async () => {
    expect(PAY_ACTIONS['payment.refund_record']).toEqual({ min_role: 'admin', access: 'write' })
    const p = await charge()
    as('member')
    expect(await json(await refund(p['id'], 'manual:1', { amount_cents: 100 }, makeToken('u-member')))).toMatchObject({ error: 'forbidden', permission: 'payment.refund_record' })
    expect(await refundEvents()).toEqual([])
  })

  it('a person records only manual: refunds; a provider\'s refund is a service\'s to create or change (403 provider_refund)', async () => {
    const p = await charge()
    as('admin')
    const person = makeToken('u-admin')
    expect((await refund(p['id'], 'manual:1', { amount_cents: 100 }, person)).status).toBe(200)
    expect((await refund(p['id'], 'manual:2', { amount_cents: 100, provider: 'manual' }, person)).status).toBe(200)
    for (const [id, extra] of [['stripe:re_x', {}], ['stripe:re_x', { provider: 'manual' }], ['re_x', {}], ['manual:3', { provider: 'stripe' }]] as const) {
      const res = await refund(p['id'], id, { amount_cents: 100, ...extra }, person)
      expect(res.status, id).toBe(403)
      expect((await json(res))['error']).toBe('provider_refund')
    }
    // a provider's refund the service recorded: a person cannot change it, provider omitted or not
    await refund(p['id'], 'stripe:re_s', { amount_cents: 100, status: 'pending' })
    const change = await refund(p['id'], 'stripe:re_s', { amount_cents: 100, status: 'canceled' }, person)
    expect(change.status).toBe(403)
    expect((await json(change))['error']).toBe('provider_refund')
    expect((await refundEvents()).map((e) => [e.payload['refund_id'], e.payload['provider'], e.payload['status']])).toEqual([
      ['manual:1', 'manual', 'succeeded'], ['manual:2', 'manual', 'succeeded'], ['stripe:re_s', 'manual', 'pending'],
    ])
  })

  it('a person records nothing on a payment a provider collected (409 provider_managed); a service still can', async () => {
    const p = await charge({ provider: 'stripe', status: 'succeeded', provider_ref: 'pi_1' }, stripe)
    as('admin')
    const res = await refund(p['id'], 'manual:1', { amount_cents: 100 }, makeToken('u-admin'))
    expect(res.status).toBe(409)
    expect((await json(res))['error']).toBe('provider_managed')
    expect((await refund(p['id'], 'stripe:re_1', { amount_cents: 5000 })).status).toBe(200)
    expect(await get(p['id'])).toMatchObject({ refunded_cents: 5000, refund_status: 'refunded' })
  })

  it('a service is not asked about; its refund is its payment\'s provider\'s, and the event is snake_case with the audit envelope', async () => {
    const p = await charge({ provider: 'stripe', status: 'succeeded', provider_ref: 'pi_1' }, stripe)
    as('none')
    expect((await refund(p['id'], 'stripe:re_1', { amount_cents: 700 })).status).toBe(200)
    expect(restore.calls.permissions).toBe(0)
    const [e] = await refundEvents()
    expect(e!.actor).toBe('service:stripe')
    expect(e!.metadata!.audit).toMatchObject({ kind: 'service', actor: 'service:stripe', org_id: orgId })
    expect(e!.payload).toEqual({
      payment_id: p['id'], refund_id: 'stripe:re_1', refund_key: expect.stringMatching(/^[0-9a-f]{64}$/), amount_cents: 700, currency: 'EUR',
      status: 'succeeded', document_date: '2026-03-05', reason: '', provider: 'stripe', created_at: expect.any(Number),
      refunded_cents: 700, refund_status: 'partially_refunded', at: expect.any(Number),
    })
    expect(Object.keys(e!.payload).filter((k) => /[A-Z]/.test(k))).toEqual([])
  })
})

describe('order and concurrency', () => {
  it('two refunds raced against one payment never come to more than it: one wins, the other is refused', async () => {
    const p = await charge()
    const [a, b] = await Promise.all([refund(p['id'], 'stripe:re_a', { amount_cents: 3000 }), refund(p['id'], 'stripe:re_b', { amount_cents: 3000 })])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(await get(p['id'])).toMatchObject({ refunded_cents: 3000, refund_status: 'partially_refunded' })
  })

  it('a refund id is claimed through its own stream: two payments racing for one id, one wins, the other is refused', async () => {
    for (let i = 0; i < 8; i++) {
      const [a, b] = [await charge(), await charge()]
      const id = `stripe:re_race_${i}`
      const res = await Promise.all([refund(a['id'], id, { amount_cents: 5000 }), refund(b['id'], id, { amount_cents: 5000 })])
      expect(res.map((r) => r.status).sort()).toEqual([200, 409])
      const lost = res.find((r) => r.status === 409)!
      expect((await json(lost))['error']).toBe('refund_on_other_payment')
      // no payment reads refunded without the refund that makes it so
      for (const p of [await get(a['id']), await get(b['id'])]) expect(p['refunds'].length > 0).toBe(p['refund_status'] !== 'none')
      const claim = (await raw().readStream(createHash('sha256').update(`refund:${id}`).digest('hex'))) as unknown as Ev[]
      expect(claim.map((e) => e.type)).toEqual(['RefundIdClaimed'])
      expect([a['id'], b['id']]).toContain(claim[0]!.payload['payment_id'])
    }
  })

  it('refunds are ordered by (document_date, created_at, id)', async () => {
    const p = await charge()
    // two refunds on one day recorded in the same instant: the id decides (the row key, a hash, would not)
    const ids = ['stripe:re_m', 'stripe:re_n']
    const hash = (id: string) => createHash('sha256').update(`refund:${id}`).digest('hex')
    expect(hash(ids[0]!) > hash(ids[1]!)).toBe(true) // so sorting by the row key would put re_n first
    let version = 1
    for (const id of [...ids].reverse()) {
      await raw().append(p['id'], version++, [{ type: 'PaymentRefundRecorded', streamId: p['id'], actor: 'test', payload: {
        payment_id: p['id'], refund_id: id, refund_key: hash(id), amount_cents: 100, currency: 'EUR', status: 'succeeded', document_date: '2026-03-05',
        reason: '', provider: 'stripe', created_at: 1_000, refunded_cents: 100 * version, refund_status: 'partially_refunded', at: 1_000,
      } }], { streamType: 'payment' })
    }
    await refund(p['id'], 'stripe:re_a', { amount_cents: 100, document_date: '2026-03-06' })
    await refund(p['id'], 'stripe:re_z', { amount_cents: 100, document_date: '2026-03-04' })
    expect((await get(p['id']))['refunds'].map((r: { id: string }) => r.id)).toEqual(['stripe:re_z', 'stripe:re_m', 'stripe:re_n', 'stripe:re_a'])
  })

  it('every event lands at the next version of the payment stream', async () => {
    const p = await charge()
    await refund(p['id'], 'stripe:re_1', { amount_cents: 100, status: 'pending' })
    await refund(p['id'], 'stripe:re_1', { amount_cents: 100 })
    const stream = (await raw().readStream(p['id'])) as unknown as Ev[]
    expect(stream.map((e) => [e.type, e.version])).toEqual([['PaymentCharged', 1], ['PaymentRefundRecorded', 2], ['PaymentRefundRecorded', 3]])
  })
})
