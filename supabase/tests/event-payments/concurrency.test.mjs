import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import EmbeddedPostgres from 'embedded-postgres';

const root = new URL('../../', import.meta.url);
const sql = async (path) => readFile(new URL(path, root), 'utf8');
const historicalMigrations = [
  '20261212000000_check_legacy_consultation_history.sql',
  '20261212000100_consultation_bookings.sql',
  '20261212000200_grant_service_role_users_select.sql',
  '20261212181000_consultation_client_cancellation.sql',
  '20261215170000_admin_notifications_and_contact_enquiries.sql',
  '20261219220000_repair_admin_notifications_and_contact_enquiries.sql',
];
const paymentMigrations = [
  '20261219233000_event_payment_foundations.sql',
  '20261219233100_event_payment_reservations.sql',
  '20261219233200_event_payment_refunds.sql',
  '20261219233300_event_payment_verification.sql',
  '20261219233400_event_payment_returns.sql',
];

test('archived migration contents and ordered unique versions are preserved', async () => {
  const names = (await readdir(new URL('migrations/', root))).filter(name => name.endsWith('.sql')).sort();
  const expected = [...historicalMigrations, ...paymentMigrations];
  assert.deepEqual(names, [...expected].sort());
  const versions = names.map(name => {
    const match = name.match(/^(\d{14})_.+\.sql$/);
    assert.ok(match, `Invalid migration filename: ${name}`);
    return match[1];
  });
  assert.equal(new Set(versions).size, versions.length);
  assert.deepEqual(versions, [...versions].sort());
  assert.equal(await sql(`migrations/${historicalMigrations[1]}`), await sql('migration-history/20261212_consultation_bookings.sql'));
  assert.equal(await sql(`migrations/${historicalMigrations[2]}`), await sql('migration-history/20261212_grant_service_role_users_select.sql'));
  const payments = paymentMigrations.map(name => name.split('_')[0]);
  assert.deepEqual(payments, [...payments].sort());
  assert.equal(new Set(payments).size, payments.length);
  assert.ok(payments[0] > '20261219220000');
});

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function expectLockWait(observer, pid) {
  for (let i = 0; i < 100; i++) {
    const result = await observer.query('SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (result.rows[0]?.wait_event_type === 'Lock') return;
    await sleep(30);
  }
  throw new Error('Second transaction did not wait for the expected database lock.');
}

test('real PostgreSQL serializes refunds and reservations', { timeout: 90000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'psalmshouse-pg-test-'));
  const server = new EmbeddedPostgres({
    databaseDir: directory,
    port: await freePort(),
    user: 'postgres',
    password: randomBytes(24).toString('hex'),
    persistent: false,
    autoRehydrateSymlinks: true,
    postgresFlags: ['-h', '127.0.0.1'],
    onLog: () => {},
    onError: (error) => console.error(error),
  });
  let started = false;
  const clients = [];
  try {
    await server.initialise();
    await server.start();
    started = true;
    for (let i = 0; i < 3; i++) {
      const client = server.getPgClient('postgres', '127.0.0.1');
      await client.connect();
      clients.push(client);
    }
    const [db, first, second] = clients;
    await db.query(`
      CREATE ROLE anon NOLOGIN;
      CREATE ROLE authenticated NOLOGIN;
      CREATE ROLE service_role NOLOGIN BYPASSRLS;
      CREATE SCHEMA auth;
      CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
        AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      CREATE SCHEMA storage;
      CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
      CREATE TABLE storage.objects (id uuid DEFAULT gen_random_uuid(), bucket_id text);
    `);
    await db.query((await sql('schema.sql')).replace('create extension if not exists pgcrypto;', ''));
    await db.query(`
      CREATE SCHEMA supabase_migrations;
      CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
    `);
    const guard = await sql(`migrations/${historicalMigrations[0]}`);
    const reconciliation = await sql('reconcile-consultation-history.sql');
    await db.query(guard);
    await db.query(`
      BEGIN;
      CREATE FUNCTION public.touch_consultation_updated_at() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
    `);
    await assert.rejects(db.query(guard), /Existing consultation objects have no recorded consultation migration/);
    await db.query('ROLLBACK');
    await db.query(await sql(`migrations/${historicalMigrations[1]}`));
    await assert.rejects(db.query(guard), /Existing consultation objects have no recorded consultation migration/);
    await db.query(`
      UPDATE public.consultation_settings SET administrator_email = 'preserved@example.test';
      INSERT INTO supabase_migrations.schema_migrations VALUES
        ('20261212', ARRAY['original consultation migration'], 'grant_service_role_users_select');
    `);
    await assert.rejects(db.query(guard), /Legacy consultation migration history must be reconciled/);
    await assert.rejects(db.query(reconciliation), /Legacy grant statements do not match/);
    await db.query('ROLLBACK');
    assert.equal((await db.query("SELECT name FROM supabase_migrations.schema_migrations WHERE version = '20261212'")).rows[0].name, 'grant_service_role_users_select');
    await db.query("UPDATE supabase_migrations.schema_migrations SET name = 'consultation_bookings' WHERE version = '20261212'");
    await assert.rejects(db.query(reconciliation), /Legacy consultation statements do not match/);
    await db.query('ROLLBACK');
    await db.query("UPDATE supabase_migrations.schema_migrations SET version = '20261212000100' WHERE version = '20261212'");
    await db.query(await sql(`migrations/${historicalMigrations[2]}`));
    assert.equal((await db.query("SELECT administrator_email FROM public.consultation_settings")).rows[0].administrator_email, 'preserved@example.test');
    assert.equal((await db.query("SELECT has_table_privilege('service_role', 'public.users', 'SELECT') AS allowed")).rows[0].allowed, true);
    await db.query(guard);
    for (const name of historicalMigrations.slice(3)) await db.query(await sql(`migrations/${name}`));
    await db.query(`
      INSERT INTO auth.users (id, email) VALUES ('60000000-0000-0000-0000-000000000001', 'super@example.test');
      INSERT INTO public.events (id, title, slug, start_datetime, end_datetime, is_paid, registration_fee, max_participants, status)
      VALUES ('10000000-0000-0000-0000-000000000001', 'Refund', 'refund', now(), now() + interval '1 day', true, 100, 10, 'published'),
             ('10000000-0000-0000-0000-000000000002', 'Capacity', 'capacity', now(), now() + interval '1 day', true, 10, 1, 'published');
    `);
    for (const name of paymentMigrations) await db.query(await sql(`migrations/${name}`));

    await db.query("SELECT public.create_event_registration('10000000-0000-0000-0000-000000000001','Buyer','buyer@example.test','1','PH-refund')");
    await db.query("SELECT public.record_verified_event_payment('PH-refund','tx-refund',10000,'GHS','buyer@example.test','test')");
    const paymentId = (await db.query("SELECT id FROM public.event_payments WHERE provider_reference = 'PH-refund'")).rows[0].id;
    const refund = 'SELECT public.request_event_refund($1,$2,$3,$4,$5)';
    await first.query('BEGIN');
    await second.query('BEGIN');
    await first.query(refund, [paymentId, 7000, 'First', 'refund-first', '60000000-0000-0000-0000-000000000001']);
    const competingRefund = assert.rejects(
      second.query(refund, [paymentId, 4000, 'Second', 'refund-second', '60000000-0000-0000-0000-000000000001']),
      /still unresolved/,
    );
    await expectLockWait(db, second.processID);
    await first.query('COMMIT');
    await competingRefund;
    await second.query('ROLLBACK');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_refunds WHERE payment_id = $1', [paymentId])).rows[0].n, 1);

    const reserve = 'SELECT public.create_event_registration($1,$2,$3,$4,$5)';
    const eventId = '10000000-0000-0000-0000-000000000002';
    await first.query('BEGIN');
    await second.query('BEGIN');
    await first.query(reserve, [eventId, 'First', 'first@example.test', '1', 'PH-first']);
    const competingReservation = assert.rejects(
      second.query(reserve, [eventId, 'Second', 'second@example.test', '1', 'PH-second']),
      /not have enough available places/,
    );
    await expectLockWait(db, second.processID);
    await first.query('COMMIT');
    await competingReservation;
    await second.query('ROLLBACK');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public.registrations WHERE event_id = $1', [eventId])).rows[0].n, 1);
  } finally {
    await Promise.all(clients.map((client) => client.end()));
    await server.stop();
    if (!started) await rm(directory, { recursive: true, force: true });
  }
});
