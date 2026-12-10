/**
 * Workspace ADR 0010 D6: business code decides a date or an order from `document_date`, never from `created_at` or the
 * clock. This scans the service's and the client's sources; every hit is on the allow-list with its reason. A rule that
 * matches nothing any more is an error too, so the list cannot go stale. The "today" default is core's
 * (`resolveDocumentDate`), so it does not appear here at all.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../..')
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === '__tests__' ? [] : files(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])

const WATCHED = /created_at|createdAt|Date\.now\(|new Date\(|Date\.parse\(|\.getTime\(|todayUtc\(/

/**
 * The one line that may read `recordedAt`, the clock instant of a refund event: as the audit fields `created_at` and `at`
 * of the event, and nowhere else. No date, total or order may come from it.
 */
const RECORDED_AT_EMIT = /^created_at: before\?\.created_at \?\? recordedAt, \.\.\.refundTotals\(payment\.amount_cents, all\), at: recordedAt,$/
const RECORDED_AT_DECL = /^const recordedAt = Date\.now\(\) \/\/ audit only/
const recordedAtUses = (source: string) => source.split('\n').map((l) => l.trim()).filter((l) => /\brecordedAt\b/.test(l) && !/^(\/\/|\*|\/\*)/.test(l))
const usesAreAudit = (lines: string[]) => lines.every((l) => RECORDED_AT_DECL.test(l) || RECORDED_AT_EMIT.test(l))

const ALLOWED: Array<{ file: string; line: RegExp; reason: string }> = [
  { file: 'src/store.ts', line: /\bat: Date\.now\(\)/, reason: 'audit: the `at` of an event (it folds into created_at)' },
  { file: 'src/store.ts', line: /^periodOf\(todayUtc\(\), r\)$/, reason: 'no date is decided: periodOf is only asked whether `from` is after `to`' },
  { file: 'src/store.ts', line: /^const documentDateOf = .*r\.document_date \|\| documentDateFromMs\(r\.created_at\)$/, reason: 'D1 default for rows before 1.2.0 only: the day they were recorded is the only date they have' },
  { file: 'src/store.ts', line: /\{ created_at: \{ (gte|lt): documentDateToMs\(/, reason: 'rows before 1.2.0 only: the list window, as the instants its days span' },
  { file: 'src/store.ts', line: /document_date: documentDateOf\(r\), created_at: r\.created_at,$/, reason: 'audit field, answered as it is' },
  { file: 'src/store.ts', line: /\['-document_date', '-created_at', '-id'\]/, reason: 'D3: the list order (document_date, created_at, id)' },
  { file: 'src/store.ts', line: /\['-created_at', '-id'\]/, reason: 'D3: rows before 1.2.0, whose day follows created_at' },
  { file: 'src/store.ts', line: /reason: orNull\(r\.reason\), created_at: r\.created_at,$/, reason: 'a refund\'s audit field, answered as it is' },
  { file: 'src/store.ts', line: /^amount_cents: number; .*created_at: number$/, reason: 'a refund\'s audit field, as a type' },
  { file: 'src/store.ts', line: /sort: \['document_date', 'created_at', 'refund_id'\]/, reason: 'D3: a payment\'s refunds, oldest (document_date, created_at, id) first' },
  { file: 'src/store.ts', line: /^recorded\.set\(.*created_at: p\.created_at \}\)$/, reason: 'a refund\'s audit field, carried from the event it was first recorded in' },
  { file: 'src/store.ts', line: /^const recordedAt = Date\.now\(\) \/\/ audit only: the event's `at`, and a new refund's `created_at`$/, reason: 'audit: the instant of a refund event; every use of it is pinned below (RECORDED_AT_USES)' },
  { file: 'src/store.ts', line: RECORDED_AT_EMIT, reason: 'audit: when a refund was first recorded (kept by every later change), and the event\'s `at`' },
  { file: 'clients/ts/src/events.ts', line: /^created_at: z\.number\(\)\.int\(\),/, reason: 'a refund\'s audit field, in its event' },
  { file: 'clients/ts/src/projections.ts', line: /^created_at: e\.created_at,$/, reason: 'a refund\'s audit field, in its row' },
  { file: 'clients/ts/src/types.ts', line: /^created_at: number$|\bcreatedAt\b|'created_at'/, reason: 'the audit field and its deprecated alias, as types' },
  { file: 'clients/ts/src/projections.ts', line: /^created_at: e\.at,$/, reason: 'audit: the row\'s creation instant' },
  { file: 'clients/ts/src/graphql.ts', line: /createdAt/, reason: 'the audit field, answered as it is' },
]

const hits = [join(root, 'src'), join(root, 'clients/ts/src')].flatMap(files).flatMap((f) =>
  readFileSync(f, 'utf8').split('\n').flatMap((raw, i) => {
    const text = raw.trim()
    if (/^(\/\/|\*|\/\*)/.test(text)) return [] // comments say things; code does them
    return WATCHED.test(text) ? [{ file: relative(root, f), n: i + 1, text }] : []
  }))
const allows = (h: { file: string; text: string }) => ALLOWED.some((a) => a.file === h.file && a.line.test(h.text))

describe('D6: no business rule reads created_at or the clock', () => {
  it('every use is on the allow-list, with a reason', () => {
    expect(hits.filter((h) => !allows(h)).map((h) => `${h.file}:${h.n}  ${h.text}`)).toEqual([])
  })
  it('the allow-list has no rule that matches nothing', () => {
    expect(ALLOWED.filter((a) => !hits.some((h) => h.file === a.file && a.line.test(h.text))).map((a) => a.reason)).toEqual([])
  })
  it('the clock instant of a refund event is used only as its audit fields', () => {
    const uses = recordedAtUses(readFileSync(join(root, 'src/store.ts'), 'utf8'))
    expect(uses).toHaveLength(2)
    expect(usesAreAudit(uses)).toBe(true)
    // what it would catch
    for (const bad of ['const day = documentDateFromMs(recordedAt)', 'document_date: documentDateFromMs(recordedAt),', 'if (recordedAt > cutoff) throw x']) {
      expect(usesAreAudit([...uses, bad]), bad).toBe(false)
    }
  })
  it('the scan would catch a date or an order chosen by them', () => {
    for (const text of ['const day = documentDateFromMs(row.created_at)', 'const day = new Date().toISOString().slice(0, 10)', 'const day = todayUtc()', 'rows.sort((a, b) => b.created_at - a.created_at)']) {
      expect(WATCHED.test(text) && !allows({ file: 'src/store.ts', text }), text).toBe(true)
    }
  })
})
