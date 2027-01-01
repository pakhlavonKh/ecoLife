/**
 * Pure transfer / upgrade / extend money + date helpers (TRANSFER.md §2–4).
 * Age pricing: adults/children/infants via CategoryPersonPrices — never flat guests.
 */
import { BadRequestException } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { nightsBetween } from '../common/utils/dates';
import {
  calendarNightsBetween,
  formatLocalDate,
  formatLocalDateTime,
  formatLocalTime,
} from '../common/utils/datetime';
import type {
  CategoryPersonPrices,
  GuestCounts,
} from '../common/utils/guest-counts';
import {
  calcTotalAmount,
  decimalToString,
  toDecimal,
} from '../common/utils/money';
import type { PriceBreakdown, PriceBreakdownSegment } from './events/booking.events';

export type StaySegmentBounds = {
  checkIn: Date;
  checkOut: Date;
  nights: number;
};

export type TransferSplit = {
  segmentA: StaySegmentBounds;
  segmentB: StaySegmentBounds;
};

/**
 * Calendar nights for a transfer split. Times do not change the count
 * (HOURLY.md §5): 10:00 and 18:00 on the same date are the same day.
 * Unlike `nightsBetween`, a same-calendar-day stub is 0 — not billed as
 * a phantom 1-night day-use. Day-use (0+0) is assigned to the new segment.
 */
export function transferSegmentNights(from: Date, to: Date): number {
  return Math.max(0, calendarNightsBetween(from, to));
}

/**
 * Split [checkIn, checkOut) at transferTs into A=[checkIn, transferTs) and
 * B=[transferTs, checkOut). transferTs must be strictly inside the stay.
 */
export function splitStayAtTransfer(
  checkIn: Date,
  checkOut: Date,
  transferTs: Date,
): TransferSplit {
  const t = transferTs.getTime();
  if (!(t > checkIn.getTime() && t < checkOut.getTime())) {
    throw new BadRequestException(
      'transferAt must be strictly inside the current stay [checkIn, checkOut)',
    );
  }
  let nightsA = transferSegmentNights(checkIn, transferTs);
  let nightsB = transferSegmentNights(transferTs, checkOut);
  // Whole stay is same-day day-use: keep the 1 night on the destination.
  if (nightsA === 0 && nightsB === 0 && checkIn.getTime() < checkOut.getTime()) {
    nightsB = 1;
  }
  return {
    segmentA: {
      checkIn,
      checkOut: transferTs,
      nights: nightsA,
    },
    segmentB: {
      checkIn: transferTs,
      checkOut,
      nights: nightsB,
    },
  };
}

export type UpgradeMoneyPreview = {
  operation: 'upgrade' | 'transfer' | 'downgrade';
  livedNights: number;
  remainingNights: number;
  livedAmount: Decimal;
  oldRemainingAmount: Decimal;
  newRemainingAmount: Decimal;
  /** Catalog surcharge = newRemaining − oldRemaining (0 for same-class transfer). */
  suggestedSurcharge: Decimal;
  appliedSurcharge: Decimal;
  segmentAAmount: Decimal;
  segmentBAmount: Decimal;
  totalAmount: Decimal;
};

/**
 * Upgrade / transfer money at the split point.
 * - Same category → transfer: surcharge forced to 0; totals keep catalog sum of segments.
 * - Different category, remaining more expensive → upgrade.
 * - Different category, remaining cheaper → downgrade (negative surcharge).
 * Paid amounts are NOT touched here — caller sets remaining = total − paid.
 */
