import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { because, look, peopleIn, splitSql } from '../src/index.js'

const leaky = readFileSync(new URL('./fixtures/leaky.sql', import.meta.url), 'utf8')

/** @param {string} text @param {object} [options] */
async function run(text, options) {
  const db = await PGlite.create()
  const report = await look(db, [{ name: 'test.sql', text }], options)
  const rows = (/** @type {string} */ name) => report.tables.find((t) => t.table.name === name)?.rows ?? []
  const rules = (/** @type {string} */ name) => report.findings.filter((f) => f.table.endsWith(`.${name}`)).map((f) => f.rule).sort()
  return { db, report, rows, rules }
}
const marks = (/** @type {any} */ a) => `${a.read ? 'R' : '-'}${a.change ? 'C' : '-'}${a.remove ? 'D' : '-'}`

test('splits SQL around strings, comments and function bodies', () => {
  const parts = splitSql(`-- hello; there
create table a (b text default 'x;y');
create function f() returns void language plpgsql as $body$ begin perform 1; end; $body$;
create function g() returns int language sql begin atomic select case when true then 1 end; end;
/* one; /* two; */ */ select E'it\\'s; fine', "odd;name", $1;`)
  assert.equal(parts.length, 4)
  assert.deepEqual(parts.map((p) => p.line), [2, 3, 4, 5])
})

test('reads extra people and their claims from comments', () => {
  const people = peopleIn('-- @person Carol {"app_metadata": {"role": "admin"}}\n  -- @person Dana\nselect 1')
  assert.deepEqual(people.map((p) => p.name), ['Anyone', 'Alice', 'Bob', 'Carol', 'Dana'])
  assert.equal(people[3].claims.app_metadata.role, 'admin')
  assert.throws(() => peopleIn('-- @person Eve {nope}'), /Eve/)
})

test('finds what is wrong with a leaky app', async () => {
  const { report, rows, rules } = await run(leaky)
  assert.deepEqual(report.unfilled, [])
  assert.deepEqual(report.skipped.filter((s) => !s.harmless), [])

  assert.deepEqual(rules('profiles'), ['promotion', 'promotion', 'read-anyone'])
  assert.deepEqual(rules('invoices'), ['rls-off'])
  assert.deepEqual(rules('messages'), ['add-as-other', 'read-others'])
  assert.deepEqual(rules('team_members'), ['recursion'])
  assert.deepEqual(rules('projects'), ['recursion'])
  assert.deepEqual(rules('invoice_totals'), ['view'])
  assert.deepEqual(rules('teams'), ['no-policies'])
  assert.deepEqual(rules('plans'), [])
  assert.deepEqual(rules('objects'), [])

  // private and public notes are both tried, because the policy treats them differently
  const notes = rows('notes')
  assert.deepEqual(new Set(notes.map((n) => n.values.is_public)), new Set([true, false]))
  for (const n of notes) {
    assert.equal(marks(n.can.Anyone), n.values.is_public ? 'R--' : '---')
    assert.equal(marks(n.can.Alice), n.owner === 'Alice' ? 'RCD' : n.values.is_public ? 'R--' : '---')
  }
})

test('following its advice closes every opening', async () => {
  const { report } = await run(leaky)
  const fixes = report.findings.flatMap((f) => (f.level === 'open' && f.fix && /^(alter|revoke|create|grant)/.test(f.fix) ? [f.fix] : []))
  const { report: after } = await run(`${leaky}
    ${fixes.join('\n')}
    drop policy "Profiles are viewable by everyone" on profiles; create policy "own" on profiles for select using (auth.uid() = id);
    drop policy "Signed in users can read" on messages; create policy "mine" on messages for select to authenticated using ((select auth.uid()) in (sender_id, receiver_id));
    drop policy "Send" on messages; create policy "send" on messages for insert to authenticated with check ((select auth.uid()) = sender_id);
    create schema private; grant usage on schema private to authenticated;
    create function private.my_teams() returns setof uuid language sql security definer stable set search_path = '' as $$ select team_id from public.team_members where user_id = auth.uid() $$;
    drop policy "members" on team_members; create policy "members" on team_members for select to authenticated using (team_id in (select private.my_teams()));`)
  assert.deepEqual(after.findings.filter((f) => f.level !== 'note').map((f) => f.title), [])
  const projects = after.tables.find((t) => t.table.name === 'projects')
  assert.deepEqual(projects?.rows.map((r) => [r.owner, marks(r.can.Alice), marks(r.can.Bob)]), [['Alice', 'RCD', '---'], ['Bob', '---', 'RCD']])
})

