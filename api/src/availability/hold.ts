import { BookingStatus, type Prisma } from '@prisma/client';
import type { Decimal } from '@prisma/client/runtime/library';

/**
 * Temporary hold of an unpaid booking (pending_payment + expires_at).
 *
 * Once the guest has paid anything at all, the hold no longer runs out: only staff
 * may cancel such a booking. The same rule is written in SQL inside
 * AvailabilityService.loadActiveStaysByRoom — change both together.
 */
export function isHoldExpired(
  booking: {
    status: BookingStatus;
    expiresAt: Date | null;
    paidAmount: Decimal;
  },
  now: Date,
): boolean {
  return (
    booking.status === BookingStatus.pending_payment &&
    booking.expiresAt !== null &&
    booking.expiresAt.getTime() <= now.getTime() &&
    !booking.paidAmount.gt(0)
  );
}

/** Prisma filter: pending bookings whose hold has run out. */
export function expiredHoldWhere(now: Date): Prisma.BookingWhereInput {
  return {
    status: BookingStatus.pending_payment,
    expiresAt: { lte: now },
    paidAmount: { lte: 0 },
  };
}

/** Prisma filter: pending bookings that still keep their places. */
export function activeHoldWhere(now: Date): Prisma.BookingWhereInput {
  return {
    status: BookingStatus.pending_payment,
    OR: [
      { expiresAt: null },
      { expiresAt: { gt: now } },
      { paidAmount: { gt: 0 } },
    ],
  };
}
