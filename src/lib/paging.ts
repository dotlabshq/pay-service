/** `rows` were asked for with one more than `limit`: the extra one only says there is a next page. */
export function pageOf<T>(rows: T[], limit: number, offset: number): { rows: T[]; next_offset: number | null } {
  return { rows: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null }
}
