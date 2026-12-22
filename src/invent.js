import { ident, literal } from './sql.js'
import { message } from './load.js'
import { belongs } from './belongs.js'

/**
 * @typedef {import('@electric-sql/pglite').PGlite} PGlite
 * @typedef {import('./catalog.js').Table} Table
 * @typedef {import('./catalog.js').Column} Column
 * @typedef {import('./load.js').Person} Person
 * @typedef {Record<string, unknown>} Values
 */

export const OWNER = /^(user|owner|author|creator|created_by|createdby|profile|account_owner|uploaded_by|posted_by|sender|member|customer|seller|buyer|student|teacher|host|guest|client|freelancer)(_?(user)?_?id)?$|^userid$|_user_id$/i

/** Invents believable rows so that access rules have something to act on. */
export class Inventor {
  /** @type {Map<string, Map<string, Values[]>>} table id → person name → rows */
  rows = new Map()
  /** @type {Map<string, Record<string, unknown[]>>} */
  #interesting = new Map()
  #n = 0

  /**
   * @param {PGlite} db @param {Table[]} tables @param {Person[]} people @param {string[]} expressions policies and function bodies
   */
  constructor(db, tables, people, expressions) {
    this.db = db
    this.tables = new Map(tables.map((t) => [t.id, t]))
    /** Carol and everyone after her own nothing, so that there is always a stranger to try. */
    this.people = people.filter((p) => p.id).slice(0, 2)
    this.everyone = people.filter((p) => p.id)
    for (const table of tables) this.#interesting.set(table.id, interestingValues(table, expressions))
  }

  /** @param {Table} table @returns {Record<string, unknown[]>} */
  interesting(table) {
    return this.#interesting.get(table.id) ?? {}
  }

  /** Columns that say which person a row belongs to. @param {Table} table */
  ownerColumns(table) {
    const linked = table.foreignKeys.filter((k) => k.schema === 'auth' && k.table === 'users').map((k) => k.columns[0])
    const other = new Set(table.foreignKeys.filter((k) => k.schema !== 'auth').flatMap((k) => k.columns))
    if (table.id === 'storage.objects') return ['owner_id', 'owner']
    if (linked.length) return linked
    return table.columns.filter((c) => OWNER.test(c.name) && !other.has(c.name) && (c.base === 'uuid' || c.category === 'S')).map((c) => c.name)
  }

  /**
   * One set of values for a new row that belongs to `person`.
   * @param {Table} table @param {Person} person @param {{ attempt?: number, pin?: Values }} [options]
   */
  values(table, person, { attempt = 0, pin = {} } = {}) {
    const other = this.people.find((p) => p !== person) ?? person
    const owners = this.ownerColumns(table)
    const n = ++this.#n
    /** @type {Values} */
    const values = {}
    if (table.id === 'storage.objects') {
      return { bucket_id: this.buckets[0] ?? 'files', name: `${person.id}/photo-${n}.png`, owner: person.id, owner_id: person.id, ...pin }
    }
    owners.forEach((name, i) => { values[name] = i === 0 ? person.id : other.id })
    // created_by next to user_id is usually the same person
    for (const name of owners.slice(1)) if (/^(created|updated|uploaded)_?by/.test(name)) values[name] = person.id

    for (const key of table.foreignKeys) {
      if (key.schema === 'auth') continue
      const target = `${key.schema}.${key.table}`
      const optional = key.columns.every((c) => !table.columns.find((x) => x.name === c)?.notNull)
      const parent = target === table.id || (attempt > 1 && optional) ? null : this.rows.get(target)?.get(person.name)?.[0] ?? null
      key.columns.forEach((name, i) => {
        if (values[name] === undefined) values[name] = parent ? parent[key.targetColumns[i]] : null
      })
    }

    const interesting = this.interesting(table)
    const noun = this.#noun(table, person)
    for (const column of table.columns) {
      if (column.computed || column.hasDefault || values[column.name] !== undefined) continue
      if (attempt && !column.notNull) continue // a check said no, so keep to what is required
      const value = interesting[column.name]?.[0] ?? sample(column, table, person, n, attempt, noun)
      if (value !== undefined) values[column.name] = value
    }
    return { ...values, ...pin }
  }

  /** @type {Map<string, number>} */
  #counts = new Map()

  /** "Alice's note 2", or "Plan 2" for things that belong to nobody. @param {Table} table @param {Person} person */
  #noun(table, person) {
    const thing = singular(table.name).replaceAll('_', ' ')
    const mine = belongs(table, this)
    const key = `${table.id} ${mine ? person.name : ''}`
    const n = (this.#counts.get(key) ?? 0) + 1
    this.#counts.set(key, n)
    return mine ? `${person.name}'s ${thing} ${n}` : `${thing[0].toUpperCase()}${thing.slice(1)} ${n}`
  }

