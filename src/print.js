/** @typedef {import('./index.js').Report} Report */

const color = Boolean(process.env.FORCE_COLOR) || (process.stdout.isTTY && !process.env.NO_COLOR)
const paint = (/** @type {number} */ a, /** @type {number} */ b) => (/** @type {string} */ s) => (color ? `\x1b[${a}m${s}\x1b[${b}m` : s)
const bold = paint(1, 22), dim = paint(2, 22), red = paint(31, 39), yellow = paint(33, 39), green = paint(32, 39), cyan = paint(36, 39)

const plural = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** @param {string} text @param {number} width @param {string} indent */
function wrap(text, width, indent) {
  return text.split('\n').map((line) => {
    let out = ''
    let row = ''
    for (const word of line.split(' ')) {
      if (row && (row + word).length > width) { out += `${row.trimEnd()}\n${indent}`; row = '' }
      row += `${word} `
    }
    return out + row.trimEnd()
  }).join(`\n${indent}`)
}

/** @param {Report} report @param {{ files: number, tables: boolean }} options */
export function print(report, { files, tables }) {
  /** @type {string[]} */
  const out = ['']
  const width = Math.min(process.stdout.columns || 100, 110)
  if (tables) {
    out.push(`  ${dim('R read   C change   D delete   · no')}`, '')
    for (const t of report.tables) {
      const name = t.table.schema === 'public' ? t.table.name : t.table.id
      const problem = Object.values(t.problems).find((p) => !/permission denied for (table|view)/.test(p))
      if (problem) {
        out.push(`  ${bold(name)}  ${red(problem)}`, '')
        continue
      }
      const label = Math.max(name.length, 24, ...t.rows.map((r) => r.label.length)) + 2
      out.push(`  ${bold(name.padEnd(label))}${report.people.map((p) => dim(p.name.padEnd(9))).join('')}${t.table.kind === 'table' && !t.table.rls ? red('row level security is off') : ''}`)
      if (!t.rows.length) out.push(`  ${dim('no rows to try')}`)
      for (const row of t.rows) {
        out.push(`  ${row.label.padEnd(label)}${report.people.map((p) => {
          const can = row.can[p.name]
          const wrong = !p.special && row.parties.length > 0 && !row.parties.includes(p.name)
          const mark = (/** @type {boolean} */ yes, /** @type {string} */ letter, /** @type {boolean} */ write) => (yes ? (wrong ? (write || !p.id ? red : yellow) : write && !p.special && !row.parties.length ? yellow : green)(letter) : dim('·'))
          return `${mark(can.read, 'R', false)}${mark(can.change, 'C', true)}${mark(can.remove, 'D', true)}      `
        }).join('')}`.trimEnd())
      }
      out.push('')
    }
  }

  const sections = /** @type {const} */ ([
    ['open', red, 'Open to the wrong people'],
    ['broken', yellow, "Doesn't work"],
    ['note', cyan, 'Check that you meant this'],
  ])
  for (const [level, tint, title] of sections) {
    const found = report.findings.filter((f) => f.level === level)
    if (!found.length) continue
    out.push(`  ${tint(bold(title))}`, '')
    for (const f of found) {
      out.push(`  ${tint('●')} ${bold(f.title)}`, `    ${wrap(f.detail, width - 6, '    ')}`)
      if (f.policies?.length) out.push(`    ${dim(`Allowed by: ${f.policies.map((p) => `"${p}"`).join(', ')}`)}`)
      if (f.sql) out.push(`    ${dim('This worked:')} ${wrap(f.sql, width - 18, '      ')}`)
      if (f.fix) out.push(...f.fix.split('\n').map((l, i) => `    ${i ? '    ' : green('fix ')}${l}`))
      out.push('')
    }
  }
  if (report.callable.length) out.push(`  ${cyan('●')} ${bold('Anyone can call these functions, and they skip your policies')}`, `    ${wrap(report.callable.map((f) => `${f.name}()`).join(', '), width - 6, '    ')}`, '')

  const lost = report.skipped.filter((s) => !s.harmless)
  if (lost.length) {
    out.push(`  ${yellow(bold(`${plural(lost.length, 'statement')} didn't run, so the result may be incomplete`))}`, '')
    for (const s of lost.slice(0, 12)) out.push(`    ${dim(s.line ? `${s.file ?? 'line'}:${s.line}` : s.sql)} ${s.message}`)
    if (lost.length > 12) out.push(dim(`    and ${lost.length - 12} more, see --json`))
    out.push('')
  }
  for (const u of report.unfilled) out.push(`  ${yellow('●')} ${u.table} has no rows, because I couldn't make one up: ${u.message}`, `    ${dim("Add an insert to your seed. person('Alice') gives you her id.")}`, '')

  const open = report.findings.filter((f) => f.level === 'open').length
  const broken = report.findings.filter((f) => f.level === 'broken').length
  const total = report.tables.filter((t) => t.table.kind === 'table').length
  out.push(`  ${plural(total, 'table')} from ${plural(files, 'file')}. ${open ? red(plural(open, 'opening')) : green('Nothing open to the wrong people')}${broken ? `, ${yellow(`${broken} broken`)}` : ''}.`)
  out.push(dim(`  New tables ${report.grants === 'automatic' ? 'counted as reachable through the API (--grants explicit for the rule since 30 October 2026)' : 'counted as out of reach until you grant access (--grants automatic for older projects)'}.`), '')
  return out.join('\n')
}
