import { PGlite } from '@electric-sql/pglite'
import { because, extensionsFor, look } from '../src/index.js'

const EXTENSIONS = {
  'uuid-ossp': () => import('@electric-sql/pglite/contrib/uuid_ossp').then((m) => m.uuid_ossp),
  pgcrypto: () => import('@electric-sql/pglite/contrib/pgcrypto').then((m) => m.pgcrypto),
  citext: () => import('@electric-sql/pglite/contrib/citext').then((m) => m.citext),
  pg_trgm: () => import('@electric-sql/pglite/contrib/pg_trgm').then((m) => m.pg_trgm),
  unaccent: () => import('@electric-sql/pglite/contrib/unaccent').then((m) => m.unaccent),
  btree_gist: () => import('@electric-sql/pglite/contrib/btree_gist').then((m) => m.btree_gist),
  btree_gin: () => import('@electric-sql/pglite/contrib/btree_gin').then((m) => m.btree_gin),
  ltree: () => import('@electric-sql/pglite/contrib/ltree').then((m) => m.ltree),
  hstore: () => import('@electric-sql/pglite/contrib/hstore').then((m) => m.hstore),
  intarray: () => import('@electric-sql/pglite/contrib/intarray').then((m) => m.intarray),
  fuzzystrmatch: () => import('@electric-sql/pglite/contrib/fuzzystrmatch').then((m) => m.fuzzystrmatch),
}

let db
let report

self.onmessage = async ({ data }) => {
  const reply = (body) => self.postMessage({ id: data.id, ...body })
  try {
    if (data.type === 'look') {
      await db?.close()
      reply({ step: 'Starting Postgres in this tab' })
      const extensions = {}
      for (const name of extensionsFor(data.sql)) extensions[name] = await EXTENSIONS[name]()
      db = await PGlite.create({ extensions })
      report = await look(db, [{ name: '', text: data.sql }], { grants: data.grants, onProgress: (step) => reply({ step }) })
      reply({ report })
    } else {
      const result = report.tables[data.table]
      const person = report.people.find((p) => p.name === data.person)
      reply({ policies: await because(db, result.table, person, data.what, result.rows[data.row].at) })
    }
  } catch (error) {
    reply({ error: error instanceof Error ? error.message : String(error) })
  }
}
