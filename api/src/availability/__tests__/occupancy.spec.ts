import { parseLocalDateTime } from '../../common/utils/datetime';
import {
  canAcceptGuests,
  earliestFreeAt,
  hasOverlappingLock,
  maxOccupiedOverStay,
  remainingBeds,
  STAFF_EXTRA_GUESTS,
  type OccupancyStay,
} from '../occupancy';

/** Local wall-clock helper — Asia/Tashkent. */
const t = (date: string, time: string) => parseLocalDateTime(date, time);

describe('interval-sweep occupancy + cleaning buffer (HOURLY Phase 2)', () => {
  const buffer = 60;

  it('computes peak concurrent beds over partially overlapping stays', () => {
    // A: Aug1 14:00 → Aug5 12:00 (2 beds), B: Aug3 14:00 → Aug7 12:00 (3 beds)
    const stays: OccupancyStay[] = [
      { checkIn: t('2026-08-01', '14:00'), checkOut: t('2026-08-05', '12:00'), beds: 2 },
      { checkIn: t('2026-08-03', '14:00'), checkOut: t('2026-08-07', '12:00'), beds: 3 },
    ];
    expect(
      maxOccupiedOverStay(
        t('2026-08-01', '14:00'),
        t('2026-08-07', '12:00'),
        stays,
        0,
      ),
    ).toBe(5);
    expect(remainingBeds(7, 5, false)).toBe(2);
    expect(canAcceptGuests(7, 5, 2, false)).toBe(true);
    expect(canAcceptGuests(7, 5, 3, false)).toBe(false);
  });

  it('Variant б: buffer blocks only the released beds, co-occupant unaffected', () => {
    // Room cap 7. A frees 2 beds at Aug5 12:00 → blocked until 13:00.
    // C still lives (3 beds) through Aug10.
    const stays: OccupancyStay[] = [
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-05', '12:00'),
        beds: 2,
      },
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-10', '12:00'),
        beds: 3,
      },
    ];

    // B wants those 2 beds starting 12:30 → still in cleaning → peak = 2+3 = 5,
    // but the 2 from A are still effective → cannot take 2 more? Wait:
    // At 12:30: A effective until 13:00 (2 beds) + C (3) = 5. Remaining = 2.
    // So 2 guests CAN fit at 12:30 if we only look at remaining...
    // Actually Variant б says B cannot take those 2 beds at 12:30 — meaning the
    // released beds are blocked. Remaining capacity at 12:30 = 7 - 5 = 2.
    // Hmm, mathematically 2 beds are "free" of living guests but blocked by
    // cleaning of A's 2 beds. Effective occupancy counts A's 2 during buffer,
    // so remaining = 7-5 = 2. Those 2 free slots are the ones NOT occupied by
    // C and NOT in A's cleaning... Room has 7. C uses 3, A cleaning uses 2,
    // free = 2. So another guest could take 2 different beds?
    //
    // Beds are fungible — there's no bed identity. So "A's released beds are
    // blocked" means we keep counting A's beds during the buffer. The free
    // capacity is capacity - max(effective). At 12:30 free = 2, so a booking
    // for 2 beds is allowed. A booking for 3 is not.
    //
    // The HOURLY example: "A checks out freeing 2 beds at 12:00, B can take
    // those 2 beds at 13:00 not 12:30". That implies B wants exactly those
    // beds when the room would otherwise be full without them.
    //
    // Better scenario: room cap 5. A has 2, C has 3 (=full). After A checks
    // out, without buffer free=2; with buffer free=0 until 13:00.
    const fullRoom: OccupancyStay[] = [
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-05', '12:00'),
        beds: 2,
      },
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-10', '12:00'),
        beds: 3,
      },
    ];
    const capacity = 5;

    // 12:30 — still cleaning A's 2 → occupied 5 → cannot take 2
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '12:30'),
        t('2026-08-06', '12:00'),
        fullRoom,
        buffer,
      ),
    ).toBe(5);
    expect(
      canAcceptGuests(
        capacity,
        maxOccupiedOverStay(
          t('2026-08-05', '12:30'),
          t('2026-08-06', '12:00'),
          fullRoom,
          buffer,
        ),
        2,
        false,
      ),
    ).toBe(false);

    // 13:00 exact — buffer ends (half-open) → occupied only C's 3 → 2 free
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '13:00'),
        t('2026-08-06', '12:00'),
        fullRoom,
        buffer,
      ),
    ).toBe(3);
    expect(
      canAcceptGuests(
        capacity,
        maxOccupiedOverStay(
          t('2026-08-05', '13:00'),
          t('2026-08-06', '12:00'),
          fullRoom,
          buffer,
        ),
        2,
        false,
      ),
    ).toBe(true);

    // C is unaffected: still counted throughout
    expect(
      maxOccupiedOverStay(
        t('2026-08-06', '14:00'),
        t('2026-08-07', '12:00'),
        fullRoom,
        buffer,
      ),
    ).toBe(3);
  });

  it('intraday conflict: B at 10:00 vs A until 12:00 → conflict', () => {
    const stays: OccupancyStay[] = [
      {
        checkIn: t('2026-08-04', '14:00'),
        checkOut: t('2026-08-05', '12:00'),
        beds: 7,
      },
    ];
    // Same calendar day, overlapping times → full
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '10:00'),
        t('2026-08-06', '12:00'),
        stays,
        buffer,
      ),
    ).toBe(7);
    expect(
      canAcceptGuests(
        7,
        maxOccupiedOverStay(
          t('2026-08-05', '10:00'),
          t('2026-08-06', '12:00'),
          stays,
          buffer,
        ),
        1,
        false,
      ),
    ).toBe(false);
  });

  it('back-to-back with exact buffer edge: checkout 12:00 → next at 13:00 is free', () => {
    const stays: OccupancyStay[] = [
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-05', '12:00'),
        beds: 7,
      },
    ];
    // 12:00 start — still in guest stay? Guest stay is [ci, co) so at 12:00
    // guest is gone, but buffer keeps beds until 13:00.
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '12:00'),
        t('2026-08-06', '12:00'),
        stays,
        buffer,
      ),
    ).toBe(7);
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '12:59'),
        t('2026-08-06', '12:00'),
        stays,
        buffer,
      ),
    ).toBe(7);
    // Exactly 13:00 — half-open effective end → free
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '13:00'),
        t('2026-08-06', '12:00'),
        stays,
        buffer,
      ),
    ).toBe(0);
    expect(
      canAcceptGuests(
        7,
        maxOccupiedOverStay(
          t('2026-08-05', '13:00'),
          t('2026-08-06', '12:00'),
          stays,
          buffer,
        ),
        7,
        false,
      ),
    ).toBe(true);
  });

  it('same calendar day without time overlap does not conflict', () => {
    // A: 09:00–11:00 (2 beds). Buffer → free from 12:00.
    // B: 13:00–20:00 (2 beds) — OK on same day.
    const stays: OccupancyStay[] = [
      {
        checkIn: t('2026-08-05', '09:00'),
        checkOut: t('2026-08-05', '11:00'),
        beds: 2,
      },
    ];
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '13:00'),
        t('2026-08-05', '20:00'),
        stays,
        buffer,
      ),
    ).toBe(0);
  });

  it('midnight-crossing stays stay continuous across UTC midnight', () => {
    // Local 23:00 → next day 02:00 crosses UTC midnight (18:00Z → 21:00Z).
    const stays: OccupancyStay[] = [
      {
        checkIn: t('2026-08-05', '23:00'),
        checkOut: t('2026-08-06', '02:00'),
        beds: 4,
      },
    ];
    expect(
      maxOccupiedOverStay(
        t('2026-08-05', '23:30'),
        t('2026-08-06', '01:00'),
        stays,
        0,
      ),
    ).toBe(4);
    // After checkout + buffer (03:00) free
    expect(
      maxOccupiedOverStay(
        t('2026-08-06', '03:00'),
        t('2026-08-06', '10:00'),
        stays,
        buffer,
      ),
    ).toBe(0);
  });

  it('Asia/Tashkent times do not drift (UZT has no DST)', () => {
    const summer = t('2026-07-15', '14:00');
    const winter = t('2026-01-15', '14:00');
    expect(summer.toISOString()).toBe('2026-07-15T09:00:00.000Z');
    expect(winter.toISOString()).toBe('2026-01-15T09:00:00.000Z');
    const stays: OccupancyStay[] = [
      { checkIn: summer, checkOut: t('2026-07-17', '12:00'), beds: 2 },
    ];
    expect(
      maxOccupiedOverStay(summer, t('2026-07-17', '12:00'), stays, 0),
    ).toBe(2);
  });

  it('room lock zeroes remaining; adjacent lock edge is half-open', () => {
    expect(remainingBeds(7, 0, true)).toBe(0);
    expect(canAcceptGuests(7, 0, 1, true)).toBe(false);
    expect(
      hasOverlappingLock(t('2026-08-01', '14:00'), t('2026-08-05', '12:00'), [
        {
          checkIn: t('2026-08-03', '14:00'),
          checkOut: t('2026-08-04', '12:00'),
        },
      ]),
    ).toBe(true);
    expect(
      hasOverlappingLock(t('2026-08-01', '14:00'), t('2026-08-03', '12:00'), [
        {
          checkIn: t('2026-08-03', '12:00'),
          checkOut: t('2026-08-05', '12:00'),
        },
      ]),
    ).toBe(false);
  });

  describe('earliestFreeAt', () => {
    const full = (from: Date, to: Date): OccupancyStay => ({
      checkIn: from,
      checkOut: to,
      beds: 7,
    });
    const first = full(t('2026-08-01', '14:00'), t('2026-08-05', '12:00'));
    const freeFrom = (until: Date, ...stays: OccupancyStay[]) =>
      earliestFreeAt(
        7,
        7,
        t('2026-08-05', '10:00'),
        until,
        stays,
        buffer,
        false,
      );

    it('returns checkout+buffer when room is full until then', () => {
      expect(freeFrom(t('2026-08-07', '12:00'), first)).toEqual(
        t('2026-08-05', '13:00'),
      );
    });

    it('is null when the room gets free only after the requested checkout', () => {
      expect(freeFrom(t('2026-08-05', '13:00'), first)).toBeNull();
    });

    it('skips a gap that ends before the requested checkout', () => {
      const second = full(t('2026-08-06', '14:00'), t('2026-08-07', '12:00'));
      expect(freeFrom(t('2026-08-09', '12:00'), first, second)).toEqual(
        t('2026-08-07', '13:00'),
      );
      expect(freeFrom(t('2026-08-06', '12:00'), first, second)).toEqual(
        t('2026-08-05', '13:00'),
      );
    });
  });

  it('payment-hold-style stays occupy beds until their checkout+buffer', () => {
    // Pending hold that hasn't expired is just another OccupancyStay from the
    // loader's point of view — verify the math treats it like any other booking.
    const stays: OccupancyStay[] = [
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-03', '12:00'),
        beds: 5,
      },
    ];
    expect(
      maxOccupiedOverStay(
        t('2026-08-01', '14:00'),
        t('2026-08-03', '12:00'),
        stays,
        buffer,
      ),
    ).toBe(5);
    expect(
      canAcceptGuests(
        7,
        maxOccupiedOverStay(
          t('2026-08-01', '14:00'),
          t('2026-08-03', '12:00'),
          stays,
          buffer,
        ),
        3,
        false,
      ),
    ).toBe(false);
    expect(
      canAcceptGuests(
        7,
        maxOccupiedOverStay(
          t('2026-08-01', '14:00'),
          t('2026-08-03', '12:00'),
          stays,
          buffer,
        ),
        2,
        false,
      ),
    ).toBe(true);
  });
});

