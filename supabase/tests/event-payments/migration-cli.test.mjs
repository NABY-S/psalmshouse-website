import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import EmbeddedPostgres from 'embedded-postgres';

const root = new URL('../../', import.meta.url);
const sql = async path => readFile(new URL(path, root), 'utf8');

test('Supabase CLI installs fresh and reconciled legacy migrations locally', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'psalmshouse-migration-test-'));
  let server;
  const clients = [];
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: directory,
      TMPDIR: directory,
      DO_NOT_TRACK: '1',
      SUPABASE_TELEMETRY_DISABLED: 'true',
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost',
    };
    const cli = spawnSync('supabase', ['--version'], { env, encoding: 'utf8' });
    if (cli.error?.code === 'ENOENT') return t.skip('Supabase CLI is not installed');
    if (cli.error) throw cli.error;
    assert.equal(cli.status, 0, cli.stderr);

    const current = join(directory, 'current');
    const historical = join(directory, 'historical');
    const historicalOnly = join(directory, 'historical-only');
    const historicalGrant = join(directory, 'historical-grant');
    for (const workspace of [current, historical, historicalOnly, historicalGrant]) {
      await mkdir(join(workspace, 'supabase', 'migrations'), { recursive: true });
      await copyFile(new URL('config.toml', root), join(workspace, 'supabase', 'config.toml'));
    }
    for (const name of await readdir(new URL('migrations/', root))) {
      if (name.endsWith('.sql')) {
        await copyFile(new URL(`migrations/${name}`, root), join(current, 'supabase', 'migrations', name));
      }
    }
    for (const workspace of [historical, historicalOnly]) {
      await copyFile(new URL('migration-history/20261212_consultation_bookings.sql', root),
        join(workspace, 'supabase', 'migrations', '20261212_consultation_bookings.sql'));
    }
    await copyFile(new URL('migrations/20261212181000_consultation_client_cancellation.sql', root),
      join(historical, 'supabase', 'migrations', '20261212181000_consultation_client_cancellation.sql'));
    await copyFile(new URL('migration-history/20261212_grant_service_role_users_select.sql', root),
      join(historicalGrant, 'supabase', 'migrations', '20261212_grant_service_role_users_select.sql'));

    const listener = createServer();
    await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = listener.address().port;
    await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    const password = randomBytes(24).toString('hex');
    server = new EmbeddedPostgres({
      databaseDir: join(directory, 'postgres'), port, user: 'postgres', password,
      persistent: false, autoRehydrateSymlinks: true, postgresFlags: ['-h', '127.0.0.1'],
      onLog: () => {}, onError: error => console.error(error),
    });
    await server.initialise();
    await server.start();
    const fresh = server.getPgClient('postgres', '127.0.0.1');
    clients.push(fresh);
    await fresh.connect();
    assert.match((await fresh.query('SHOW server_version')).rows[0].server_version, /^17\.12(?:\D|$)/);
    await fresh.query('CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS');
    await fresh.query('CREATE DATABASE legacy');
    await fresh.query('CREATE DATABASE legacy_only');
    await fresh.query('CREATE DATABASE legacy_grant');
    const legacy = server.getPgClient('legacy', '127.0.0.1');
    clients.push(legacy);
    await legacy.connect();
    const legacyOnly = server.getPgClient('legacy_only', '127.0.0.1');
    clients.push(legacyOnly);
    await legacyOnly.connect();
    const legacyGrant = server.getPgClient('legacy_grant', '127.0.0.1');
    clients.push(legacyGrant);
    await legacyGrant.connect();
    for (const db of [fresh, legacy, legacyOnly, legacyGrant]) {
      await db.query(`
        CREATE SCHEMA auth;
        CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb);
        CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
          AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
        CREATE SCHEMA storage;
        CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
        CREATE TABLE storage.objects (id uuid DEFAULT gen_random_uuid(), bucket_id text);
      `);
      await db.query((await sql('schema.sql')).replace('create extension if not exists pgcrypto;', ''));
    }

    function push(workspace, database, expected, includeAll = false) {
      const url = `postgresql://postgres:${password}@127.0.0.1:${port}/${database}?sslmode=disable`;
      const args = [
        'db', 'push', `--remote=${url}`, '--workdir', workspace, '--skip-vault', '--yes',
      ];
      if (includeAll) args.push('--include-all');
      const result = spawnSync('supabase', args, { env, encoding: 'utf8', timeout: 45000 });
      if (result.error) throw result.error;
      const output = (result.stdout + result.stderr).replaceAll(password, '[local password]');
      assert.equal(result.status, expected, output);
      return output;
    }

    async function snapshot(db) {
      const history = (await db.query('SELECT version, name, statements FROM supabase_migrations.schema_migrations ORDER BY version')).rows;
      const objects = (await db.query(`
        SELECT 'table' AS kind, c.relname AS name,
          jsonb_build_array(c.relrowsecurity, c.relforcerowsecurity, c.relacl::text) AS definition
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname IN (
          'users', 'consultation_types', 'consultation_settings', 'consultation_availability',
          'consultation_bookings', 'consultation_rate_limits'
        ) AND c.relkind = 'r'
        UNION ALL
        SELECT 'column', c.relname || '.' || a.attname,
          jsonb_build_array(format_type(a.atttypid, a.atttypmod), a.attnotnull,
            a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid), a.attacl::text)
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = 'public' AND c.relname LIKE 'consultation\\_%' ESCAPE '\\'
          AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        UNION ALL
        SELECT 'constraint', c.relname || '.' || k.conname, to_jsonb(pg_get_constraintdef(k.oid))
        FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname LIKE 'consultation\\_%' ESCAPE '\\'
        UNION ALL
        SELECT 'index', c.relname || '.' || i.relname, to_jsonb(pg_get_indexdef(i.oid))
        FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname LIKE 'consultation\\_%' ESCAPE '\\'
        UNION ALL
        SELECT 'trigger', c.relname || '.' || t.tgname,
          jsonb_build_array(pg_get_triggerdef(t.oid), t.tgenabled)
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname LIKE 'consultation\\_%' ESCAPE '\\' AND NOT t.tgisinternal
        UNION ALL
        SELECT 'policy', tablename || '.' || policyname,
          jsonb_build_array(roles, cmd, qual, with_check)
        FROM pg_policies WHERE schemaname = 'public' AND tablename LIKE 'consultation\\_%' ESCAPE '\\'
        UNION ALL
        SELECT 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
          jsonb_build_array(pg_get_functiondef(p.oid), p.proacl::text)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE '%consultation%' AND p.prokind = 'f'
        ORDER BY kind, name
      `)).rows;
      const data = (await db.query(`
        SELECT
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM public.consultation_types t) AS types,
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM public.consultation_settings t) AS settings,
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM public.consultation_availability t) AS availability,
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM public.consultation_bookings t) AS bookings,
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) FROM public.consultation_rate_limits t) AS rate_limits
      `)).rows;
      return { history, objects, data };
    }

    async function rejectsWithoutChanges(db, pattern) {
      const before = await snapshot(db);
      await assert.rejects(db.query(await sql('reconcile-consultation-history.sql')), pattern);
      await db.query('ROLLBACK');
      assert.deepEqual(await snapshot(db), before);
    }

    push(current, 'postgres', 0);
    push(current, 'postgres', 0);
    const inspectionSql = await sql('inspect-migration-state.sql');
    const freshBeforeInspection = await snapshot(fresh);
    const freshInspection = await fresh.query(inspectionSql);
    const freshReport = freshInspection.find(result => result.fields?.some(field => field.name === 'markers_checked'));
    assert.ok(freshReport);
    assert.deepEqual(freshReport.rows.filter(row => !row.recorded || row.markers_present !== row.markers_checked), []);
    await fresh.query(inspectionSql);
    assert.deepEqual(await snapshot(fresh), freshBeforeInspection);
    const indexDefinition = (await fresh.query(
      "SELECT pg_get_indexdef('public.event_payment_returns_expiry_idx'::regclass) AS definition",
    )).rows[0].definition;
    await fresh.query('DROP INDEX public.event_payment_returns_expiry_idx');
    const partialBeforeInspection = await snapshot(fresh);
    const partialInspection = await fresh.query(inspectionSql);
    const partialReport = partialInspection.find(result => result.fields?.some(field => field.name === 'markers_checked'));
    assert.match(partialReport.rows.find(row => row.version === '20261219233400').assessment, /missing inspected markers/);
    assert.deepEqual(await snapshot(fresh), partialBeforeInspection);
    await fresh.query(indexDefinition);
    await assert.rejects(legacyOnly.query(await sql('reconcile-consultation-history.sql')), /supabase_migrations/);
    await legacyOnly.query('ROLLBACK');
    await legacyGrant.query(await sql('migration-history/20261212_consultation_bookings.sql'));
    push(historicalGrant, 'legacy_grant', 0);
    push(historical, 'legacy', 0);
    const grantStatements = (await legacyGrant.query(
      "SELECT name, statements FROM supabase_migrations.schema_migrations WHERE version = '20261212'",
    )).rows[0];
    assert.equal(grantStatements.name, 'grant_service_role_users_select');
    await legacyGrant.query(await sql('reconcile-consultation-history.sql'));
    await legacyGrant.query(await sql('reconcile-consultation-history.sql'));
    assert.deepEqual((await legacyGrant.query(
      "SELECT statements FROM supabase_migrations.schema_migrations WHERE version = '20261212000200'",
    )).rows[0].statements, grantStatements.statements);
    push(current, 'legacy_grant', 0);
    await fresh.query(await sql('reconcile-consultation-history.sql'));
    const freshStatements = (await fresh.query(
      "SELECT statements FROM supabase_migrations.schema_migrations WHERE version = '20261212000100'",
    )).rows[0].statements;
    await fresh.query("UPDATE supabase_migrations.schema_migrations SET statements = ARRAY['unexpected'] WHERE version = '20261212000100'");
    await rejectsWithoutChanges(fresh, /Reconciled consultation statements do not match/);
    await fresh.query("UPDATE supabase_migrations.schema_migrations SET statements = $1 WHERE version = '20261212000100'", [freshStatements]);
    await fresh.query('REVOKE SELECT ON public.users FROM service_role');
    await rejectsWithoutChanges(fresh, /original direct service_role SELECT grant.*missing/);
    assert.equal((await fresh.query("SELECT has_table_privilege('service_role', 'public.users', 'SELECT') AS allowed")).rows[0].allowed, false);
    await fresh.query('GRANT SELECT ON public.users TO service_role');
    push(historicalOnly, 'legacy_only', 0);
    assert.match(push(current, 'legacy_only', 1, true), /migration versions not found|Legacy consultation migration history must be reconciled/i);
    assert.deepEqual((await legacyOnly.query('SELECT version FROM supabase_migrations.schema_migrations')).rows, [{ version: '20261212' }]);
    const old = (await legacy.query(
      "SELECT name, statements FROM supabase_migrations.schema_migrations WHERE version = '20261212'",
    )).rows[0];
    assert.equal(old.name, 'consultation_bookings');
    assert.ok(old.statements.length);
    await legacy.query("INSERT INTO public.consultation_types (name, description, duration_minutes, sort_order) VALUES ('Preserved custom type', 'Custom', 30, 99)");
    assert.match(push(current, 'legacy', 1), /migration versions not found|migration files to be inserted/i);
    await legacy.query("UPDATE supabase_migrations.schema_migrations SET statements = array_append(statements, '-- unexpected') WHERE version = '20261212'");
    await rejectsWithoutChanges(legacy, /Legacy consultation statements do not match/);
    await legacy.query("UPDATE supabase_migrations.schema_migrations SET statements = $1 WHERE version = '20261212'", [old.statements]);
    assert.equal((await legacy.query("SELECT has_table_privilege('service_role', 'public.users', 'SELECT') AS allowed")).rows[0].allowed, false);
    await rejectsWithoutChanges(legacy, /original direct service_role SELECT grant.*missing/);
    assert.equal((await legacy.query("SELECT has_table_privilege('service_role', 'public.users', 'SELECT') AS allowed")).rows[0].allowed, false);
    assert.equal((await legacy.query("SELECT name FROM supabase_migrations.schema_migrations WHERE version = '20261212'")).rows[0].name, 'consultation_bookings');
    await legacy.query('GRANT SELECT ON public.users TO service_role');
    await legacy.query("UPDATE public.consultation_types SET name = 'Initial Discovery' WHERE name = 'Initial Discovery Call'");
    const legacyBeforeInspection = await snapshot(legacy);
    const legacyInspection = await legacy.query(inspectionSql);
    const legacyReport = legacyInspection.find(result => result.fields?.some(field => field.name === 'markers_checked'));
    assert.equal(legacyReport.rows.find(row => row.version === '20261212000100').recorded, false);
    assert.deepEqual(await snapshot(legacy), legacyBeforeInspection);
    await rejectsWithoutChanges(legacy, /Consultation data does not establish/);
    await legacy.query("UPDATE public.consultation_types SET name = 'Initial Discovery Call' WHERE name = 'Initial Discovery'");

    async function rejectsChangedSchema() {
      await rejectsWithoutChanges(legacy, /Consultation SQL effects do not match/);
      assert.equal((await legacy.query("SELECT name FROM supabase_migrations.schema_migrations WHERE version = '20261212'")).rows[0].name, 'consultation_bookings');
    }
    const originalFunction = (await legacy.query("SELECT pg_get_functiondef('public.touch_consultation_updated_at()'::regprocedure) AS definition")).rows[0].definition;
    await legacy.query('CREATE OR REPLACE FUNCTION public.touch_consultation_updated_at() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$ BEGIN RETURN NEW; END $$');
    await rejectsChangedSchema();
    await legacy.query(originalFunction);
    await legacy.query('ALTER TABLE public.consultation_types DISABLE ROW LEVEL SECURITY');
    await rejectsChangedSchema();
    await legacy.query('ALTER TABLE public.consultation_types ENABLE ROW LEVEL SECURITY');
    await legacy.query('ALTER TABLE public.consultation_bookings DISABLE TRIGGER consultation_bookings_touch');
    await rejectsChangedSchema();
    await legacy.query('ALTER TABLE public.consultation_bookings ENABLE TRIGGER consultation_bookings_touch');
    await legacy.query('ALTER POLICY consultation_types_public_read ON public.consultation_types RENAME TO changed_policy');
    await rejectsChangedSchema();
    await legacy.query('ALTER POLICY changed_policy ON public.consultation_types RENAME TO consultation_types_public_read');
    await legacy.query('REVOKE SELECT ON public.consultation_types FROM anon');
    await rejectsWithoutChanges(legacy, /Required direct table grant is missing/);
    await legacy.query('GRANT SELECT ON public.consultation_types TO anon');
    await legacy.query('REVOKE EXECUTE ON FUNCTION public.check_consultation_rate_limit(text) FROM service_role');
    await rejectsWithoutChanges(legacy, /Consultation function permissions do not match/);
    await legacy.query('GRANT EXECUTE ON FUNCTION public.check_consultation_rate_limit(text) TO service_role');
    await legacy.query("UPDATE public.consultation_settings SET administrator_email = 'changed@example.test'");
    await rejectsWithoutChanges(legacy, /Consultation data does not establish/);
    await legacy.query("UPDATE public.consultation_settings SET administrator_email = 'info@psalmshouse.com'");
    const schemaState = `
      SELECT 'table' AS kind, c.relname AS name, c.relrowsecurity::text AS definition
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname LIKE 'consultation\\_%' ESCAPE '\\' AND c.relkind = 'r'
      UNION ALL
      SELECT 'constraint', c.relname || '.' || k.conname, pg_get_constraintdef(k.oid)
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname LIKE 'consultation\\_%' ESCAPE '\\'
      UNION ALL
      SELECT 'trigger', c.relname || '.' || t.tgname, pg_get_triggerdef(t.oid)
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname LIKE 'consultation\\_%' ESCAPE '\\' AND NOT t.tgisinternal
      UNION ALL
      SELECT 'policy', tablename || '.' || policyname, coalesce(qual, '') || '|' || coalesce(with_check, '')
      FROM pg_policies WHERE schemaname = 'public' AND tablename LIKE 'consultation\\_%' ESCAPE '\\'
      ORDER BY kind, name
    `;
    const before = (await legacy.query(schemaState)).rows;
    assert.ok(before.length);
    await legacy.query(await sql('reconcile-consultation-history.sql'));
    await legacy.query(await sql('reconcile-consultation-history.sql'));
    assert.equal((await legacy.query("SELECT description FROM public.consultation_types WHERE name = 'Preserved custom type'")).rows[0].description, 'Custom');
    assert.deepEqual((await legacy.query(schemaState)).rows, before);
    assert.equal((await legacy.query("SELECT has_table_privilege('service_role', 'public.users', 'SELECT') AS allowed")).rows[0].allowed, true);
    assert.deepEqual((await legacy.query(
      "SELECT statements FROM supabase_migrations.schema_migrations WHERE version = '20261212000100'",
    )).rows[0].statements, old.statements);
    push(current, 'legacy', 0);
    push(current, 'legacy', 0);
    const versions = 'SELECT version FROM supabase_migrations.schema_migrations ORDER BY version';
    assert.deepEqual((await legacy.query(versions)).rows, (await fresh.query(versions)).rows);
  } finally {
    await Promise.all(clients.map(client => client.end()));
    if (server) await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
