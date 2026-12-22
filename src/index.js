import { load } from './load.js'
import { readCatalog, readFunctions } from './catalog.js'
import { Inventor } from './invent.js'
import { probe, because } from './probe.js'
import { findingsFor } from './findings.js'

export { because }
export { splitSql } from './sql.js'
export { extensionsFor, peopleIn } from './load.js'

const LEVELS = { open: 0, broken: 1, note: 2 }

/**
 * Build a throwaway database from the scripts and try everything as every person.
 * @param {import('@electric-sql/pglite').PGlite} db an empty database
 * @param {import('./load.js').Source[]} sources
 * @param {{ grants?: 'automatic' | 'explicit' | 'auto', schemas?: string[], onProgress?: (step: string) => void }} [options]
 */
export async function look(db, sources, options = {}) {
  const step = options.onProgress ?? (() => {})
  step('Running your SQL')
  const loaded = await load(db, sources, { ...(options.grants ? { grants: options.grants } : {}), onProgress: (n, all) => step(`Running your SQL (${n + 1} of ${all})`) })
  const tables = await readCatalog(db)
  const functions = await readFunctions(db)
  const expressions = [...tables.flatMap((t) => t.policies.map((p) => `${t.name} ${p.using ?? ''} ${p.check ?? ''}`)), ...functions.map((f) => f.source)]

  step('Adding a few rows for each person')
  const inventor = new Inventor(db, tables, loaded.people, expressions)
  const empty = new Set()
  for (const t of tables) if (t.kind === 'table' && !(await db.query(`select 1 from "${t.schema}"."${t.name}" limit 1`)).rows.length) empty.add(t.id)
  const unfilled = await inventor.fill()

  const exposed = new Set(options.schemas ?? ['public'])
  const results = []
  for (const table of tables) {
    if (!exposed.has(table.schema) && table.schema !== 'storage') continue
    step(`Trying ${table.name} as ${loaded.people.length} people`)
    const result = await probe(db, table, loaded.people, inventor)
    result.invented = empty.has(table.id)
    results.push(result)
  }
  const findings = results.flatMap((r) => findingsFor(r, loaded.people, inventor)).sort((a, b) => LEVELS[a.level] - LEVELS[b.level])
  if (loaded.signUp) findings.unshift({ level: 'broken', rule: 'sign-up', table: 'auth.users', title: 'Nobody can sign up', detail: `A trigger on auth.users stops with: ${loaded.signUp}` })
  const callable = functions.filter((f) => exposed.has(f.schema) && f.definer && f.anon && !f.trigger)
  return { ...loaded, tables: results, findings, unfilled, callable }
}
/** @typedef {Awaited<ReturnType<typeof look>>} Report */