describe('extra beds for staff', () => {
  const extra = { maxExtraCapacity: STAFF_EXTRA_GUESTS };

  it('stretch an empty room only', () => {
    expect(canAcceptGuests(2, 0, 4, false, extra)).toBe(true);
    expect(canAcceptGuests(2, 0, 5, false, extra)).toBe(false);
  });

  it('are not given to a second party in the same room', () => {
    expect(canAcceptGuests(2, 2, 1, false, extra)).toBe(false);
    expect(canAcceptGuests(7, 5, 2, false, extra)).toBe(true);
    expect(canAcceptGuests(7, 5, 3, false, extra)).toBe(false);
  });

  it('do not exist for the public site or a closed room', () => {
    expect(canAcceptGuests(2, 0, 3, false)).toBe(false);
    expect(canAcceptGuests(2, 0, 1, true, extra)).toBe(false);
  });
});

describe('transfer-out: no cleaning buffer (TRANSFER.md §5)', () => {
  const buffer = 60;

  it('skipCleaningBuffer=true → beds free immediately at transfer_ts', () => {
    // Mid-stay transfer-out: 5 beds released at Aug3 14:00 with NO buffer.
    // New guest wants those 5 beds at Aug3 14:00 on a full-capacity scenario.
    const capacity = 5;
    const afterTransfer: OccupancyStay[] = [
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-03', '14:00'),
        beds: 5,
        skipCleaningBuffer: true,
      },
    ];

    // At exact transfer instant — half-open end → 0 occupied
    expect(
      maxOccupiedOverStay(
        t('2026-08-03', '14:00'),
        t('2026-08-04', '12:00'),
        afterTransfer,
        buffer,
      ),
    ).toBe(0);
    expect(
      canAcceptGuests(
        capacity,
        maxOccupiedOverStay(
          t('2026-08-03', '14:00'),
          t('2026-08-04', '12:00'),
          afterTransfer,
          buffer,
        ),
        5,
        false,
      ),
    ).toBe(true);
  });

  it('normal checkout still applies buffer (control)', () => {
    const capacity = 5;
    const normalCheckout: OccupancyStay[] = [
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-03', '14:00'),
        beds: 5,
        // skipCleaningBuffer omitted / false
      },
    ];
    // 14:30 still in 1h buffer
    expect(
      maxOccupiedOverStay(
        t('2026-08-03', '14:30'),
        t('2026-08-04', '12:00'),
        normalCheckout,
        buffer,
      ),
    ).toBe(5);
    expect(
      canAcceptGuests(
        capacity,
        maxOccupiedOverStay(
          t('2026-08-03', '14:30'),
          t('2026-08-04', '12:00'),
          normalCheckout,
          buffer,
        ),
        5,
        false,
      ),
    ).toBe(false);
  });

  it('self-exclusion: own stay must not block extend into its cleaning tail', () => {
    // Room cap 7, booking uses 5 until Aug5 12:00. Extend wants Aug5 12:00→Aug7.
    // Without excluding self, cleaning buffer of own stay blocks Aug5 12:00–13:00.
    const ownStay: OccupancyStay[] = [
      {
        checkIn: t('2026-08-01', '14:00'),
        checkOut: t('2026-08-05', '12:00'),
        beds: 5,
      },
    ];
    const withSelf = maxOccupiedOverStay(
      t('2026-08-05', '12:00'),
      t('2026-08-07', '12:00'),
      ownStay,
      buffer,
    );
    expect(withSelf).toBe(5);
    expect(canAcceptGuests(7, withSelf, 5, false)).toBe(false);

    // After excludeBookingId filter (empty stays) → free
    const excluded: OccupancyStay[] = [];
    const withoutSelf = maxOccupiedOverStay(
      t('2026-08-05', '12:00'),
      t('2026-08-07', '12:00'),
      excluded,
      buffer,
    );
    expect(withoutSelf).toBe(0);
    expect(canAcceptGuests(7, withoutSelf, 5, false)).toBe(true);
  });
});
