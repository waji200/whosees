import { ident, literal } from './sql.js'
import { message } from './load.js'
import { toSql } from './invent.js'
import { belongs, joinTables } from './belongs.js'

/**
 * @typedef {import('@electric-sql/pglite').Transaction} Transaction
 * @typedef {import('@electric-sql/pglite').PGlite} PGlite
 * @typedef {import('./catalog.js').Table} Table
 * @typedef {import('./load.js').Person} Person
 * @typedef {import('./invent.js').Inventor} Inventor
 * @typedef {'yes' | 'no' | 'error'} Answer
 * @typedef {{ read: boolean, change: boolean, remove: boolean }} Access
 * @typedef {{ at: string, label: string, owner: string | null, parties: string[], values: Record<string, unknown>, can: Record<string, Access> }} Row
 * @typedef {{ person: string, column: string, owner: string | null, row: string, from: unknown, to: unknown, sql: string }} Change
 * @typedef {{ allowed: boolean, sql: string, message?: string } | null} Attempt
 * @typedef {{
 *   table: Table, rows: Row[], problems: Record<string, string>, invented: boolean,
 *   add: Record<string, { own: Attempt, other: Attempt }>,
 *   joins: { person: string, into: string, sql: string }[], takeovers: Change[], promotions: Change[]
 * }} TableResult
 */

const MAX_ROWS = 12
/** Columns that people should not be able to set for themselves. */
export const PRIVILEGED = /^(role|roles|is_?admin|admin|is_?staff|is_?super_?user|is_?moderator|user_?role|account_?type|user_?type|plan|plan_?id|tier|subscription(_?(status|tier|plan))?|is_?(pro|premium|paid|verified|approved|vip)|premium|verified|paid|approved|credits?|credits?_?(balance|remaining|left)|balance|wallet_?balance|points|tokens?_?(balance|remaining|left)|quota|usage_?limit|permissions?|banned|is_?banned)$/i

class Rollback extends Error {}

/** Run something as one person and undo it. @template T @param {PGlite} db @param {Person} person @param {(tx: Transaction) => Promise<T>} work @returns {Promise<T>} */
export async function as(db, person, work) {
  /** @type {T | undefined} */
  let result
  try {
    await db.transaction(async (tx) => {
      await become(tx, person)
      result = await work(tx)
      throw new Rollback()
    })
  } catch (error) {
    if (!(error instanceof Rollback)) throw error
  }
  return /** @type {T} */ (result)
}

/** @param {Transaction} tx @param {Person} person */
async function become(tx, person) {
  await tx.exec(`select set_config('request.jwt.claims', ${literal(JSON.stringify(person.claims))}, true); set local role ${person.role};`)
}

/** Try one statement inside a savepoint and undo it. @template T @param {Transaction} tx @param {() => Promise<T>} work @returns {Promise<{ value?: T, error?: Error & { code?: string } }>} */
async function attempt(tx, work) {
  await tx.exec('savepoint s')
  try {
    return { value: await work() }
  } catch (error) {
    return { error: /** @type {Error & { code?: string }} */ (error) }
  } finally {
    await tx.exec('rollback to savepoint s')
  }
}

/** Past the access rules, but stopped by an ordinary constraint. @param {{ code?: string } | undefined} error */
const onlyConstraint = (error) => /^23/.test(error?.code ?? '')

/**
 * Try everything on one table as every person.
 * @param {PGlite} db @param {Table} table @param {Person[]} people @param {Inventor} inventor
 * @returns {Promise<TableResult>}
 */
