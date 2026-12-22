import { basicSetup, EditorView } from 'codemirror'
import { PostgreSQL, sql } from '@codemirror/lang-sql'
import { oneDark } from '@codemirror/theme-one-dark'
import { EXAMPLES } from './examples.js'

const $ = (id) => document.getElementById(id)
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
let latest = 0
let report = null
let timer

/** Build an element without ever parsing the user's SQL as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false))
  return node
}

const editor = new EditorView({
  parent: $('editor'),
  extensions: [basicSetup, sql({ dialect: PostgreSQL }), oneDark, EditorView.lineWrapping, EditorView.contentAttributes.of({ 'aria-label': 'SQL' }),
    EditorView.updateListener.of((u) => { if (u.docChanged) { clearTimeout(timer); timer = setTimeout(run, 700) } })],
})
const setSql = (text) => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } })

$('example').append(...Object.keys(EXAMPLES).map((name) => el('option', { value: name, textContent: name })))
$('example').onchange = (e) => setSql(EXAMPLES[e.target.value])
$('grants').onchange = run
$('share').onclick = async () => {
  const packed = await squeeze(editor.state.doc.toString())
  history.replaceState(null, '', `#${packed}`)
  try {
    await navigator.clipboard.writeText(location.href)
    $('share').textContent = 'Copied'
  } catch {
    $('share').textContent = 'The link is in the address bar'
  }
  setTimeout(() => { $('share').textContent = 'Copy a link' }, 2000)
}

function run() {
  clearTimeout(timer)
  const id = ++latest
  document.querySelectorAll('.result > div').forEach((d) => d.classList.add('stale'))
  $('step').classList.add('busy')
  worker.postMessage({ id, type: 'look', sql: editor.state.doc.toString(), grants: $('grants').value })
}

worker.onmessage = ({ data }) => {
  if (data.policies) return waiting.get(data.id)?.(data.policies)
  if (data.id !== latest) return
  if (data.step) { $('step').textContent = data.step; return }
  $('step').classList.remove('busy')
  document.querySelectorAll('.stale').forEach((d) => d.classList.remove('stale'))
  if (data.error) { $('step').textContent = data.error; return }
  report = data.report
  show()
}

const LEVEL = { read: 'read', change: 'change', remove: 'delete' }

function show() {
  const open = report.findings.filter((f) => f.level === 'open').length
  const broken = report.findings.filter((f) => f.level === 'broken').length
  $('step').textContent = !report.tables.length ? 'No tables yet.'
    : `${open ? `${open} thing${open === 1 ? ' is' : 's are'} open to the wrong people` : 'Nothing is open to the wrong people'}${broken ? `, and ${broken} ${broken === 1 ? "doesn't" : "don't"} work` : ''}.`

  $('findings').replaceChildren(...report.findings.map((f, i) => el('details', { className: `finding ${f.level}`, open: i === 0 && f.level !== 'note' },
    el('summary', { textContent: f.title }),
    el('div', {}, el('p', { textContent: f.detail }),
      f.policies?.length ? el('p', {}, 'Allowed by ', f.policies.flatMap((p, n) => [n ? ', ' : '', el('b', { textContent: p })])) : null,
      f.sql ? [el('h4', { textContent: 'This worked' }), el('pre', { textContent: f.sql })] : null,
      f.fix ? [el('h4', { textContent: 'To fix it' }), el('pre', { textContent: f.fix })] : null))))

  $('key').replaceChildren(...(report.tables.length ? [
    el('span', {}, 'R read, C change, D delete'),
    el('span', {}, el('i', { className: 'mark yes' }, ' '), 'their own'),
    el('span', {}, el('i', { className: 'mark yes odd' }, ' '), 'shared'),
    el('span', {}, el('i', { className: 'mark yes wrong' }, ' '), "somebody else's"),
  ] : []))

  $('tables').replaceChildren(...report.tables.map((t, ti) => {
    const problem = Object.values(t.problems).find((p) => !/permission denied for (table|view)/.test(p))
    const name = t.table.schema === 'public' ? t.table.name : t.table.id
    return el('div', { className: 'table' }, el('table', {},
      el('caption', {}, name, t.table.kind === 'view' ? el('small', { textContent: 'a view', style: 'color:var(--soft)' }) : !t.table.rls ? el('small', { textContent: 'row level security is off' }) : null),
      problem || !t.rows.length ? null : el('thead', {}, el('tr', {}, el('th', { textContent: '' }), report.people.map((p) => el('th', { textContent: p.name, title: p.id ? `person('${p.name}') = ${p.id}` : 'not signed in' })))),
      problem || !t.rows.length ? null : el('tbody', {}, t.rows.map((row, ri) => el('tr', {}, el('td', { textContent: row.label, title: Object.entries(row.values).map(([k, v]) => `${k}: ${v instanceof Object ? JSON.stringify(v) : v}`).join('\n') }),
        report.people.map((p) => el('td', {}, el('span', { className: 'marks' }, ['read', 'change', 'remove'].map((what) => {
          const yes = row.can[p.name][what]
          const wrong = !p.special && row.parties.length && !row.parties.includes(p.name) && (what !== 'read' || true)
          const shared = !row.parties.length && !p.special && what !== 'read'
          const open = what === 'read' && !row.parties.length
          const says = `${p.name} ${yes ? 'can' : "can't"} ${LEVEL[what]} ${row.label}`
          return el('button', { type: 'button', className: `mark ${yes ? 'yes' : ''} ${yes && wrong ? 'wrong' : yes && (shared || open) ? 'odd' : ''}`, textContent: { read: 'R', change: 'C', remove: 'D' }[what], ariaLabel: says, title: says, onclick: (e) => why(e.currentTarget, ti, ri, p, what, yes) })
        })))))))),
    problem ? el('p', { className: 'problem', textContent: problem }) : !t.rows.length ? el('p', { className: 'quiet', textContent: report.unfilled.find((u) => u.table === t.table.id) ? `No rows, because I couldn't make one up: ${report.unfilled.find((u) => u.table === t.table.id).message}. Add an insert.` : 'No rows to try.' }) : null)
  }))

  const lost = report.skipped.filter((s) => !s.harmless)
  $('skipped').replaceChildren(...[
    ...lost.map((s) => el('p', { textContent: `Line ${s.line} didn't run: ${s.message}` })),
    ...(report.callable.length ? [el('p', { textContent: `Anyone can call ${report.callable.map((f) => `${f.name}()`).join(', ')}, and security definer functions skip your policies.` })] : []),
    ...(report.tables.length ? [el('p', { textContent: report.grants === 'automatic' ? 'New tables counted as reachable through the API, as in projects before 30 October 2026.' : 'New tables counted as out of reach until you grant access.' })] : []),
  ])
}

const waiting = new Map()
let asked = 1e6
async function why(button, table, row, person, what, yes) {
  const t = report.tables[table]
  const r = t.rows[row]
  const box = $('why')
  let text
  if (yes) {
    const id = ++asked
    const policies = t.table.kind === 'view' ? null : await new Promise((done) => {
      waiting.set(id, done)
      worker.postMessage({ id, type: 'why', table, row, person: person.name, what })
    })
    waiting.delete(id)
    text = policies === null ? `${person.name} can read this through the view. ${t.table.invoker ? 'The policies on the tables behind it allow it.' : 'The view skips the policies on the tables behind it.'}`
      : !t.table.rls ? `${person.name} can ${LEVEL[what]} this because row level security is off.`
        : `${person.name} can ${LEVEL[what]} this because of ${policies.length ? policies.map((p) => `"${p}"`).join(' and ') : 'several policies together'}.`
  } else {
    const denied = t.problems[person.name]
    const command = { read: 'SELECT', change: 'UPDATE', remove: 'DELETE' }[what]
    const mine = t.table.policies.filter((p) => (p.command === command || p.command === 'ALL') && p.roles.some((x) => x === 'public' || x === person.role))
    text = denied ? `Postgres said: ${denied}.`
      : t.table.kind === 'view' ? "This tool only tries reading on views."
        : !mine.length ? `No policy lets ${person.id ? 'signed-in people' : 'people who are not signed in'} ${LEVEL[what]} rows in ${t.table.name}.`
          : !r.can[person.name].read && what !== 'read' ? `${person.name} can't read this row, and Postgres has to find a row before it can ${LEVEL[what]} it.`
            : `${mine.map((p) => `"${p.name}"`).join(' and ')} ${mine.length === 1 ? 'says' : 'say'} no for this row.`
  }
  box.textContent = text
  box.showPopover()
  const at = button.getBoundingClientRect()
  box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, at.left + at.width / 2 - box.offsetWidth / 2))}px`
  box.style.top = `${at.bottom + box.offsetHeight + 16 > innerHeight ? at.top - box.offsetHeight - 8 : at.bottom + 8}px`
}

const base64 = (bytes) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
async function squeeze(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  return base64(new Uint8Array(await new Response(stream).arrayBuffer()))
}
async function unsqueeze(text) {
  const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()
}

const shared = location.hash.slice(1)
setSql(shared ? await unsqueeze(shared).catch(() => Object.values(EXAMPLES)[0]) : Object.values(EXAMPLES)[0])
run()
