import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { sendData } from '../../lib/http.js';
import { validate } from '../../middleware/validate.js';

export const meRoutes = Router();

meRoutes.get('/profile', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.full_name AS name, u.phone, u.role, u.mfa_enabled,
            s.id AS seller_id, s.display_name AS seller_name, s.status AS seller_status,
            coalesce((SELECT json_agg(json_build_object('id', w.id, 'code', w.code, 'name', w.name) ORDER BY w.code)
                        FROM warehouse_staff ws JOIN warehouses w ON w.id = ws.warehouse_id WHERE ws.user_id = u.id), '[]') AS warehouses
       FROM users u LEFT JOIN sellers s ON s.owner_user_id = u.id WHERE u.id = $1`,
    [req.auth!.userId],
  );
  sendData(res, rows[0]);
});

/** The sandbox outbox: every email MarketSphere "sent" to this user. */
meRoutes.get(
  '/notifications',
  validate({ query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }) }),
  async (req, res) => {
    const { limit } = req.valid.query as { limit: number };
    const { rows } = await pool.query(
      `SELECT id, channel, template, subject, body, status, created_at, sent_at FROM notifications
        WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [req.auth!.userId, limit],
    );
    // One-time codes are masked here; they are only shown at the moment they are issued.
    sendData(
      res,
      rows.map((r) => ({ ...r, body: r.template.startsWith('mfa.') ? r.body.replace(/\b\d{6}\b/, '******') : r.body })),
    );
  },
);
