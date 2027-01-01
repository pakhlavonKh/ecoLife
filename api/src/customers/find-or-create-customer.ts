import type { Customer, Prisma } from '@prisma/client';
import { isSameGuestName } from '../common/utils/guest-name';

/**
 * Customer record for a new booking. Relatives and group leaders often share one
 * phone, so a record is reused only when the name matches too. A different name gets
 * its own record: renaming the old one would change the guest in every past booking.
 */
export async function findOrCreateCustomer(
  tx: Prisma.TransactionClient,
  guest: { firstName: string; lastName: string; phone: string },
): Promise<Customer> {
  const firstName = guest.firstName.trim();
  const lastName = guest.lastName.trim();

  const samePhone = await tx.customer.findMany({
    where: { phone: guest.phone },
    orderBy: { createdAt: 'asc' },
  });
  const known = samePhone.find((c) =>
    isSameGuestName(c, { firstName, lastName }),
  );
  if (known) {
    // The customers page lists recently seen guests first (updatedAt).
    return tx.customer.update({
      where: { id: known.id },
      data: { updatedAt: new Date() },
    });
  }
  return tx.customer.create({
    data: { firstName, lastName, phone: guest.phone },
  });
}