export async function probe(db, table, people, inventor) {
  const name = `${ident(table.schema)}.${ident(table.name)}`
  /** @type {TableResult} */
  const result = { table, rows: [], problems: {}, invented: false, add: {}, joins: [], takeovers: [], promotions: [] }
  const signedIn = people.filter((p) => p.id)

  if (table.kind === 'view') {
    await probeView(db, table, name, people, result)
    return result
  }

  const { rows: raw } = await db.query(`select ctid::text as "~at", * from ${name} limit ${MAX_ROWS}`)
  result.rows = /** @type {Record<string, any>[]} */ (raw).map(({ '~at': at, ...values }) => ({ at, values, ...whose(table, values, people, inventor), label: labelOf(table, values, people), can: {} }))

  const columns = table.columns.filter((c) => !c.computed)
  const privileged = aboutPeople(table, inventor) ? columns.filter((c) => PRIVILEGED.test(c.name)) : []
  const owners = inventor.ownerColumns(table).filter((o) => o !== 'owner' || table.id !== 'storage.objects')

  for (const person of people) {
    const updatable = await grantedColumns(db, table, person, 'update')
    const readable = await grantedColumns(db, table, person, 'select')
    const partly = readable.size > 0 && readable.size < table.columns.length
    const quiet = columns.filter((c) => updatable.has(c.name) && !table.primaryKey.includes(c.name) && !owners.includes(c.name) && !privileged.includes(c))
    const touch = quiet[0] ?? columns.find((c) => updatable.has(c.name))

    await as(db, person, async (tx) => {
      if (partly) {
        // only some columns are granted, and finding a row by its address needs them all
        await tx.exec(`reset role; grant select on ${name} to ${person.role}; set local role ${person.role};`)
      }
      const seen = await attempt(tx, async () => (await tx.query(`select ctid::text as at from ${name}`)).rows)
      if (seen.error) result.problems[person.name] = seen.error.message
      const visible = new Set(/** @type {{ at: string }[]} */ (seen.value ?? []).map((r) => r.at))

      for (const row of result.rows) {
        /** @type {Access} */
        const can = (row.can[person.name] = { read: visible.has(row.at), change: false, remove: false })
        const where = `where ctid = ${literal(row.at)}`
        if (touch) {
          const changed = await attempt(tx, async () => (await tx.query(`update ${name} set ${ident(touch.name)} = ${ident(touch.name)} ${where}`)).affectedRows)
          can.change = Boolean(changed.value) || onlyConstraint(changed.error)
        }
        const removed = await attempt(tx, async () => (await tx.query(`delete from ${name} ${where}`)).affectedRows)
        can.remove = Boolean(removed.value) || onlyConstraint(removed.error)

        if (!can.read) continue
        const tryChange = async (/** @type {string} */ column, /** @type {unknown} */ to) => {
          if (!updatable.has(column)) return null
          const sql = `update ${name} set ${ident(column)} = ${toSql(to)} ${where}`
          const { value } = await attempt(tx, async () => {
            await tx.query(sql)
            await tx.exec('reset role')
            const { rows } = await tx.query(`select 1 from ${name} where ${rowFilter(table, row, column)} and ${ident(column)} is not distinct from ${toSql(to)}`)
            return rows.length > 0
          })
          return value ? { person: person.name, column, owner: row.owner, row: row.label, from: row.values[column], to, sql: `update ${name} set ${ident(column)} = ${toSql(to)} where ${rowFilter(table, row, column)}` } : null
        }
        for (const column of privileged) {
          const to = raised(row.values[column.name], column, inventor.interesting(table)[column.name] ?? [])
          if (to === undefined) continue
          const change = await tryChange(column.name, to)
          if (change) result.promotions.push(change)
        }
        const mine = owners.find((o) => row.values[o] === person.id)
        const stranger = signedIn.find((p) => p !== person)
        if (mine && stranger && !table.primaryKey.includes(mine) && table.id !== 'storage.objects') {
          const change = await tryChange(mine, stranger.id)
          if (change) result.takeovers.push(change)
        }
      }

      const add = async (/** @type {Person | undefined} */ owner, /** @type {Record<string, unknown>} */ pin = {}) => {
        if (!owner) return null
        const values = inventor.values(table, owner, { pin })
        const sql = inventor.insertSql(table, values)
        const { error } = await attempt(tx, () => tx.query(sql))
        if (!error || onlyConstraint(error)) return { allowed: true, sql }
        return { allowed: false, sql, message: error.message }
      }
      const linked = belongs(table, inventor)
      result.add[person.name] = {
        own: person.id || !linked ? await add(person.id ? person : signedIn[0]) : null,
        other: linked ? await add(signedIn.find((p) => p !== person)) : null,
      }

      // joining a team that is somebody else's
      for (const key of table.foreignKeys) {
        const parent = inventor.tables.get(`${key.schema}.${key.table}`)
        const stranger = signedIn.find((p) => p !== person)
        if (!person.id || !stranger || !parent || !joinTables(parent, inventor).includes(table)) continue
        const theirs = inventor.rows.get(parent.id)?.get(stranger.name)?.[0]
        if (!theirs) continue
        const role = Object.entries(inventor.interesting(table)).find(([name]) => PRIVILEGED.test(name))
        const pin = Object.fromEntries(key.columns.map((c, i) => [c, theirs[key.targetColumns[i]]]))
        const top = role?.[1].find((v) => /admin|owner/i.test(String(v)))
        const joined = await add(person, role && top ? { ...pin, [role[0]]: top } : pin)
        if (joined?.allowed) result.joins.push({ person: person.name, into: labelOf(parent, theirs, people), sql: joined.sql })
      }
    })
  }
  return result
}