export function calcTransferMoney(params: {
  livedNights: number;
  remainingNights: number;
  counts: GuestCounts;
  oldPrices: CategoryPersonPrices;
  newPrices: CategoryPersonPrices;
  sameCategory: boolean;
  /** Admin override; ignored when sameCategory. */
  surchargeOverride?: Decimal | string | number | null;
}): UpgradeMoneyPreview {
  const {
    livedNights,
    remainingNights,
    counts,
    oldPrices,
    newPrices,
    sameCategory,
  } = params;

  const livedAmount = calcTotalAmount(livedNights, counts, oldPrices);
  const oldRemainingAmount = calcTotalAmount(
    remainingNights,
    counts,
    oldPrices,
  );
  const newRemainingAmount = calcTotalAmount(
    remainingNights,
    counts,
    newPrices,
  );

  if (sameCategory) {
    const segmentAAmount = livedAmount;
    const segmentBAmount = oldRemainingAmount;
    return {
      operation: 'transfer',
      livedNights,
      remainingNights,
      livedAmount,
      oldRemainingAmount,
      newRemainingAmount: oldRemainingAmount,
      suggestedSurcharge: new Decimal(0),
      appliedSurcharge: new Decimal(0),
      segmentAAmount,
      segmentBAmount,
      totalAmount: segmentAAmount.add(segmentBAmount).toDecimalPlaces(2),
    };
  }

  const suggestedSurcharge = newRemainingAmount
    .sub(oldRemainingAmount)
    .toDecimalPlaces(2);
  const appliedSurcharge =
    params.surchargeOverride != null
      ? toDecimal(params.surchargeOverride).toDecimalPlaces(2)
      : suggestedSurcharge;
  const segmentAAmount = livedAmount;
  const segmentBAmount = oldRemainingAmount
    .add(appliedSurcharge)
    .toDecimalPlaces(2);

  return {
    operation: suggestedSurcharge.lt(0) ? 'downgrade' : 'upgrade',
    livedNights,
    remainingNights,
    livedAmount,
    oldRemainingAmount,
    newRemainingAmount,
    suggestedSurcharge,
    appliedSurcharge,
    segmentAAmount,
    segmentBAmount,
    totalAmount: segmentAAmount.add(segmentBAmount).toDecimalPlaces(2),
  };
}

/** Cost of added nights at current category age prices (extend). */
export function calcExtendAmount(
  addedNights: number,
  counts: GuestCounts,
  prices: CategoryPersonPrices,
): Decimal {
  if (addedNights < 1) {
    throw new BadRequestException('extend requires at least one added night');
  }
  return calcTotalAmount(addedNights, counts, prices);
}

export type ExtendMoneyPreview = {
  previousNights: number;
  addedNights: number;
  newNights: number;
  catalogAddedAmount: Decimal;
  appliedAddedAmount: Decimal;
  /** appliedAddedAmount divided between the extended rooms, in the given order. */
  roomAmounts: Decimal[];
  previousTotal: Decimal;
  newTotal: Decimal;
};

/** Guests of one extended room and the prices of the room they stay in. */
export type ExtendedRoomPrice = {
  counts: GuestCounts;
  prices: CategoryPersonPrices;
};

/** Divide `amount` in proportion to `weights`; the last share takes the rounding. */
export function divideAmount(
  amount: Decimal,
  weights: readonly Decimal[],
): Decimal[] {
  const sum = weights.reduce((acc, w) => acc.add(w), new Decimal(0));
  let left = amount;
  return weights.map((weight, index) => {
    if (index === weights.length - 1) {
      return left;
    }
    const share = sum.gt(0)
      ? amount.mul(weight).div(sum)
      : amount.div(weights.length);
    const rounded = share.toDecimalPlaces(2);
    left = left.sub(rounded);
    return rounded;
  });
}

/** Extend money for one room — see calcRoomsExtendMoney. */
export function calcExtendMoney(params: {
  previousCheckIn: Date;
  previousCheckOut: Date;
  newCheckOut: Date;
  counts: GuestCounts;
  prices: CategoryPersonPrices;
  previousTotal: Decimal | string | number;
  /** Admin override for the added-nights charge. */
  addedAmountOverride?: Decimal | string | number | null;
}): ExtendMoneyPreview {
  const { counts, prices, ...rest } = params;
  return calcRoomsExtendMoney({ ...rest, rooms: [{ counts, prices }] });
}

