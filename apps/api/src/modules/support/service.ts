import type { Db } from '../../db/pool.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { notFound } from '../../lib/errors.js';
import { queueNotification } from '../../lib/notify.js';
import { assertTransition, SUPPORT_CASE } from '../../lib/state.js';

const isAgent = (a: Actor) => a.role === 'support_agent' || a.role === 'marketplace_admin';

async function loadCase(db: Db, a: Actor, id: string, forUpdate = false) {
  const { rows } = await db.query(`SELECT * FROM support_cases WHERE id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`, [id]);
  const c = rows[0];
  if (!c || (!isAgent(a) && c.customer_id !== a.actorId)) throw notFound('Support case');
  return c;
}

/** Customers never see internal notes; agents see everything. */
export async function caseDetail(a: Actor, id: string) {
  const c = await loadCase(pool, a, id);
  const { rows } = await pool.query(
    `SELECT m.id, m.body, m.internal, m.created_at, u.full_name AS author, u.role AS author_role FROM support_messages m JOIN users u ON u.id = m.author_id
      WHERE m.case_id = $1 AND ($2 OR NOT m.internal) ORDER BY m.id`,
    [id, isAgent(a)],
  );
  const order = c.order_id
    ? (await pool.query('SELECT id, number, status, total_cents::int FROM orders WHERE id = $1', [c.order_id])).rows[0]
    : null;
  return { ...c, order, messages: rows };
}

export async function addMessage(a: Actor, caseId: string, body: string, internal: boolean) {
  await withTransaction(async (db) => {
    const c = await loadCase(db, a, caseId, true);
    await db.query('INSERT INTO support_messages (case_id, author_id, internal, body) VALUES ($1, $2, $3, $4)', [
      caseId,
      a.actorId,
      internal && isAgent(a),
      body,
    ]);
    // A customer reply reopens a case waiting on them; an agent reply (not a note) waits for the customer.
    const next = !isAgent(a)
      ? c.status === 'waiting_customer' || c.status === 'resolved'
        ? 'open'
        : c.status
      : internal || c.status === 'resolved' || c.status === 'escalated'
        ? c.status
        : 'waiting_customer';
    if (next !== c.status) assertTransition(SUPPORT_CASE, 'case', c.status, next);
    await db.query('UPDATE support_cases SET status = $2, updated_at = now(), assigned_to = coalesce(assigned_to, $3) WHERE id = $1', [
      caseId,
      next,
      isAgent(a) ? a.actorId : null,
    ]);
    if (isAgent(a) && !internal)
      await queueNotification(db, {
        userId: c.customer_id,
        template: 'support.reply',
        subject: `Reply on case ${c.number}`,
        body: 'Our support team replied to your case. Sign in to MarketSphere to read it.',
        dedupeKey: `support-reply:${caseId}:${Date.now()}`,
      });
  });
}

export async function setCaseStatus(a: Actor, caseId: string, status: string, resolution?: string) {
  return withTransaction(async (db) => {
    const c = await loadCase(db, a, caseId, true);
    assertTransition(SUPPORT_CASE, 'case', c.status, status);
    await db.query('UPDATE support_cases SET status = $2, resolution = coalesce($3, resolution), updated_at = now() WHERE id = $1', [
      caseId,
      status,
      resolution ?? null,
    ]);
    await recordAudit(db, a, {
      action: `case.${status}`,
      entityType: 'support_case',
      entityId: caseId,
      before: { status: c.status },
      after: { status, resolution },
    });
  });
}
