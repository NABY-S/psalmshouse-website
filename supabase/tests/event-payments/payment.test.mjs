import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const root = new URL('../../', import.meta.url);
const sql = async (path) => readFile(new URL(path, root), 'utf8');
const event = '10000000-0000-0000-0000-000000000001';
const lateEvent = '10000000-0000-0000-0000-000000000002';
const freeEvent = '10000000-0000-0000-0000-000000000003';
const superAuth = '60000000-0000-0000-0000-000000000001';
const managerAuth = '60000000-0000-0000-0000-000000000002';
const editorAuth = '60000000-0000-0000-0000-000000000003';
const requestId = '70000000-0000-0000-0000-000000000001';
const reserveSql = 'SELECT public.reserve_event_registration($1,$2,$3,$4,$5::jsonb,$6,$7,$8) AS result';
const verifySql = 'SELECT public.record_verified_event_payment($1,$2,$3,$4,$5,$6) AS result';
const refundSql = 'SELECT public.request_event_refund($1,$2,$3,$4,$5) AS result';
const statusSql = 'SELECT public.record_event_refund_status($1,$2,$3,$4,$5,$6,$7) AS result';

async function setup() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
      AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    CREATE SCHEMA storage;
    CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean);
    CREATE TABLE storage.objects (id uuid DEFAULT gen_random_uuid(), bucket_id text);
  `);
  const schema = (await sql('schema.sql')).replace('create extension if not exists pgcrypto;', '');
  await db.exec(schema);
  await db.exec(`
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.events, public.registrations TO authenticated;
    GRANT INSERT ON public.registrations TO service_role;
    ALTER TABLE auth.users DISABLE TRIGGER on_auth_user_created;
    INSERT INTO auth.users (id, email) VALUES
      ('${superAuth}', 'super@example.test'),
      ('${managerAuth}', 'manager@example.test'),
      ('${editorAuth}', 'editor@example.test');
    ALTER TABLE auth.users ENABLE TRIGGER on_auth_user_created;
    INSERT INTO public.users (id, authentication_id, email, role, active) VALUES
      ('50000000-0000-0000-0000-000000000001', '${superAuth}', 'super@example.test', 'super_admin', true),
      ('50000000-0000-0000-0000-000000000002', '${managerAuth}', 'manager@example.test', 'event_admin', true),
      ('50000000-0000-0000-0000-000000000003', '${editorAuth}', 'editor@example.test', 'editor', true);
    INSERT INTO public.events (id, title, slug, start_datetime, end_datetime, is_paid, registration_fee, max_participants, status)
    VALUES ('${event}', 'Paid', 'paid', now(), now() + interval '1 day', true, 50, 20, 'published'),
           ('${lateEvent}', 'Late', 'late', now(), now() + interval '1 day', true, 10, 1, 'published'),
           ('${freeEvent}', 'Free', 'free', now(), now() + interval '1 day', false, 0, NULL, 'published'),
           ('10000000-0000-0000-0000-000000000004', 'Draft', 'draft', now(), now() + interval '1 day', false, 0, NULL, 'draft');
    SELECT public.create_event_registration('${event}', 'Legacy', 'legacy@example.test', '1', 'legacy-ref');
    UPDATE public.registrations SET created_at = now() - interval '5 minutes' WHERE payment_reference = 'legacy-ref';
    SELECT public.create_event_registration('${event}', 'Legacy Paid', 'legacy-paid@example.test', '1', 'legacy-paid-ref');
    UPDATE public.registrations SET registration_status = 'confirmed', payment_status = 'paid'
      WHERE payment_reference = 'legacy-paid-ref';
    SELECT public.create_event_registration('${freeEvent}', 'Free Legacy', 'free-legacy@example.test', '1', NULL);
  `);
  return { db, schema };
}

async function migrate(db) {
  for (const name of [
    '20261219233000_event_payment_foundations.sql',
    '20261219233100_event_payment_reservations.sql',
    '20261219233200_event_payment_refunds.sql',
    '20261219233300_event_payment_verification.sql',
    '20261219233400_event_payment_returns.sql',
  ]) await db.exec(await sql(`migrations/${name}`));
}

async function role(db, roleName, authId = '') {
  await db.exec(`RESET ROLE; SET ROLE ${roleName};`);
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [authId]);
}

test('database migrations preserve and protect event payments', async (t) => {
  const { db, schema } = await setup();
  try {
    await migrate(db);
    await t.test('legacy 30-minute reservation and free registration survive', async () => {
      const old = (await db.query(`
        SELECT reservation_expires_at = created_at + interval '30 minutes' AS preserved
        FROM public.registrations WHERE payment_reference = 'legacy-ref'
      `)).rows[0];
      assert.equal(old.preserved, true);
      assert.equal((await db.query("SELECT status FROM public.event_payments WHERE provider_reference = 'legacy-paid-ref'")).rows[0].status, 'review_required');
      assert.equal((await db.query(verifySql, ['legacy-paid-ref', 'legacy-tx', 5000, 'GHS', 'legacy-paid@example.test', 'test'])).rows[0].result.confirmed, true);
      assert.equal((await db.query("SELECT payment_status FROM public.registrations WHERE email = 'free-legacy@example.test'")).rows[0].payment_status, 'not_required');
      const free = (await db.query('SELECT public.create_event_registration($1,$2,$3,$4,NULL) AS result', [freeEvent, 'New Free', 'free@example.test', '1'])).rows[0].result;
      assert.equal(free.is_paid, false);
      assert.equal((await db.query('SELECT registration_status FROM public.registrations WHERE id = $1', [free.registration_id])).rows[0].registration_status, 'confirmed');
    });

    await t.test('payment return sessions bind a short-lived secret to an existing ledger payment', async () => {
      const flow = 'a'.repeat(32);
      const hash = 'b'.repeat(64);
      const create = 'SELECT public.begin_event_payment_return($1,$2,$3) AS result';
      const read = 'SELECT public.read_event_payment_return($1,$2) AS result';
      await role(db, 'service_role');
      assert.equal((await db.query(create, ['unknown-reference', flow, hash])).rows[0].result, false);
      assert.equal((await db.query(create, ['legacy-ref', flow, hash])).rows[0].result, true);
      assert.equal((await db.query(read, [flow, 'c'.repeat(64)])).rows[0].result, null);
      assert.equal((await db.query(read, [flow, hash])).rows[0].result.reference, 'legacy-ref');
      await assert.rejects(db.exec('SELECT * FROM public.event_payment_returns'), /permission denied/);
      await role(db, 'anon');
      await assert.rejects(db.query(read, [flow, hash]), /permission denied/);
      await role(db, 'authenticated', superAuth);
      await assert.rejects(db.query(read, [flow, hash]), /permission denied/);
      await db.exec("RESET ROLE; UPDATE public.event_payment_returns SET expires_at = now() - interval '1 second'");
      await role(db, 'service_role');
      assert.equal((await db.query(read, [flow, hash])).rows[0].result, null);
      await db.exec('RESET ROLE');
    });

    await t.test('role restrictions and re-running baseline schema', async () => {
      const before = (await db.query("SELECT pg_get_functiondef('public.create_event_registration(uuid,text,text,text,text)'::regprocedure) AS definition")).rows[0].definition;
      await db.exec(schema);
      const after = (await db.query("SELECT pg_get_functiondef('public.create_event_registration(uuid,text,text,text,text)'::regprocedure) AS definition")).rows[0].definition;
      assert.equal(after, before);
      await role(db, 'authenticated', editorAuth);
      await assert.rejects(db.exec("UPDATE public.events SET registration_fee = 99 WHERE slug = 'draft'"), /Only event administrators/);
      await db.exec("UPDATE public.events SET description = 'Editor change' WHERE slug = 'draft'");
      assert.equal((await db.query("SELECT description FROM public.events WHERE slug = 'draft'")).rows[0].description, 'Editor change');
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_payments')).rows[0].n, 0);
      await assert.rejects(db.query(refundSql, ['00000000-0000-0000-0000-000000000001', 1, 'x', 'refund-00', superAuth]), /permission denied/);
      await role(db, 'authenticated', managerAuth);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_payments')).rows[0].n, 2);
      await db.exec("UPDATE public.events SET registration_fee = 55 WHERE slug = 'draft'");
      await assert.rejects(db.query(refundSql, ['00000000-0000-0000-0000-000000000001', 1, 'x', 'refund-00', managerAuth]), /permission denied/);
      await role(db, 'authenticated', superAuth);
      await db.exec("UPDATE public.events SET registration_fee = 56 WHERE slug = 'draft'");
      await assert.rejects(db.query(refundSql, ['00000000-0000-0000-0000-000000000001', 1, 'x', 'refund-00', superAuth]), /permission denied/);
      await role(db, 'anon');
      await assert.rejects(db.exec('SELECT * FROM public.event_payments'), /permission denied/);
      await role(db, 'service_role');
      await assert.rejects(db.exec("UPDATE public.event_payments SET status = 'successful'"), /permission denied/);
      await assert.rejects(db.exec("UPDATE public.registrations SET payment_status = 'paid', registration_status = 'confirmed' WHERE payment_reference = 'legacy-ref'"), /verified payment ledger/);
      await assert.rejects(db.exec("UPDATE public.registrations SET payment_reference = NULL, payment_status = 'paid' WHERE payment_reference = 'legacy-ref'"), /immutable/);
      await assert.rejects(db.exec(`INSERT INTO public.registrations (event_id, participant_name, email) VALUES ('${event}', 'x', 'x@example.test')`), /permission denied/);
      await db.exec('RESET ROLE');
    });

    const args = [event, 'Buyer', 'buyer@example.test', '123',
      JSON.stringify([{ name: 'One', email: 'one@example.test' }, { name: 'Two', email: 'two@example.test' }]),
      'PH-purchase', 'test', requestId];
    let purchase;
    let paymentId;
    await t.test('15-minute reservation, idempotency, and immutable payment data', async () => {
      purchase = (await db.query(reserveSql, args)).rows[0].result;
      assert.equal(purchase.amount_subunits, 10000);
      assert.equal((await db.query('SELECT extract(epoch FROM reservation_expires_at - created_at)::int AS seconds FROM public.registrations WHERE id = $1', [purchase.registration_id])).rows[0].seconds, 900);
      assert.equal((await db.query(reserveSql, args)).rows[0].result.registration_id, purchase.registration_id);
      await assert.rejects(db.query(reserveSql, [...args.slice(0, 6), 'live', args[7]]), /cannot be reused/);
      await assert.rejects(db.query(reserveSql, [...args.slice(0, 4), JSON.stringify([{ name: 'Changed', email: 'one@example.test' }, { name: 'Two', email: 'two@example.test' }]), ...args.slice(5)]), /does not match/);
      await assert.rejects(db.query('UPDATE public.registrations SET email = $1 WHERE id = $2', ['changed@example.test', purchase.registration_id]), /immutable/);
      await assert.rejects(db.query('UPDATE public.event_payments SET amount = 1 WHERE registration_id = $1', [purchase.registration_id]), /immutable/);
      await assert.rejects(db.query('UPDATE public.event_payments SET payer_name = $1 WHERE registration_id = $2', ['Other', purchase.registration_id]), /immutable/);
      await assert.rejects(db.query(verifySql, ['PH-purchase', 'tx1', 9999, 'GHS', 'buyer@example.test', 'test']), /do not match/);
      await role(db, 'service_role');
      assert.equal((await db.query(verifySql, ['PH-purchase', 'tx1', 10000, 'GHS', 'buyer@example.test', 'test'])).rows[0].result.confirmed, true);
      await db.exec('RESET ROLE');
      paymentId = (await db.query('SELECT id FROM public.event_payments WHERE registration_id = $1', [purchase.registration_id])).rows[0].id;
      assert.equal((await db.query(verifySql, ['PH-purchase', 'tx1', 10000, 'GHS', 'buyer@example.test', 'test'])).rows[0].result.existing, true);
      await assert.rejects(db.query(reserveSql, args), /cannot be reused/);
    });

    await t.test('failed and abandoned reservations are not reused', async () => {
      const failedArgs = [event, 'Failed', 'failed@example.test', '1',
        JSON.stringify([{ name: 'Failed', email: 'failed@example.test' }]), 'PH-failed', 'test',
        '70000000-0000-0000-0000-000000000004'];
      await db.query(reserveSql, failedArgs);
      await role(db, 'service_role');
      await db.query('SELECT public.record_event_payment_initialization_failure($1)', ['PH-failed']);
      await db.exec('RESET ROLE');
      await assert.rejects(db.query(reserveSql, failedArgs), /cannot be reused/);
      const retryArgs = [...failedArgs.slice(0, 5), 'PH-retry', 'test', '70000000-0000-0000-0000-000000000005'];
      await db.query(reserveSql, retryArgs);
      await db.exec("UPDATE public.event_payments SET status = 'abandoned' WHERE provider_reference = 'PH-retry'");
      await assert.rejects(db.query(reserveSql, retryArgs), /cannot be reused/);
    });

    await t.test('paid tickets require a verified associated payment', async () => {
      const attendee = (await db.query('SELECT id FROM public.event_attendees WHERE registration_id = $1 ORDER BY full_name LIMIT 1', [purchase.registration_id])).rows[0].id;
      await assert.rejects(db.query('INSERT INTO public.event_tickets (registration_id, attendee_id) VALUES ($1,$2)', [purchase.registration_id, attendee]), /matching payment/);
      await db.query(`
        INSERT INTO public.event_tickets (registration_id, payment_id, attendee_id)
        SELECT registration_id, $2, id FROM public.event_attendees WHERE registration_id = $1
      `, [purchase.registration_id, paymentId]);
    });

    await t.test('two partial refunds and final full refund preserve ticket rules', async () => {
      const serviceQuery = async (statement, params) => {
        await role(db, 'service_role');
        try {
          return await db.query(statement, params);
        } finally {
          await db.exec('RESET ROLE');
        }
      };
      await assert.rejects(serviceQuery(refundSql, [paymentId, 1000, 'No', 'refund-00', managerAuth]), /Super Admin/);
      const request = async (amount, reference) => (await serviceQuery(refundSql, [paymentId, amount, 'Requested', reference, superAuth])).rows[0].result;
      const record = async (reference, id, amount, status) => (await serviceQuery(statusSql, [reference, id, amount, 'GHS', 'PH-purchase', status, 'webhook'])).rows[0].result;
      assert.equal((await request(1000, 'refund-06')).refund_type, 'partial');
      await record('refund-06', 'provider-6', 1000, 'failed');
      await assert.rejects(record('refund-06', 'provider-6', 1000, 'processed'), /reconciliation/);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM public.event_tickets WHERE registration_id = $1 AND status = 'valid'", [purchase.registration_id])).rows[0].n, 2);
      assert.equal((await request(2000, 'refund-01')).refund_type, 'partial');
      assert.equal((await request(2000, 'refund-01')).existing, true);
      await assert.rejects(request(1000, 'refund-01'), /already used/);
      await assert.rejects(request(2000, 'refund-02'), /still unresolved/);
      await assert.rejects(record('refund-01', 'provider-1', 1999, 'pending'), /do not match/);
      await assert.rejects(serviceQuery(statusSql, ['refund-01', 'provider-1', 2000, 'GHS', 'PH-purchase', 'pending', 'unknown']), /status source/);
      await record('refund-01', 'provider-1', 2000, 'pending');
      await record('refund-01', 'provider-1', 2000, 'processing');
      await assert.rejects(record('refund-01', 'provider-1', 2000, 'pending'), /backwards/);
      await record('refund-01', 'provider-1', 2000, 'processed');
      assert.equal((await request(3000, 'refund-02')).refund_type, 'partial');
      await record('refund-02', 'provider-2', 3000, 'processed');
      assert.equal((await db.query("SELECT count(*)::int AS n FROM public.event_tickets WHERE registration_id = $1 AND status = 'valid'", [purchase.registration_id])).rows[0].n, 2);
      await assert.rejects(request(5001, 'refund-03'), /exceeds/);
      assert.equal((await request(5000, 'refund-04')).refund_type, 'full');
      await record('refund-04', 'provider-4', 5000, 'pending');
      assert.equal((await db.query("SELECT count(*)::int AS n FROM public.event_tickets WHERE registration_id = $1 AND status = 'valid'", [purchase.registration_id])).rows[0].n, 2);
      await record('refund-04', 'provider-4', 5000, 'processed');
      assert.equal((await record('refund-04', 'provider-4', 5000, 'processed')).existing, true);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM public.event_tickets WHERE registration_id = $1 AND status = 'refunded'", [purchase.registration_id])).rows[0].n, 2);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM public.event_payment_audit WHERE action = 'refund_status_changed' AND actor_auth_id IS NOT NULL")).rows[0].n, 0);
      assert.equal((await db.query("SELECT details->>'source' AS source FROM public.event_payment_audit WHERE action = 'refund_status_changed' LIMIT 1")).rows[0].source, 'webhook');
      assert.equal((await db.query("SELECT actor_auth_id FROM public.event_payment_audit WHERE action = 'refund_requested' AND payment_id = $1 LIMIT 1", [paymentId])).rows[0].actor_auth_id, superAuth);
      assert.equal((await db.query(verifySql, ['PH-purchase', 'tx1', 10000, 'GHS', 'buyer@example.test', 'test'])).rows[0].result.confirmed, false);
    });

    await t.test('late payment is review-required and refundable', async () => {
      const lateArgs = [lateEvent, 'Late Buyer', 'late@example.test', '1', JSON.stringify([{ name: 'Late', email: 'late@example.test' }]), 'PH-late', 'test', '70000000-0000-0000-0000-000000000002'];
      const late = (await db.query(reserveSql, lateArgs)).rows[0].result;
      await db.query("UPDATE public.registrations SET reservation_expires_at = now() - interval '1 minute' WHERE id = $1", [late.registration_id]);
      await assert.rejects(db.query(reserveSql, lateArgs), /cannot be reused/);
      await db.query(reserveSql, [lateEvent, 'Other', 'other@example.test', '1', JSON.stringify([{ name: 'Other', email: 'other@example.test' }]), 'PH-other', 'test', '70000000-0000-0000-0000-000000000003']);
      assert.equal((await db.query(verifySql, ['PH-late', 'tx-late', 1000, 'GHS', 'late@example.test', 'test'])).rows[0].result.status, 'review_required');
      const id = (await db.query('SELECT id FROM public.event_payments WHERE registration_id = $1', [late.registration_id])).rows[0].id;
      const attendee = (await db.query('SELECT id FROM public.event_attendees WHERE registration_id = $1', [late.registration_id])).rows[0].id;
      await assert.rejects(db.query('INSERT INTO public.event_tickets (registration_id, payment_id, attendee_id) VALUES ($1,$2,$3)', [late.registration_id, id, attendee]), /confirmed payment/);
      assert.equal((await db.query(refundSql, [id, 1000, 'Late', 'refund-05', superAuth])).rows[0].result.refund_type, 'full');
      await db.query(statusSql, ['refund-05', 'provider-5', 1000, 'GHS', 'PH-late', 'processed', 'reconciliation']);
      assert.equal((await db.query('SELECT status FROM public.event_payments WHERE id = $1', [id])).rows[0].status, 'refunded');
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_tickets WHERE registration_id = $1', [late.registration_id])).rows[0].n, 0);
    });

    await t.test('deleting event retains financial history', async () => {
      await db.exec("INSERT INTO public.event_payment_webhooks (event_fingerprint, event_type, provider_reference, status) VALUES ('event-1', 'charge.success', 'PH-purchase', 'processed')");
      await role(db, 'authenticated', managerAuth);
      try {
        await db.query('DELETE FROM public.events WHERE id = $1', [event]);
      } finally {
        await db.exec('RESET ROLE');
      }
      assert.equal((await db.query('SELECT event_id FROM public.registrations WHERE id = $1', [purchase.registration_id])).rows[0].event_id, null);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_refunds WHERE payment_id = $1', [paymentId])).rows[0].n, 4);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_tickets WHERE registration_id = $1', [purchase.registration_id])).rows[0].n, 2);
      assert.ok((await db.query('SELECT count(*)::int AS n FROM public.event_payment_audit WHERE payment_id = $1', [paymentId])).rows[0].n > 0);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM public.event_payment_webhooks WHERE event_fingerprint = 'event-1'")).rows[0].n, 1);
      await assert.rejects(db.query('DELETE FROM public.registrations WHERE id = $1', [purchase.registration_id]), /foreign key/i);
    });
  } finally {
    await db.close();
  }
});

test('historical backfill is atomic if new incomplete data appears', async () => {
  const { db } = await setup();
  try {
    await db.exec(await sql('migrations/20261219233000_event_payment_foundations.sql'));
    await db.exec(`INSERT INTO public.registrations (
      event_id, participant_name, email, phone, registration_status, payment_status, payment_reference
    ) VALUES ('${event}', 'Incomplete', 'incomplete@example.test', '1', 'pending', 'pending', 'incomplete-ref')`);
    await assert.rejects(db.exec(await sql('migrations/20261219233100_event_payment_reservations.sql')), /incomplete amounts/);
    await db.exec('ROLLBACK');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM public.event_payments')).rows[0].n, 0);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM public.registrations WHERE payment_reference = 'incomplete-ref'")).rows[0].n, 1);
  } finally {
    await db.close();
  }
});

test('incomplete historical payment preflight rolls back', async () => {
  const { db } = await setup();
  try {
    await db.exec("UPDATE public.registrations SET payment_amount = NULL WHERE payment_reference = 'legacy-ref'");
    await assert.rejects(db.exec(await sql('migrations/20261219233000_event_payment_foundations.sql')), /incomplete financial/);
    await db.exec('ROLLBACK');
    assert.equal((await db.query("SELECT to_regclass('public.event_payments') AS relation")).rows[0].relation, null);
    assert.equal((await db.query("SELECT payment_amount FROM public.registrations WHERE payment_reference = 'legacy-ref'")).rows[0].payment_amount, null);
  } finally {
    await db.close();
  }
});