/**
 * Added nights are paid in every room that stays longer: its own guests at the
 * prices of its own category. A negotiated amount covers all rooms together.
 */
export function calcRoomsExtendMoney(params: {
  previousCheckIn: Date;
  previousCheckOut: Date;
  newCheckOut: Date;
  rooms: readonly ExtendedRoomPrice[];
  previousTotal: Decimal | string | number;
  /** Admin override for the added-nights charge. */
  addedAmountOverride?: Decimal | string | number | null;
}): ExtendMoneyPreview {
  if (!(params.newCheckOut.getTime() > params.previousCheckOut.getTime())) {
    throw new BadRequestException(
      'newCheckOut must be after the current checkOut',
    );
  }
  const previousNights = nightsBetween(
    params.previousCheckIn,
    params.previousCheckOut,
  );
  // Same calendar night count (e.g. only time change later same day) —
  // still charge at least the extend window as 1 night when checkOut moves.
  // Spec: pay for added nights; if calendar nights unchanged, treat as 1.
  const addedNights = Math.max(
    1,
    nightsBetween(params.previousCheckIn, params.newCheckOut) - previousNights,
  );

  const catalogByRoom = params.rooms.map((room) =>
    calcExtendAmount(addedNights, room.counts, room.prices),
  );
  const catalogAddedAmount = catalogByRoom
    .reduce((sum, amount) => sum.add(amount), new Decimal(0))
    .toDecimalPlaces(2);
  const appliedAddedAmount =
    params.addedAmountOverride != null
      ? toDecimal(params.addedAmountOverride).toDecimalPlaces(2)
      : catalogAddedAmount;
  const previousTotal = toDecimal(params.previousTotal);
  return {
    previousNights,
    addedNights,
    newNights: previousNights + addedNights,
    catalogAddedAmount,
    appliedAddedAmount,
    roomAmounts: divideAmount(appliedAddedAmount, catalogByRoom),
    previousTotal,
    newTotal: previousTotal.add(appliedAddedAmount).toDecimalPlaces(2),
  };
}

export function buildPriceBreakdown(params: {
  segments: Array<{
    segmentIndex: number;
    bookingRoomId: string;
    roomId: string;
    checkIn: Date;
    checkOut: Date;
    bedsBooked: number;
    amount: Decimal | string | number;
    isActive: boolean;
    guests?: GuestCounts;
    nightlySubtotal?: string;
    nights?: number;
    categoryCode?: string;
    roomNumber?: string;
  }>;
  total: Decimal | string | number;
  lastAdjustment?: PriceBreakdown['lastAdjustment'];
}): PriceBreakdown {
  const segments: PriceBreakdownSegment[] = params.segments.map((s) => ({
    segmentIndex: s.segmentIndex,
    bookingRoomId: s.bookingRoomId,
    roomId: s.roomId,
    checkIn: s.checkIn.toISOString(),
    checkOut: s.checkOut.toISOString(),
    bedsBooked: s.bedsBooked,
    amount: decimalToString(s.amount),
    isActive: s.isActive,
    adults: s.guests?.adults,
    children: s.guests?.children,
    infants: s.guests?.infants,
    nightlySubtotal: s.nightlySubtotal,
    nights: s.nights,
    categoryCode: s.categoryCode,
    roomNumber: s.roomNumber,
  }));
  return {
    version: 1,
    segments,
    total: decimalToString(params.total),
    ...(params.lastAdjustment
      ? { lastAdjustment: params.lastAdjustment }
      : {}),
  };
}

/** Human-readable transfer instant for audit / events. */
export function formatTransferAt(instant: Date): string {
  return formatLocalDateTime(instant);
}

export function transferLocalParts(instant: Date): {
  date: string;
  time: string;
} {
  return {
    date: formatLocalDate(instant),
    time: formatLocalTime(instant),
  };
}
