import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * Row locks that serialise competing changes. Every flow takes them in the same
 * order — the booking first, then its rooms (sorted by id) — so two requests can
 * wait for each other but never deadlock.
 */

/** A booking as the admin flows and notifications need it, rooms in stay order. */
export const BOOKING_WITH_ROOMS = {
  customer: true,
  bookingRooms: {
    include: { room: { include: { cottage: true, category: true } } },
    orderBy: { segmentIndex: 'asc' },
  },
} satisfies Prisma.BookingInclude;

export type BookingWithRooms = Prisma.BookingGetPayload<{
  include: typeof BOOKING_WITH_ROOMS;
}>;

/**
 * Lock one booking until the transaction ends and read it. The read comes after
 * the lock on purpose: otherwise a parallel payment or edit would be overwritten
 * with stale values.
 * NO KEY UPDATE: closing a room for the booking (FK check) must not be blocked.
 */
export async function lockBooking(
  tx: Prisma.TransactionClient,
  bookingId: string,
): Promise<BookingWithRooms> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM bookings WHERE id = ${bookingId}::uuid FOR NO KEY UPDATE
  `;
  if (rows.length === 0) {
    throw new NotFoundException('Booking not found');
  }
  return tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: BOOKING_WITH_ROOMS,
  });
}

/**
 * Lock several rooms in one statement, ordered by id.
 * @returns ids of the rooms that exist.
 */
export async function lockRoomRows(
  tx: Prisma.TransactionClient,
  roomIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(roomIds)];
  if (unique.length === 0) {
    return new Set();
  }
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM rooms
    WHERE id IN (${Prisma.join(unique.map((id) => Prisma.sql`${id}::uuid`))})
    ORDER BY id
    FOR UPDATE
  `;
  return new Set(rows.map((row) => row.id));
}
