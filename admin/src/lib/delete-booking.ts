import i18n from '../i18n';
import type { Booking, User } from '../api/types';
import { formatMoney } from './format';

type PaidBooking = Pick<Booking, 'paidAmount'>;

/** Payments are erased with the booking, so a paid one is left to administrators. */
export function canDeleteBooking(
  user: User | null,
  booking: PaidBooking,
): boolean {
  return user?.role === 'admin' || Number(booking.paidAmount) <= 0;
}

export function confirmDeleteBooking({ paidAmount }: PaidBooking): boolean {
  return window.confirm(
    Number(paidAmount) > 0
      ? i18n.t('bookings.confirmDeletePaid', { amount: formatMoney(paidAmount) })
      : i18n.t('bookings.confirmDelete'),
  );
}
