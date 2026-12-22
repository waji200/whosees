/**
 * @typedef {import('./catalog.js').Table} Table
 * @typedef {import('./invent.js').Inventor} Inventor
 */

/** Does a row of this table belong to somebody, directly or through its parent? @param {Table} table @param {Inventor} inventor @param {Set<string>} [seen] @returns {boolean} */
export function belongs(table, inventor, seen = new Set()) {
  if (seen.has(table.id)) return false
  seen.add(table.id)
  if (inventor.ownerColumns(table).length) return true
  if (joinTables(table, inventor).length) return true
  return table.foreignKeys.some((k) => {
    const parent = inventor.tables.get(`${k.schema}.${k.table}`)
    return parent ? belongs(parent, inventor, seen) : false
  })
}

/** Tables that connect people to rows of this one, like memberships to teams. @param {Table} table @param {Inventor} inventor */
export function joinTables(table, inventor) {
  return [...inventor.tables.values()].filter((t) => t !== table && inventor.ownerColumns(t).length && /member|user|access|collab|participant|role|share|team|seat|guest|enrol/i.test(t.name) &&
    t.foreignKeys.some((k) => `${k.schema}.${k.table}` === table.id))
}
