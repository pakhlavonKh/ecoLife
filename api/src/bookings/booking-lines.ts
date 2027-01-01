/**
 * Rooms of one booking, grouped by party ("line"). Pure helpers.
 *
 * Several booking_rooms rows of one booking can mean two different things:
 *  - a group booking: several rooms at the same time, its own guests in each;
 *  - a moved party: the same guests in one room after another (TRANSFER.md §2).
 * A line is one party with its consecutive segments. Guests, beds and prices are
 * counted per line — never "all guests of the booking" for every room.
 */
import { addLocalDays, calendarNightsBetween } from '../common/utils/datetime';
import { occupyingBeds, type GuestCounts } from '../common/utils/guest-counts';
import { transferSegmentNights } from './transfer-math';

export type StayBounds = { checkIn: Date; checkOut: Date };

export type LineSegment = StayBounds & {
  id: string;
  roomId: string;
  segmentIndex: number;
  bedsBooked: number;
};

/**
 * Segments sorted by segmentIndex: one that starts when (or after) the previous
 * one ends continues the same party, any other one opens a new line.
 */
export function groupIntoLines<T extends LineSegment>(
  segments: readonly T[],
): T[][] {
  const sorted = [...segments].sort(
    (a, b) =>
      a.segmentIndex - b.segmentIndex ||
      a.checkIn.getTime() - b.checkIn.getTime(),
  );
  const lines: T[][] = [];
  for (const segment of sorted) {
    const line = lines[lines.length - 1];
    const previous = line?.[line.length - 1];
    if (previous && segment.checkIn.getTime() >= previous.checkOut.getTime()) {
      line.push(segment);
    } else {
      lines.push([segment]);
    }
  }
  return lines;
}

/** Calendar nights of every segment in a line; a same-day stay is one night. */
export function nightsPerSegment(line: readonly StayBounds[]): number[] {
  const nights = line.map((s) => transferSegmentNights(s.checkIn, s.checkOut));
  if (nights.length > 0 && !nights.some((n) => n > 0)) {
    nights[nights.length - 1] = 1;
  }
  return nights;
}

/**
 * Where the segments of a line end up after the dates of the whole booking were
 * edited `from` → `to`: the arrival and the departure follow the new dates, the
 * moment of a transfer stays — or moves along when the stay is shifted as a whole.
 */
export function moveLine(
  line: readonly StayBounds[],
  from: StayBounds,
  to: StayBounds,
): StayBounds[] {
  const sameNights =
    calendarNightsBetween(from.checkIn, from.checkOut) ===
    calendarNightsBetween(to.checkIn, to.checkOut);
  const shiftDays = sameNights
    ? calendarNightsBetween(from.checkIn, to.checkIn)
    : 0;
  const shift = (edge: Date): Date =>
    shiftDays === 0 ? edge : addLocalDays(edge, shiftDays);

  return line.map((segment, index) => ({
    checkIn:
      index === 0 && sameDay(segment.checkIn, from.checkIn)
        ? to.checkIn
        : shift(segment.checkIn),
    checkOut:
      index === line.length - 1 && sameDay(segment.checkOut, from.checkOut)
        ? to.checkOut
        : shift(segment.checkOut),
  }));
}

/** Lines that stay until the end of the booking — an extension prolongs these. */
export function linesUntilCheckOut<T extends StayBounds>(
  lines: T[][],
  checkOut: Date,
): T[][] {
  const untilTheEnd = lines.filter((line) =>
    sameDay(line[line.length - 1]!.checkOut, checkOut),
  );
  if (untilTheEnd.length > 0) {
    return untilTheEnd;
  }
  const latest = Math.max(
    ...lines.map((line) => line[line.length - 1]!.checkOut.getTime()),
  );
  return lines.filter(
    (line) => line[line.length - 1]!.checkOut.getTime() === latest,
  );
}

function sameDay(a: Date, b: Date): boolean {
  return calendarNightsBetween(a, b) === 0;
}

/**
 * True when the edited segment asks for anything it does not hold already.
 * Shrinking a stay must work even in a room that is overbooked from the past.
 */
export function needsMorePlace(
  current: LineSegment,
  next: StayBounds & { roomId: string; beds: number },
): boolean {
  return (
    next.roomId !== current.roomId ||
    next.beds > current.bedsBooked ||
    next.checkIn.getTime() < current.checkIn.getTime() ||
    next.checkOut.getTime() > current.checkOut.getTime()
  );
}

