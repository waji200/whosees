#!/usr/bin/env node
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { PGlite } from '@electric-sql/pglite'
import { extensionsFor } from './load.js'
import { look } from './index.js'
import { print } from './print.js'

const HELP = `
  whosees                      try everything in supabase/migrations as every kind of user
  whosees <file or folder...>  or in these .sql files

  --table <name>       only show this table
  --findings           leave out the tables, only say what is wrong
  --schema <name>      a schema the API exposes, besides public. Can be repeated
  --grants <rule>      automatic: new tables are reachable through the API, as in projects before 30 October 2026
                       explicit: they are not until you grant access. The default is to go by your SQL
  --json               the whole result as JSON
  --strict             exit with an error if something is open to the wrong people
`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    table: { type: 'string' }, findings: { type: 'boolean' }, schema: { type: 'string', multiple: true }, grants: { type: 'string' },
    json: { type: 'boolean' }, strict: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
})

/** @param {string} text @returns {never} */
const stop = (text) => {
  console.error(`\n  ${text}\n`)
  process.exit(2)
}

if (values.help) {
  console.log(HELP)
  process.exit(0)
}
if (values.grants && !['automatic', 'explicit'].includes(values.grants)) stop('--grants is either automatic or explicit.')

const targets = positionals.length ? positionals : ['supabase/migrations', 'supabase/seed.sql'].filter((p) => existsSync(p))
if (!targets.length) stop('There is no supabase/migrations here. Give me a folder or a .sql file.\n  To get one from a live project: npx supabase db dump -f schema.sql')
for (const t of targets) if (!existsSync(t)) stop(`${t} does not exist.`)

const files = targets.flatMap((t) => (statSync(t).isDirectory() ? readdirSync(t, { recursive: true }).map(String).filter((f) => f.endsWith('.sql') && !/(^|[\\/])tests?[\\/]/.test(f)).sort().map((f) => join(t, f)) : [t]))
if (!files.length) stop(`There are no .sql files in ${targets.join(', ')}.`)
const sources = files.map((f) => ({ name: relative(process.cwd(), f), text: readFileSync(f, 'utf8') }))

const live = process.stderr.isTTY && !values.json
const say = (/** @type {string} */ text) => { if (live) process.stderr.write(`\r\x1b[2K  ${text}`) }
say('Starting Postgres')

/** @type {Record<string, any>} */
const extensions = {}
for (const name of extensionsFor(sources.map((s) => s.text).join('\n'))) {
  const file = name.replace('-', '_')
  extensions[name] = (await import(`@electric-sql/pglite/contrib/${file}`))[file]
}
const db = await PGlite.create({ extensions })
const report = await look(db, sources, {
  ...(values.grants ? { grants: /** @type {'automatic' | 'explicit'} */ (values.grants) } : {}),
  ...(values.schema ? { schemas: ['public', ...values.schema] } : {}),
  onProgress: say,
})
say('')
await db.close()

const table = values.table
if (table) {
  report.tables = report.tables.filter((t) => t.table.name === table || t.table.id === table)
  report.findings = report.findings.filter((f) => f.table === table || f.table.endsWith(`.${table}`))
  if (!report.tables.length) stop(`There is no table called ${table}.`)
}
if (values.json) {
  console.log(JSON.stringify({ grants: report.grants, people: report.people, findings: report.findings, tables: report.tables.map(({ table: t, ...rest }) => ({ table: t.id, rls: t.rls, policies: t.policies, ...rest })), skipped: report.skipped, unfilled: report.unfilled, callable: report.callable }, null, 2))
} else console.log(print(report, { files: files.length, tables: !values.findings }))
process.exitCode = values.strict && report.findings.some((f) => f.level === 'open') ? 1 : 0
