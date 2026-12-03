/** An organization whose read model was made by 1.1.x: 1.2.0 adds the column at boot and reads the old rows. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { POLICIES, readPayments } from '@baseworks/pay/projections'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

let fb: TestFoldBase
beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })

describe('upgrading from 1.1.x', () => {
  it('rows written before keep reading, without a rebuild; new ones beside them', async () => {
    const orgId = newOrgId()
    const admin = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId })
    const raw = admin.withAuth({ uid: 'pay-service', role: 'admin' })
    const { document_date: _gone, ...set } = (readPayments.def.on['PaymentCharged'] as { set: Record<string, unknown> }).set
    const { document_date: _column, ...columns } = readPayments.def.columns
    await admin.putProjection({ ...readPayments.def, columns, on: { ...readPayments.def.on, PaymentCharged: { ...readPayments.def.on['PaymentCharged']!, set } } } as never)
    for (const policy of POLICIES) await admin.putPolicy(policy)
    const at = Date.parse('2026-03-02T10:00:00Z')
    await raw.append('o-1', 0, [{ type: 'PaymentCharged', streamId: 'o-1', actor: 'test', payload: { customer_id: 'cus-1', customer_name: 'Acme', amount_cents: 500, currency: 'EUR', invoice_id: '', provider: 'manual', provider_ref: 'manual:o', status: 'succeeded', failure_reason: '', idempotency_key: 'k-o', short_id: 's-o', at } }], { streamType: 'payment' })
    expect((await raw.query<Record<string, unknown>>('payments', {})).rows[0]).not.toHaveProperty('document_date')

    const app = await makeTestApp(fb, orgId) // boot of 1.2.0: registers the new definition
    const restore = fakeOrgService({ [orgId]: 'owner' }, { customers: { 'cus-1': { id: 'cus-1', name: 'Acme' } } })
    try {
      expect((await app.post('/api/payments', { customer_id: 'cus-1', amount_cents: 700, currency: 'EUR', idempotency_key: 'k-n', document_date: '2026-03-01' })).status).toBe(201)
      const res = (await (await app.get('/api/payments')).json()) as { payments: Array<Record<string, unknown>> }
      expect(res.payments.map((p) => [p['amount_cents'], p['document_date']])).toEqual([[500, '2026-03-02'], [700, '2026-03-01']])
    } finally { restore() }
  })
})