  /** @param {Table} table @param {Values} values */
  insertSql(table, values) {
    const names = Object.keys(values)
    if (!names.length) return `insert into ${ident(table.schema)}.${ident(table.name)} default values`
    return `insert into ${ident(table.schema)}.${ident(table.name)} (${names.map(ident).join(', ')}) values (${names.map((n) => toSql(values[n])).join(', ')})`
  }

  /** Fill every empty table. @returns {Promise<{ table: string, message: string }[]>} the ones that could not be filled */
  async fill() {
    /** @type {{ table: string, message: string }[]} */
    const failed = []
    for (const table of inOrder([...this.tables.values()].filter((t) => t.kind === 'table'))) {
      /** @type {Map<string, Values[]>} */
      const byPerson = new Map()
      this.rows.set(table.id, byPerson)
      const name = `${ident(table.schema)}.${ident(table.name)}`
      const existing = /** @type {Values[]} */ ((await this.db.query(`select * from ${name} limit 200`)).rows)
      const owners = this.ownerColumns(table)
      for (const [i, person] of this.everyone.entries()) {
        const mine = existing.filter((row) => owners.some((o) => row[o] === person.id) || table.foreignKeys.some((k) => {
          const parents = this.rows.get(`${k.schema}.${k.table}`)?.get(person.name) ?? []
          return parents.some((p) => k.columns.every((c, j) => row[c] != null && row[c] === p[k.targetColumns[j]]))
        }))
        byPerson.set(person.name, mine.length || !existing.length || i > 1 ? mine : [existing[i % existing.length]])
      }
      if (existing.length) continue
      if (table.id === 'storage.objects') await this.#buckets(table)

      /** @type {string | null} */
      let problem = null
      for (const person of this.people) {
        const variants = this.#variants(table)
        for (const pin of variants) {
          const { row, error } = await this.#insert(table, person, pin)
          if (row) byPerson.get(person.name)?.push(row)
          else if (pin === variants[0]) problem = error
        }
      }
      if (problem && ![...byPerson.values()].some((r) => r.length)) failed.push({ table: table.id, message: problem })
    }
    return failed
  }

  /** @param {Table} table @returns {Values[]} */
  #variants(table) {
    if (table.id === 'storage.objects') return this.buckets.map((bucket_id) => ({ bucket_id }))
    /** @type {Values[]} */
    const variants = [{}]
    for (const [name, options] of Object.entries(this.interesting(table))) {
      if (table.columns.find((c) => c.name === name)?.computed) continue
      const column = table.columns.find((c) => c.name === name)
      const from = column?.hasDefault ? 0 : 1
      for (const value of options.slice(from)) variants.push({ [name]: value })
    }
    return variants.slice(0, 4)
  }

  /** @type {string[]} */
  buckets = []

  /** @param {Table} table */
  async #buckets(table) {
    const wanted = this.interesting(table).bucket_id ?? []
    for (const id of wanted) await this.db.query('insert into storage.buckets (id, name) values ($1, $1) on conflict do nothing', [id])
    const { rows } = await this.db.query('select id from storage.buckets order by created_at limit 4')
    this.buckets = /** @type {{ id: string }[]} */ (rows).map((r) => r.id)
    if (!this.buckets.length) {
      await this.db.exec(`insert into storage.buckets (id, name) values ('files', 'files')`)
      this.buckets = ['files']
    }
  }

  /** @param {Table} table @param {Person} person @param {Values} pin @returns {Promise<{ row?: Values, error: string }>} */
  async #insert(table, person, pin) {
    let error = ''
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const sql = this.insertSql(table, this.values(table, person, { attempt, pin }))
        return await this.db.transaction(async (tx) => {
          await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(person.claims)])
          const { rows } = await tx.query(`${sql} returning *`)
          if (!rows.length) throw new Error('a trigger dropped the row')
          return { row: /** @type {Values} */ (rows[0]), error: '' }
        })
      } catch (e) {
        error ||= message(e)
        const code = /** @type {{ code?: string }} */ (e).code
        if (code !== '23514' && code !== '22P02' && code !== '22003') break
      }
    }
    return { error }
  }
}

/** Parents before children. @param {Table[]} tables */
export function inOrder(tables) {
  /** @type {Table[]} */
  const out = []
  const seen = new Set()
  const byId = new Map(tables.map((t) => [t.id, t]))
  const visit = (/** @type {Table} */ table) => {
    if (seen.has(table.id)) return
    seen.add(table.id)
    for (const key of table.foreignKeys) {
      const parent = byId.get(`${key.schema}.${key.table}`)
      if (parent) visit(parent)
    }
    out.push(table)
  }
  tables.forEach(visit)
  return out
}

/**
 * Values that the rules treat differently: booleans they test, and literals they compare with.
 * @param {Table} table @param {string[]} expressions
 */