/**
 * Split guests over rooms whose bed counts are known: at least one adult per room
 * while there are enough adults, children fill up the rest.
 */
export function splitGuestsByBeds(
  totals: GuestCounts,
  beds: readonly number[],
): GuestCounts[] {
  const left = { ...totals };
  const infantsPerRoom = Math.ceil(totals.infants / Math.max(1, beds.length));
  return beds.map((wanted, index) => {
    const roomsAfter = beds.length - index - 1;
    const guestsLeft = left.adults + left.children;
    const here =
      roomsAfter === 0
        ? guestsLeft
        : Math.min(wanted, Math.max(0, guestsLeft - roomsAfter));
    const adults =
      roomsAfter === 0
        ? left.adults
        : Math.min(
            here,
            Math.max(Math.min(1, left.adults), left.adults - roomsAfter),
          );
    const children = here - adults;
    const infants =
      roomsAfter === 0 ? left.infants : Math.min(left.infants, infantsPerRoom);
    left.adults -= adults;
    left.children -= children;
    left.infants -= infants;
    return { adults, children, infants };
  });
}

export function sumGuests(list: readonly GuestCounts[]): GuestCounts {
  return list.reduce<GuestCounts>(
    (sum, g) => ({
      adults: sum.adults + g.adults,
      children: sum.children + g.children,
      infants: sum.infants + g.infants,
    }),
    { adults: 0, children: 0, infants: 0 },
  );
}

export function sameGuests(a: GuestCounts, b: GuestCounts): boolean {
  return (
    a.adults === b.adults &&
    a.children === b.children &&
    a.infants === b.infants
  );
}

/**
 * Who lives in every line. One line is the whole booking. For a group the split is
 * stored in bookings.price_breakdown: segments[] after an edit / transfer / extend,
 * rooms[] right after creation. Without a usable record it is rebuilt from beds.
 */
export function resolveLineGuests(
  lines: ReadonlyArray<readonly LineSegment[]>,
  totals: GuestCounts,
  priceBreakdown: unknown,
): GuestCounts[] {
  if (lines.length <= 1) {
    // Callers pass the whole booking as `totals` — take the three numbers only.
    const { adults, children, infants } = totals;
    return lines.map(() => ({ adults, children, infants }));
  }
  const stored = lines.map((line) => storedGuests(line, priceBreakdown));
  if (
    stored.every((g): g is GuestCounts => g !== null) &&
    sameGuests(sumGuests(stored), totals)
  ) {
    return stored;
  }
  return splitGuestsByBeds(
    totals,
    lines.map((line) => line[line.length - 1]!.bedsBooked),
  );
}

/** The same answer keyed by booking_rooms.id. */
export function guestsBySegment(
  segments: readonly LineSegment[],
  totals: GuestCounts,
  priceBreakdown: unknown,
): Map<string, GuestCounts> {
  const lines = groupIntoLines(segments);
  const guests = resolveLineGuests(lines, totals, priceBreakdown);
  return new Map(
    lines.flatMap((line, index) =>
      line.map((segment) => [segment.id, guests[index]!] as const),
    ),
  );
}

function storedGuests(
  line: readonly LineSegment[],
  priceBreakdown: unknown,
): GuestCounts | null {
  const { segments, rooms } = (priceBreakdown ?? {}) as {
    segments?: unknown;
    rooms?: unknown;
  };
  const ids = new Set(line.map((s) => s.id));
  const roomIds = new Set(line.map((s) => s.roomId));
  return (
    findGuests(segments, 'bookingRoomId', ids) ??
    findGuests(rooms, 'roomId', roomIds)
  );
}

function findGuests(
  list: unknown,
  key: string,
  wanted: ReadonlySet<string>,
): GuestCounts | null {
  if (!Array.isArray(list)) {
    return null;
  }
  for (const item of list as Array<Record<string, unknown> | null>) {
    if (!item || !wanted.has(String(item[key]))) {
      continue;
    }
    const { adults, children, infants } = item;
    if ([adults, children, infants].every(isGuestCount)) {
      const guests = { adults, children, infants } as GuestCounts;
      return occupyingBeds(guests) > 0 ? guests : null;
    }
  }
  return null;
}

function isGuestCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}
