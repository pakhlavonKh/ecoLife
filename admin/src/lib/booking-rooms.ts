import dayjs from 'dayjs';
import type {
  AvailableRoom,
  Booking,
  BookingRoom,
  Category,
} from '../api/types';
import {
  addDaysIso,
  calcAgeTotal,
  calcDeposit,
  calendarNights,
  nightsBetween,
  occupyingBeds,
  type GuestCounts,
} from './format';

/**
 * Who lives in which room of a booking, how many places a room has and what it costs.
 * These are the server's rules (api/src/bookings/booking-lines.ts, segment-edit.ts,
 * transfer-math.ts) repeated for previews. The server recalculates everything anyway.
 */

/** Extra beds staff may use, but only when nobody else lives in the room. */
const STAFF_EXTRA_GUESTS = 2;

export type Stay = {
  checkIn: string;
  checkInTime: string;
  checkOut: string;
  checkOutTime: string;
};

type RoomPlaces = Pick<AvailableRoom, 'capacity' | 'remainingBeds'>;

/** The most guests staff can put into the room for the requested dates. */
export function maxGuests({ capacity, remainingBeds }: RoomPlaces): number {
  const nobodyInside = remainingBeds > 0 && remainingBeds >= capacity;
  return nobodyInside
    ? capacity + STAFF_EXTRA_GUESTS
    : Math.max(0, remainingBeds);
}

/**
 * Suggest who goes to which room: rooms are filled in the given order, but nobody gets
 * an empty one. Extra beds are used only when the regular places run out. Guests who do
 * not fit at all end up in the last room.
 */
export function splitGuests(
  totals: GuestCounts,
  rooms: readonly RoomPlaces[],
): GuestCounts[] {
  const beds: number[] = [];
  let left = occupyingBeds(totals.adults, totals.children);
  rooms.forEach((room, index) => {
    const roomsAfter = rooms.length - index - 1;
    const here = Math.max(0, Math.min(room.remainingBeds, left - roomsAfter));
    beds.push(here);
    left -= here;
  });
  for (let i = rooms.length - 1; i >= 0 && left > 0; i--) {
    const extra = Math.min(left, Math.max(0, maxGuests(rooms[i]!) - beds[i]!));
    beds[i]! += extra;
    left -= extra;
  }
  if (beds.length > 0) {
    beds[beds.length - 1]! += left;
  }
  return splitGuestsByBeds(totals, beds);
}

