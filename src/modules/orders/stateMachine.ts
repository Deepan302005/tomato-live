import { Errors } from '../../common/errors';
import type { AuthUser } from '../../middleware/auth';
import type { OrderStatus } from '../../models/order.model';

/** Legal transitions. CANCELLED rules are refined per role in `authorizeTransition`. */
export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

/** Statuses from which each role may cancel. */
const CANCEL_FROM: Record<string, OrderStatus[]> = {
  customer: ['PLACED', 'ACCEPTED'], // not once the kitchen has finished the food
  restaurant: ['PLACED', 'ACCEPTED', 'READY'],
  admin: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'],
};

interface OrderRef {
  status: OrderStatus;
  customerId: unknown;
  restaurantId: unknown;
  riderId?: unknown;
}

const same = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);

/** Role/ownership check for a target status (403 on failure). */
export function authorizeActor(actor: AuthUser, order: OrderRef, to: OrderStatus): void {
  if (actor.role === 'admin') return;
  switch (to) {
    case 'ACCEPTED':
    case 'READY':
      if (actor.role === 'restaurant' && same(order.restaurantId, actor.id)) return;
      throw Errors.forbidden('Only the order\'s restaurant can accept or mark the order ready');
    case 'PICKED_UP':
    case 'DELIVERED':
      if (actor.role === 'rider' && same(order.riderId, actor.id)) return;
      throw Errors.forbidden('Only the assigned rider can mark the order picked up or delivered');
    case 'CANCELLED':
      if (actor.role === 'customer' && same(order.customerId, actor.id)) return;
      if (actor.role === 'restaurant' && same(order.restaurantId, actor.id)) return;
      throw Errors.forbidden('Only the order\'s customer, its restaurant or an admin can cancel');
    default:
      // e.g. a request to move *back to* PLACED: nobody may do that, and it is an illegal transition, not a permission problem
      throw Errors.conflict('ILLEGAL_TRANSITION', `Orders cannot be moved to ${to}`, { to });
  }
}

/** Legality check (409 on failure). */
export function assertLegal(actor: AuthUser, from: OrderStatus, to: OrderStatus): void {
  if (!TRANSITIONS[from].includes(to)) {
    throw Errors.conflict('ILLEGAL_TRANSITION', `Cannot move order from ${from} to ${to}`, {
      from,
      to,
      allowed: TRANSITIONS[from],
    });
  }
  if (to === 'CANCELLED') {
    const allowed = CANCEL_FROM[actor.role] ?? [];
    if (!allowed.includes(from)) {
      throw Errors.conflict('CANCELLATION_NOT_ALLOWED', `A ${actor.role} cannot cancel an order that is ${from}`, {
        status: from,
        role: actor.role,
        cancellable_from: allowed,
      });
    }
  }
}
