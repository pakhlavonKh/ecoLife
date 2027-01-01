/**
 * Plan an edit of a booking that has several segments: what every booking_rooms row
 * becomes after the dates, rooms or guests were changed. Pure — free places and the
 * prices of the target rooms are looked up by BookingsService.
 */
import { BadRequestException, ConflictException } from '@nestjs/common';
import { occupyingBeds, type GuestCounts } from '../common/utils/guest-counts';
import {
  groupIntoLines,
  moveLine,
  needsMorePlace,
  nightsPerSegment,
  resolveLineGuests,
  sameGuests,
  sumGuests,
  type LineSegment,
  type StayBounds,
} from './booking-lines';

type NumberedSegment = LineSegment & { room: { number: string } };

/** One row of the edit form. Guests are required for a group whose totals change. */
export type SegmentRequest = {
  bookingRoomId: string;
  roomId: string;
  adults?: number;
  children?: number;
  infants?: number;
};

export type PlannedSegment<T> = StayBounds & {
  segment: T;
  roomId: string;
  guests: GuestCounts;
  beds: number;
  nights: number;
  /** Nights or guests differ, so the stored amount no longer fits. */
  priceChanged: boolean;
  /** Asks for more than the segment holds now — free places must be checked. */
  needsPlace: boolean;
};

export function planSegmentEdit<T extends NumberedSegment>(params: {
  segments: readonly T[];
  totalsBefore: GuestCounts;
  totals: GuestCounts;
  priceBreakdown: unknown;
  /** Current dates of the whole booking. */
  from: StayBounds;
  /** New dates of the whole booking, null when they were not edited. */
  to: StayBounds | null;
  requested: readonly SegmentRequest[];
}): PlannedSegment<T>[] {
  const { segments, from, to } = params;
  const requested = new Map(params.requested.map((r) => [r.bookingRoomId, r]));
  const known = new Set(segments.map((s) => s.id));
  if ([...requested.keys()].some((id) => !known.has(id))) {
    throw new ConflictException(
      'Номера этой брони уже изменились. Обновите страницу и повторите правку.',
    );
  }

  const lines = groupIntoLines(segments);
  const guestsBefore = resolveLineGuests(
    lines,
    params.totalsBefore,
    params.priceBreakdown,
  );
  const guestsAfter = guestsPerLine(lines, guestsBefore, requested, params);

  const plan = lines.flatMap((line, lineIndex) => {
    const bounds = to ? moveLine(line, from, to) : line;
    const nightsBefore = nightsPerSegment(line);
    const nights = nightsPerSegment(bounds);
    const guests = guestsAfter[lineIndex]!;
    const guestsChanged = !sameGuests(guests, guestsBefore[lineIndex]!);

    return line.map((segment, index): PlannedSegment<T> => {
      const { checkIn, checkOut } = bounds[index]!;
      const roomId = requested.get(segment.id)?.roomId ?? segment.roomId;
      const beds = guestsChanged ? occupyingBeds(guests) : segment.bedsBooked;
      return {
        segment,
        roomId,
        guests,
        beds,
        checkIn,
        checkOut,
        nights: nights[index]!,
        priceChanged: guestsChanged || nights[index] !== nightsBefore[index],
        needsPlace: needsMorePlace(segment, { roomId, beds, checkIn, checkOut }),
      };
    });
  });

  assertDatesMakeSense(plan);
  assertRoomsDoNotRepeat(plan);
  return plan;
}

function guestsPerLine(
  lines: ReadonlyArray<readonly NumberedSegment[]>,
  guestsBefore: GuestCounts[],
  requested: ReadonlyMap<string, SegmentRequest>,
  params: { totalsBefore: GuestCounts; totals: GuestCounts },
): GuestCounts[] {
  if (lines.length === 1) {
    return [params.totals];
  }
  const splitGiven = [...requested.values()].some((r) => r.adults !== undefined);
  if (!splitGiven && sameGuests(params.totals, params.totalsBefore)) {
    return guestsBefore;
  }

  const guests = lines.map((line) => {
    const counts = line.map((segment) => requestedGuests(requested.get(segment.id)));
    const first = counts[0];
    if (!first || counts.some((c) => !c || !sameGuests(c, first))) {
      throw new BadRequestException(
        'Не указано, сколько гостей в каждом номере. Обновите страницу и повторите правку.',
      );
    }
    if (occupyingBeds(first) < 1) {
      throw new BadRequestException(
        `В номере ${line[0]!.room.number} не осталось гостей. Распределите гостей по всем номерам брони.`,
      );
    }
    return first;
  });
  if (!sameGuests(sumGuests(guests), params.totals)) {
    throw new BadRequestException(
      'Гости по номерам в сумме не совпадают с общим числом гостей брони.',
    );
  }
  return guests;
}

function requestedGuests(request?: SegmentRequest): GuestCounts | null {
  if (request?.adults === undefined) {
    return null;
  }
  return {
    adults: request.adults,
    children: request.children ?? 0,
    infants: request.infants ?? 0,
  };
}

function assertDatesMakeSense(
  plan: ReadonlyArray<PlannedSegment<NumberedSegment>>,
): void {
  const broken = plan.find((p) => p.checkIn.getTime() >= p.checkOut.getTime());
  if (broken) {
    throw new BadRequestException(
      `Так даты изменить нельзя: в номере ${broken.segment.room.number} выезд окажется раньше заезда.`,
    );
  }
}

function assertRoomsDoNotRepeat(
  plan: ReadonlyArray<PlannedSegment<NumberedSegment>>,
): void {
  const repeats = plan.some((a, index) =>
    plan
      .slice(index + 1)
      .some(
        (b) =>
          a.roomId === b.roomId &&
          a.checkIn.getTime() < b.checkOut.getTime() &&
          b.checkIn.getTime() < a.checkOut.getTime(),
      ),
  );
  if (repeats) {
    throw new BadRequestException(
      'Один и тот же номер выбран в этой брони дважды на одни и те же даты.',
    );
  }
}