export function interestingValues(table, expressions) {
  const own = table.policies.flatMap((p) => [p.using, p.check]).filter((e) => e !== null)
  const mentions = expressions.filter((e) => new RegExp(`\\b${escape(table.name)}\\b`).test(e))
  const text = [...own, ...mentions].join('\n')
  /** @type {Record<string, unknown[]>} */
  const out = {}
  for (const column of table.columns) {
    const name = `"?\\b${escape(column.name)}\\b"?`
    if (!new RegExp(name).test(text)) continue
    if (column.base === 'bool') {
      out[column.name] = [false, true]
      continue
    }
    if (column.category !== 'S' && column.category !== 'E') continue
    const literals = new Set()
    const cast = `\\)?(?:::[\\w" .]+?)?\\)?`
    for (const m of text.matchAll(new RegExp(`${name}${cast}\\s*(?:=|<>|!=)\\s*'((?:[^']|'')*)'`, 'gi'))) literals.add(m[1])
    for (const m of text.matchAll(new RegExp(`${name}${cast}\\s*(?:=\\s*any\\s*\\(+\\s*array\\s*\\[|in\\s*\\()([^\\])]*)`, 'gi'))) {
      for (const l of m[1].matchAll(/'((?:[^']|'')*)'/g)) literals.add(l[1])
    }
    if (!literals.size) continue
    const allowed = column.labels ?? allowedBy(table.checks, column.name)
    const others = allowed ? allowed.filter((v) => !literals.has(v)).slice(0, 1) : ['something else']
    out[column.name] = table.id === 'storage.objects' ? [...literals] : [...others, ...literals].filter((v) => !allowed || allowed.includes(String(v)))
  }
  return out
}

/** The values a CHECK (x in (...)) allows. @param {string[]} checks @param {string} column @returns {string[] | null} */
export function allowedBy(checks, column) {
  for (const check of checks) {
    if (!new RegExp(`\\b${escape(column)}\\b`).test(check) || !/ARRAY\[/.test(check)) continue
    const found = [...check.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replaceAll("''", "'"))
    if (found.length) return found
  }
  return null
}

const NUMBERS = [10, 1, 5, 100, 1000]

/** @param {Column} column @param {Table} table @param {Person} person @param {number} n @param {number} attempt @param {string} noun */
function sample(column, table, person, n, attempt, noun) {
  if (column.labels) return column.labels[0]
  const { base, category, name } = column
  if (base === 'uuid') return column.notNull ? `00000000-0000-4000-9000-${String(n).padStart(12, '0')}` : null
  if (base === 'bool') return false
  if (category === 'S') {
    const allowed = allowedBy(table.checks, name)
    if (allowed) return allowed[0]
    const check = table.checks.find((c) => new RegExp(`\\b${escape(name)}\\b`).test(c)) ?? ''
    if (/https?:/.test(check)) return `https://example.com/${person.name.toLowerCase()}/${n}`
    const least = Number(/length\([^)]*\)+\s*>=?\s*(\d+)/i.exec(check)?.[1] ?? 0)
    if (least > 8) return `${person.name.toLowerCase()}${n}`.padEnd(least + 1, 'x')
    return fit(words(name, person, n, attempt, noun), column.maxLength)
  }
  if (!column.notNull) return undefined
  if (category === 'N') return NUMBERS[attempt]
  if (category === 'D') return new Date(Date.UTC(2026, 0, 1 + (n % 28), attempt)).toISOString()
  if (category === 'T') return '1 hour'
  if (category === 'A') return '{}'
  if (base === 'json' || base === 'jsonb') return attempt ? '[]' : '{}'
  if (category === 'I') return '10.0.0.1'
  if (category === 'R') return 'empty'
  return ''
}

/** @param {string} name */
const singular = (name) => name.replace(/ies$/, 'y').replace(/(ss|sh|ch|x)es$/, '$1').replace(/([^s])s$/, '$1')

/** @param {string} text @param {number | null} max */
const fit = (text, max) => (max ? text.slice(0, max) : text)

/** @param {string} name @param {Person} person @param {number} n @param {number} attempt @param {string} noun */
function words(name, person, n, attempt, noun) {
  const who = person.name.toLowerCase()
  if (/e?mail/i.test(name)) return `${who}+${n}@example.com`
  if (/phone|mobile/i.test(name)) return `+1555010${String(n).padStart(4, '0')}`
  if (/url|link|website|image|avatar|photo|destination|webhook|href/i.test(name)) return `https://example.com/${who}/${n}`
  if (/slug|handle|username|code|key|token/i.test(name)) return attempt ? `${who}${n}` : `${who}-${n}`
  if (/colou?r/i.test(name)) return '#336699'
  if (/currency/i.test(name)) return attempt ? 'usd' : 'USD'
  if (/country/i.test(name)) return 'PK'
  if (/(time_?zone|tz)$/i.test(name)) return 'UTC'
  if (attempt) return ['', 'a', 'aaa', 'aaaaaaaaaaaa', '1234'][attempt]
  if (/^(full_|first_|display_|user_)?name$/i.test(name) && /profile|user|member|customer|contact|people|person/i.test(noun)) return person.name
  return noun
}

/** @param {unknown} value */
export function toSql(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value instanceof Date) return literal(value.toISOString())
  return literal(typeof value === 'object' ? JSON.stringify(value) : String(value))
}

/** @param {string} text */
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
