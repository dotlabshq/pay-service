/// <reference types="vitest/globals" />
import { beforeAll, afterEach, afterAll, describe, it, expect } from 'vitest'
import { Command } from 'commander'
import { http, HttpResponse } from 'msw'
import { buildPayCommand } from '../cli.js'
import { createApiClient } from '@baseworks/cli/client'
import { runCommand, createMocks, server } from '@baseworks/cli/testing'

const TEST_BASE = 'http://pay.test'
const mocks = createMocks(TEST_BASE)
function run(args: string[]) {
  const http = createApiClient(() => 'tok', () => TEST_BASE)
  const program = new Command('dtab').exitOverride().enablePositionalOptions()
  program.addCommand(buildPayCommand({ http, cliName: 'dtab' }))
  return runCommand(program, args)
}

beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const PAID = { id: 'pay-1', short_id: 'py1', customer_name: 'Acme', customer_id: 'c-1', amount_cents: 5000, currency: 'USD', provider: 'manual', provider_ref: 'manual:py1', status: 'succeeded', invoice_id: null, failure_reason: null, idempotency_key: 'k-1', document_date: '2026-03-05' }

describe('dtab payments', () => {
  it('lists with amount + status', async () => {
    mocks.mockGet('/payments', { payments: [PAID] })
    const r = await run(['payments'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('py1'); expect(r.stdout).toContain('50.00 USD'); expect(r.stdout).toContain('succeeded')
  })
  it('charge parses --amount → cents and sends the idempotency key', async () => {
    const cap = mocks.mockPostCapture('/payments', { payment: PAID })
    const r = await run(['payments', 'charge', '--customer', 'c-1', '--amount', '50.00', '--key', 'k-1'])
    expect(r.exitCode).toBe(0)
    const b = cap.body as Record<string, unknown>
    expect(b.amount_cents).toBe(5000); expect(b.idempotency_key).toBe('k-1'); expect(b.provider).toBe('manual')
    expect(r.stdout).toContain('succeeded')
  })
  it('charge --fail sends simulate_failure and shows the decline', async () => {
    const cap = mocks.mockPostCapture('/payments', { payment: { ...PAID, status: 'failed', failure_reason: 'card_declined' } })
    const r = await run(['payments', 'charge', '--customer', 'c-1', '--amount', '50.00', '--key', 'k-2', '--fail'])
    expect(r.exitCode).toBe(0)
    expect((cap.body as Record<string, unknown>).simulate_failure).toBe(true)
    expect(r.stdout).toContain('failed'); expect(r.stdout).toContain('card_declined')
  })
  it('charge --document-date sends the day; without it none is sent', async () => {
    const cap = mocks.mockPostCapture('/payments', { payment: PAID })
    const r = await run(['payments', 'charge', '--customer', 'c-1', '--amount', '5', '--key', 'k-4', '--document-date', '2026-03-05'])
    expect(r.exitCode).toBe(0)
    expect((cap.body as Record<string, unknown>).document_date).toBe('2026-03-05')
    expect(r.stdout).toContain('2026-03-05')
    await run(['payments', 'charge', '--customer', 'c-1', '--amount', '5', '--key', 'k-5'])
    expect(cap.body).not.toHaveProperty('document_date')
  })
  it('ls --from / --to ask for a window of payment dates and show each date', async () => {
    let asked = ''
    server.use(http.get(`${TEST_BASE}/payments`, ({ request }) => { asked = new URL(request.url).search; return HttpResponse.json({ payments: [PAID] }) }))
    const r = await run(['payments', 'ls', '--from', '2026-03-01', '--to', '2026-03-31'])
    expect(r.exitCode).toBe(0)
    expect(asked).toBe('?from=2026-03-01&to=2026-03-31')
    expect(r.stdout).toContain('2026-03-05')
  })
  it('rejects a sub-cent --amount', async () => {
    const r = await run(['payments', 'charge', '--customer', 'c-1', '--amount', '1.999', '--key', 'k-3'])
    expect(r.exitCode).not.toBe(0); expect(r.stderr).toContain('sub-cent')
  })
  it('ls --refund-status asks for it and shows what was refunded; get lists the refunds (1.3.0)', async () => {
    let asked = ''
    const REFUNDED = { ...PAID, refunded_cents: 2000, refund_status: 'partially_refunded' }
    server.use(http.get(`${TEST_BASE}/payments`, ({ request }) => { asked = new URL(request.url).search; return HttpResponse.json({ payments: [REFUNDED] }) }))
    const r = await run(['payments', 'ls', '--refund-status', 'partially_refunded'])
    expect(r.exitCode).toBe(0)
    expect(asked).toBe('?refund_status=partially_refunded')
    expect(r.stdout).toContain('REFUNDED'); expect(r.stdout).toContain('20.00 USD')
    mocks.mockGet('/payments/py1', { payment: { ...REFUNDED, refunds: [{ id: 'stripe:re_1', amount_cents: 2000, status: 'succeeded', document_date: '2026-03-06', reason: 'duplicate', created_at: 1 }] } })
    const g = await run(['payments', 'get', 'py1'])
    expect(g.exitCode).toBe(0)
    expect(g.stdout).toContain('partially_refunded'); expect(g.stdout).toContain('stripe:re_1'); expect(g.stdout).toContain('duplicate')
  })
  it('has no command to record a refund: that is the provider connector\'s, as a service', () => {
    const cmd = buildPayCommand({ http: createApiClient(() => 'tok', () => TEST_BASE) })
    expect(cmd.commands.map((c) => c.name()).sort()).toEqual(['charge', 'get', 'ls'])
  })
})
