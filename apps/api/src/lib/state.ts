import { AppError } from './errors.js';

/**
 * Explicit state machines. Every status change goes through assertTransition, and the UPDATE also
 * matches on the old status, so two concurrent requests cannot both move a record.
 */
export const ORDER = {
  pending_payment: ['paid', 'cancelled'],
  paid: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
} as const;

export const SELLER_ORDER = {
  awaiting_payment: ['to_fulfil', 'cancelled'],
  to_fulfil: ['partially_shipped', 'shipped', 'cancelled'],
  partially_shipped: ['partially_shipped', 'shipped'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: [],
} as const;

export const SHIPMENT = {
  label_pending: ['label_created', 'exception'],
  label_created: ['in_transit', 'exception'],
  in_transit: ['out_for_delivery', 'delivered', 'exception'],
  out_for_delivery: ['delivered', 'exception'],
  exception: ['in_transit', 'out_for_delivery', 'delivered'],
  delivered: [],
} as const;

export const RETURN = {
  requested: ['approved', 'rejected'],
  approved: ['received', 'closed'],
  received: ['refunded', 'closed'],
  refunded: [],
  rejected: [],
  closed: [],
} as const;

export const SELLER = {
  pending: ['approved', 'rejected'],
  approved: ['suspended'],
  suspended: ['approved'],
  rejected: ['pending'],
} as const;

export const SETTLEMENT = {
  draft: ['approved'],
  approved: ['paid'],
  paid: [],
} as const;

export const SUPPORT_CASE = {
  open: ['waiting_customer', 'escalated', 'resolved'],
  waiting_customer: ['open', 'escalated', 'resolved'],
  escalated: ['open', 'resolved'],
  resolved: ['open'],
} as const;

export const PAYMENT = {
  requires_payment: ['processing', 'succeeded', 'failed', 'cancelled'],
  processing: ['succeeded', 'failed'],
  succeeded: [],
  failed: [],
  cancelled: [],
} as const;

type Machine = Record<string, readonly string[]>;

export function canTransition(machine: Machine, from: string, to: string): boolean {
  return (machine[from] ?? []).includes(to);
}

export function assertTransition(machine: Machine, entity: string, from: string, to: string) {
  if (!canTransition(machine, from, to))
    throw new AppError(
      409,
      'INVALID_TRANSITION',
      `This ${entity} is ${from.replace(/_/g, ' ')} and cannot be moved to ${to.replace(/_/g, ' ')}.`,
      {
        from,
        to,
        allowed: machine[from] ?? [],
      },
    );
}

/** Optimistic concurrency: If-Match: "<version>" must match the stored version when given. */
export function assertVersion(ifMatch: string | undefined, current: number) {
  if (ifMatch === undefined) return;
  const wanted = Number(ifMatch.replace(/^W\//, '').replace(/"/g, ''));
  if (!Number.isInteger(wanted) || wanted !== current)
    throw new AppError(412, 'VERSION_MISMATCH', 'This record was changed by someone else. Reload it and try again.', {
      currentVersion: current,
    });
}