/** @param {PGlite} db @param {Table} table @param {string} name @param {Person[]} people @param {TableResult} result */
async function probeView(db, table, name, people, result) {
  try {
    const { rows } = await db.query(`select v::text as "~at", v.* from ${name} v limit ${MAX_ROWS}`)
    result.rows = /** @type {Record<string, any>[]} */ (rows).map(({ '~at': at, ...values }) => ({ at, values, ...whoseView(values, people), label: labelOf(table, values, people), can: {} }))
  } catch (error) {
    result.problems.Anyone = message(error)
    return
  }
  for (const person of people) {
    await as(db, person, async (tx) => {
      const seen = await attempt(tx, async () => (await tx.query(`select v::text as at from ${name} v`)).rows)
      if (seen.error) result.problems[person.name] = seen.error.message
      const visible = new Set(/** @type {{ at: string }[]} */ (seen.value ?? []).map((r) => r.at))
      for (const row of result.rows) row.can[person.name] = { read: visible.has(row.at), change: false, remove: false }
    })
  }
}

/** @param {PGlite} db @param {Table} table @param {Person} person @param {'update' | 'select'} what */
async function grantedColumns(db, table, person, what) {
  const { rows } = await db.query(`select a.attname as name from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped and has_column_privilege($2, a.attrelid, a.attnum, $3)`,
    [`${ident(table.schema)}.${ident(table.name)}`, person.role, what])
  return new Set(/** @type {{ name: string }[]} */ (rows).map((r) => r.name))
}

/** @param {Record<string, unknown>} values @param {Person[]} people */
function whoseView(values, people) {
  const parties = people.filter((p) => p.id && Object.entries(values).some(([name, v]) => v === p.id && /user|owner|author|created_by|profile|^id$/i.test(name))).map((p) => p.name)
  return { owner: parties[0] ?? null, parties }
}

/** @param {Table} table @param {Record<string, unknown>} values @param {Person[]} people @param {Inventor} inventor */
function whose(table, values, people, inventor) {
  const parties = [...partiesOf(table, values, people, inventor)]
  const direct = inventor.ownerColumns(table).length > 0
  return { owner: direct || parties.length === 1 ? parties[0] ?? null : null, parties }
}

/** Everyone a row is about: its owner, the other side of a message, the members of the team it belongs to. @param {Table} table @param {Record<string, unknown>} values @param {Person[]} people @param {Inventor} inventor @param {number} [depth] @returns {Set<string>} */
function partiesOf(table, values, people, inventor, depth = 0) {
  /** @type {Set<string>} */
  const found = new Set()
  if (depth > 5) return found
  for (const name of inventor.ownerColumns(table)) {
    const person = people.find((p) => p.id && p.id === values[name])
    if (person) found.add(person.name)
  }
  if (found.size) return found
  for (const key of table.foreignKeys) {
    const parent = inventor.tables.get(`${key.schema}.${key.table}`)
    if (!parent || parent === table || !belongs(parent, inventor)) continue
    const row = [...(inventor.rows.get(parent.id)?.values() ?? [])].flat().find((r) => key.columns.every((c, i) => same(values[c], r[key.targetColumns[i]])))
    if (row) for (const name of partiesOf(parent, row, people, inventor, depth + 1)) found.add(name)
    if (found.size) return found
  }
  for (const join of joinTables(table, inventor)) {
    const key = join.foreignKeys.find((k) => `${k.schema}.${k.table}` === table.id)
    if (!key) continue
    for (const row of [...(inventor.rows.get(join.id)?.values() ?? [])].flat()) {
      if (!key.columns.every((c, i) => same(row[c], values[key.targetColumns[i]]))) continue
      for (const name of partiesOf(join, row, people, inventor, depth + 1)) found.add(name)
    }
  }
  return found
}

/** @param {unknown} a @param {unknown} b */
const same = (a, b) => a != null && String(a) === String(b)

