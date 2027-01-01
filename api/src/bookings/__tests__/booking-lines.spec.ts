import { parseLocalDateTime } from '../../common/utils/datetime';
import {
  groupIntoLines,
  guestsBySegment,
  linesUntilCheckOut,
  moveLine,
  needsMorePlace,
  nightsPerSegment,
  resolveLineGuests,
  splitGuestsByBeds,
  type LineSegment,
} from '../booking-lines';

const t = (date: string, time: string) => parseLocalDateTime(date, time);

const IN = t('2026-08-01', '14:00');
const MOVE = t('2026-08-03', '14:00');
const OUT = t('2026-08-05', '12:00');

function segment(
  id: string,
  segmentIndex: number,
  checkIn: Date,
  checkOut: Date,
  bedsBooked = 2,
): LineSegment {
  return {
    id,
    roomId: `room-${id}`,
    segmentIndex,
    checkIn,
    checkOut,
    bedsBooked,
  };
}

const ids = (lines: LineSegment[][]) => lines.map((l) => l.map((s) => s.id));

describe('booking lines — group booking vs moved party', () => {
  it('rooms at the same time are separate parties', () => {
    const lines = groupIntoLines([
      segment('b', 1, IN, OUT),
      segment('a', 0, IN, OUT),
    ]);
    expect(ids(lines)).toEqual([['a'], ['b']]);
  });

  it('a room that starts when the previous one ends continues the same party', () => {
    const lines = groupIntoLines([
      segment('a', 0, IN, MOVE),
      segment('b', 1, MOVE, OUT),
    ]);
    expect(ids(lines)).toEqual([['a', 'b']]);
  });

  it('a group in which one party was moved keeps both kinds apart', () => {
    const lines = groupIntoLines([
      segment('a', 0, IN, OUT),
      segment('b', 1, IN, MOVE),
      segment('c', 2, MOVE, OUT),
    ]);
    expect(ids(lines)).toEqual([['a'], ['b', 'c']]);
  });

  it('extends only the parties that stay until the end', () => {
    const lines = groupIntoLines([
      segment('a', 0, IN, MOVE),
      segment('b', 1, IN, OUT),
    ]);
    expect(ids(linesUntilCheckOut(lines, OUT))).toEqual([['b']]);
  });
});

describe('booking lines — nights and moved dates', () => {
  it('counts a stay within one day as one night', () => {
    const day = (from: string, to: string) => ({
      checkIn: t('2026-08-01', from),
      checkOut: t('2026-08-01', to),
    });
    expect(nightsPerSegment([day('10:00', '18:00')])).toEqual([1]);
    expect(
      nightsPerSegment([day('10:00', '14:00'), day('14:00', '18:00')]),
    ).toEqual([0, 1]);
  });

  it('a later departure prolongs the last room only', () => {
    const newOut = t('2026-08-07', '18:00');
    const moved = moveLine(
      [
        { checkIn: IN, checkOut: MOVE },
        { checkIn: MOVE, checkOut: OUT },
      ],
      { checkIn: IN, checkOut: OUT },
      { checkIn: IN, checkOut: newOut },
    );
    expect(moved).toEqual([
      { checkIn: IN, checkOut: MOVE },
      { checkIn: MOVE, checkOut: newOut },
    ]);
  });

  it('a stay shifted as a whole takes the transfer moment along', () => {
    const moved = moveLine(
      [
        { checkIn: IN, checkOut: MOVE },
        { checkIn: MOVE, checkOut: OUT },
      ],
      { checkIn: IN, checkOut: OUT },
      { checkIn: t('2026-08-11', '14:00'), checkOut: t('2026-08-15', '12:00') },
    );
    expect(moved[0]!.checkOut).toEqual(t('2026-08-13', '14:00'));
    expect(moved[1]!.checkIn).toEqual(t('2026-08-13', '14:00'));
    expect(nightsPerSegment(moved)).toEqual([2, 2]);
  });

  it('asks for places only when the room, beds or dates grow', () => {
    const current = segment('a', 0, IN, OUT, 3);
    const same = {
      roomId: current.roomId,
      beds: 3,
      checkIn: IN,
      checkOut: OUT,
    };
    expect(needsMorePlace(current, same)).toBe(false);
    expect(needsMorePlace(current, { ...same, beds: 2, checkOut: MOVE })).toBe(
      false,
    );
    expect(needsMorePlace(current, { ...same, beds: 4 })).toBe(true);
    expect(needsMorePlace(current, { ...same, roomId: 'other' })).toBe(true);
    expect(
      needsMorePlace(current, { ...same, checkOut: t('2026-08-05', '18:00') }),
    ).toBe(true);
  });
});

describe('booking lines — guests of every room', () => {
  const group = [segment('a', 0, IN, OUT, 2), segment('b', 1, IN, OUT, 3)];
  const totals = { adults: 4, children: 1, infants: 1 };

  it('puts an adult into every room while there are enough of them', () => {
    expect(splitGuestsByBeds(totals, [2, 3])).toEqual([
      { adults: 2, children: 0, infants: 1 },
      { adults: 2, children: 1, infants: 0 },
    ]);
    expect(
      splitGuestsByBeds({ adults: 2, children: 3, infants: 0 }, [4, 1]),
    ).toEqual([
      { adults: 1, children: 3, infants: 0 },
      { adults: 1, children: 0, infants: 0 },
    ]);
  });

  it('never loses or invents guests', () => {
    for (let adults = 1; adults <= 6; adults++) {
      for (let children = 0; children <= 4; children++) {
        for (const beds of [[1, 1], [2, 5], [3, 1, 2], [9, 9, 9]]) {
          const split = splitGuestsByBeds({ adults, children, infants: 2 }, beds);
          const sum = (key: 'adults' | 'children' | 'infants') =>
            split.reduce((acc, g) => acc + g[key], 0);
          expect([sum('adults'), sum('children'), sum('infants')]).toEqual([
            adults,
            children,
            2,
          ]);
          expect(
            split.every((g) => g.adults >= 0 && g.children >= 0),
          ).toBe(true);
        }
      }
    }
  });

  it('prefers the stored split, also the one written at creation', () => {
    const stored = [
      { adults: 1, children: 1, infants: 1 },
      { adults: 3, children: 0, infants: 0 },
    ];
    const created = {
      rooms: stored.map((g, i) => ({ ...g, roomId: group[i]!.roomId })),
    };
    const edited = {
      segments: stored.map((g, i) => ({ ...g, bookingRoomId: group[i]!.id })),
    };
    for (const breakdown of [created, edited]) {
      const guests = guestsBySegment(group, totals, breakdown);
      expect([guests.get('a'), guests.get('b')]).toEqual(stored);
    }
  });

  it('falls back to the beds when the stored split is out of date', () => {
    const outdated = {
      segments: group.map((s) => ({
        bookingRoomId: s.id,
        adults: 1,
        children: 0,
        infants: 0,
      })),
    };
    const lines = groupIntoLines(group);
    expect(resolveLineGuests(lines, totals, outdated)).toEqual(
      splitGuestsByBeds(totals, [2, 3]),
    );
  });

  it('a moved party is the whole booking in each of its rooms', () => {
    const guests = guestsBySegment(
      [segment('a', 0, IN, MOVE), segment('b', 1, MOVE, OUT)],
      totals,
      null,
    );
    expect(guests.get('a')).toEqual(totals);
    expect(guests.get('b')).toEqual(totals);
  });
});
