/**
 * Workspace ADR 0013 D6 (pay 1.4.0): a service calling as itself may do an
 * action only where `PAY_ACTIONS[action].services` names it, decided here from
 * the constant, with no question to org-service. 1.4.0 is stage 1: a call the
 * list does not name is allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { PAY_ACTIONS } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
let warn: MockInstance
const saved = { enforce: process.env['ENFORCE_SERVICE_ACTIONS'], callers: process.env['SERVICE_CALLERS'] }

const CUSTOMERS = { 'cus-1': { id: 'cus-1', name: 'Acme' } }
const charge = (key: string, extra: Record<string, unknown> = {}) => ({ customer_id: 'cus-1', amount_cents: 100, currency: 'USD', idempotency_key: key, ...extra })
const refund = { amount_cents: 10, currency: 'USD', status: 'succeeded' }
const as = (sub: string) => ({ token: makeServiceToken(sub) })
const notListed = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)
const stored = async () => ((await (await app.get('/api/payments')).json()) as { payments: unknown[] }).payments.length

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  delete process.env['ENFORCE_SERVICE_ACTIONS']; delete process.env['SERVICE_CALLERS']
  orgId = newOrgId(); app = await makeTestApp(fb, orgId)
  restore = fakeOrgService({ [orgId]: 'owner' }, { customers: CUSTOMERS })
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  restore(); warn.mockRestore()
  for (const [k, v] of [['ENFORCE_SERVICE_ACTIONS', saved.enforce], ['SERVICE_CALLERS', saved.callers]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

describe('the manifest names who may call each action as themselves', () => {
  it('stripe everything it does from its webhook; `product` (the realm\'s product backend, never a product\'s name) reads', () => {
    expect(Object.fromEntries(Object.entries(PAY_ACTIONS).map(([a, s]) => [a, s.services]))).toEqual({
      'payment.read': ['stripe', 'product'],
      'payment.charge': ['stripe'],
      'payment.link_invoice': ['stripe'],
      'payment.refund_record': ['stripe'],
    })
  })
})

describe('stage 1 (no ENFORCE_SERVICE_ACTIONS): allowed, and a call not listed is logged', () => {
  it('a listed caller is not logged; org-service is not asked about any service', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    expect((await app.post('/api/payments', charge('evt_1', { provider: 'stripe', status: 'succeeded', provider_ref: 'pi_1' }), as('stripe'))).status).toBe(201)
    expect((await app.get('/api/payments', as('driptab'))).status).toBe(200)
    expect(notListed()).toEqual([])
    expect(restore.calls.permissions).toBe(0)
  })

  it('a caller the manifest does not name is still allowed, with one structured line naming it', async () => {
    const res = await app.post('/api/payments', charge('k-billing'), as('billing'))
    expect(res.status).toBe(201)
    expect(notListed()).toEqual([{ level: 'warn', event: 'service_call_not_listed', service: 'pay', caller: 'billing', action: 'payment.charge', route: 'POST /api/payments', org_id: orgId, enforced: false }])
    // a product may read, not charge
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    expect((await app.post('/api/payments', charge('k-driptab'), as('driptab'))).status).toBe(201)
    expect(notListed()[1]).toMatchObject({ caller: 'driptab', action: 'payment.charge' })
    expect(restore.calls.permissions).toBe(0)
  })

  it('a product the realm has not mapped to `product` is logged even for a read (and still allowed)', async () => {
    expect((await app.get('/api/payments', as('driptab'))).status).toBe(200)
    expect(notListed()).toEqual([expect.objectContaining({ caller: 'driptab', action: 'payment.read', enforced: false })])
  })

  it('people are untouched: asked of org-service as before, never logged', async () => {
    expect((await app.get('/api/payments', { token: makeToken('u-1') })).status).toBe(200)
    expect(restore.calls.permissions).toBe(1)
    expect(notListed()).toEqual([])
  })
})

describe('ENFORCE_SERVICE_ACTIONS=1: a call not listed is 403 service_not_allowed, and nothing is written', () => {
  beforeEach(() => { process.env['ENFORCE_SERVICE_ACTIONS'] = '1' })

  it('a mapped product (driptab) reads, and is refused a charge, a link and a refund; billing is refused a read', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    expect((await app.get('/api/payments', as('driptab'))).status).toBe(200)
    const refused = await app.post('/api/payments', charge('k-driptab'), as('driptab'))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'forbidden', reason: 'service_not_allowed', permission: 'payment.charge', message: 'This service may not call payment.charge as itself' })
    expect(await stored()).toBe(0)
    expect((await app.get('/api/payments', as('billing'))).status).toBe(403)
    // stripe is listed for the rest: make a payment and see the others refused on it
    expect((await app.post('/api/payments', charge('evt_2', { provider: 'stripe', status: 'succeeded', provider_ref: 'pi_2' }), as('stripe'))).status).toBe(201)
    expect((await app.patch('/api/payments/evt_2/invoice', { invoice_id: 'inv-1' }, as('driptab'))).status).toBe(403)
    expect((await app.put('/api/payments/evt_2/refunds/stripe:re_1', refund, as('driptab'))).status).toBe(403)
    expect((await app.put('/api/payments/evt_2/refunds/stripe:re_1', refund, as('stripe'))).status).toBe(200)
    expect(notListed().map((l) => [l['caller'], l['action'], l['enforced']])).toEqual([
      ['driptab', 'payment.charge', true], ['billing', 'payment.read', true], ['driptab', 'payment.link_invoice', true], ['driptab', 'payment.refund_record', true],
    ])
    // the one question org-service got was the owner's read in stored(); never one about a service
    expect(restore.calls.permissions).toBe(1)
  })

  it('`product` matches only what the realm maps to it: not driptab unmapped, not a client called product or product-service', async () => {
    for (const sub of ['driptab', 'product', 'product-service']) expect((await app.get('/api/payments', as(sub))).status, sub).toBe(403)
    process.env['SERVICE_CALLERS'] = 'product:driptab,product:tallyroll-api'
    for (const sub of ['driptab', 'tallyroll-api']) expect((await app.get('/api/payments', as(sub))).status, sub).toBe(200)
    for (const sub of ['product', 'product-service', 'quillpath-api']) expect((await app.get('/api/payments', as(sub))).status, sub).toBe(403)
  })

  it('a realm whose stripe client has another id names it in SERVICE_CALLERS; `<name>-service` needs no entry', async () => {
    expect((await app.post('/api/payments', charge('evt_3', { provider: 'stripe', status: 'failed', provider_ref: 'pi_3' }), as('stripe-prod'))).status).toBe(403)
    process.env['SERVICE_CALLERS'] = 'stripe:stripe-prod'
    expect((await app.post('/api/payments', charge('evt_3', { provider: 'stripe', status: 'failed', provider_ref: 'pi_3' }), as('stripe-prod'))).status).toBe(201)
    expect((await app.get('/api/payments/evt_3', as('stripe-service'))).status).toBe(200)
    // the alias is for stripe's name only: it does not let stripe-prod act as driptab, nor anyone else in
    expect((await app.get('/api/payments', as('stripe-prod-service'))).status).toBe(403)
  })

  it('rules about data stay: a person may not assert a provider\'s outcome nor record a provider\'s refund', async () => {
    expect((await app.post('/api/payments', charge('k-manual'), { token: makeToken('u-1') })).status).toBe(201)
    // a person (owner) may not assert a provider's outcome, whatever the service list says
    expect((await app.post('/api/payments', charge('k-forged', { status: 'succeeded', provider_ref: 'pi_x' }), { token: makeToken('u-1') })).status).toBe(403)
    expect((await app.put('/api/payments/k-manual/refunds/stripe:re_x', refund, { token: makeToken('u-1') })).status).toBe(403)
  })
})
