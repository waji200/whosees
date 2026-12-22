/**
 * @typedef {import('@electric-sql/pglite').PGlite} PGlite
 * @typedef {{ name: string, type: string, category: string, base: string, notNull: boolean, hasDefault: boolean, computed: boolean, labels: string[] | null, maxLength: number | null }} Column
 * @typedef {{ columns: string[], schema: string, table: string, targetColumns: string[] }} ForeignKey
 * @typedef {{ name: string, command: 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE', permissive: boolean, roles: string[], using: string | null, check: string | null }} Policy
 * @typedef {{ schema: string, name: string, id: string, kind: 'table' | 'view', rls: boolean, invoker: boolean, columns: Column[], primaryKey: string[], unique: string[][], foreignKeys: ForeignKey[], checks: string[], policies: Policy[] }} Table
 */

const OURS = `('pg_catalog','information_schema','pg_toast','auth','extensions','realtime','vault','whosees','cron','net','storage')`

/** Everything there is to know about the user's tables and views. @param {PGlite} db @returns {Promise<Table[]>} */
export async function readCatalog(db) {
  const { rows } = await db.query(`
    select n.nspname as schema, c.relname as name, n.nspname || '.' || c.relname as id,
      case when c.relkind in ('v','m') then 'view' else 'table' end as kind,
      c.relrowsecurity as rls,
      coalesce((select bool_or(o = 'security_invoker=true' or o = 'security_invoker=on' or o = 'security_invoker=1') from unnest(c.reloptions) o), false) as invoker,
      (select json_agg(json_build_object(
          'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'category', bt.typcategory, 'base', bt.typname,
          'notNull', a.attnotnull or t.typnotnull, 'hasDefault', a.atthasdef or a.attidentity <> '', 'computed', a.attgenerated <> '' or a.attidentity = 'a',
          'labels', (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = bt.oid),
          'maxLength', case when bt.typname in ('varchar','bpchar') and a.atttypmod > 4 then a.atttypmod - 4 end
        ) order by a.attnum)
        from pg_attribute a join pg_type t on t.oid = a.atttypid join pg_type bt on bt.oid = case when t.typtype = 'd' then t.typbasetype else t.oid end
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
      coalesce((select array(select attname from unnest(k.conkey) with ordinality u(num, ord) join pg_attribute a on a.attrelid = c.oid and a.attnum = u.num order by ord)::text[] from pg_constraint k where k.conrelid = c.oid and k.contype = 'p'), '{}') as "primaryKey",
      coalesce((select json_agg(array(select attname::text from unnest(i.indkey::int2[]) u(num) join pg_attribute a on a.attrelid = c.oid and a.attnum = u.num)) from pg_index i where i.indrelid = c.oid and i.indisunique), '[]') as "unique",
      coalesce((select json_agg(json_build_object(
          'columns', array(select attname::text from unnest(k.conkey) with ordinality u(num, ord) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.num order by ord),
          'schema', fn.nspname, 'table', fc.relname,
          'targetColumns', array(select attname::text from unnest(k.confkey) with ordinality u(num, ord) join pg_attribute a on a.attrelid = k.confrelid and a.attnum = u.num order by ord)) order by k.conkey)
        from pg_constraint k join pg_class fc on fc.oid = k.confrelid join pg_namespace fn on fn.oid = fc.relnamespace
        where k.conrelid = c.oid and k.contype = 'f'), '[]') as "foreignKeys",
      coalesce((select json_agg(pg_get_constraintdef(k.oid)) from pg_constraint k where k.conrelid = c.oid and k.contype = 'c'), '[]') as checks,
      coalesce((select json_agg(json_build_object('name', p.policyname, 'command', p.cmd, 'permissive', p.permissive = 'PERMISSIVE', 'roles', p.roles::text[], 'using', p.qual, 'check', p.with_check) order by p.policyname)
        from pg_policies p where p.schemaname = n.nspname and p.tablename = c.relname), '[]') as policies
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p','v','m') and not c.relispartition
      and (n.nspname not in ${OURS} or (n.nspname = 'storage' and c.relname = 'objects'))
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
    order by c.oid`)
  return /** @type {Table[]} */ (rows).filter((t) => t.id !== 'storage.objects' || t.policies.length > 0)
}

/** Source of the user's own SQL and PL/pgSQL functions, which policies often lean on. @param {PGlite} db @returns {Promise<{ schema: string, name: string, source: string, definer: boolean, anon: boolean, trigger: boolean, args: string }[]>} */
export async function readFunctions(db) {
  const { rows } = await db.query(`
    select n.nspname as schema, p.proname as name, coalesce(p.prosrc, '') as source, p.prosecdef as definer,
      has_function_privilege('anon', p.oid, 'execute') as anon, p.prorettype in ('trigger'::regtype, 'event_trigger'::regtype) as trigger, pg_get_function_identity_arguments(p.oid) as args
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ${OURS} and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`)
  return /** @type {any} */ (rows)
}
