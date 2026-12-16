/**
 * What an alerts log line may say about a thrown error: a category and, where
 * the driver gives one, its code. **Never the error itself.**
 *
 * The reason is specific. Drizzle wraps a failed statement in an error whose
 * message is the statement *and its parameters* ("Failed query: insert into …
 * params: …"). In this module those parameters are an email's subject and
 * body, an alert's payload (amounts, product names) or a channel's ciphertext,
 * and the logger's redaction is keyed on field names and credential shapes; it
 * cannot know that the fortieth comma-separated value in a message is a
 * recipient. So the value never reaches the logger: a caller spreads
 * `alertErrorFields(err)` into its fields instead of passing `err`.
 *
 * A SQLSTATE (`23505`, `42P01`, `57014`) or a Node error code (`ECONNRESET`)
 * is a closed vocabulary and says what an operator needs: which store, and
 * what kind of failure.
 */

export type AlertErrorCategory = 'database' | 'clickhouse' | 'network' | 'internal'

export interface AlertErrorFields {
  readonly error_category: AlertErrorCategory
  readonly error_code?: string
}

const SQLSTATE = /^[0-9A-Z]{5}$/u
const NODE_CODE = /^[A-Z][A-Z0-9_]{2,39}$/u

export function alertErrorFields(err: unknown): AlertErrorFields {
  let category: AlertErrorCategory = 'internal'
  let code: string | undefined
  let current: unknown = err
  // A driver error usually sits one or two `cause`s down.
  for (let depth = 0; depth < 6 && typeof current === 'object' && current !== null; depth += 1) {
    const record = current as { name?: unknown; code?: unknown; cause?: unknown }
    const name = typeof record.name === 'string' ? record.name : ''
    const raw = typeof record.code === 'string' ? record.code : ''
    if (name === 'DrizzleQueryError' || name === 'DatabaseError') category = 'database'
    else if (name === 'ClickHouseError' && category === 'internal') category = 'clickhouse'
    if (code === undefined && raw !== '') {
      if (SQLSTATE.test(raw) && /\d/u.test(raw)) {
        category = 'database'
        code = raw
      } else if (NODE_CODE.test(raw)) {
        if (category === 'internal') category = 'network'
        code = raw
      }
    }
    current = record.cause
  }
  return code === undefined
    ? { error_category: category }
    : { error_category: category, error_code: code }
}
