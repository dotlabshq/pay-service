/** `GET /payments` takes `limit` / `offset` and answers `next_offset`; by default it still answers up to 1000. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let restoreOrg: () => void
const json = async <T = any>(res: Response) => (await res.json()) as T

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  const orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, { customers: { cus_1: { id: 'cus_1', name: 'Acme GmbH' } } })
  for (let i = 0; i < 5; i++) {
    expect((await app.post('/payments', { customer_id: 'cus_1', amount_cents: 100 + i, currency: 'EUR', provider: 'manual', idempotency_key: `pg-${orgId}-${i}` })).status).toBeLessThan(300)
  }
})
afterEach(() => restoreOrg())

describe('GET /payments', () => {
  it('walks every payment by `next_offset`, which is null on the last page, an exactly full one too', async () => {
    const whole = await json(await app.get('/payments'))
    expect(whole.payments).toHaveLength(5)
    expect(whole.next_offset).toBeNull()
    for (const limit of [1, 2, 5]) {
      const seen: any[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const page: any = await json(await app.get(`/payments?limit=${limit}&offset=${offset}`))
        expect(page.payments.length).toBeLessThanOrEqual(limit)
        seen.push(...page.payments)
        offset = page.next_offset
      }
      expect(seen, String(limit)).toEqual(whole.payments)
    }
    expect((await json(await app.get('/payments?limit=5'))).next_offset).toBeNull()
  })
  it('keeps the filters while paging', async () => {
    const page = await json(await app.get('/payments?status=failed&limit=2'))
    expect(page).toMatchObject({ payments: [], next_offset: null })
  })
})
