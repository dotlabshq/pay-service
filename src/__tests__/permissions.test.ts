/**
 * Every route asks org-service for a permission, never a role; the service
 * registers its own actions; what is not answered is refused, not allowed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { realm, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type FakeOrgOptions, type TestFoldBase } from './setup.js'
import { PAY_ACTIONS, orgAccess, registerWithOrg } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService> | undefined

const json = async <T>(res: Response) => (await res.json()) as T
const CUSTOMERS = { 'cus-1': { id: 'cus-1', name: 'Acme' } }
const as = (role: string, o: FakeOrgOptions = {}) => { restore?.(); restore = fakeOrgService({ [orgId]: role }, { customers: CUSTOMERS, ...o }) }
const charge = (key: string) => ({ customer_id: 'cus-1', amount_cents: 100, currency: 'USD', idempotency_key: key })

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); as('owner') })
afterEach(() => { restore?.(); restore = undefined })

describe('a route asks for a permission', () => {
  it('a viewer reads and cannot charge', async () => {
    await app.post('/api/payments', charge('k-1'))
    as('viewer')
    expect((await app.get('/api/payments')).status).toBe(200)
    expect((await app.get('/api/payments/k-1')).status).toBe(200)
    const refused = await app.post('/api/payments', charge('k-2'))
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ error: 'forbidden', permission: 'payment.charge' })
  })

  it('a member charges', async () => {
    as('member')
    expect((await app.post('/api/payments', charge('k-1'))).status).toBe(201)
  })

  it('with no manifest registered, a member of the org is refused everything', async () => {
    as('owner', { registered: false })
    expect(await json(await app.get('/api/payments'))).toMatchObject({ error: 'forbidden', permission: 'payment.read' })
    expect((await app.post('/api/payments', charge('k-1'))).status).toBe(403)
  })

  it('when org-service cannot be asked, the answer is 502 and not yes', async () => {
    as('owner', { permissionsDown: true })
    const res = await app.get('/api/payments')
    expect(res.status).toBe(502)
    expect((await json<{ error: string }>(res)).error).toBe('authz_unavailable')
  })

  it('a service token the manifest names acts as itself: org-service is not asked, nothing is logged', async () => {
    as('none')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // `stripe` is listed for payment.read; its client may sign as `stripe-service`
      const res = await app.get('/api/payments', { token: makeServiceToken('stripe-service') })
      expect(res.status).toBe(200)
      expect(restore!.calls.permissions).toBe(0)
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('service_call_not_listed'))).toEqual([])
    } finally { warn.mockRestore() }
  })

  it('every route that exists is gated: an unlisted action is not invented', () => {
    expect(Object.keys(PAY_ACTIONS)).toEqual(['payment.read', 'payment.charge', 'payment.link_invoice', 'payment.refund_record'])
  })
})

describe('customers-service is asked with the realm token and the resolved org', () => {
  it('forwards the bearer this request ran on, for the org id and not the slug', async () => {
    as('owner', { aliases: { acme: orgId } })
    const token = makeToken('u-1')
    expect((await app.post('/api/payments', charge('k-1'), { token, org: 'acme' })).status).toBe(201)
    expect(restore!.customers).toEqual([{ url: 'http://customers.test/customers/cus-1', authorization: `Bearer ${token}`, org: orgId }])
  })
})

describe('the service registers its own actions', () => {
  type Seen = { url: string; auth: string; body: Record<string, any> }
  /** auth-service's `/service-token` (answering with a realm token for `pay`) and org-service's register route. */
  const authAndOrg = (seen: Seen[], registerStatus = 201) => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    seen.push({ url, auth: String(new Headers(init?.headers).get('authorization') ?? ''), body: JSON.parse(String(init?.body)) })
    const json = (b: unknown, status: number) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/service-token')) return json({ token: realm.sign({ sub: 'pay', type: 'service' }, 300), expires_in: 300 }, 200)
    return json(registerStatus === 201 ? { app: { name: 'pay' } } : { error: 'forbidden' }, registerStatus)
  }) as typeof fetch

  it('posts its manifest to /_/apps/register as the service pay, with a token auth issued for its client secret', async () => {
    const seen: Seen[] = []
    const access = orgAccess('http://org.test/api', { AUTH_URL: 'http://auth.test/api', PAY_SERVICE_CLIENT_SECRET: 'pay-secret' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('client_secret')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    expect(seen.map((s) => s.url)).toEqual(['http://auth.test/api/service-token', 'http://org.test/_/apps/register'])
    expect(seen[0]!.body).toEqual({ client_id: 'pay', client_secret: 'pay-secret', expires_in: 300 })
    expect(parseJwtPayload(seen[1]!.auth.replace(/^Bearer /, ''))).toMatchObject({ sub: 'pay', type: 'service' })
    expect(seen[1]!.body['name']).toBe('pay')
    expect(seen[1]!.body['actions']).toEqual(PAY_ACTIONS)
  })

  it('with SERVICE_PRIVATE_KEY it proves itself with a signed assertion and never sends the secret', async () => {
    const seen: Seen[] = []
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', AUTH_ISSUER: 'https://auth.test', SERVICE_PRIVATE_KEY: key, PAY_SERVICE_CLIENT_SECRET: 'pay-secret', PAY_SERVICE_CLIENT_ID: 'pay-prod' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('private_key_jwt')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    const asked = seen[0]!.body
    expect(asked['client_secret']).toBeUndefined()
    expect(JSON.stringify(seen)).not.toContain('pay-secret')
    expect(asked).toMatchObject({ client_id: 'pay-prod', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(parseJwtPayload(asked['client_assertion'])).toMatchObject({ iss: 'pay-prod', sub: 'pay-prod', aud: 'https://auth.test' })
  })

  it('without an identity (no credential, or no AUTH_URL) it does not register, and says so; JWT_SECRET is not read', async () => {
    const seen: Seen[] = []
    for (const env of [{ JWT_SECRET: 'test-secret-32-chars-long-enough!', AUTH_URL: 'http://auth.test/api' }, { PAY_SERVICE_CLIENT_SECRET: 's' }]) {
      const access = orgAccess('http://org.test', env, authAndOrg(seen))
      expect(access.tokens).toBeNull()
      expect(await access.ownToken()).toBeNull()
      const log = vi.fn()
      expect(await registerWithOrg(access, { attempts: 1, log })).toBe(false)
      expect(log.mock.calls[0]![0]).toMatch(/no service identity/)
    }
    expect(seen).toEqual([])
  })

  it('a refusal is reported, never thrown', async () => {
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', PAY_SERVICE_CLIENT_SECRET: 's' }, authAndOrg([], 403))
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(false)
  })
})