test('notices that anyone can join any team, as an owner', async () => {
  const { report, rules } = await run(`
    create table teams (id uuid primary key default gen_random_uuid(), name text not null);
    create table members (team_id uuid references teams, user_id uuid references auth.users, role text not null default 'member', primary key (team_id, user_id));
    alter table teams enable row level security; alter table members enable row level security;
    create policy a on members for select to authenticated using (user_id = auth.uid());
    create policy b on members for insert to authenticated with check (user_id = auth.uid());
    create policy c on teams for update to authenticated using (exists (select 1 from members m where m.team_id = teams.id and m.user_id = auth.uid() and m.role = 'owner'));
    create policy d on teams for select to authenticated using (exists (select 1 from members m where m.team_id = teams.id and m.user_id = auth.uid()));`)
  assert.ok(rules('members').includes('join'))
  assert.match(report.findings.find((f) => f.rule === 'join')?.sql ?? '', /'owner'/)
})

test('explains an update policy that can never work', async () => {
  const { rules } = await run(`
    create table todos (id serial primary key, user_id uuid references auth.users, task text);
    alter table todos enable row level security;
    create policy "edit own" on todos for update to authenticated using (user_id = auth.uid());`)
  assert.deepEqual(rules('todos'), ['owner-blind', 'silent-write'])
})

test('uses your rows and your extra people when you give them', async () => {
  const { rows, rules } = await run(`
    -- @person Carol {"app_metadata": {"role": "admin"}}
    create table docs (id int primary key, owner_id uuid not null references auth.users, name text);
    alter table docs enable row level security;
    create policy "own" on docs for select using (owner_id = auth.uid());
    create policy "admins" on docs for all using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
    insert into docs values (1, person('alice'), 'Plan'), (2, person('Bob'), 'Budget');`)
  assert.deepEqual(rows('docs').map((r) => r.label), ['Plan', 'Budget'])
  assert.deepEqual(rows('docs').map((r) => marks(r.can.Carol)), ['RCD', 'RCD'])
  assert.deepEqual(rows('docs').map((r) => marks(r.can.Alice)), ['R--', '---'])
  assert.deepEqual(rules('docs'), ['add-refused'], 'an admin is meant to see more')
})

test('names the policy behind an answer', async () => {
  const { db, report } = await run(`
    create table notes (id int primary key, user_id uuid references auth.users, title text, shared boolean);
    alter table notes enable row level security;
    create policy "own" on notes for select using (user_id = auth.uid());
    create policy "shared" on notes for select using (shared);
    insert into notes values (1, person('Alice'), 'a', true), (2, person('Alice'), 'b', false);`)
  const { table, rows } = report.tables[0]
  const [, alice, bob] = report.people
  assert.deepEqual(await because(db, table, alice, 'read', rows[0].at), ['own', 'shared'])
  assert.deepEqual(await because(db, table, alice, 'read', rows[1].at), ['own'])
  assert.deepEqual(await because(db, table, bob, 'read', rows[0].at), ['shared'])
})

test('knows both rules for new tables', async () => {
  const sql = 'create table a (id int primary key, user_id uuid references auth.users); alter table a enable row level security; create policy p on a for all using (user_id = auth.uid());'
  assert.deepEqual((await run(sql)).rules('a'), [])
  assert.deepEqual((await run(sql, { grants: 'explicit' })).rules('a'), ['no-grant'])
  assert.equal((await run(`${sql} grant select on a to authenticated;`)).report.grants, 'explicit')
})

test('says when signing up is broken, and carries on after a bad statement', async () => {
  const { report, rows } = await run(`
    create table profiles (id uuid primary key references auth.users, name text not null);
    create function f() returns trigger language plpgsql as $$ begin insert into public.profiles (id) values (new.id); return new; end $$;
    create trigger t after insert on auth.users for each row execute function f();
    create tabel oops (id int);
    create table fine (id int primary key);`)
  assert.match(report.findings[0].detail, /null value in column "name"/)
  assert.equal(report.skipped.find((s) => /tabel/.test(s.message))?.line, 5)
  assert.ok(rows('fine').length > 0)
})

test('the command line', () => {
  const cli = new URL('../src/cli.js', import.meta.url).pathname
  const fixture = new URL('./fixtures/leaky.sql', import.meta.url).pathname
  const text = execFileSync(process.execPath, [cli, fixture], { encoding: 'utf8' })
  assert.match(text, /Anyone can read, add, change and delete everything in invoices/)
  const report = JSON.parse(execFileSync(process.execPath, [cli, fixture, '--json', '--table', 'plans'], { encoding: 'utf8' }))
  assert.equal(report.tables.length, 1)
  assert.throws(() => execFileSync(process.execPath, [cli, fixture, '--strict'], { stdio: 'pipe' }), { status: 1 })
  assert.throws(() => execFileSync(process.execPath, [cli, 'nowhere'], { stdio: 'pipe' }), { status: 2 })
})
