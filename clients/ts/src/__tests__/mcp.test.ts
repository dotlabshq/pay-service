/** The pay tools: names, access, permissions, inputs, what they call, what a model is told. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { composeTools, runStdio } from '@baseworks/mcp'
import { PayError } from '../client.js'
import { payTools } from '../mcp.js'

const calls: Array<[string, ...unknown[]]> = []
const fake = {
  listPage: async (o: unknown) => { calls.push(['listPage', o]); return { payments: [{ id: 'p1', amount_cents: 500 }], next_offset: null } },
  get: async (ref: string) => { calls.push(['get', ref]); if (ref === 'gone') throw new PayError(404, 'not_found', 'Payment not found'); return { id: 'p2', short_id: ref } },
  charge: async (a: unknown) => { calls.push(['charge', a]); return { id: 'p3', ...(a as object) } },
}

async function session(over: Partial<Parameters<typeof runStdio>[0]> = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await runStdio({ tools: composeTools(payTools()), token: 'x.y.z', transport: a, clients: () => ({ pay: fake }), ...over } as never)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  calls.length = 0
  return client
}
const out = (r: { content?: unknown }) => JSON.parse(((r.content as Array<{ text: string }>)[0]!).text)

describe('the tool set', () => {
  it('is <service>_<verb>, composes with itself once, and says read or write with the permission the service registered', () => {
    const tools = payTools()
    expect(tools.map((t) => [t.name, t.access, t.permission])).toEqual([
      ['pay_list', 'read', 'payment.read'], ['pay_get', 'read', 'payment.read'], ['pay_charge', 'write', 'payment.charge'],
    ])
    expect(composeTools(tools)).toHaveLength(3)
    expect(() => composeTools(tools, payTools())).toThrow(/duplicate/)
  })

  it('permission names are the ones pay-service registers', async () => {
    const { PAY_ACTIONS } = await import('../../../../src/lib/org.js')
    for (const t of payTools()) expect(Object.keys(PAY_ACTIONS)).toContain(t.permission)
  })

  it('descriptions are written for a model: units, idempotency, what is permanent', () => {
    const d = Object.fromEntries(payTools().map((t) => [t.name, t.description]))
    expect(d['pay_list']).toMatch(/integer cents/)
    expect(d['pay_get']).toMatch(/idempotency key/)
    expect(d['pay_charge']).toMatch(/WRITES/)
    expect(d['pay_charge']).toMatch(/permanent/)
    expect(d['pay_charge']).toMatch(/does not take money/)
    expect(d['pay_charge']).toMatch(/same key/)
    expect(d['pay_charge']).toMatch(/customer_not_found/)
    for (const t of payTools()) expect(t.description.length, t.name).toBeGreaterThan(120)
  })

  it('says which day to send, and what the default is for somebody in Türkiye', () => {
    const [list, , charge] = payTools()
    const field = (charge!.input.shape as Record<string, { description?: string }>)['document_date']!.description!
    for (const text of [charge!.description, field]) {
      expect(text).toMatch(/Send the day the user means/)
      expect(text).toMatch(/today in UTC, which is still yesterday in Türkiye between 00:00 and 03:00/)
    }
    expect(list!.description).toMatch(/`from` \/ `to`/)
    expect(Object.keys(list!.input.shape)).toEqual(expect.arrayContaining(['from', 'to']))
  })

  it('does not offer what only a service may say: the outcome fields and the failure hook', () => {
    const shape = JSON.stringify(Object.keys(payTools()[2]!.input.shape))
    expect(shape).not.toMatch(/status|provider_ref|failure_reason|simulate/)
  })

  it('shows refunds and offers no tool to record one (1.3.0)', () => {
    const [list, get] = payTools()
    expect(payTools().map((t) => t.name).filter((n) => /refund/.test(n))).toEqual([])
    expect(list!.description).toMatch(/refunded_cents/)
    expect(list!.description).toMatch(/still has status `succeeded`/)
    expect(get!.description).toMatch(/`refunds`/)
    expect(Object.keys(list!.input.shape)).toContain('refund_status')
  })
})

describe('through a real MCP client', () => {
  it('lists the three tools, with read-only hints and the required inputs', async () => {
    const t = (await (await session()).listTools()).tools
    expect(t.map((x) => x.name)).toEqual(['pay_list', 'pay_get', 'pay_charge'])
    expect(t.find((x) => x.name === 'pay_charge')!.annotations).toMatchObject({ readOnlyHint: false })
    expect(t.find((x) => x.name === 'pay_list')!.annotations).toMatchObject({ readOnlyHint: true })
    expect((t.find((x) => x.name === 'pay_charge')!.inputSchema as { required?: string[] }).required!.sort()).toEqual(['amount_cents', 'currency', 'customer_id', 'idempotency_key'])
  })

  it('list: filters pass through, and an empty call is the first page', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'pay_list', arguments: { status: 'failed', customer_id: 'c-1' } }))).toEqual({ payments: [{ id: 'p1', amount_cents: 500 }], next: null })
    expect(calls).toEqual([['listPage', { limit: 100, offset: 0, status: 'failed', customer_id: 'c-1' }]])
    calls.length = 0
    await c.callTool({ name: 'pay_list', arguments: {} })
    expect(calls).toEqual([['listPage', { limit: 100, offset: 0 }]])
    calls.length = 0
    await c.callTool({ name: 'pay_list', arguments: { refund_status: 'refunded' } })
    expect(calls).toEqual([['listPage', { limit: 100, offset: 0, refund_status: 'refunded' }]])
    expect(await refused(c, 'pay_list', { refund_status: 'all' })).toBeTruthy()
  })

  it('document dates: charge sends the day and refuses a future or impossible one; list passes the window on', async () => {
    const c = await session()
    const ok = { customer_id: 'c-1', amount_cents: 5, currency: 'EUR', idempotency_key: 'k', document_date: '2026-03-05' }
    await c.callTool({ name: 'pay_charge', arguments: ok })
    await c.callTool({ name: 'pay_list', arguments: { from: '2026-03-01', to: '2026-03-31' } })
    expect(calls).toEqual([['charge', ok], ['listPage', { limit: 100, offset: 0, from: '2026-03-01', to: '2026-03-31' }]])
    calls.length = 0
    for (const document_date of ['2999-01-01', '2026-02-30', '2026-03-05T10:00:00Z']) expect(await refused(c, 'pay_charge', { ...ok, document_date }), document_date).toBeTruthy()
    expect(await refused(c, 'pay_list', { from: 'yesterday' })).toBeTruthy()
    expect(calls).toEqual([])
  })

  it('get: by ref; a missing payment is an error the model can read', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'pay_get', arguments: { ref: 'py1' } }))).toEqual({ payment: { id: 'p2', short_id: 'py1' } })
    const r = await c.callTool({ name: 'pay_get', arguments: { ref: 'gone' } })
    expect((r as { isError?: boolean }).isError).toBe(true)
    expect(JSON.stringify(r.content)).toMatch(/not_found/)
  })

  it('charge: sends exactly what was given; refuses a zero or fractional amount, a short currency, an unknown provider; ignores what it does not offer', async () => {
    const c = await session()
    const ok = { customer_id: 'c-1', amount_cents: 5000, currency: 'EUR', idempotency_key: 'inv-7-1', invoice_id: 'inv-7', provider: 'mock' }
    expect(out(await c.callTool({ name: 'pay_charge', arguments: ok })).payment).toMatchObject(ok)
    expect(calls).toEqual([['charge', ok]])
    calls.length = 0
    for (const bad of [{ ...ok, amount_cents: 0 }, { ...ok, amount_cents: 1.5 }, { ...ok, currency: 'EU' }, { ...ok, provider: 'stripe' }, { ...ok, idempotency_key: '' }]) {
      const r = await c.callTool({ name: 'pay_charge', arguments: bad }).catch((e) => e)
      expect(r instanceof Error || (r as { isError?: boolean }).isError, JSON.stringify(bad)).toBeTruthy()
    }
    // fields only a service may set never reach the client
    await c.callTool({ name: 'pay_charge', arguments: { ...ok, status: 'succeeded', provider_ref: 'pi_1', simulate_failure: true } }).catch(() => undefined)
    for (const [, arg] of calls) expect(Object.keys(arg as object)).not.toEqual(expect.arrayContaining(['status']))
  })

  it('a token that may only read is not shown the write tool', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair()
    await runStdio({ tools: composeTools(payTools()), token: 'x.y.z', transport: a, clients: () => ({ pay: fake }), permissions: async () => ['payment.read'] } as never)
    const client = new Client({ name: 'c', version: '1' })
    await client.connect(b)
    const names = (await client.listTools()).tools.map((x) => x.name)
    expect(names).toContain('pay_list')
    expect(names).not.toContain('pay_charge')
  })
})

const refused = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args }).catch((e) => e)
  return r instanceof Error || !!(r as { isError?: boolean }).isError
}

describe.each([
  ['pay_list', 'listPage', 'payments', { status: 'failed' }],
] as const)('%s is paged (%s)', (tool, method, key, filters) => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: `r${i}` }))
  /** The service's paging over `rows`; the query is the last argument. */
  const paged = { ...fake, [method]: async (...args: unknown[]) => {
    const q = args[args.length - 1] as { limit: number; offset?: number }
    calls.push([method, q])
    const from = q.offset ?? 0
    return { [key]: rows.slice(from, from + q.limit), next_offset: from + q.limit < rows.length ? from + q.limit : null }
  } }
  const open = () => session({ clients: () => ({ pay: paged }) } as never)
  const sent = () => calls.map((x) => x[1] as { limit: number; offset?: number })

  it('asks for the first page of 100 by default', async () => {
    const c = await open()
    const page = out(await c.callTool({ name: tool, arguments: filters }))
    expect(page[key].map((r: { id: string }) => r.id)).toEqual(rows.map((r) => r.id))
    expect(page.next).toBeNull()
    expect(sent()).toHaveLength(1)
    expect(sent()[0]!.limit).toBe(100)
    expect(sent()[0]!.offset ?? 0).toBe(0)
  })
  it('walks to the end with `next` as the cursor', async () => {
    const c = await open()
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page: Record<string, unknown> = out(await c.callTool({ name: tool, arguments: { ...filters, limit: 3, ...(cursor ? { cursor } : {}) } }))
      seen.push(...(page[key] as Array<{ id: string }>).map((r) => r.id))
      cursor = page['next'] as string | null
    } while (cursor)
    expect(seen).toEqual(rows.map((r) => r.id))
    expect(sent().map((q) => q.offset ?? 0)).toEqual([0, 3, 6])
  })
  it('takes 500, refuses 501 and a cursor it did not give', async () => {
    const c = await open()
    await c.callTool({ name: tool, arguments: { ...filters, limit: 500 } })
    expect(sent()[0]!.limit).toBe(500)
    calls.length = 0
    expect(await refused(c, tool, { ...filters, limit: 501 })).toBeTruthy()
    expect(out(await c.callTool({ name: tool, arguments: { ...filters, cursor: '100' } }))).toMatchObject({ error: 'invalid_cursor', status: 400 })
    expect(calls).toEqual([])
  })
  it('says how to page', () => {
    const d = payTools().find((t) => t.name === tool)!.description
    for (const w of ['default 100', 'max 500', 'cursor: next']) expect(d, w).toContain(w)
  })
})
