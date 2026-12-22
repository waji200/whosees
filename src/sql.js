/**
 * @typedef {{ sql: string, line: number, file?: string }} Statement
 */

/**
 * Split a script into statements. Knows about quotes, comments and dollar-quoted bodies,
 * so a function body that is full of semicolons stays in one piece.
 * @param {string} text
 * @param {string} [file]
 * @returns {Statement[]}
 */
export function splitSql(text, file) {
  /** @type {Statement[]} */
  const out = []
  let start = 0
  let i = 0
  let atomic = 0 // depth of BEGIN ATOMIC ... END in SQL-standard function bodies

  const push = (/** @type {number} */ end) => {
    const raw = text.slice(start, end)
    const lead = leading(raw)
    const sql = raw.slice(lead).trim()
    if (sql) out.push({ sql, line: lineAt(text, start + lead), ...(file ? { file } : {}) })
    start = end + 1
    atomic = 0
  }

  while (i < text.length) {
    const c = text[i]
    const two = text.slice(i, i + 2)
    if (two === '--') {
      const nl = text.indexOf('\n', i)
      i = nl < 0 ? text.length : nl + 1
    } else if (two === '/*') {
      i = blockEnd(text, i)
    } else if (c === "'") {
      const escapes = /[eE]/.test(text[i - 1] ?? '') && !/\w/.test(text[i - 2] ?? '')
      i++
      while (i < text.length) {
        if (escapes && text[i] === '\\') i += 2
        else if (text[i] === "'" && text[i + 1] === "'") i += 2
        else if (text[i] === "'") break
        else i++
      }
      i++
    } else if (c === '"') {
      const end = text.indexOf('"', i + 1)
      i = end < 0 ? text.length : end + 1
    } else if (c === '$' && !/\w/.test(text[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 70))?.[0]
      if (tag) {
        const end = text.indexOf(tag, i + tag.length)
        i = end < 0 ? text.length : end + tag.length
      } else i++
    } else if (/[a-zA-Z]/.test(c) && !/\w/.test(text[i - 1] ?? '')) {
      const word = /^\w+/.exec(text.slice(i, i + 64))?.[0] ?? c
      const upper = word.toUpperCase()
      if (upper === 'BEGIN' && /^\s+atomic\b/i.test(text.slice(i + word.length, i + word.length + 40))) atomic = 1
      else if (atomic && upper === 'CASE') atomic++
      else if (atomic && upper === 'END') atomic--
      i += word.length
    } else if (c === ';' && !atomic) {
      push(i)
      i++
    } else i++
  }
  push(text.length)
  return out
}

/** @param {string} text @param {number} i */
function blockEnd(text, i) {
  let depth = 0
  while (i < text.length) {
    const two = text.slice(i, i + 2)
    if (two === '/*') { depth++; i += 2 }
    else if (two === '*/') { depth--; i += 2; if (!depth) return i }
    else i++
  }
  return i
}

/** Length of the whitespace and comments a statement starts with. @param {string} raw */
function leading(raw) {
  let i = 0
  for (;;) {
    while (/\s/.test(raw[i] ?? '')) i++
    if (raw.startsWith('--', i)) {
      const nl = raw.indexOf('\n', i)
      if (nl < 0) return raw.length
      i = nl + 1
    } else if (raw.startsWith('/*', i)) i = blockEnd(raw, i)
    else return i
  }
}

/** @param {string} text @param {number} index */
function lineAt(text, index) {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

/** @param {string} name */
export const ident = (name) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`)

/** @param {string} value */
export const literal = (value) => `'${value.replaceAll("'", "''")}'`
