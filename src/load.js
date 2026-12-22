import { AUTOMATIC_GRANTS, BOOTSTRAP, EXTENSIONS, SEARCH_PATH } from './supabase.js'
import { splitSql, literal } from './sql.js'

/**
 * @typedef {import('@electric-sql/pglite').PGlite} PGlite
 * @typedef {import('./sql.js').Statement} Statement
 * @typedef {{ name: string, id: string | null, role: 'anon' | 'authenticated', special: boolean, claims: Record<string, any> }} Person
 * @typedef {{ sql: string, line: number, file?: string, message: string, harmless: boolean }} Skipped
 * @typedef {{ name: string, text: string }} Source
 */

const FUNCTIONS_OF = {
  'uuid-ossp': /uuid_generate_v|uuid-ossp/i,
  pgcrypto: /pgcrypto|\b(crypt|gen_salt|digest|hmac|gen_random_bytes|pgp_sym_\w+)\s*\(/i,
  citext: /\bcitext\b/i,
  pg_trgm: /pg_trgm|gin_trgm_ops|gist_trgm_ops|\bsimilarity\s*\(/i,
  unaccent: /\bunaccent\b/i,
  btree_gist: /btree_gist|exclude\s+using\s+gist/i,
  btree_gin: /btree_gin/i,
  ltree: /\bltree\b/i,
  hstore: /\bhstore\b/i,
  intarray: /\bintarray\b/i,
  fuzzystrmatch: /fuzzystrmatch|\blevenshtein\s*\(|\bsoundex\s*\(/i,
}

/** Which of the bundled extensions a script needs. */
export const extensionsFor = (/** @type {string} */ text) => EXTENSIONS.filter((/** @type {string} */ name) => FUNCTIONS_OF[/** @type {keyof typeof FUNCTIONS_OF} */ (name)].test(text))

// Alice and Bob have things in the app, Carol only just signed up. More people come from comments:
//   -- @person Dana {"app_metadata": {"role": "admin"}}
/** @param {string} text @returns {Person[]} */
export function peopleIn(text) {
  /** @type {Map<string, Record<string, any>>} */
  const named = new Map([['Alice', {}], ['Bob', {}], ['Carol', {}]])
  for (const m of text.matchAll(/^[ \t]*--[ \t]*@person[ \t]+([\p{L}][\p{L}\d_-]*)[ \t]*(\{.*\})?[ \t]*$/gmu)) {
    try {
      named.set(m[1], m[2] ? JSON.parse(m[2]) : {})
    } catch {
      throw new Error(`The claims for @person ${m[1]} are not valid JSON: ${m[2]}`)
    }
  }
  /** @type {Person[]} */
  const people = [{ name: 'Anyone', id: null, role: 'anon', special: false, claims: { role: 'anon' } }]
  let n = 0
  for (const [name, extra] of named) {
    const digit = (++n % 16).toString(16)
    const id = `${digit.repeat(8)}-0000-4000-8000-${String(n).padStart(12, '0')}`
    people.push({
      name, id, role: 'authenticated', special: Object.keys(extra).length > 0,
      claims: {
        sub: id, role: 'authenticated', aud: 'authenticated', email: `${name.toLowerCase()}@example.com`, aal: 'aal1', is_anonymous: false,
        ...extra,
        app_metadata: { provider: 'email', providers: ['email'], ...extra.app_metadata },
        user_metadata: { full_name: name, name, user_name: name.toLowerCase(), ...extra.user_metadata },
      },
    })
  }
  return people
}

const TABLE_GRANT = /\bgrant\b(?![^;]*\bon\s+(?:all\s+)?(?:function|functions|schema|sequence|sequences|routine|routines|type|types)\b)[^;]*\bto\b[^;]*\b"?(?:anon|authenticated)\b/i

/**
 * Since 30 October 2026 a new table is out of reach until you grant access to it. Most scripts are older
 * than that, so only go by the new rule when the script grants access to at least half of its tables.
 * @param {Statement[]} statements
 */
function grantsByHand(statements) {
  const created = statements.filter((s) => /^create\s+table\b/i.test(s.sql)).length
  const grants = statements.filter((s) => TABLE_GRANT.test(s.sql))
  if (grants.some((s) => /\bon\s+all\s+tables\b/i.test(s.sql))) return true
  const tables = new Set(grants.flatMap((s) => (/\bon\s+(?:table\s+)?([^;]+?)\s+to\b/i.exec(s.sql)?.[1] ?? '').split(',').map((t) => t.trim().toLowerCase())))
  return tables.size > 0 && tables.size * 2 >= created
}

/**
 * Build the database: a Supabase-shaped start, then the user's statements one by one.
 * A statement that fails is noted and the rest still run.
 * @param {PGlite} db
 * @param {Source[]} sources
 * @param {{ grants?: 'automatic' | 'explicit' | 'auto', onProgress?: (done: number, total: number) => void }} [options]
 */
export async function load(db, sources, options = {}) {
  const text = sources.map((s) => s.text).join('\n')
  const people = peopleIn(text)
  const statements = sources.flatMap((s) => splitSql(s.text.replace(/^\\.*$/gm, ''), s.name))
  const grants = options.grants && options.grants !== 'auto'
    ? options.grants
    : grantsByHand(statements) ? 'explicit' : 'automatic'

  await db.exec(BOOTSTRAP)
  if (grants === 'automatic') await db.exec(AUTOMATIC_GRANTS)
  for (const name of extensionsFor(text)) await db.exec(`create extension if not exists "${name}" with schema extensions`)
  await db.exec(STUBS)
  await db.exec(SEARCH_PATH)

  /** @type {Skipped[]} */
  const skipped = []
  let peopleAdded = false
  /** @type {string | null} why a new user could not sign up */
  let signUp = null
  const addPeople = async () => {
    peopleAdded = true
    for (const person of people) {
      await db.query('insert into whosees.people values ($1, $2, $3, $4)', [person.name, person.id, person.role, JSON.stringify(person.claims)])
      if (!person.id) continue
      const row = `insert into auth.users (id, email, raw_app_meta_data, raw_user_meta_data) values (${literal(person.id)}, ${literal(person.claims.email)}, ${literal(JSON.stringify(person.claims.app_metadata))}, ${literal(JSON.stringify(person.claims.user_metadata))})`
      try {
        await db.exec(row)
      } catch (error) {
        signUp ??= message(error)
        await db.exec(`set session_replication_role = replica; ${row}; set session_replication_role = origin;`)
      }
    }
  }

  let done = 0
  for (const statement of statements) {
    options.onProgress?.(done++, statements.length)
    const { sql } = statement
    if (/^(begin|commit|rollback|end|start\s+transaction|vacuum|reindex)\b/i.test(sql)) continue
    const reason = unsupported(sql)
    if (reason) {
      skipped.push({ ...statement, message: reason, harmless: true })
      continue
    }
    if (!peopleAdded && /\bperson\s*\(\s*'/i.test(sql) && !/^create\b/i.test(sql)) await addPeople()
    try {
      await db.exec(withoutVectors(sql))
    } catch (error) {
      if (/already exists/.test(message(error)) && /^create\s+(schema|extension|role|type\s+auth)/i.test(sql)) continue
      skipped.push({ ...statement, message: message(error), harmless: /^(comment|create\s+(unique\s+)?index|analyze)\b/i.test(sql) })
      await db.exec('rollback').catch(() => {})
    }
  }
  await db.exec('reset role; reset all;')
  await db.exec(SEARCH_PATH)
  if (!peopleAdded) await addPeople()
  return { people, signUp, skipped, grants, statements: statements.length }
}

/** @param {unknown} error */
export const message = (error) => (error instanceof Error ? error.message : String(error))

/** @param {string} sql */
function unsupported(sql) {
  const extension = /^create\s+extension\s+(?:if\s+not\s+exists\s+)?"?([\w-]+)"?/i.exec(sql)?.[1]
  if (extension && extension !== 'plpgsql' && !EXTENSIONS.includes(extension)) return `The ${extension} extension isn't available here`
  if (/^create\s+(unique\s+)?index\b[^;]*\busing\s+(hnsw|ivfflat|rum|pgroonga|gist\s*\([^)]*geo)/i.test(sql)) return 'This kind of index needs an extension'
  if (/^(create|alter|drop)\s+(subscription|event\s+trigger|server|user\s+mapping|foreign)\b/i.test(sql)) return 'Not needed for access rules'
  if (/^alter\s+(system|database)\b/i.test(sql)) return 'Not needed for access rules'
  return null
}

/** Without pgvector an embedding is only text, which is all that access rules need. @param {string} sql */
const withoutVectors = (sql) => sql.replace(/\b(?:extensions\.)?(?:half|sparse)?vec(?:tor)?\s*\(\s*\d+\s*\)/gi, 'text')

/** Enough of pg_cron, pg_net and Vault for migrations that call them. */
const STUBS = `
create schema cron; create schema net;
create table cron.job (jobid bigserial primary key, jobname text, schedule text, command text);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as $$ insert into cron.job (jobname, schedule, command) values ($1, $2, $3) returning jobid $$;
create function cron.schedule(schedule text, command text) returns bigint language sql as $$ insert into cron.job (schedule, command) values ($1, $2) returning jobid $$;
create function cron.unschedule(job_name text) returns boolean language sql as $$ select true $$;
create function cron.unschedule(job_id bigint) returns boolean language sql as $$ select true $$;
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language sql as $$ select 1::bigint $$;
create function net.http_get(url text, params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language sql as $$ select 1::bigint $$;
create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, description text default '', secret text);
create view vault.decrypted_secrets as select *, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(new_secret text, new_name text default null, new_description text default '') returns uuid language sql as $$ insert into vault.secrets (secret, name, description) values ($1, $2, $3) returning id $$;
`