/** At least one adult per room while there are enough adults, children fill the rest. */
export function splitGuestsByBeds(
  totals: GuestCounts,
  beds: readonly number[],
): GuestCounts[] {
  const left = { ...totals };
  const infantsPerRoom = Math.ceil(totals.infants / Math.max(1, beds.length));
  return beds.map((wanted, index) => {
    const roomsAfter = beds.length - index - 1;
    const guestsLeft = left.adults + left.children;
    const isLast = roomsAfter === 0;
    const here = isLast
      ? guestsLeft
      : Math.min(wanted, Math.max(0, guestsLeft - roomsAfter));
    const adults = isLast
      ? left.adults
      : Math.min(
          here,
          Math.max(Math.min(1, left.adults), left.adults - roomsAfter),
        );
    const children = here - adults;
    const infants = isLast
      ? left.infants
      : Math.min(left.infants, infantsPerRoom);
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

/** Rooms that are in use, in the order of the stay. */
export function activeRooms(booking: Pick<Booking, 'rooms'>): BookingRoom[] {
  return (Array.isArray(booking.rooms) ? booking.rooms : [])
    .filter((r) => r.isActive)
    .sort((a, b) => (a.segmentIndex ?? 0) - (b.segmentIndex ?? 0));
}

/**
 * One line is one party with its rooms one after another (it was moved during the
 * stay). Several lines are a group booking: every room has its own guests.
 */
export function groupIntoLines(rooms: readonly BookingRoom[]): BookingRoom[][] {
  const lines: BookingRoom[][] = [];
  for (const room of rooms) {
    const line = lines[lines.length - 1];
    const previous = line?.[line.length - 1];
    if (previous && startsAt(room) >= endsAt(previous)) {
      line!.push(room);
    } else {
      lines.push([room]);
    }
  }
  return lines;
}

/** Where the rooms of a line end up after the dates of the booking are changed. */
export function moveLine(
  line: readonly Stay[],
  from: Stay,
  to: Stay,
): Stay[] {
  if (sameStay(from, to)) {
    return [...line];
  }
  const sameNights =
    calendarNights(from.checkIn, from.checkOut) ===
    calendarNights(to.checkIn, to.checkOut);
  const shiftDays = sameNights
    ? dayjs(to.checkIn).diff(dayjs(from.checkIn), 'day')
    : 0;
  return line.map((stay, index) => {
    const arrives = index === 0 && stay.checkIn === from.checkIn;
    const leaves =
      index === line.length - 1 && stay.checkOut === from.checkOut;
    return {
      checkIn: arrives ? to.checkIn : addDaysIso(shiftDays, stay.checkIn),
      checkInTime: arrives ? to.checkInTime : stay.checkInTime,
      checkOut: leaves ? to.checkOut : addDaysIso(shiftDays, stay.checkOut),
      checkOutTime: leaves ? to.checkOutTime : stay.checkOutTime,
    };
  });
}

/** Paid nights of every room in a line; a stay within one day is one night. */
function nightsPerRoom(line: readonly Stay[]): number[] {
  const nights = line.map((s) => calendarNights(s.checkIn, s.checkOut));
  if (nights.length > 0 && !nights.some((n) => n > 0)) {
    nights[nights.length - 1] = 1;
  }
  return nights;
}

export type PlannedRoom = { bookingRoomId: string; number: string; amount: number };

/**
 * What an edited booking with several rooms costs. A room keeps its stored amount until
 * its nights, guests or category change. `null` while the prices are not loaded.
 */
export function planRooms(params: {
  lines: ReadonlyArray<readonly BookingRoom[]>;
  /** Guests typed in the form, one entry per line. */
  guests: readonly GuestCounts[];
  from: Stay;
  to: Stay;
  /** The room chosen in the form for a row of the booking. */
  targetOf: (room: BookingRoom) => { number: string; category?: Category };
}): {
  rooms: PlannedRoom[];
  total: number;
  deposit: number;
  repriced: boolean;
} | null {
  const rooms: PlannedRoom[] = [];
  let total = 0;
  let deposit = 0;
  let repriced = false;

  for (const [lineIndex, line] of params.lines.entries()) {
    const before = line.map(stayOf);
    const after = moveLine(before, params.from, params.to);
    const nightsBefore = nightsPerRoom(before);
    const nights = nightsPerRoom(after);
    const guests = params.guests[lineIndex]!;

    for (const [index, room] of line.entries()) {
      const { number, category } = params.targetOf(room);
      if (!category) {
        return null;
      }
      const keepsPrice =
        nights[index] === nightsBefore[index] &&
        category.code === room.categoryCode &&
        guests.adults === room.adults &&
        guests.children === room.children &&
        guests.infants === room.infants;
      const amount =
        keepsPrice && room.amount != null
          ? Number(room.amount)
          : calcAgeTotal(category, guests, nights[index]!);
      rooms.push({ bookingRoomId: room.bookingRoomId, number, amount });
      total += amount;
      deposit += calcDeposit(amount, category.depositPercent);
      repriced ||= !keepsPrice;
    }
  }
  return { rooms, total, deposit, repriced };
}

/** Rooms an extension prolongs: a group leaves together, so all that stay to the end. */
export function roomsUntilCheckOut(booking: Booking): BookingRoom[] {
  const last = groupIntoLines(activeRooms(booking)).map(
    (line) => line[line.length - 1]!,
  );
  const untilTheEnd = last.filter((r) => r.checkOut === booking.checkOut);
  if (untilTheEnd.length > 0) {
    return untilTheEnd;
  }
  const latest = last.map(endsAt).sort().at(-1);
  return last.filter((r) => endsAt(r) === latest);
}

/** Nights an extension adds to the bill; 0 until a later date is chosen. */
export function addedNights(booking: Booking, newCheckOut: string): number {
  if (!newCheckOut || newCheckOut <= booking.checkOut) {
    return 0;
  }
  return Math.max(
    1,
    nightsBetween(booking.checkIn, newCheckOut) -
      nightsBetween(booking.checkIn, booking.checkOut),
  );
}

/** The room the guests live in stays selectable even without free places. */
export function withCurrentRoom(
  list: readonly AvailableRoom[],
  current: BookingRoom | undefined,
  category: Category | undefined,
): AvailableRoom[] {
  if (!current || list.some((r) => r.id === current.roomId)) {
    return [...list];
  }
  return [
    {
      id: current.roomId,
      number: current.number,
      capacity: current.capacity,
      remainingBeds: 0,
      categoryCode: current.categoryCode,
      cottageId: current.cottageId ?? '',
      cottageName: current.cottageName,
      pricePerNight: category?.priceAdult ?? '0',
      priceAdult: category?.priceAdult,
      priceChild: category?.priceChild,
      priceInfant: category?.priceInfant,
    },
    ...list,
  ];
}

export function stayOf(source: Stay): Stay {
  const { checkIn, checkInTime, checkOut, checkOutTime } = source;
  return { checkIn, checkInTime, checkOut, checkOutTime };
}

export function sameStay(a: Stay, b: Stay): boolean {
  return startsAt(a) === startsAt(b) && endsAt(a) === endsAt(b);
}

export function staysOverlap(a: Stay, b: Stay): boolean {
  return startsAt(a) < endsAt(b) && startsAt(b) < endsAt(a);
}

function startsAt(stay: Stay): string {
  return `${stay.checkIn}T${stay.checkInTime}`;
}

function endsAt(stay: Stay): string {
  return `${stay.checkOut}T${stay.checkOutTime}`;
}