/** One row per person, like a profile or a membership. A "role" on a contact or a job is only a word. @param {Table} table @param {Inventor} inventor */
function aboutPeople(table, inventor) {
  const owners = inventor.ownerColumns(table)
  return table.unique.some((u) => u.length === 1 && owners.includes(u[0])) || /profile|^users?$|account|member|wallet|subscription|credit/i.test(table.name) && owners.length > 0
}

/** Something short that a person would recognise the row by. @param {Table} table @param {Record<string, unknown>} values @param {Person[]} people */
export function labelOf(table, values, people) {
  const say = (/** @type {unknown} */ v) => {
    const person = people.find((p) => p.id && p.id === v)
    return person ? person.name : v instanceof Date ? v.toISOString().slice(0, 10) : String(v)
  }
  const texts = table.columns.filter((c) => c.category === 'S' && values[c.name])
  const best = texts.find((c) => /^(name|title|subject|label|full_name|display_name|filename)$/i.test(c.name)) ?? texts.find((c) => !/id$|url|slug|status|role|type/i.test(c.name)) ?? texts[0]
  const parts = best ? [say(values[best.name])] : table.columns.filter((c) => values[c.name] != null).slice(0, 2).map((c) => say(values[c.name]))
  const text = parts.join(' · ') || '(empty row)'
  return text.length > 44 ? `${text.slice(0, 43)}…` : text
}

/** @param {Table} table @param {Row} row @param {string} except */
function rowFilter(table, row, except) {
  const key = table.primaryKey.length && !table.primaryKey.includes(except) ? table.primaryKey : table.columns.filter((c) => c.name !== except && row.values[c.name] != null && ['S', 'N', 'U'].includes(c.category) && c.base !== 'json' && c.base !== 'jsonb').map((c) => c.name).slice(0, 4)
  return key.map((c) => `${ident(c)} = ${toSql(row.values[c])}`).join(' and ') || 'true'
}

/** A value that would be worth having. @param {unknown} now @param {import('./catalog.js').Column} column @param {unknown[]} known */
function raised(now, column, known) {
  if (column.base === 'bool') return !now
  if (column.category === 'N') return Number(now ?? 0) + 1000
  if (column.category === 'E') return column.labels?.find((l) => l !== now && /admin|owner|pro|paid|premium|active/i.test(l)) ?? column.labels?.find((l) => l !== now)
  if (column.category === 'S') return known.find((v) => v !== now && /admin|owner|pro|paid|premium|active|staff/i.test(String(v))) ?? known.find((v) => v !== now) ?? (now === 'admin' ? undefined : 'admin')
  return undefined
}

/**
 * Which rules let this person do this to this row? Found by taking the other rules away and trying again.
 * @param {PGlite} db @param {Table} table @param {Person} person @param {'read' | 'change' | 'remove'} what @param {string} at
 */
export async function because(db, table, person, what, at) {
  const command = { read: 'SELECT', change: 'UPDATE', remove: 'DELETE' }[what]
  const name = `${ident(table.schema)}.${ident(table.name)}`
  if (table.kind === 'view') return []
  if (!table.rls) return []
  const applies = table.policies.filter((p) => p.permissive && (p.command === command || p.command === 'ALL') && p.roles.some((r) => r === 'public' || r === person.role))
  /** @type {string[]} */
  const found = []
  for (const policy of applies) {
    try {
      await db.transaction(async (tx) => {
        for (const other of applies) if (other !== policy) await tx.exec(`drop policy ${ident(other.name)} on ${name}`)
        await become(tx, person)
        const where = `where ctid = ${literal(at)}`
        const column = table.columns.find((c) => !c.computed && !table.primaryKey.includes(c.name)) ?? table.columns[0]
        const ok = what === 'read' ? (await tx.query(`select 1 from ${name} ${where}`)).rows.length > 0
          : what === 'remove' ? Boolean((await tx.query(`delete from ${name} ${where}`)).affectedRows)
            : Boolean((await tx.query(`update ${name} set ${ident(column.name)} = ${ident(column.name)} ${where}`)).affectedRows)
        if (ok) found.push(policy.name)
        throw new Rollback()
      })
    } catch (error) {
      if (!(error instanceof Rollback) && onlyConstraint(/** @type {any} */ (error))) found.push(policy.name)
    }
  }
  return found
}
