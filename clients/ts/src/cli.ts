import { Command } from 'commander'
import { kv, table, summary, success, fatal, printOutput, outputOption } from '@baseworks/cli/display'
import type { ColDef } from '@baseworks/cli/display'
import type { ApiClient } from '@baseworks/cli/client'

/**
 * The `payments` command group for pay-service:
 *
 *   program.addCommand(buildPayCommand({ http, cliName: 'dtab' }))
 *   → dtab payments charge (--document-date) | ls (--from --to --refund-status) | get
 *
 * Refunds are shown, never recorded here: the provider's connector records them as a service.
 *
 * `http` carries the identity token and must send the active org (X-Org-Id).
 */
export interface PayCliDeps {
  http: ApiClient
  cliName?: string
}

const die = (e: unknown): never => fatal(e instanceof Error ? e.message : String(e))

function fmtMoney(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${currency}`
}
function toCents(amount: string, flag: string): number {
  const n = Number(amount)
  if (!Number.isFinite(n) || n < 0) fatal(`${flag} must be a non-negative number, got '${amount}'`)
  const cents = Math.round(n * 100)
  if (Math.abs(cents - n * 100) > 1e-6) fatal(`${flag} has sub-cent precision: '${amount}'`)
  return cents
}

type PayRow = {
  id: string; short_id: string; customer_name: string | null; customer_id: string
  amount_cents: number; currency: string; provider: string; status: string
  invoice_id: string | null; provider_ref: string; failure_reason: string | null; idempotency_key: string
  document_date: string
  refunded_cents?: number; refund_status?: string
  refunds?: Array<{ id: string; amount_cents: number; status: string; document_date: string; reason: string | null }>
}

export function buildPayCommand(deps: PayCliDeps): Command {
  const { http } = deps
  const cli = deps.cliName ?? 'cli'
  const list = async (opts: { output: string; status?: string; customer?: string; from?: string; to?: string; refundStatus?: string }) => {
    const q = new URLSearchParams()
    if (opts.status) q.set('status', opts.status)
    if (opts.refundStatus) q.set('refund_status', opts.refundStatus)
    if (opts.customer) q.set('customer', opts.customer)
    if (opts.from !== undefined) q.set('from', opts.from)
    if (opts.to !== undefined) q.set('to', opts.to)
    const qs = q.toString()
    const res = await http.get<{ payments: PayRow[] }>(`/payments${qs ? `?${qs}` : ''}`).catch(die)
    printOutput(res.payments, opts.output, (wide) => {
      table(res.payments, [
        { key: 'short_id', label: 'ID' },
        { key: 'document_date', label: 'DATE', fmt: (v) => (v as string) ?? '—' },
        { key: 'customer_name', label: 'CUSTOMER', fmt: (v, r) => (v as string) ?? (r as PayRow).customer_id },
        { key: 'amount_cents', label: 'AMOUNT', fmt: (v, r) => fmtMoney(v as number, (r as PayRow).currency) },
        { key: 'provider', label: 'PROVIDER' },
        { key: 'status', label: 'STATUS' },
        { key: 'refunded_cents', label: 'REFUNDED', fmt: (v, r) => (v ? fmtMoney(v as number, (r as PayRow).currency) : '—') },
        { key: 'refund_status', label: 'REFUND', wide: true, fmt: (v) => (v as string) ?? 'none' },
        { key: 'invoice_id', label: 'INVOICE', fmt: (v) => (v as string) ?? '—' },
        { key: 'id', label: 'FULL ID', wide: true },
      ] as ColDef<PayRow>[], { wide, emptyHint: `No payments yet.  Run: ${cli} payments charge --customer <ref> --amount 50.00 --key <id>` })
      summary(`${res.payments.length} payment${res.payments.length !== 1 ? 's' : ''}`)
    }, 'id')
  }

  // NB: the bare `payments` command only declares `--status` (not `--customer`) so
  // its option names don't collide with the `charge` subcommand's `--customer`
  // under positional-options parsing. Filter by customer via `payments ls --customer`.
  const cmd = new Command('payments').alias('pay').description('Payment collection — charge a customer against a provider')
    .option(...outputOption()).option('--status <status>', 'succeeded | failed')
    .action(list)
  cmd.addCommand(new Command('ls').option(...outputOption()).option('--status <status>').option('--customer <ref>')
    .option('--from <date>', 'Payment date on or after, YYYY-MM-DD').option('--to <date>', 'Payment date on or before, YYYY-MM-DD')
    .option('--refund-status <state>', 'none | partially_refunded | refunded').description('List payments')
    .action(function (this: Command) { const s = this.opts() as { output?: string; status?: string; customer?: string; from?: string; to?: string; refundStatus?: string }; const p = (this.parent?.opts() ?? {}) as { output?: string; status?: string; customer?: string }; return list({ output: s.output && s.output !== 'table' ? s.output : p.output ?? 'table', status: s.status ?? p.status, customer: s.customer ?? p.customer, from: s.from, to: s.to, refundStatus: s.refundStatus }) }))
  cmd.addCommand(new Command('charge').description('Charge a customer (idempotent by --key)')
    .requiredOption('--customer <ref>', 'Customer id / short_id / external_id')
    .requiredOption('--amount <amount>', 'Amount, e.g. 50.00')
    .requiredOption('--key <id>', 'Idempotency key — unique per org')
    .option('--currency <cur>', 'ISO-4217 currency', 'USD')
    .option('--provider <name>', 'manual | mock', 'manual')
    .option('--invoice <ref>', 'Invoice this payment settles')
    .option('--document-date <date>', 'Day the money was collected, YYYY-MM-DD (default today in UTC; not in the future)')
    .option('--fail', 'Simulate a provider decline (test)')
    .action(async (o: { customer: string; amount: string; key: string; currency: string; provider: string; invoice?: string; documentDate?: string; fail?: boolean }) => {
      const body = {
        customer_id: o.customer, amount_cents: toCents(o.amount, '--amount'), currency: o.currency,
        provider: o.provider, idempotency_key: o.key,
        ...(o.invoice ? { invoice_id: o.invoice } : {}),
        ...(o.documentDate !== undefined ? { document_date: o.documentDate } : {}),
        ...(o.fail ? { simulate_failure: true } : {}),
      }
      const res = await http.post<{ payment: PayRow }>('/payments', body).catch(die)
      const p = res.payment
      if (p.status === 'succeeded') success(`Charged ${fmtMoney(p.amount_cents, p.currency)} — ${p.status}`)
      else console.log(`  ✗ Payment ${p.status}: ${p.failure_reason ?? ''}`)
      kv([['id', p.short_id], ['date', p.document_date ?? '—'], ['status', p.status], ['provider', p.provider], ['amount', fmtMoney(p.amount_cents, p.currency)], ['provider_ref', p.provider_ref]])
    }))
  cmd.addCommand(new Command('get').argument('<ref>').description('Show a payment').option(...outputOption())
    .action(async (ref: string, o: { output: string }) => {
      const res = await http.get<{ payment: PayRow }>(`/payments/${ref}`).catch(die)
      const p = res.payment
      printOutput(p as unknown as Record<string, unknown>, o.output, () => {
        kv([
          ['id', p.short_id], ['date', p.document_date ?? '—'], ['customer', p.customer_name ?? p.customer_id], ['amount', fmtMoney(p.amount_cents, p.currency)],
          ['provider', p.provider], ['status', p.status],
          ['refunded', `${fmtMoney(p.refunded_cents ?? 0, p.currency)} (${p.refund_status ?? 'none'})`], ['invoice', p.invoice_id ?? '—'],
          ['provider_ref', p.provider_ref], ['key', p.idempotency_key], ['full_id', p.id],
        ])
        if (p.refunds?.length) {
          table(p.refunds, [
            { key: 'id', label: 'REFUND' },
            { key: 'document_date', label: 'DATE' },
            { key: 'amount_cents', label: 'AMOUNT', fmt: (v) => fmtMoney(v as number, p.currency) },
            { key: 'status', label: 'STATUS' },
            { key: 'reason', label: 'REASON', fmt: (v) => (v as string) ?? '—' },
          ] as ColDef<NonNullable<PayRow['refunds']>[number]>[], {})
        }
      }, 'id')
    }))
  return cmd
}
