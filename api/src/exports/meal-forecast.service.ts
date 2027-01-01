import {
  BadRequestException,
  Injectable,
  StreamableFile,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingStatus } from '@prisma/client';
import { isHoldExpired } from '../availability/hold';
import { guestsBySegment } from '../bookings/booking-lines';
import {
  addLocalDays,
  formatLocalDate,
  parseLocalDateTime,
} from '../common/utils/datetime';
import { totalGuests } from '../common/utils/guest-counts';
import { PrismaService } from '../prisma/prisma.service';
import {
  MEAL_FORECAST_MAX_DAYS,
  buildDayMealCounts,
  enumerateDatesInclusive,
  hasAnyMeal,
  parseMealTimes,
  type MealTimes,
  type StayForMeals,
} from './meal-forecast.engine';
import { formatExportDateTime } from './meal-forecast.format';
import { buildMealForecastPdf } from './meal-forecast.pdf';
import type { MealForecastRoomRow } from './meal-forecast.types';
import { buildMealForecastXlsx } from './meal-forecast.xlsx';

/** Paid / confirmed stays for kitchen — unpaid holds excluded by default. */
export const MEAL_FORECAST_STATUSES: readonly BookingStatus[] = [
  BookingStatus.deposit_paid,
  BookingStatus.confirmed,
  BookingStatus.checked_in,
];

@Injectable()
export class MealForecastService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  getMealTimes(): MealTimes {
    return parseMealTimes({
      breakfast: this.config.get<string>('MEAL_BREAKFAST_TIME') ?? undefined,
      lunch: this.config.get<string>('MEAL_LUNCH_TIME') ?? undefined,
      dinner: this.config.get<string>('MEAL_DINNER_TIME') ?? undefined,
    });
  }

  async getForecastData(opts: {
    from?: string;
    to?: string;
    includePending?: boolean;
  }) {
    const payload = await this.getForecastPayload(opts);
    return payload;
  }

  async buildExport(opts: {
    from?: string;
    to?: string;
    format: 'xlsx' | 'pdf';
    includePending?: boolean;
  }): Promise<{ file: StreamableFile; filename: string }> {
    const payload = await this.getForecastPayload(opts);
    const { from, to } = payload;

    const buffer =
      opts.format === 'pdf'
        ? await buildMealForecastPdf(payload)
        : await buildMealForecastXlsx(payload);

    const filename = `meal-forecast_${from}_${to}.${opts.format === 'pdf' ? 'pdf' : 'xlsx'}`;
    const contentType =
      opts.format === 'pdf'
        ? 'application/pdf'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    return {
      filename,
      file: new StreamableFile(buffer, {
        type: contentType,
        disposition: `attachment; filename="${filename}"`,
      }),
    };
  }

  private async getForecastPayload(opts: {
    from?: string;
    to?: string;
    includePending?: boolean;
  }) {
    const today = formatLocalDate(new Date());
    const from = opts.from || today;
    const to = opts.to || from;
    this.assertDateRange(from, to);

    const mealTimes = this.getMealTimes();
    const dates = enumerateDatesInclusive(from, to);

    // Any stay that could cover a meal in [from, to].
    const rangeStart = parseLocalDateTime(from, mealTimes.breakfast, 'from');
    const fetchEnd = addLocalDays(
      parseLocalDateTime(to, { hours: 23, minutes: 59 }, 'to'),
      1,
    );

    const statuses: BookingStatus[] = opts.includePending
      ? [BookingStatus.pending_payment, ...MEAL_FORECAST_STATUSES]
      : [...MEAL_FORECAST_STATUSES];

    const bookings = await this.prisma.booking.findMany({
      where: {
        status: { in: statuses },
        checkIn: { lt: fetchEnd },
        checkOut: { gt: rangeStart },
      },
      include: {
        bookingRooms: {
          where: { isActive: true },
          include: {
            room: { include: { cottage: true } },
          },
          orderBy: { room: { number: 'asc' } },
        },
      },
      orderBy: [{ checkIn: 'asc' }, { publicCode: 'asc' }],
    });

    const now = new Date();
    const activeBookings = bookings.filter((b) => !isHoldExpired(b, now));

    const stays: StayForMeals[] = activeBookings.map((b) => ({
      checkIn: b.checkIn,
      checkOut: b.checkOut,
      adults: b.adults,
      children: b.children,
      infants: b.infants,
      guests: totalGuests(b),
    }));

    const days = buildDayMealCounts(stays, dates, mealTimes);

    // Every room with its own guests and dates: a group lives in several rooms at once,
    // a moved party in one after another.
    const rooms: MealForecastRoomRow[] = activeBookings.flatMap((b) => {
      const guests = guestsBySegment(b.bookingRooms, b, b.priceBreakdown);
      return b.bookingRooms
        .filter((segment) => hasAnyMeal(segment, dates, mealTimes))
        .map((segment) => {
          const counts = guests.get(segment.id)!;
          return {
            roomNumber: segment.room.number,
            cottageName: segment.room.cottage.name,
            ...counts,
            guests: totalGuests(counts),
            checkInLabel: formatExportDateTime(segment.checkIn),
            checkOutLabel: formatExportDateTime(segment.checkOut),
            checkIn: segment.checkIn,
            checkOut: segment.checkOut,
          };
        });
    });

    rooms.sort((a, b) => {
      const byRoom = a.roomNumber.localeCompare(b.roomNumber, 'ru', {
        numeric: true,
      });
      if (byRoom !== 0) return byRoom;
      return a.checkIn.getTime() - b.checkIn.getTime();
    });

    return { from, to, mealTimes, days, rooms };
  }

  private assertDateRange(from: string, to: string): void {
    try {
      enumerateDatesInclusive(from, to);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid date range';
      if (message.includes('at most')) {
        throw new BadRequestException(
          `Диапазон не больше ${MEAL_FORECAST_MAX_DAYS} дней`,
        );
      }
      if (message.includes('from must')) {
        throw new BadRequestException('from must be <= to');
      }
      throw new BadRequestException(message);
    }
  }
}
