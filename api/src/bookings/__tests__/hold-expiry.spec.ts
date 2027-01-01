import { BookingStatus } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { isHoldExpired } from '../../availability/hold';

/**
 * Hold-expiry behaviour: expired pending_payment must not occupy inventory
 * even before the worker flips is_active.
 */
describe('hold expiry', () => {
  const now = new Date('2026-07-24T12:00:00.000Z');
  const past = new Date('2026-07-24T11:00:00.000Z');
  const future = new Date('2026-07-24T13:00:00.000Z');

  const expired = (
    status: BookingStatus,
    expiresAt: Date | null,
    paid = '0',
  ) => isHoldExpired({ status, expiresAt, paidAmount: new Decimal(paid) }, now);

  it('an unpaid request runs out at expires_at', () => {
    expect(expired(BookingStatus.pending_payment, past)).toBe(true);
    expect(expired(BookingStatus.pending_payment, now)).toBe(true);
    expect(expired(BookingStatus.pending_payment, future)).toBe(false);
  });

  it('a request without expires_at never runs out', () => {
    expect(expired(BookingStatus.pending_payment, null)).toBe(false);
  });

  it('a request with a part payment never runs out', () => {
    expect(expired(BookingStatus.pending_payment, past, '1')).toBe(false);
  });

  it('other statuses have no hold even if expires_at is in the past', () => {
    for (const status of [
      BookingStatus.deposit_paid,
      BookingStatus.confirmed,
      BookingStatus.checked_in,
      BookingStatus.checked_out,
      BookingStatus.cancelled,
    ]) {
      expect(expired(status, past)).toBe(false);
    }
  });
});
