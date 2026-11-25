import type { Response } from 'express';

export interface Page {
  limit: number;
  cursor?: string;
}

/** Success shape: { data } or { data, page: { nextCursor } }. Errors use { error: { code, message, requestId } }. */
export function sendData(res: Response, data: unknown, status = 200) {
  res.status(status).json({ data });
}

export function sendPage(res: Response, items: unknown[], nextCursor: string | null) {
  res.json({ data: items, page: { nextCursor } });
}
