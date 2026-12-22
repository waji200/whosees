import { belongs } from './belongs.js'
import { ident } from './sql.js'

/**
 * @typedef {import('./probe.js').TableResult} TableResult
 * @typedef {import('./load.js').Person} Person
 * @typedef {{ level: 'open' | 'broken' | 'note', rule: string, table: string, title: string, detail: string, fix?: string, policies?: string[], sql?: string }} Finding
 */

/** @param {string[]} names */
const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

const PRIVATE = /e?mail|phone|address|password|token|secret|api_?key|iban|card|ssn|cnic|passport|birth|salary|income|ip$/i

/**
 * Turn what happened into sentences.
 * @param {TableResult} r @param {Person[]} everyone @param {import('./invent.js').Inventor} inventor
 * @returns {Finding[]}
 */
export function findingsFor(r, everyone, inventor) {
  // someone given claims of their own, like an admin, is meant to see more
  const people = everyone.filter((p) => !p.special)
  /** @type {Finding[]} */
  const out = []
  const { table, rows } = r
  const name = table.schema === 'public' ? table.name : table.id
  const sqlName = `${ident(table.schema)}.${ident(table.name)}`
  const signedIn = people.filter((p) => p.id)
  const add = (/** @type {Omit<Finding, 'table'>} */ f) => out.push({ table: table.id, ...f })
  const owned = table.kind === 'view' ? rows.some((x) => x.parties.length) : belongs(table, inventor)
  const ownerColumn = inventor.ownerColumns(table)[0]
  const owners = inventor.ownerColumns(table)
  const ownRead = owners.length > 1 ? `(select auth.uid()) in (${owners.map(ident).join(', ')})` : ownerColumn ? `(select auth.uid()) = ${ident(ownerColumn)}` : null
  const own = ownerColumn ? `(select auth.uid()) = ${ident(ownerColumn)}` : null

  const recursion = Object.values(r.problems).find((p) => /infinite recursion/.test(p))
  if (recursion) {
    const culprit = /relation "([^"]+)"/.exec(recursion)?.[1] ?? table.name
    if (culprit !== table.name) {
      add({ level: 'broken', rule: 'recursion', title: `Every request to ${name} fails`, detail: `Its policies read ${culprit}, whose own policy never ends. Fix ${culprit} first.` })
      return out
    }
    add({
      level: 'broken', rule: 'recursion', title: `Every request to ${name} fails`, detail: `A policy on ${name} reads ${name}, which runs the policy again, and Postgres gives up. Move the lookup into a security definer function, in a schema the API doesn't expose, and call that from the policy.`,
    })
    return out
  }
  const denied = signedIn.filter((p) => /permission denied for (table|view)/.test(r.problems[p.name] ?? ''))
  const strange = Object.entries(r.problems).find(([, m]) => !/permission denied for (table|view)/.test(m))
  if (strange) add({ level: 'broken', rule: 'error', title: `Reading ${name} fails for ${strange[0]}`, detail: `Postgres said: ${strange[1]}` })
  if (!rows.length) return out

  // reading
  const anyoneReads = rows.filter((x) => x.can.Anyone?.read)
  const strangersRead = rows.filter((x) => x.parties.length && signedIn.some((p) => !x.parties.includes(p.name) && x.can[p.name]?.read))
  const sensitive = table.columns.filter((c) => PRIVATE.test(c.name)).map((c) => c.name)
  if (table.kind === 'view') {
    if (anyoneReads.length && !table.invoker && (owned || sensitive.length)) {
      add({
        level: 'open', rule: 'view', title: `Anyone can read ${count(anyoneReads.length, rows.length)} through the view ${name}`,
        detail: 'A view runs as the person who made it, so it skips the policies on the tables behind it.',
        fix: `alter view ${sqlName} set (security_invoker = on);`,
      })
    } else if (strangersRead.length && !table.invoker) {
      add({ level: 'open', rule: 'view', title: `Signed-in people can read each other's rows through the view ${name}`, detail: 'A view runs as the person who made it, so it skips the policies on the tables behind it.', fix: `alter view ${sqlName} set (security_invoker = on);` })
    }
    return out
  }

  if (!table.rls && anyoneReads.length) {
    const writes = [r.add.Anyone?.other?.allowed || r.add.Anyone?.own?.allowed ? 'add' : '', rows.some((x) => x.can.Anyone.change) ? 'change' : '', rows.some((x) => x.can.Anyone.remove) ? 'delete' : ''].filter(Boolean)
    add({
      level: 'open', rule: 'rls-off', title: `Anyone can read${writes.length ? `, ${list(writes)}` : ''} everything in ${name}`,
      detail: `Row level security is off, so the policies ${table.policies.length ? 'you wrote are ignored' : 'are missing too'}. The key that allows this is in your website's code for everyone to see.`,
      fix: `alter table ${sqlName} enable row level security;${table.policies.length || !own ? '' : `\ncreate policy "Own rows" on ${sqlName}\n  for all to authenticated\n  using (${own}) with check (${own});`}`,
    })
    return out
  }

  if (owned && anyoneReads.length) {
    const some = anyoneReads.length < rows.length
    add({
      level: some && !sensitive.length ? 'note' : 'open', rule: 'read-anyone', title: `Anyone can read ${count(anyoneReads.length, rows.length)} in ${name} without signing in`,
      detail: `${sensitive.length ? `That includes ${list(sensitive)}. ` : ''}Fine if ${some ? 'those rows are' : `${name} is`} meant to be public.`,
      policies: allowing(r, 'SELECT', 'anon'),
    })
  }
  const newToStrangers = strangersRead.filter((x) => !x.can.Anyone?.read)
  if (newToStrangers.length) {
    add({
      level: 'open', rule: 'read-others', title: `Anyone who signs up can read other people's rows in ${name}`, detail: `${pairs(newToStrangers, 'read', signedIn)}${sensitive.length ? ` The columns include ${list(sensitive)}.` : ''}`,
      policies: allowing(r, 'SELECT', 'authenticated'), ...(ownRead ? { fix: `using (${ownRead})` } : {}),
    })
  }

  // writing
  for (const [what, verb, command] of /** @type {const} */ ([['change', 'change', 'UPDATE'], ['remove', 'delete', 'DELETE']])) {
    const anyone = rows.filter((x) => x.can.Anyone?.[what])
    if (anyone.length) add({ level: 'open', rule: `${verb}-anyone`, title: `Anyone can ${verb} ${count(anyone.length, rows.length)} in ${name} without signing in`, detail: 'No account is needed, only the key in your website\'s code.', policies: allowing(r, command, 'anon') })
    const others = rows.filter((x) => !x.can.Anyone?.[what] && signedIn.some((p) => !x.parties.includes(p.name) && x.can[p.name]?.[what]))
    if (!others.length) continue
    if (owned) add({ level: 'open', rule: `${verb}-others`, title: `Signed-in people can ${verb} other people's rows in ${name}`, detail: pairs(others, what, signedIn), policies: allowing(r, command, 'authenticated'), ...(own ? { fix: `using (${own})` } : {}) })
    else add({ level: 'open', rule: `${verb}-shared`, title: `Anyone who signs up can ${verb} rows in ${name}`, detail: `Rows in ${name} don't belong to one person, so this is usually for admins only.`, policies: allowing(r, command, 'authenticated') })
  }

  // Carol first, because she has nothing here yet
  for (const person of [...people.filter((p) => !p.id), ...signedIn.toReversed()]) {
    const other = r.add[person.name]?.other
    if (!other?.allowed) continue
    if (person.id) {
      if (r.add.Anyone?.other?.allowed) continue
      add({ level: 'open', rule: 'add-as-other', title: `${person.name} can add rows to ${name} in someone else's name`, detail: 'The policy for adding rows never checks whose row it is.', policies: allowing(r, 'INSERT', 'authenticated'), sql: other.sql, ...(own ? { fix: `with check (${own})` } : {}) })
      break
    }
    add({ level: 'open', rule: 'add-anyone', title: `Anyone can add rows to ${name} without signing in, in anyone's name`, detail: 'The policy for adding rows never checks whose row it is.', policies: allowing(r, 'INSERT', 'anon'), sql: other.sql, ...(own ? { fix: `with check (${own})` } : {}) })
  }
  if (!owned && r.add.Anyone?.own?.allowed) add({ level: 'note', rule: 'add-shared', title: `Anyone can add rows to ${name} without signing in`, detail: 'Fine for something like a contact form. Think about spam.', policies: allowing(r, 'INSERT', 'anon') })
  else if (!owned && signedIn.some((p) => r.add[p.name]?.own?.allowed)) add({ level: 'note', rule: 'add-shared', title: `Anyone who signs up can add rows to ${name}`, detail: `Rows in ${name} don't belong to one person, so check that this is what you want.`, policies: allowing(r, 'INSERT', 'authenticated') })

  const promotions = r.promotions.filter((p) => people.some((x) => x.name === p.person))
  for (const column of new Set(promotions.map((p) => p.column))) {
    const change = promotions.find((p) => p.column === column && p.person === p.owner) ?? promotions.find((p) => p.column === column)
    if (!change) continue
    add({
      level: 'open', rule: 'promotion', title: `${change.person} can set ${column} to ${JSON.stringify(change.to)} on ${change.person === change.owner ? 'their own row' : 'a row'} in ${name}`,
      detail: 'A policy decides which rows someone may change, not which columns.', sql: change.sql,
      fix: `revoke update on ${sqlName} from anon, authenticated;\ngrant update (${table.columns.filter((c) => !c.computed && !promotions.some((p) => p.column === c.name) && !table.primaryKey.includes(c.name) && c.name !== ownerColumn).map((c) => ident(c.name)).join(', ') || '/* the columns people may edit */'}) on ${sqlName} to authenticated;`,
    })
  }
  const j = r.joins.findLast((x) => people.some((p) => p.name === x.person))
  if (j && !r.add.Anyone?.other?.allowed) {
    add({ level: 'open', rule: 'join', title: `${j.person} can join "${j.into}" without an invitation`, detail: `The policy for adding rows to ${name} checks who is being added, not whether they were invited.`, policies: allowing(r, 'INSERT', 'authenticated'), sql: j.sql })
  }
  if (r.takeovers.length) {
    const t = r.takeovers[0]
    add({ level: 'note', rule: 'give-away', title: `People can put someone else's name on their own rows in ${name}`, detail: `${t.person} changed ${t.column} to another person.`, sql: t.sql, ...(own ? { fix: `with check (${own})` } : {}) })
  }

  // too closed
  const mine = rows.filter((x) => x.owner && x.can[x.owner])
  if (denied.length === signedIn.length) {
    add({ level: 'note', rule: 'no-grant', title: `The API can't reach ${name}`, detail: 'Signed-in people have no permission on this table. Fine if only your server uses it.', fix: `grant select, insert, update, delete on ${sqlName} to authenticated;` })
  } else if (table.rls && !table.policies.length) {
    add({ level: 'note', rule: 'no-policies', title: `Nobody can read ${name}`, detail: 'Row level security is on and there are no policies, so your app gets an empty list and no error. Fine if only your server uses it.' })
  } else {
    if (mine.length && mine.every((x) => !x.can[/** @type {string} */ (x.owner)].read)) {
      add({ level: 'broken', rule: 'owner-blind', title: `People can't read their own rows in ${name}`, detail: 'Your app gets an empty list and no error.', policies: allowing(r, 'SELECT', 'authenticated') })
      const update = table.policies.find((p) => p.command === 'UPDATE' || p.command === 'DELETE')
      if (update) add({ level: 'broken', rule: 'silent-write', title: `The policy "${update.name}" on ${name} never does anything`, detail: `Postgres has to find a row before it can ${update.command === 'UPDATE' ? 'change' : 'delete'} it, and nobody can read these rows. The request succeeds and changes nothing.` })
    }
    const insertPolicy = table.policies.some((p) => p.command === 'INSERT' || p.command === 'ALL')
    const refused = signedIn.map((p) => r.add[p.name]?.own).find((a) => a && !a.allowed)
    if (insertPolicy && owned && refused && signedIn.every((p) => !r.add[p.name]?.own?.allowed)) add({ level: 'note', rule: 'add-refused', title: `Nobody here could add their own row to ${name}`, detail: `Postgres said: ${refused.message}`, sql: refused.sql })
  }
  return out
}

/** @param {number} some @param {number} all */
const count = (some, all) => (some === all ? 'every row' : `${some} of ${all} rows`)

/** @param {import('./probe.js').Row[]} rows @param {'read' | 'change' | 'remove'} what @param {Person[]} signedIn */
function pairs(rows, what, signedIn) {
  const row = rows[0]
  const who = signedIn.filter((p) => !row.parties.includes(p.name) && row.can[p.name]?.[what]).map((p) => p.name)
  const verb = { read: 'read', change: 'change', remove: 'delete' }[what]
  return `${list(who)} can ${verb} ${row.owner ? `${row.owner}'s row` : 'the row'} "${row.label}".`
}

/** Policies that could be the reason. @param {TableResult} r @param {string} command @param {string} role */
const allowing = (r, command, role) => r.table.policies.filter((p) => p.permissive && (p.command === command || p.command === 'ALL') && p.roles.some((x) => x === 'public' || x === role)).map((p) => p.name)
