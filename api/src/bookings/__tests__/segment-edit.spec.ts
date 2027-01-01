import { BadRequestException, ConflictException } from '@nestjs/common';
import { parseLocalDateTime } from '../../common/utils/datetime';
import { planSegmentEdit, type SegmentRequest } from '../segment-edit';

const t = (date: string, time: string) => parseLocalDateTime(date, time);

const IN = t('2026-08-01', '14:00');
const MOVE = t('2026-08-03', '14:00');
const OUT = t('2026-08-05', '12:00');
const LATER = t('2026-08-06', '12:00');

const row = (
  id: string,
  segmentIndex: number,
  checkIn: Date,
  checkOut: Date,
  bedsBooked = 2,
) => ({
  id,
  roomId: `room-${id}`,
  segmentIndex,
  checkIn,
  checkOut,
  bedsBooked,
  room: { number: id === 'a' ? '201' : '205' },
});

const guests = (adults: number, children = 0) => ({
  adults,
  children,
  infants: 0,
});

/** Two parties of two adults in two rooms at the same time. */
const GROUP = {
  segments: [row('a', 0, IN, OUT), row('b', 1, IN, OUT)],
  totalsBefore: guests(4),
  totals: guests(4),
  priceBreakdown: null,
  from: { checkIn: IN, checkOut: OUT },
  to: null,
  requested: [] as SegmentRequest[],
};

/** One party of two adults that was moved to another room. */
const MOVED = {
  ...GROUP,
  segments: [row('a', 0, IN, MOVE), row('b', 1, MOVE, OUT)],
  totalsBefore: guests(2),
  totals: guests(2),
};

const rooms = (
  a: Partial<SegmentRequest> = {},
  b: Partial<SegmentRequest> = {},
): SegmentRequest[] => [
  { bookingRoomId: 'a', roomId: 'room-a', ...a },
  { bookingRoomId: 'b', roomId: 'room-b', ...b },
];

describe('planSegmentEdit', () => {
  it('changes nothing when nothing was edited', () => {
    const plan = planSegmentEdit({ ...GROUP, requested: rooms() });
    expect(plan.map((p) => [p.priceChanged, p.needsPlace])).toEqual([
      [false, false],
      [false, false],
    ]);
  });

  it('new dates reach every room of a group', () => {
    const plan = planSegmentEdit({
      ...GROUP,
      to: { checkIn: IN, checkOut: LATER },
    });
    expect(plan.map((p) => p.checkOut)).toEqual([LATER, LATER]);
    expect(plan.map((p) => p.nights)).toEqual([5, 5]);
    expect(plan.every((p) => p.priceChanged && p.needsPlace)).toBe(true);
  });

  it('takes the guests of a group room by room', () => {
    const plan = planSegmentEdit({
      ...GROUP,
      totals: guests(4, 1),
      requested: rooms(guests(1), guests(3, 1)),
    });
    expect(plan.map((p) => p.beds)).toEqual([1, 4]);
    expect(plan.map((p) => p.needsPlace)).toEqual([false, true]);
    expect(plan.every((p) => p.priceChanged)).toBe(true);
  });

  it('refuses a new number of guests without the split', () => {
    expect(() =>
      planSegmentEdit({ ...GROUP, totals: guests(5), requested: rooms() }),
    ).toThrow(BadRequestException);
  });

  it('refuses a split that does not add up or leaves a room empty', () => {
    expect(() =>
      planSegmentEdit({
        ...GROUP,
        totals: guests(5),
        requested: rooms(guests(2), guests(2)),
      }),
    ).toThrow(/не совпадают/);
    expect(() =>
      planSegmentEdit({
        ...GROUP,
        requested: rooms(guests(4), guests(0)),
      }),
    ).toThrow(/В номере 205 не осталось гостей/);
  });

  it('refuses the same room twice at the same time', () => {
    expect(() =>
      planSegmentEdit({ ...GROUP, requested: rooms({}, { roomId: 'room-a' }) }),
    ).toThrow(/дважды/);
  });

  it('lets a moved party return to its first room', () => {
    const plan = planSegmentEdit({
      ...MOVED,
      requested: rooms({}, { roomId: 'room-a' }),
    });
    expect(plan.map((p) => p.roomId)).toEqual(['room-a', 'room-a']);
  });

  it('a moved party has the same guests in all its rooms', () => {
    const plan = planSegmentEdit({
      ...MOVED,
      totals: guests(3),
      requested: rooms(),
    });
    expect(plan.map((p) => p.beds)).toEqual([3, 3]);
    expect(plan.map((p) => p.nights)).toEqual([2, 2]);
  });

  it('refuses dates that end before a planned move', () => {
    expect(() =>
      planSegmentEdit({
        ...MOVED,
        to: { checkIn: IN, checkOut: t('2026-08-02', '12:00') },
      }),
    ).toThrow(/в номере 205 выезд окажется раньше заезда/);
  });

  it('refuses rows that no longer belong to the booking', () => {
    expect(() =>
      planSegmentEdit({
        ...GROUP,
        requested: [{ bookingRoomId: 'gone', roomId: 'room-a' }],
      }),
    ).toThrow(ConflictException);
  });
});
