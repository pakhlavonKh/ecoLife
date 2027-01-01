import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ActorType,
  BookingSource,
  BookingStatus,
  PaymentRecordStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { AvailabilityService, BEDS_UNAVAILABLE_MESSAGE } from '../availability/availability.service';
import { expiredHoldWhere, isHoldExpired } from '../availability/hold';
import { STAFF_EXTRA_GUESTS } from '../availability/occupancy';
import { AuditService, type AuditActor } from '../audit/audit.service';
import {
  BOOKING_WITH_ROOMS,
  lockBooking,
  lockRoomRows,
  type BookingWithRooms,
} from '../common/db/row-locks';
import { validateStayDates, nightsBetween } from '../common/utils/dates';
import {
  addLocalDays,
  calendarNightsBetween,
  formatLocalDate,
  formatLocalTime,
  MS_PER_DAY,
  parseLocalDateTime,
} from '../common/utils/datetime';
import { formatGuestName } from '../common/utils/guest-name';
import {
  calcDepositAmount,
  calcNightlySubtotal,
  calcRemainingAfterTotalChange,
  calcTotalAmount,
  decimalToString,
  formatPriceBreakdownParts,
  toDecimal,
} from '../common/utils/money';
import {
  assertValidGuestCounts,
  occupyingBeds,
  type CategoryPersonPrices,
  type GuestCounts,
} from '../common/utils/guest-counts';
import { isPaymentsEnabled } from '../common/utils/env-flag';
import { normalizePhoneE164 } from '../common/utils/phone';
import { generatePublicCode } from '../common/utils/public-code';
import { customerSearchWhere } from '../customers/customer-search';
import { findOrCreateCustomer } from '../customers/find-or-create-customer';
import type { ManualPaymentProvider } from '../payments/manual-payment.constants';
import {
  PaymentsService,
  type RecordedPayment,
} from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { RoomLocksService } from '../room-locks/room-locks.service';
import {
  groupIntoLines,
  guestsBySegment,
  linesUntilCheckOut,
  needsMorePlace,
  nightsPerSegment,
  type StayBounds,
} from './booking-lines';
import { CreateBookingDto } from './dto/create-booking.dto';
import {
  CreateManualBookingDto,
  ManualBookingRoomItemDto,
} from './dto/create-manual-booking.dto';
import { ExtendBookingDto } from './dto/extend-booking.dto';
import { TransferBookingDto } from './dto/transfer-booking.dto';
import { UpdateBookingDto } from './dto/update-booking.dto';
import {
  BOOKING_CREATED_EVENT,
  BOOKING_HOLD_EXPIRED_EVENT,
  BOOKING_STATUS_CHANGED_EVENT,
  BOOKING_TRANSFERRED_EVENT,
  BOOKING_UPDATED_EVENT,
  BookingFieldChange,
  BookingSnapshot,
  BookingTransferredPayload,
  PriceBreakdown,
} from './events/booking.events';
import { planSegmentEdit, type SegmentRequest } from './segment-edit';
import {
  assertTransition,
  formatDebtUzs,
  isCheckOutBlockedByDebt,
  listAllowedTransitions,
  OCCUPYING_STATUSES,
  releasesInventory,
} from './status-machine';
import {
  buildPriceBreakdown,
  calcRoomsExtendMoney,
  calcTransferMoney,
  formatTransferAt,
  splitStayAtTransfer,
} from './transfer-math';

function guestCountsFromDto(dto: {
  adults: number;
  children?: number;
  infants?: number;
}): GuestCounts {
  const counts: GuestCounts = {
    adults: dto.adults,
    children: dto.children ?? 0,
    infants: dto.infants ?? 0,
  };
  try {
    assertValidGuestCounts(counts);
  } catch (e) {
    throw new BadRequestException(
      e instanceof Error ? e.message : 'Invalid guest counts',
    );
  }
  return counts;
}

function categoryPrices(category: {
  priceAdult: Decimal;
  priceChild: Decimal;
  priceInfant: Decimal;
}) {
  return {
    priceAdult: category.priceAdult,
    priceChild: category.priceChild,
    priceInfant: category.priceInfant,
  };
}

function isExclusionOrConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002' || error.code === 'P2034') {
      return true;
    }
  }
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  return (
    msg.includes('booking_rooms_no_overlap') ||
    msg.includes('room_locks_no_overlap') ||
    msg.includes('23P01') ||
    msg.includes('exclusion') ||
    msg.includes('could not serialize')
  );
}

type BookingSegment = BookingWithRooms['bookingRooms'][number];
type BookingRoomDetails = BookingSegment['room'];

/** A room of the booking whose guests stay until the check-out. */
type StayingRoom = {
  segment: BookingSegment;
  counts: GuestCounts;
  beds: number;
  amount: Decimal;
};

@Injectable()
export class BookingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly availability: AvailabilityService,
    private readonly payments: PaymentsService,
    private readonly events: EventEmitter2,
    private readonly auditService: AuditService,
    private readonly roomLocks: RoomLocksService,
  ) {}

  async createPublic(dto: CreateBookingDto) {
    let phone: string;
    try {
      phone = normalizePhoneE164(dto.phone);
    } catch {
      throw new BadRequestException(
        'phone must be a valid Uzbekistan number (+998…)',
      );
    }

    const stay = this.availability.validateQuery(dto.checkIn, dto.checkOut, {
      checkInTime: dto.checkInTime,
      checkOutTime: dto.checkOutTime,
    });
    const paymentsEnabled = isPaymentsEnabled(this.config);
    // Pre-requests get a longer hold so the operator can call the guest.
    const holdMs = paymentsEnabled
      ? Number(this.config.get('HOLD_MINUTES') ?? 30) * 60 * 1000
      : Number(this.config.get('REQUEST_HOLD_HOURS') ?? 6) * 60 * 60 * 1000;
    const source = paymentsEnabled
      ? BookingSource.online
      : BookingSource.online_request;

    try {
      const booking = await this.prisma.$transaction(
        async (tx) => {
          // Lock the physical room row
          const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM rooms WHERE id = ${dto.roomId}::uuid FOR UPDATE
          `;
          if (locked.length === 0) {
            throw new NotFoundException('Room not found');
          }

          const room = await tx.room.findUnique({
            where: { id: dto.roomId },
            include: {
              category: true,
              cottage: true,
            },
          });
          if (!room || !room.isActive || !room.cottage.isActive) {
            throw new BadRequestException('Room is not available for booking');
          }
          if (!room.category.isActive) {
            throw new BadRequestException('Category is not available');
          }
          const counts = guestCountsFromDto(dto);
          const beds = occupyingBeds(counts);

          if (room.capacity < beds) {
            throw new BadRequestException(
              `Room capacity (${room.capacity}) is less than occupying guests (${beds}; infants excluded)`,
            );
          }

          const prices = categoryPrices(room.category);

          await this.availability.assertRoomAcceptsGuests(
            room.id,
            room.capacity,
            beds,
            stay.checkIn,
            stay.checkOut,
            tx,
            { maxExtraCapacity: 0 },
          );

          const totalAmount = calcTotalAmount(stay.nights, counts, prices);
          const depositAmount = calcDepositAmount(
            totalAmount,
            room.category.depositPercent,
          );
          // A request is paid to the staff, so the guest still owes the whole sum.
          const remainingAmount = paymentsEnabled
            ? totalAmount.sub(depositAmount)
            : totalAmount;
          const priceBreakdown = formatPriceBreakdownParts(
            counts,
            prices,
            stay.nights,
          );

          const customer = await findOrCreateCustomer(tx, {
            firstName: dto.firstName,
            lastName: dto.lastName,
            phone,
          });

          const expiresAt = new Date(Date.now() + holdMs);

          let created = null as Awaited<
            ReturnType<typeof tx.booking.create>
          > | null;
          for (let attempt = 0; attempt < 5; attempt++) {
            const publicCode = generatePublicCode();
            try {
              created = await tx.booking.create({
                data: {
                  publicCode,
                  customerId: customer.id,
                  checkIn: stay.checkIn,
                  checkOut: stay.checkOut,
                  bedsTotal: beds,
                  adults: counts.adults,
                  children: counts.children,
                  infants: counts.infants,
                  priceOriginal: totalAmount,
                  totalAmount,
                  depositAmount,
                  paidAmount: new Decimal(0),
                  remainingAmount,
                  paymentStatus: PaymentStatus.unpaid,
                  status: BookingStatus.pending_payment,
                  source,
                  notes: dto.notes?.trim() || null,
                  expiresAt,
                  bookingRooms: {
                    create: {
                      roomId: room.id,
                      bedsBooked: beds,
                      checkIn: stay.checkIn,
                      checkOut: stay.checkOut,
                      isActive: true,
                    },
                  },
                },
              });
              break;
            } catch (e) {
              if (
                e instanceof Prisma.PrismaClientKnownRequestError &&
                e.code === 'P2002'
              ) {
                const target = (e.meta?.target as string[] | string | undefined) ?? [];
                const targetStr = Array.isArray(target)
                  ? target.join(',')
                  : String(target);
                if (targetStr.includes('public_code')) {
                  continue;
                }
              }
              throw e;
            }
          }
          if (!created) {
            throw new ConflictException(
              'Could not allocate a unique booking code, please retry',
            );
          }

          await tx.auditLog.create({
            data: {
              actorType: ActorType.customer,
              actorId: customer.id,
              entity: 'booking',
              entityId: created.id,
              action: 'create',
              diff: {
                after: {
                  publicCode: created.publicCode,
                  roomId: room.id,
                  roomNumber: room.number,
                  checkIn: stay.checkInStr,
                  checkOut: stay.checkOutStr,
                  adults: counts.adults,
                  children: counts.children,
                  infants: counts.infants,
                  bedsTotal: beds,
                  status: created.status,
                  totalAmount: decimalToString(totalAmount),
                  depositAmount: decimalToString(depositAmount),
                  priceBreakdown,
                },
              },
            },
          });

          return tx.booking.findUniqueOrThrow({
            where: { id: created.id },
            include: {
              customer: true,
              bookingRooms: {
                include: {
                  room: {
                    include: { cottage: true, category: true },
                  },
                },
              },
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15000,
        },
      );

      this.events.emit(BOOKING_CREATED_EVENT, this.toSnapshot(booking));

      const view = this.toView(booking);

      if (!paymentsEnabled) {
        return {
          ...view,
          requiresOperator: true as const,
          paymentUrl: null,
          paymentId: null,
          paymentProvider: null,
          depositInvoiceAmount: null,
        };
      }

      const invoice = await this.payments.createInvoiceForBooking(
        booking.id,
        dto.provider,
      );

      return {
        ...view,
        requiresOperator: false as const,
        paymentUrl: invoice.paymentUrl,
        paymentId: invoice.paymentId,
        paymentProvider: invoice.provider,
        depositInvoiceAmount: invoice.amount,
      };
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof UnprocessableEntityException
      ) {
        throw error;
      }
      if (isExclusionOrConflict(error)) {
        throw new ConflictException(BEDS_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
  }

  async getById(id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        customer: true,
        bookingRooms: {
          include: {
            room: { include: { cottage: true, category: true } },
          },
        },
        payments: { orderBy: { createdAt: 'desc' } },
      },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    const view = this.toView(booking);
    const recordedByIds = new Set<string>();
    for (const p of booking.payments) {
      const payload = p.payload as { recordedBy?: unknown } | null;
      if (typeof payload?.recordedBy === 'string' && payload.recordedBy) {
        recordedByIds.add(payload.recordedBy);
      }
    }
    const users =
      recordedByIds.size > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: [...recordedByIds] } },
            select: { id: true, name: true },
          })
        : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));

    return {
      ...view,
      payments: booking.payments.map((p) => {
        const payload = p.payload as { recordedBy?: unknown } | null;
        const recordedById =
          typeof payload?.recordedBy === 'string' ? payload.recordedBy : null;
        return {
          id: p.id,
          provider: p.provider,
          amount: decimalToString(p.amount),
          status: p.status,
          currency: p.currency,
          createdAt: p.createdAt.toISOString(),
          recordedById,
          recordedByName: recordedById
            ? (nameById.get(recordedById) ?? null)
            : null,
        };
      }),
    };
  }

  /**
   * Booking summary for the success page. Codes are short and the endpoint needs no
   * login, so it must never return who the guest is, their phone or staff notes.
   */
  async getByPublicCode(publicCode: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { publicCode },
      include: BOOKING_WITH_ROOMS,
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }
    return {
      publicCode: booking.publicCode,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      checkIn: formatLocalDate(booking.checkIn),
      checkOut: formatLocalDate(booking.checkOut),
      totalAmount: decimalToString(booking.totalAmount),
      depositAmount: decimalToString(booking.depositAmount),
      paidAmount: decimalToString(booking.paidAmount),
      remainingAmount: decimalToString(booking.remainingAmount),
      rooms: booking.bookingRooms.map((br) => ({
        number: br.room.number,
        cottageName: br.room.cottage.name,
      })),
    };
  }

  async listAdmin(filters?: {
    status?: BookingStatus;
    paymentStatus?: PaymentStatus;
    search?: string;
    categoryId?: string;
    categoryCode?: string;
    cottageId?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
    offset?: number;
  }) {
    const where: Prisma.BookingWhereInput = {};
    if (filters?.status) {
      where.status = filters.status;
    }
    if (filters?.paymentStatus) {
      where.paymentStatus = filters.paymentStatus;
    }
    const search = filters?.search?.trim();
    if (search) {
      where.OR = [
        { publicCode: { contains: search, mode: 'insensitive' } },
        { customer: customerSearchWhere(search) },
      ];
    }

    const roomFilter: Prisma.RoomWhereInput = {};
    if (filters?.categoryId) {
      roomFilter.categoryId = filters.categoryId;
    }
    if (filters?.categoryCode) {
      roomFilter.category = { code: filters.categoryCode.toLowerCase() };
    }
    if (filters?.cottageId) {
      roomFilter.cottageId = filters.cottageId;
    }
    if (Object.keys(roomFilter).length > 0) {
      where.bookingRooms = { some: { room: roomFilter } };
    }

    if (filters?.dateFrom || filters?.dateTo) {
      const from = filters.dateFrom
        ? parseLocalDateTime(filters.dateFrom, undefined, 'dateFrom')
        : undefined;
      // Inclusive calendar range [from, to] → exclusive instant after the `to` day.
      const toExclusive = filters.dateTo
        ? addLocalDays(parseLocalDateTime(filters.dateTo, undefined, 'dateTo'), 1)
        : undefined;
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        ...(toExclusive ? [{ checkIn: { lt: toExclusive } }] : []),
        ...(from ? [{ checkOut: { gt: from } }] : []),
      ];
    }

    const limit = Math.min(filters?.limit ?? 15, 200);
    const offset = filters?.offset ?? 0;

    const [rows, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        select: {
          id: true,
          publicCode: true,
          checkIn: true,
          checkOut: true,
          bedsTotal: true,
          adults: true,
          children: true,
          infants: true,
          priceOriginal: true,
          totalAmount: true,
          depositAmount: true,
          paidAmount: true,
          remainingAmount: true,
          priceBreakdown: true,
          paymentStatus: true,
          status: true,
          source: true,
          notes: true,
          expiresAt: true,
          createdAt: true,
          updatedAt: true,
          customer: {
            select: { id: true, firstName: true, lastName: true, phone: true },
          },
          bookingRooms: {
            select: {
              id: true,
              bedsBooked: true,
              checkIn: true,
              checkOut: true,
              isActive: true,
              segmentIndex: true,
              amount: true,
              skipCleaningBuffer: true,
              room: {
                select: {
                  id: true,
                  number: true,
                  capacity: true,
                  cottage: { select: { id: true, name: true } },
                  category: { select: { id: true, code: true, name: true } },
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      this.prisma.booking.count({ where }),
    ]);

    return {
      data: rows.map((b) => this.toView(b)),
      total,
      limit,
      offset,
    };
  }


  async createManual(
    dto: CreateManualBookingDto,
    actor: { type: ActorType; id: string },
  ) {
    let phone: string;
    try {
      phone = normalizePhoneE164(dto.phone);
    } catch {
      throw new BadRequestException(
        'phone must be a valid Uzbekistan number (+998…)',
      );
    }

    const stay = this.availability.validateQuery(dto.checkIn, dto.checkOut, {
      checkInTime: dto.checkInTime,
      checkOutTime: dto.checkOutTime,
      allowPast: true,
    });

    const roomInputs: ManualBookingRoomItemDto[] = [];
    if (dto.rooms && dto.rooms.length > 0) {
      roomInputs.push(...dto.rooms);
    } else if (dto.roomId) {
      roomInputs.push({
        roomId: dto.roomId,
        adults: dto.adults ?? 1,
        children: dto.children ?? 0,
        infants: dto.infants ?? 0,
      });
    } else {
      throw new BadRequestException('At least one room must be selected');
    }

    const uniqueRoomIds = new Set(roomInputs.map((r) => r.roomId));
    if (uniqueRoomIds.size !== roomInputs.length) {
      throw new BadRequestException(
        'Duplicate rooms cannot be selected in the same booking',
      );
    }

    const totalAdultsAcrossRooms = roomInputs.reduce(
      (sum, r) => sum + (r.adults ?? 0),
      0,
    );
    if (totalAdultsAcrossRooms < 1) {
      throw new BadRequestException('Booking must have at least 1 adult guest');
    }

    try {
      const booking = await this.prisma.$transaction(
        async (tx) => {
          const roomIds = roomInputs.map((r) => r.roomId);
          await lockRoomRows(tx, roomIds);

          const dbRooms = await tx.room.findMany({
            where: { id: { in: roomIds } },
            include: { category: true, cottage: true },
          });
          if (dbRooms.length !== roomIds.length) {
            throw new NotFoundException('One or more selected rooms not found');
          }

          const roomItems: Array<{
            room: (typeof dbRooms)[number];
            counts: GuestCounts;
            beds: number;
            prices: CategoryPersonPrices;
            roomTotal: Decimal;
            roomDeposit: Decimal;
            priceBreakdown: ReturnType<typeof formatPriceBreakdownParts>;
          }> = [];

          let totalAmount = new Decimal(0);
          let depositAmount = new Decimal(0);
          let totalAdults = 0;
          let totalChildren = 0;
          let totalInfants = 0;
          let totalBeds = 0;

          for (const item of roomInputs) {
            const room = dbRooms.find((r) => r.id === item.roomId);
            if (!room || !room.isActive || !room.cottage.isActive) {
              throw new BadRequestException(
                `Room ${room?.number ?? item.roomId} is not available for booking`,
              );
            }
            if (!room.category.isActive) {
              throw new BadRequestException(
                `Category for room ${room.number} is not available`,
              );
            }

            const counts: GuestCounts = {
              adults: item.adults ?? 0,
              children: item.children ?? 0,
              infants: item.infants ?? 0,
            };
            const beds = occupyingBeds(counts);

            if (beds < 1) {
              throw new BadRequestException(
                `В номере ${room.number} нет гостей. Распределите гостей по номерам или уберите этот номер.`,
              );
            }
            if (room.capacity + STAFF_EXTRA_GUESTS < beds) {
              throw new BadRequestException(
                `Room ${room.number} capacity (${room.capacity}) plus ${STAFF_EXTRA_GUESTS} extra allowed guests is less than occupying guests (${beds}; infants excluded)`,
              );
            }

            await this.availability.assertRoomAcceptsGuests(
              room.id,
              room.capacity,
              beds,
              stay.checkIn,
              stay.checkOut,
              tx,
              { maxExtraCapacity: STAFF_EXTRA_GUESTS },
            );

            const prices = categoryPrices(room.category);
            const roomTotal = calcTotalAmount(stay.nights, counts, prices);
            const roomDeposit = calcDepositAmount(
              roomTotal,
              room.category.depositPercent,
            );
            const priceBreakdown = formatPriceBreakdownParts(
              counts,
              prices,
              stay.nights,
            );

            totalAdults += counts.adults;
            totalChildren += counts.children;
            totalInfants += counts.infants;
            totalBeds += beds;
            totalAmount = totalAmount.add(roomTotal);
            depositAmount = depositAmount.add(roomDeposit);

            roomItems.push({
              room,
              counts,
              beds,
              prices,
              roomTotal,
              roomDeposit,
              priceBreakdown,
            });
          }

          const overallPriceBreakdown =
            roomItems.length === 1
              ? roomItems[0].priceBreakdown
              : {
                  nightlySubtotal: decimalToString(
                    totalAmount.div(Math.max(1, stay.nights)),
                  ),
                  total: decimalToString(totalAmount),
                  adults: totalAdults,
                  children: totalChildren,
                  infants: totalInfants,
                  nights: stay.nights,
                  rooms: roomItems.map((ri) => ({
                    roomId: ri.room.id,
                    roomNumber: ri.room.number,
                    cottageName: ri.room.cottage.name,
                    categoryCode: ri.room.category.code,
                    ...ri.priceBreakdown,
                  })),
                };

          const customer = await findOrCreateCustomer(tx, {
            firstName: dto.firstName,
            lastName: dto.lastName,
            phone,
          });

          let created = null as Awaited<
            ReturnType<typeof tx.booking.create>
          > | null;
          for (let attempt = 0; attempt < 5; attempt++) {
            const publicCode = generatePublicCode();
            try {
              created = await tx.booking.create({
                data: {
                  publicCode,
                  customerId: customer.id,
                  checkIn: stay.checkIn,
                  checkOut: stay.checkOut,
                  bedsTotal: totalBeds,
                  adults: totalAdults,
                  children: totalChildren,
                  infants: totalInfants,
                  priceOriginal: totalAmount,
                  totalAmount,
                  depositAmount,
                  paidAmount: new Decimal(0),
                  remainingAmount: totalAmount,
                  paymentStatus: PaymentStatus.unpaid,
                  status: BookingStatus.confirmed,
                  source: BookingSource.manual,
                  notes: dto.notes?.trim() || null,
                  expiresAt: null,
                  createdById: actor.id,
                  priceBreakdown:
                    overallPriceBreakdown as unknown as Prisma.InputJsonValue,
                  bookingRooms: {
                    create: roomItems.map((ri, index) => ({
                      roomId: ri.room.id,
                      bedsBooked: ri.beds,
                      checkIn: stay.checkIn,
                      checkOut: stay.checkOut,
                      isActive: true,
                      segmentIndex: index,
                      amount: ri.roomTotal,
                    })),
                  },
                },
              });
              break;
            } catch (e) {
              if (
                e instanceof Prisma.PrismaClientKnownRequestError &&
                e.code === 'P2002'
              ) {
                const target =
                  (e.meta?.target as string[] | string | undefined) ?? [];
                const targetStr = Array.isArray(target)
                  ? target.join(',')
                  : String(target);
                if (targetStr.includes('public_code')) {
                  continue;
                }
              }
              throw e;
            }
          }
          if (!created) {
            throw new ConflictException(
              'Could not allocate a unique booking code, please retry',
            );
          }

          await tx.auditLog.create({
            data: {
              actorType: actor.type,
              actorId: actor.id,
              entity: 'booking',
              entityId: created.id,
              action: 'create_manual',
              diff: {
                after: {
                  publicCode: created.publicCode,
                  rooms: roomItems.map((ri) => ({
                    roomId: ri.room.id,
                    roomNumber: ri.room.number,
                    bedsBooked: ri.beds,
                    amount: decimalToString(ri.roomTotal),
                  })),
                  checkIn: stay.checkInStr,
                  checkOut: stay.checkOutStr,
                  adults: totalAdults,
                  children: totalChildren,
                  infants: totalInfants,
                  bedsTotal: totalBeds,
                  status: created.status,
                  totalAmount: decimalToString(totalAmount),
                  source: BookingSource.manual,
                  priceBreakdown: overallPriceBreakdown,
                },
              },
            },
          });

          return tx.booking.findUniqueOrThrow({
            where: { id: created.id },
            include: {
              customer: true,
              bookingRooms: {
                include: {
                  room: {
                    include: { cottage: true, category: true },
                  },
                },
              },
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15000,
        },
      );

      this.events.emit(BOOKING_CREATED_EVENT, this.toSnapshot(booking));
      return this.toView(booking);
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof UnprocessableEntityException
      ) {
        throw error;
      }
      if (isExclusionOrConflict(error)) {
        throw new ConflictException(BEDS_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
  }

  async updateBooking(
    id: string,
    dto: UpdateBookingDto,
    actor: { type: ActorType; id: string },
  ) {
    try {
      const updated = await this.prisma.$transaction(
        async (tx) => {
          const booking = await lockBooking(tx, id);
          if (
            booking.status === BookingStatus.cancelled ||
            booking.status === BookingStatus.checked_out
          ) {
            throw new UnprocessableEntityException(
              `Cannot edit booking in status ${booking.status}`,
            );
          }

          const activeSegments = booking.bookingRooms.filter(
            (br) => br.isActive,
          );
          const currentRoom =
            activeSegments[activeSegments.length - 1] ??
            booking.bookingRooms[0];
          if (!currentRoom) {
            throw new BadRequestException('Booking has no rooms');
          }

          const before = this.toDiffFields(booking);

          let phone = booking.customer.phone;
          if (dto.phone !== undefined) {
            try {
              phone = normalizePhoneE164(dto.phone);
            } catch {
              throw new BadRequestException(
                'phone must be a valid Uzbekistan number (+998…)',
              );
            }
          }

          const checkInStr = dto.checkIn ?? before.checkIn;
          const checkOutStr = dto.checkOut ?? before.checkOut;
          // Keep existing times unless the admin explicitly sends new ones.
          const stay = validateStayDates(checkInStr, checkOutStr, {
            minNights: Number(this.config.get('MIN_STAY_NIGHTS') ?? 1),
            maxNights: Number(this.config.get('MAX_STAY_NIGHTS') ?? 30),
            allowPast: true,
            checkInTime: dto.checkInTime ?? before.checkInTime,
            checkOutTime: dto.checkOutTime ?? before.checkOutTime,
          });

          const counts = guestCountsFromDto({
            adults: dto.adults ?? booking.adults,
            children: dto.children ?? booking.children,
            infants: dto.infants ?? booking.infants,
          });
          const beds = occupyingBeds(counts);
          const isMultiSegment = activeSegments.length > 1;
          const wantsConsolidate = Boolean(dto.consolidateRoomId);
          const datesChanged =
            (dto.checkIn !== undefined && stay.checkInStr !== before.checkIn) ||
            (dto.checkOut !== undefined && stay.checkOutStr !== before.checkOut) ||
            (dto.checkInTime !== undefined && stay.checkInTime !== before.checkInTime) ||
            (dto.checkOutTime !== undefined && stay.checkOutTime !== before.checkOutTime);

          let priceOriginal = booking.priceOriginal;
          let totalAmount = booking.totalAmount;
          let depositAmount = booking.depositAmount;
          let priceBreakdown: PriceBreakdown | null =
            (booking.priceBreakdown as PriceBreakdown | null) ?? null;
          const bargainedTotal =
            dto.totalAmount === undefined
              ? null
              : toDecimal(dto.totalAmount).toDecimalPlaces(2);
          if (bargainedTotal?.lte(0)) {
            throw new BadRequestException('totalAmount must be greater than 0');
          }

          if (isMultiSegment && !wantsConsolidate) {
            const edited = await this.editSegments(tx, booking, {
              totals: counts,
              stay: datesChanged ? stay : null,
              requested: dto.segmentRooms ?? [],
            });
            if (edited.repriced) {
              totalAmount = edited.total;
              priceOriginal = edited.total;
              depositAmount = edited.deposit;
            }
            if (bargainedTotal) {
              totalAmount = bargainedTotal;
            }
            if (edited.changed) {
              priceBreakdown = buildPriceBreakdown({
                segments: this.describeSegments(edited.rooms, edited.guests),
                total: totalAmount,
              });
            } else if (priceBreakdown) {
              priceBreakdown = {
                ...priceBreakdown,
                total: decimalToString(totalAmount),
              };
            }
          } else {
            // Single room booking OR consolidating multi-segment into a single room
            const targetRoomId =
              dto.consolidateRoomId ?? dto.roomId ?? currentRoom.roomId;

            if (!(await lockRoomRows(tx, [targetRoomId])).has(targetRoomId)) {
              throw new NotFoundException('Room not found');
            }

            const room = await tx.room.findUnique({
              where: { id: targetRoomId },
              include: { category: true, cottage: true },
            });
            if (!room) {
              throw new NotFoundException('Room not found');
            }
            // Guests of a switched-off room keep it, but nobody may move into one.
            const livesHere = activeSegments.some(
              (segment) => segment.roomId === room.id,
            );
            if (!livesHere && (!room.isActive || !room.cottage.isActive)) {
              throw new BadRequestException('Room is not available for booking');
            }
            if (!livesHere && !room.category.isActive) {
              throw new BadRequestException('Category is not available');
            }
            const needsPlace =
              wantsConsolidate ||
              needsMorePlace(currentRoom, {
                roomId: targetRoomId,
                beds,
                checkIn: stay.checkIn,
                checkOut: stay.checkOut,
              });
            if (needsPlace && room.capacity + STAFF_EXTRA_GUESTS < beds) {
              throw new BadRequestException(
                `Room capacity (${room.capacity}) plus ${STAFF_EXTRA_GUESTS} extra allowed guests is less than occupying guests (${beds}; infants excluded)`,
              );
            }

            const stayOrRoomChanged =
              targetRoomId !== currentRoom.roomId ||
              (dto.checkIn !== undefined && stay.checkInStr !== before.checkIn) ||
              (dto.checkOut !== undefined && stay.checkOutStr !== before.checkOut) ||
              (dto.checkInTime !== undefined && stay.checkInTime !== before.checkInTime) ||
              (dto.checkOutTime !== undefined && stay.checkOutTime !== before.checkOutTime);
            const guestsChanged =
              (dto.adults !== undefined && counts.adults !== booking.adults) ||
              (dto.children !== undefined && counts.children !== booking.children) ||
              (dto.infants !== undefined && counts.infants !== booking.infants) ||
              beds !== currentRoom.bedsBooked;
            const inventoryChanged =
              stayOrRoomChanged || guestsChanged || wantsConsolidate;

            if (needsPlace) {
              await this.availability.assertRoomAcceptsGuests(
                room.id,
                room.capacity,
                beds,
                stay.checkIn,
                stay.checkOut,
                tx,
                {
                  excludeBookingId: id,
                  maxExtraCapacity: STAFF_EXTRA_GUESTS,
                },
              );
            }

            if (inventoryChanged) {
              const prices = categoryPrices(room.category);
              totalAmount = calcTotalAmount(stay.nights, counts, prices);
              depositAmount = calcDepositAmount(
                totalAmount,
                room.category.depositPercent,
              );
              priceOriginal = totalAmount;
            }

            if (bargainedTotal) {
              totalAmount = bargainedTotal;
            }

            if (inventoryChanged) {
              await tx.bookingRoom.updateMany({
                where: { bookingId: id },
                data: { isActive: false },
              });
              await tx.bookingRoom.deleteMany({ where: { bookingId: id } });
              const newBr = await tx.bookingRoom.create({
                data: {
                  bookingId: id,
                  roomId: room.id,
                  bedsBooked: beds,
                  checkIn: stay.checkIn,
                  checkOut: stay.checkOut,
                  amount: totalAmount,
                  segmentIndex: 0,
                  isActive: OCCUPYING_STATUSES.includes(booking.status),
                },
              });

              priceBreakdown = {
                version: 1,
                total: decimalToString(totalAmount),
                segments: [
                  {
                    roomId: room.id,
                    roomNumber: room.number,
                    categoryCode: room.category.code,
                    bookingRoomId: newBr.id,
                    checkIn: stay.checkIn.toISOString(),
                    checkOut: stay.checkOut.toISOString(),
                    nights: stay.nights,
                    bedsBooked: beds,
                    amount: decimalToString(totalAmount),
                    isActive: true,
                    segmentIndex: 0,
                  },
                ],
              };
            }
          }

          const paidAmount = booking.paidAmount;
          const remainingAmount = calcRemainingAfterTotalChange(
            totalAmount,
            paidAmount,
          );

          let paymentStatus = booking.paymentStatus;
          if (paidAmount.gte(totalAmount) && totalAmount.gt(0)) {
            paymentStatus = PaymentStatus.paid_full;
          } else if (paidAmount.gte(depositAmount) && paidAmount.gt(0)) {
            paymentStatus = PaymentStatus.deposit_paid;
          } else if (paidAmount.lte(0)) {
            paymentStatus = PaymentStatus.unpaid;
          }

          await tx.customer.update({
            where: { id: booking.customerId },
            data: {
              firstName: (dto.firstName ?? booking.customer.firstName).trim(),
              lastName: (dto.lastName ?? booking.customer.lastName).trim(),
              phone,
            },
          });

          const after = await tx.booking.update({
            where: { id },
            data: {
              checkIn: stay.checkIn,
              checkOut: stay.checkOut,
              bedsTotal: beds,
              adults: counts.adults,
              children: counts.children,
              infants: counts.infants,
              priceOriginal,
              totalAmount,
              depositAmount,
              remainingAmount,
              paymentStatus,
              ...(priceBreakdown
                ? { priceBreakdown: priceBreakdown as any }
                : {}),
              ...(dto.notes !== undefined
                ? { notes: dto.notes.trim() || null }
                : {}),
            },
            include: BOOKING_WITH_ROOMS,
          });
          const afterDiff = this.toDiffFields(after);

          await tx.auditLog.create({
            data: {
              actorType: actor.type,
              actorId: actor.id,
              entity: 'booking',
              entityId: id,
              action: 'update',
              diff: {
                before,
                after: afterDiff,
              },
            },
          });

          return { booking: after, before, after: afterDiff };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15000,
        },
      );

      const changes = this.diffBookingFields(updated.before, updated.after);
      if (changes.length > 0) {
        this.events.emit(BOOKING_UPDATED_EVENT, {
          bookingId: updated.booking.id,
          publicCode: updated.booking.publicCode,
          changes,
        });
      }

      return this.toView(updated.booking);
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof UnprocessableEntityException
      ) {
        throw error;
      }
      if (isExclusionOrConflict(error)) {
        throw new ConflictException(BEDS_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
  }

  async getCalendar(fromStr: string, toStr: string) {
    const from = parseLocalDateTime(fromStr, undefined, 'from');
    const to = parseLocalDateTime(toStr, undefined, 'to');
    if (!(from.getTime() < to.getTime())) {
      throw new BadRequestException('from must be before to');
    }
    const maxDays = 62;
    const days = Math.round((to.getTime() - from.getTime()) / MS_PER_DAY);
    if (days > maxDays) {
      throw new BadRequestException(`Calendar range must be ≤ ${maxDays} days`);
    }

    const [bookings, locks] = await Promise.all([
      this.prisma.booking.findMany({
        where: {
          checkIn: { lt: to },
          checkOut: { gt: from },
          status: { not: BookingStatus.cancelled },
        },
        include: {
          customer: true,
          bookingRooms: {
            where: { isActive: true },
            include: { room: true },
          },
        },
      }),
      this.prisma.roomLock.findMany({
        where: {
          checkIn: { lt: to },
          checkOut: { gt: from },
        },
        include: { room: true },
        orderBy: { checkIn: 'asc' },
      }),
    ]);

    // A switched-off room is not for sale, but guests who live in it must stay in sight.
    const roomsInUse = bookings.flatMap((b) =>
      b.bookingRooms
        .filter((br) => br.checkIn < to && br.checkOut > from)
        .map((br) => br.roomId),
    );
    const rooms = await this.prisma.room.findMany({
      where: { OR: [{ isActive: true }, { id: { in: roomsInUse } }] },
      include: { cottage: true, category: true },
      orderBy: [{ cottage: { sortOrder: 'asc' } }, { number: 'asc' }],
    });

    const bars: Array<{
      bookingId: string;
      publicCode: string;
      status: BookingStatus;
      paymentStatus: PaymentStatus;
      checkIn: string;
      checkOut: string;
      checkInTime: string;
      checkOutTime: string;
      checkInAt: string;
      checkOutAt: string;
      customerName: string;
      roomId: string;
      roomNumber: string;
      bedsBooked: number;
      /** Transfer-out: cleaning notice without 1h buffer tail (TRANSFER.md §5). */
      skipCleaningBuffer: boolean;
      segmentIndex: number;
    }> = [];

    for (const b of bookings) {
      for (const br of b.bookingRooms) {
        bars.push({
          bookingId: b.id,
          publicCode: b.publicCode,
          status: b.status,
          paymentStatus: b.paymentStatus,
          checkIn: formatLocalDate(br.checkIn),
          checkOut: formatLocalDate(br.checkOut),
          checkInTime: formatLocalTime(br.checkIn),
          checkOutTime: formatLocalTime(br.checkOut),
          checkInAt: br.checkIn.toISOString(),
          checkOutAt: br.checkOut.toISOString(),
          customerName: formatGuestName(
            b.customer.firstName,
            b.customer.lastName,
          ),
          roomId: br.roomId,
          roomNumber: br.room.number,
          bedsBooked: br.bedsBooked,
          skipCleaningBuffer: Boolean(br.skipCleaningBuffer),
          segmentIndex: br.segmentIndex ?? 0,
        });
      }
    }

    return {
      from: formatLocalDate(from),
      to: formatLocalDate(to),
      cleaningBufferMinutes: this.availability.cleaningBufferMinutes,
      rooms: rooms.map((r) => ({
        id: r.id,
        number: r.number,
        capacity: r.capacity,
        cottageId: r.cottageId,
        cottageName: r.cottage.name,
        categoryCode: r.category.code,
        isActive: r.isActive,
      })),
      bookings: bars,
      locks: locks.map((lock) => ({
        id: lock.id,
        roomId: lock.roomId,
        roomNumber: lock.room.number,
        bookingId: lock.bookingId,
        checkIn: formatLocalDate(lock.checkIn),
        checkOut: formatLocalDate(lock.checkOut),
        checkInTime: formatLocalTime(lock.checkIn),
        checkOutTime: formatLocalTime(lock.checkOut),
        checkInAt: lock.checkIn.toISOString(),
        checkOutAt: lock.checkOut.toISOString(),
        reason: lock.reason,
      })),
    };
  }

  async transitionStatus(
    id: string,
    next: BookingStatus,
    actor: { type: ActorType; id: string },
    /** How the deposit was paid — for next = deposit_paid only. */
    depositMethod: ManualPaymentProvider = 'cash',
  ) {
    try {
      const result = await this.prisma.$transaction(
        async (tx) => {
          const booking = await lockBooking(tx, id);
          const previousStatus = booking.status;

          try {
            assertTransition(booking.status, next);
          } catch {
            throw new UnprocessableEntityException(
              `Illegal status transition: ${booking.status} → ${next}`,
            );
          }

          if (isCheckOutBlockedByDebt(next, booking.remainingAmount)) {
            throw new UnprocessableEntityException(
              `Нельзя выселить: задолженность ${formatDebtUzs(
                booking.remainingAmount,
              )}. Сначала отметьте оплату остатка.`,
            );
          }

          let after: BookingWithRooms;
          let recorded: RecordedPayment | null = null;
          if (next === BookingStatus.deposit_paid) {
            recorded = await this.recordMissingDeposit(
              tx,
              booking,
              actor,
              depositMethod,
            );
          }
          if (recorded) {
            after = recorded.booking;
          } else {
            if (releasesInventory(next)) {
              await tx.bookingRoom.updateMany({
                where: { bookingId: id },
                data: { isActive: false },
              });
              await this.roomLocks.releaseForBooking(tx, id, actor);
            }
            after = await tx.booking.update({
              where: { id },
              data: {
                status: next,
                ...(next === BookingStatus.deposit_paid
                  ? {
                      expiresAt: null,
                      paymentStatus:
                        booking.paymentStatus === PaymentStatus.paid_full
                          ? PaymentStatus.paid_full
                          : PaymentStatus.deposit_paid,
                    }
                  : {}),
              },
              include: BOOKING_WITH_ROOMS,
            });
          }

          await tx.auditLog.create({
            data: {
              actorType: actor.type,
              actorId: actor.id,
              entity: 'booking',
              entityId: id,
              action: 'status_change',
              diff: {
                before: { status: previousStatus },
                after: { status: next },
              },
            },
          });

          return { after, previousStatus, recorded };
        },
        { timeout: 15000 },
      );

      if (result.recorded) {
        // One message is enough: "payment received" already says it all.
        this.payments.announceManualPayment(result.recorded);
      } else {
        this.events.emit(BOOKING_STATUS_CHANGED_EVENT, {
          booking: this.toSnapshot(result.after),
          previousStatus: result.previousStatus,
          nextStatus: next,
        });
      }

      return this.toView(result.after);
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException ||
        error instanceof UnprocessableEntityException
      ) {
        throw error;
      }
      if (isExclusionOrConflict(error)) {
        throw new ConflictException(BEDS_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
  }

  /**
   * "Deposit received": the money must become a payment row, otherwise it is missing
   * from the revenue and from the payment history.
   * @returns null when nothing is missing (no deposit required or already paid).
   */
  private async recordMissingDeposit(
    tx: Prisma.TransactionClient,
    booking: BookingWithRooms,
    actor: { type: ActorType; id: string },
    provider: ManualPaymentProvider,
  ): Promise<RecordedPayment | null> {
    const required = Decimal.min(booking.depositAmount, booking.totalAmount);
    const missing = required.sub(booking.paidAmount);
    if (missing.gt(0)) {
      return this.payments.addManualPayment(tx, booking, {
        provider,
        amount: missing,
        actor,
      });
    }
    await this.availability.assertExpiredHoldNotResold(tx, booking);
    return null;
  }

  /**
   * Transfer / upgrade (TRANSFER.md §2–5): split stay at transferAt, free old
   * beds from that instant (no cleaning buffer) and occupy the new room — one
   * transaction through the availability engine (self-exclusion). Same category
   * → no surcharge; different category → editable surcharge via age pricing.
   */
  async transferBooking(
    id: string,
    dto: TransferBookingDto,
    actor: { type: ActorType; id: string },
  ) {
    try {
      const result = await this.prisma.$transaction(
        async (tx) => {
          const booking = await lockBooking(tx, id);
          if (
            booking.status === BookingStatus.cancelled ||
            booking.status === BookingStatus.checked_out
          ) {
            throw new UnprocessableEntityException(
              `Cannot transfer booking in status ${booking.status}`,
            );
          }
          if (!OCCUPYING_STATUSES.includes(booking.status)) {
            throw new UnprocessableEntityException(
              `Cannot transfer booking in status ${booking.status}`,
            );
          }

          const activeSegments = booking.bookingRooms.filter((br) => br.isActive);
          if (activeSegments.length === 0) {
            throw new BadRequestException('Booking has no active room segments');
          }

          const transferTime =
            dto.transferTime ??
            formatLocalTime(
              activeSegments[activeSegments.length - 1]!.checkIn,
            );
          const transferAt = parseLocalDateTime(
            dto.transferDate,
            transferTime,
            'transferDate',
          );

          if (
            transferAt.getTime() < booking.checkIn.getTime() ||
            transferAt.getTime() >= booking.checkOut.getTime()
          ) {
            throw new BadRequestException(
              'transferAt must be on/after check-in and before check-out',
            );
          }

          let covering: (typeof activeSegments)[number] | undefined;
          if (dto.bookingRoomId) {
            covering = activeSegments.find((br) => br.id === dto.bookingRoomId);
          }
          if (!covering) {
            covering = activeSegments.find(
              (br) =>
                br.checkIn.getTime() <= transferAt.getTime() &&
                transferAt.getTime() < br.checkOut.getTime(),
            );
          }
          if (!covering) {
            covering = activeSegments[0];
          }
          if (!covering) {
            throw new BadRequestException(
              'transferAt does not fall inside any active segment',
            );
          }
          if (covering.roomId === dto.roomId) {
            throw new BadRequestException(
              'Target room must differ from the current segment room',
            );
          }

          // Guests of this room only: a group has its own guests in every room.
          const guests = guestsBySegment(
            activeSegments,
            booking,
            booking.priceBreakdown,
          );
          const segmentCounts = guests.get(covering.id)!;
          const beds = occupyingBeds(segmentCounts);

          const locked = await lockRoomRows(tx, [covering.roomId, dto.roomId]);
          if (!locked.has(dto.roomId)) {
            throw new NotFoundException('Room not found');
          }

          const newRoom = await tx.room.findUnique({
            where: { id: dto.roomId },
            include: { category: true, cottage: true },
          });
          if (!newRoom || !newRoom.isActive || !newRoom.cottage.isActive) {
            throw new BadRequestException('Target room is not available');
          }
          if (!newRoom.category.isActive) {
            throw new BadRequestException('Target category is not available');
          }

          const otherActiveSegmentInTarget = activeSegments.find(
            (br) => br.id !== covering!.id && br.roomId === newRoom.id,
          );
          if (otherActiveSegmentInTarget) {
            throw new BadRequestException(
              'Target room is already occupied by another room in this booking',
            );
          }
          if (newRoom.capacity + STAFF_EXTRA_GUESTS < beds) {
            throw new BadRequestException(
              `Room capacity (${newRoom.capacity}) plus ${STAFF_EXTRA_GUESTS} extra allowed guests is less than occupying guests (${beds}; infants excluded)`,
            );
          }

          const segmentEnd = covering.checkOut;
          // Availability for the NEW segment only; exclude this booking (self).
          await this.availability.assertRoomAcceptsGuests(
            newRoom.id,
            newRoom.capacity,
            beds,
            transferAt,
            segmentEnd,
            tx,
            { excludeBookingId: id, maxExtraCapacity: STAFF_EXTRA_GUESTS },
          );

          const sameCategory =
            covering.room.categoryId === newRoom.categoryId;
          const oldPrices = categoryPrices(covering.room.category);
          const newPrices = categoryPrices(newRoom.category);

          const wholeStayMove =
            transferAt.getTime() === covering.checkIn.getTime();

          let livedNights: number;
          let remainingNights: number;
          let segmentACheckOut = transferAt;
          let segmentBCheckIn = transferAt;
          let segmentBCheckOut = segmentEnd;

          if (wholeStayMove) {
            livedNights = 0;
            remainingNights = nightsBetween(covering.checkIn, covering.checkOut);
            if (
              covering.checkIn.getTime() === booking.checkIn.getTime() &&
              covering.checkOut.getTime() === booking.checkOut.getTime()
            ) {
              remainingNights = nightsBetween(booking.checkIn, booking.checkOut);
            }
          } else {
            const split = splitStayAtTransfer(
              covering.checkIn,
              covering.checkOut,
              transferAt,
            );
            livedNights = split.segmentA.nights;
            remainingNights = split.segmentB.nights;
            segmentACheckOut = split.segmentA.checkOut;
            segmentBCheckIn = split.segmentB.checkIn;
            segmentBCheckOut = split.segmentB.checkOut;
          }

          const money = calcTransferMoney({
            livedNights,
            remainingNights,
            counts: segmentCounts,
            oldPrices,
            newPrices,
            sameCategory,
            surchargeOverride: sameCategory ? null : dto.surchargeAmount,
          });

          // Mid-stay: truncate A (skipCleaningBuffer) + insert B.
          // Whole-stay move: replace covering segment in place (no empty A).
          const nextIndex = covering.segmentIndex + (wholeStayMove ? 0 : 1);

          if (wholeStayMove) {
            await tx.bookingRoom.update({
              where: { id: covering.id },
              data: {
                roomId: newRoom.id,
                bedsBooked: beds,
                amount: money.segmentBAmount,
                skipCleaningBuffer: false,
              },
            });
          } else {
            // Bump later segments' indexes to make room for the new one.
            const later = activeSegments.filter(
              (br) => br.segmentIndex >= nextIndex,
            );
            for (const br of [...later].sort(
              (a, b) => b.segmentIndex - a.segmentIndex,
            )) {
              await tx.bookingRoom.update({
                where: { id: br.id },
                data: { segmentIndex: br.segmentIndex + 1 },
              });
            }

            await tx.bookingRoom.update({
              where: { id: covering.id },
              data: {
                checkOut: segmentACheckOut,
                amount: money.segmentAAmount,
                skipCleaningBuffer: true,
              },
            });

            const created = await tx.bookingRoom.create({
              data: {
                bookingId: id,
                roomId: newRoom.id,
                bedsBooked: beds,
                checkIn: segmentBCheckIn,
                checkOut: segmentBCheckOut,
                isActive: true,
                segmentIndex: nextIndex,
                amount: money.segmentBAmount,
                skipCleaningBuffer: false,
              },
            });
            guests.set(created.id, segmentCounts);
          }

          let finalTotal = booking.totalAmount;
          if (!sameCategory) {
            if (dto.surchargeAmount !== undefined) {
              finalTotal = booking.totalAmount
                .add(toDecimal(dto.surchargeAmount))
                .toDecimalPlaces(2);
            } else {
              finalTotal = booking.totalAmount
                .add(money.appliedSurcharge)
                .toDecimalPlaces(2);
            }
          }
          const remainingAmount = calcRemainingAfterTotalChange(
            finalTotal,
            booking.paidAmount,
          );

          let paymentStatus = booking.paymentStatus;
          if (booking.paidAmount.gte(finalTotal) && finalTotal.gt(0)) {
            paymentStatus = PaymentStatus.paid_full;
          } else if (
            booking.paidAmount.gte(booking.depositAmount) &&
            booking.paidAmount.gt(0)
          ) {
            paymentStatus = PaymentStatus.deposit_paid;
          } else if (booking.paidAmount.lte(0)) {
            paymentStatus = PaymentStatus.unpaid;
          }

          const afterRooms = await tx.bookingRoom.findMany({
            where: { bookingId: id },
            include: {
              room: { include: { cottage: true, category: true } },
            },
            orderBy: { segmentIndex: 'asc' },
          });

          const priceBreakdown = buildPriceBreakdown({
            segments: this.describeSegments(afterRooms, guests),
            total: finalTotal,
            lastAdjustment: {
              operation: money.operation,
              amount: decimalToString(money.appliedSurcharge),
              note: dto.note,
            },
          });

          const after = await tx.booking.update({
            where: { id },
            data: {
              totalAmount: finalTotal,
              remainingAmount,
              paymentStatus,
              priceBreakdown: priceBreakdown as unknown as Prisma.InputJsonValue,
              // priceOriginal unchanged — catalog snapshot at creation
            },
            include: BOOKING_WITH_ROOMS,
          });

          await tx.auditLog.create({
            data: {
              actorType: actor.type,
              actorId: actor.id,
              entity: 'booking',
              entityId: id,
              action: money.operation,
              diff: {
                before: {
                  roomId: covering.roomId,
                  roomNumber: covering.room.number,
                  category: covering.room.category.code,
                  totalAmount: decimalToString(booking.totalAmount),
                  remainingAmount: decimalToString(booking.remainingAmount),
                  paidAmount: decimalToString(booking.paidAmount),
                },
                after: {
                  roomId: newRoom.id,
                  roomNumber: newRoom.number,
                  category: newRoom.category.code,
                  transferAt: formatTransferAt(transferAt),
                  operation: money.operation,
                  surcharge: decimalToString(money.appliedSurcharge),
                  suggestedSurcharge: decimalToString(
                    money.suggestedSurcharge,
                  ),
                  totalAmount: decimalToString(finalTotal),
                  remainingAmount: decimalToString(remainingAmount),
                  paidAmount: decimalToString(booking.paidAmount),
                  skipCleaningBuffer: !wholeStayMove,
                  priceBreakdown,
                },
              },
            },
          });

          const transferredPayload: BookingTransferredPayload = {
            booking: this.toSnapshot(after),
            operation: money.operation,
            transferAt: formatTransferAt(transferAt),
            from: {
              roomId: covering.roomId,
              roomNumber: covering.room.number,
              cottageName: covering.room.cottage.name,
              categoryCode: covering.room.category.code,
              segmentIndex: covering.segmentIndex,
            },
            to: {
              roomId: newRoom.id,
              roomNumber: newRoom.number,
              cottageName: newRoom.cottage.name,
              categoryCode: newRoom.category.code,
              segmentIndex: wholeStayMove
                ? covering.segmentIndex
                : nextIndex,
            },
            // Cleaner notice only on mid-stay vacate (no buffer); whole-stay move = 0.
            releasedBeds: wholeStayMove ? 0 : beds,
            surchargeAmount: decimalToString(money.appliedSurcharge),
            priceBreakdown,
          };

          return {
            booking: after,
            money,
            transferredPayload,
            priceBreakdown,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15000,
        },
      );

      this.events.emit(
        BOOKING_TRANSFERRED_EVENT,
        result.transferredPayload,
      );

      return {
        ...this.toView(result.booking),
        priceBreakdown: result.priceBreakdown,
        operation: result.money.operation,
        surchargeAmount: decimalToString(result.money.appliedSurcharge),
        suggestedSurcharge: decimalToString(result.money.suggestedSurcharge),
        livedNights: result.money.livedNights,
        remainingNights: result.money.remainingNights,
      };
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException ||
        error instanceof BadRequestException ||
        error instanceof UnprocessableEntityException
      ) {
        throw error;
      }
      if (isExclusionOrConflict(error)) {
        throw new ConflictException(BEDS_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
  }

  /**
   * Extend the stay until a later check-out. A group leaves together, so every room
   * that is occupied until the check-out is extended and paid for. If one room cannot
   * accept the extra nights → 409 with same-class transfer offers (TRANSFER.md §4);
   * with transferToRoomId its guests spend the added nights in that other room.
   */
  async extendBooking(
    id: string,
    dto: ExtendBookingDto,
    actor: { type: ActorType; id: string },
  ) {
    try {
      const preview = await this.prisma.$transaction(
        async (tx) => {
          const booking = await lockBooking(tx, id);
          if (!OCCUPYING_STATUSES.includes(booking.status)) {
            throw new UnprocessableEntityException(
              `Cannot extend booking in status ${booking.status}`,
            );
          }

          const activeSegments = booking.bookingRooms.filter(
            (br) => br.isActive,
          );
          if (activeSegments.length === 0) {
            throw new BadRequestException('Booking has no room segments');
          }

          const newCheckOut = parseLocalDateTime(
            dto.newCheckOut,
            dto.newCheckOutTime ?? formatLocalTime(booking.checkOut),
            'newCheckOut',
          );
          if (!(newCheckOut.getTime() > booking.checkOut.getTime())) {
            throw new BadRequestException(
              'newCheckOut must be after the current check-out',
            );
          }

          const guests = guestsBySegment(
            activeSegments,
            booking,
            booking.priceBreakdown,
          );
          const staying: StayingRoom[] = linesUntilCheckOut(
            groupIntoLines(activeSegments),
            booking.checkOut,
          ).map((line) => {
            const segment = line[line.length - 1]!;
            const counts = guests.get(segment.id)!;
            return {
              segment,
              counts,
              beds: occupyingBeds(counts),
              // Site bookings keep no amount per room: one room holds the whole sum.
              amount:
                segment.amount ??
                (activeSegments.length === 1
                  ? booking.totalAmount
                  : calcTotalAmount(
                      nightsPerSegment(line)[line.length - 1]!,
                      counts,
                      categoryPrices(segment.room.category),
                    )),
            };
          });

          await lockRoomRows(tx, [
            ...staying.map((room) => room.segment.roomId),
            ...(dto.transferToRoomId ? [dto.transferToRoomId] : []),
          ]);

          const blocked: StayingRoom[] = [];
          for (const room of staying) {
            const accepts = await this.availability.roomAcceptsGuests(
              room.segment.roomId,
              room.segment.room.capacity,
              room.beds,
              room.segment.checkOut,
              newCheckOut,
              tx,
              { excludeBookingId: id, maxExtraCapacity: STAFF_EXTRA_GUESTS },
            );
            if (!accepts) {
              blocked.push(room);
            }
          }

          if (blocked.length > 1) {
            throw new ConflictException(
              `Продлить нельзя: на эти дату и время уже заняты номера ${blocked
                .map((room) => room.segment.room.number)
                .join(', ')}. Сначала переведите этих гостей в другие номера.`,
            );
          }

          let moved: StayingRoom | null = null;
          let target: BookingRoomDetails | null = null;
          if (dto.transferToRoomId) {
            moved = staying.length === 1 ? staying[0]! : (blocked[0] ?? null);
            if (!moved) {
              throw new BadRequestException(
                'Все номера этой брони можно продлить без переезда. Закройте окно и продлите ещё раз.',
              );
            }
            target = await this.findExtensionTarget(tx, {
              bookingId: id,
              roomId: dto.transferToRoomId,
              moved,
              staying,
              newCheckOut,
            });
          } else if (blocked[0]) {
            return this.offerExtensionRooms(tx, {
              bookingId: id,
              blocked: blocked[0],
              staying,
              newCheckOut,
              categoryCode: dto.offerCategoryCode,
            });
          }

          const money = calcRoomsExtendMoney({
            previousCheckIn: booking.checkIn,
            previousCheckOut: booking.checkOut,
            newCheckOut,
            rooms: staying.map((room) => ({
              counts: room.counts,
              prices: categoryPrices(
                (room === moved && target ? target : room.segment.room)
                  .category,
              ),
            })),
            previousTotal: booking.totalAmount,
            addedAmountOverride: dto.addedAmount,
          });

          let newSegmentId: string | null = null;
          for (const [index, room] of staying.entries()) {
            const added = money.roomAmounts[index]!;
            if (room === moved && target) {
              const created = await this.appendSegment(tx, booking, {
                after: room.segment,
                roomId: target.id,
                beds: room.beds,
                checkOut: newCheckOut,
                amount: added,
              });
              guests.set(created.id, room.counts);
              newSegmentId = created.id;
            } else {
              await tx.bookingRoom.update({
                where: { id: room.segment.id },
                data: {
                  checkOut: newCheckOut,
                  amount: room.amount.add(added).toDecimalPlaces(2),
                },
              });
            }
          }

          const finalTotal = money.newTotal;
          const remainingAmount = calcRemainingAfterTotalChange(
            finalTotal,
            booking.paidAmount,
          );
          let paymentStatus = booking.paymentStatus;
          if (booking.paidAmount.gte(finalTotal) && finalTotal.gt(0)) {
            paymentStatus = PaymentStatus.paid_full;
          } else if (
            booking.paidAmount.gte(booking.depositAmount) &&
            booking.paidAmount.gt(0)
          ) {
            paymentStatus = PaymentStatus.deposit_paid;
          }

          const afterRooms = await tx.bookingRoom.findMany({
            where: { bookingId: id },
            include: {
              room: { include: { cottage: true, category: true } },
            },
            orderBy: { segmentIndex: 'asc' },
          });
          const priceBreakdown = buildPriceBreakdown({
            segments: this.describeSegments(afterRooms, guests),
            total: finalTotal,
            lastAdjustment: {
              operation: 'extend',
              amount: decimalToString(money.appliedAddedAmount),
              note: dto.note,
            },
          });

          const after = await tx.booking.update({
            where: { id },
            data: {
              checkOut: newCheckOut,
              totalAmount: finalTotal,
              remainingAmount,
              paymentStatus,
              priceBreakdown:
                priceBreakdown as unknown as Prisma.InputJsonValue,
            },
            include: BOOKING_WITH_ROOMS,
          });

          await tx.auditLog.create({
            data: {
              actorType: actor.type,
              actorId: actor.id,
              entity: 'booking',
              entityId: id,
              action: moved ? 'extend_via_transfer' : 'extend',
              diff: {
                before: {
                  checkOut: formatLocalDate(booking.checkOut),
                  checkOutTime: formatLocalTime(booking.checkOut),
                  totalAmount: decimalToString(booking.totalAmount),
                  remainingAmount: decimalToString(booking.remainingAmount),
                  rooms: staying.map((room) => room.segment.room.number),
                },
                after: {
                  checkOut: formatLocalDate(newCheckOut),
                  checkOutTime: formatLocalTime(newCheckOut),
                  totalAmount: decimalToString(finalTotal),
                  remainingAmount: decimalToString(remainingAmount),
                  rooms: staying.map((room) =>
                    room === moved && target
                      ? target.number
                      : room.segment.room.number,
                  ),
                  addedNights: money.addedNights,
                  addedAmount: decimalToString(money.appliedAddedAmount),
                  catalogAddedAmount: decimalToString(
                    money.catalogAddedAmount,
                  ),
                  paidAmount: decimalToString(booking.paidAmount),
                  ...(moved && target
                    ? { transferToRoomId: target.id, newSegmentId }
                    : {}),
                  priceBreakdown,
                },
              },
            },
          });

          const lead = moved ?? staying[staying.length - 1]!;
          const from = {
            roomId: lead.segment.roomId,
            roomNumber: lead.segment.room.number,
            cottageName: lead.segment.room.cottage.name,
            categoryCode: lead.segment.room.category.code,
            segmentIndex: lead.segment.segmentIndex,
          };
          const transferredPayload: BookingTransferredPayload = {
            booking: this.toSnapshot(after),
            operation: 'extend',
            transferAt: formatTransferAt(lead.segment.checkOut),
            from,
            to:
              moved && target
                ? {
                    roomId: target.id,
                    roomNumber: target.number,
                    cottageName: target.cottage.name,
                    categoryCode: target.category.code,
                    segmentIndex: lead.segment.segmentIndex + 1,
                  }
                : from,
            releasedBeds: moved ? moved.beds : 0,
            surchargeAmount: decimalToString(money.appliedAddedAmount),
            priceBreakdown,
            previousCheckOut: formatLocalDate(booking.checkOut),
            previousCheckOutTime: formatLocalTime(booking.checkOut),
            alsoExtended: staying
              .filter((room) => room !== lead)
              .map((room) => ({
                cottageName: room.segment.room.cottage.name,
                roomNumber: room.segment.room.number,
              })),
          };

          return {
            kind: 'ok' as const,
            booking: after,
            money,
            priceBreakdown,
            transferredPayload,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          timeout: 15000,
        },
      );

      if (preview.kind === 'blocked') {
        throw new ConflictException({
          message: preview.message,
          code: preview.code,
          transferOffers: preview.transferOffers,
          requested: preview.requested,
        });
      }

      this.events.emit(
        BOOKING_TRANSFERRED_EVENT,
        preview.transferredPayload,
      );

      return {
        ...this.toView(preview.booking),
        priceBreakdown: preview.priceBreakdown,
        operation: 'extend' as const,
        addedNights: preview.money.addedNights,
        addedAmount: decimalToString(preview.money.appliedAddedAmount),
        catalogAddedAmount: decimalToString(
          preview.money.catalogAddedAmount,
        ),
      };
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof NotFoundException ||
        error instanceof BadRequestException ||
        error instanceof UnprocessableEntityException
      ) {
        throw error;
      }
      if (isExclusionOrConflict(error)) {
        throw new ConflictException(BEDS_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
  }

  /** The room where the guests of `moved` will spend the added nights. */
  private async findExtensionTarget(
    tx: Prisma.TransactionClient,
    params: {
      bookingId: string;
      roomId: string;
      moved: StayingRoom;
      staying: readonly StayingRoom[];
      newCheckOut: Date;
    },
  ): Promise<BookingRoomDetails> {
    const { moved, newCheckOut } = params;
    if (params.roomId === moved.segment.roomId) {
      throw new BadRequestException(
        'transferToRoomId must differ from the current room',
      );
    }
    if (params.staying.some((r) => r.segment.roomId === params.roomId)) {
      throw new BadRequestException(
        'В выбранном номере уже живут другие гости этой же брони.',
      );
    }
    const target = await tx.room.findUnique({
      where: { id: params.roomId },
      include: { category: true, cottage: true },
    });
    if (!target || !target.isActive || !target.cottage.isActive) {
      throw new BadRequestException('Transfer target room is not available');
    }
    if (target.capacity + STAFF_EXTRA_GUESTS < moved.beds) {
      throw new BadRequestException(
        `Room capacity (${target.capacity}) plus ${STAFF_EXTRA_GUESTS} extra allowed guests is less than occupying guests (${moved.beds})`,
      );
    }
    await this.availability.assertRoomAcceptsGuests(
      target.id,
      target.capacity,
      moved.beds,
      moved.segment.checkOut,
      newCheckOut,
      tx,
      {
        excludeBookingId: params.bookingId,
        maxExtraCapacity: STAFF_EXTRA_GUESTS,
      },
    );
    return target;
  }

  /** The room is taken for the added nights: offer free rooms of the same class. */
  private async offerExtensionRooms(
    tx: Prisma.TransactionClient,
    params: {
      bookingId: string;
      blocked: StayingRoom;
      staying: readonly StayingRoom[];
      newCheckOut: Date;
      categoryCode?: string;
    },
  ) {
    const { blocked, staying, newCheckOut } = params;
    const { segment, beds } = blocked;
    const categoryCode = (
      params.categoryCode ?? segment.room.category.code
    ).toLowerCase();
    const ownRooms = new Set(staying.map((room) => room.segment.roomId));
    const candidates = await this.availability.resolveBookableRooms({
      categoryCode,
      minCapacity: beds,
    });

    const transferOffers: Array<{
      id: string;
      number: string;
      capacity: number;
      categoryCode: string;
      cottageName: string;
      priceAdult: string;
      priceChild: string;
      priceInfant: string;
    }> = [];
    for (const room of candidates) {
      if (ownRooms.has(room.id)) {
        continue;
      }
      // No extra beds here: offer only rooms with enough regular places.
      const fits = await this.availability.roomAcceptsGuests(
        room.id,
        room.capacity,
        beds,
        segment.checkOut,
        newCheckOut,
        tx,
        { excludeBookingId: params.bookingId },
      );
      if (fits) {
        transferOffers.push({
          id: room.id,
          number: room.number,
          capacity: room.capacity,
          categoryCode: room.categoryCode,
          cottageName: room.cottageName,
          priceAdult: decimalToString(room.priceAdult),
          priceChild: decimalToString(room.priceChild),
          priceInfant: decimalToString(room.priceInfant),
        });
      }
    }

    return {
      kind: 'blocked' as const,
      message:
        staying.length === 1
          ? 'Продление в текущем номере невозможно: места заняты. Предложен перенос в свободный номер того же класса.'
          : `Номер ${segment.room.number} на эти дату и время занят, остальные номера брони можно продлить. Выберите, куда перенести гостей номера ${segment.room.number}.`,
      code: 'EXTEND_BLOCKED',
      transferOffers,
      requested: {
        bookingRoomId: segment.id,
        from: segment.checkOut.toISOString(),
        to: newCheckOut.toISOString(),
        beds,
        categoryCode,
      },
    };
  }

  /** The party of `after` goes on in another room right when that segment ends. */
  private async appendSegment(
    tx: Prisma.TransactionClient,
    booking: BookingWithRooms,
    params: {
      after: BookingSegment;
      roomId: string;
      beds: number;
      checkOut: Date;
      amount: Decimal;
    },
  ) {
    const { after } = params;
    await tx.bookingRoom.updateMany({
      where: {
        bookingId: booking.id,
        segmentIndex: { gt: after.segmentIndex },
      },
      data: { segmentIndex: { increment: 1 } },
    });
    await tx.bookingRoom.update({
      where: { id: after.id },
      data: { skipCleaningBuffer: true },
    });
    return tx.bookingRoom.create({
      data: {
        bookingId: booking.id,
        roomId: params.roomId,
        bedsBooked: params.beds,
        checkIn: after.checkOut,
        checkOut: params.checkOut,
        isActive: true,
        segmentIndex: after.segmentIndex + 1,
        amount: params.amount,
        skipCleaningBuffer: false,
      },
    });
  }

  /** Cancel expired pending_payment holds and free inventory. */
  async expireHolds(): Promise<number> {
    const expired = await this.prisma.booking.findMany({
      where: expiredHoldWhere(new Date()),
      select: { id: true },
    });

    let count = 0;
    for (const row of expired) {
      const cancelled = await this.prisma.$transaction(async (tx) => {
        // Staff may have taken a payment or confirmed it while we were waiting.
        const current = await lockBooking(tx, row.id);
        if (!isHoldExpired(current, new Date())) {
          return null;
        }

        await tx.bookingRoom.updateMany({
          where: { bookingId: row.id },
          data: { isActive: false },
        });
        await this.roomLocks.releaseForBooking(tx, row.id, {
          type: ActorType.system,
        });
        await tx.auditLog.create({
          data: {
            actorType: ActorType.system,
            actorId: null,
            entity: 'booking',
            entityId: row.id,
            action: 'expire_hold',
            diff: {
              before: { status: BookingStatus.pending_payment },
              after: { status: BookingStatus.cancelled },
            },
          },
        });
        return tx.booking.update({
          where: { id: row.id },
          data: { status: BookingStatus.cancelled },
          include: BOOKING_WITH_ROOMS,
        });
      });

      if (cancelled) {
        count += 1;
        this.events.emit(
          BOOKING_HOLD_EXPIRED_EVENT,
          this.toSnapshot(cancelled),
        );
      }
    }
    return count;
  }

  /**
   * Edit of a booking with several rooms — a group or a party that moved during the
   * stay. Every segment gets its new room, dates and guests, and a new amount only
   * if something it is priced by has changed.
   */
  private async editSegments(
    tx: Prisma.TransactionClient,
    booking: BookingWithRooms,
    edit: {
      totals: GuestCounts;
      stay: StayBounds | null;
      requested: readonly SegmentRequest[];
    },
  ) {
    const plan = planSegmentEdit({
      segments: booking.bookingRooms.filter((br) => br.isActive),
      totalsBefore: booking,
      totals: edit.totals,
      priceBreakdown: booking.priceBreakdown,
      from: booking,
      to: edit.stay,
      requested: edit.requested,
    });

    const targetIds = plan.map((p) => p.roomId);
    await lockRoomRows(tx, targetIds);
    const targets = new Map(
      (
        await tx.room.findMany({
          where: { id: { in: targetIds } },
          include: { category: true, cottage: true },
        })
      ).map((room) => [room.id, room]),
    );

    let total = new Decimal(0);
    let deposit = new Decimal(0);
    let repriced = false;
    let changed = false;
    const guests = new Map<string, GuestCounts>();

    for (const planned of plan) {
      const { segment, beds, checkIn, checkOut } = planned;
      const target = targets.get(planned.roomId);
      if (!target) {
        throw new NotFoundException('One or more target rooms not found');
      }
      // Guests of a switched-off room keep it, but nobody may move into one.
      const livesHere = target.id === segment.roomId;
      if (!livesHere && (!target.isActive || !target.cottage.isActive)) {
        throw new BadRequestException(
          `Target room ${target.number} is not available`,
        );
      }
      if (!livesHere && !target.category.isActive) {
        throw new BadRequestException(
          `Target category for room ${target.number} is not available`,
        );
      }
      if (planned.needsPlace) {
        if (target.capacity + STAFF_EXTRA_GUESTS < beds) {
          throw new BadRequestException(
            `Room ${target.number} capacity (${target.capacity}) plus ${STAFF_EXTRA_GUESTS} extra allowed guests is less than occupying guests (${beds}; infants excluded)`,
          );
        }
        const accepts = await this.availability.roomAcceptsGuests(
          target.id,
          target.capacity,
          beds,
          checkIn,
          checkOut,
          tx,
          { excludeBookingId: booking.id, maxExtraCapacity: STAFF_EXTRA_GUESTS },
        );
        if (!accepts) {
          throw new ConflictException(
            `Номер ${target.number}: ${BEDS_UNAVAILABLE_MESSAGE}`,
          );
        }
      }

      const keepsPrice =
        !planned.priceChanged &&
        target.categoryId === segment.room.categoryId;
      const amount =
        keepsPrice && segment.amount
          ? segment.amount
          : calcTotalAmount(
              planned.nights,
              planned.guests,
              categoryPrices(target.category),
            );
      repriced ||= !keepsPrice;
      changed ||=
        !keepsPrice ||
        target.id !== segment.roomId ||
        checkIn.getTime() !== segment.checkIn.getTime() ||
        checkOut.getTime() !== segment.checkOut.getTime();
      total = total.add(amount);
      deposit = deposit.add(
        calcDepositAmount(amount, target.category.depositPercent),
      );
      guests.set(segment.id, planned.guests);

      await tx.bookingRoom.update({
        where: { id: segment.id },
        data: {
          roomId: target.id,
          bedsBooked: beds,
          checkIn,
          checkOut,
          amount,
        },
      });
    }

    const rooms = await tx.bookingRoom.findMany({
      where: { bookingId: booking.id, isActive: true },
      include: { room: { include: { cottage: true, category: true } } },
      orderBy: { segmentIndex: 'asc' },
    });
    return { rooms, guests, total, deposit, repriced, changed };
  }

  /** Segment rows of price_breakdown, each with its own guests. */
  private describeSegments(
    rooms: readonly BookingSegment[],
    guests: ReadonlyMap<string, GuestCounts>,
  ) {
    return rooms.map((br) => {
      const counts = guests.get(br.id);
      return {
        segmentIndex: br.segmentIndex,
        bookingRoomId: br.id,
        roomId: br.roomId,
        checkIn: br.checkIn,
        checkOut: br.checkOut,
        bedsBooked: br.bedsBooked,
        amount: br.amount ?? 0,
        isActive: br.isActive,
        guests: counts,
        nights: nightsBetween(br.checkIn, br.checkOut),
        nightlySubtotal: counts
          ? decimalToString(
              calcNightlySubtotal(counts, categoryPrices(br.room.category)),
            )
          : undefined,
        categoryCode: br.room.category.code,
        roomNumber: br.room.number,
      };
    });
  }

  /** Fields compared for the audit log and the "booking edited" message. */
  private toDiffFields(booking: BookingWithRooms) {
    const active = booking.bookingRooms.filter((br) => br.isActive);
    const current = active[active.length - 1] ?? booking.bookingRooms[0];
    return {
      firstName: booking.customer.firstName,
      lastName: booking.customer.lastName,
      phone: booking.customer.phone,
      roomId: current?.roomId ?? '',
      roomNumber: active.map((br) => br.room.number).join(', '),
      cottageName: current?.room.cottage.name ?? '',
      category: current?.room.category.name ?? '',
      checkIn: formatLocalDate(booking.checkIn),
      checkOut: formatLocalDate(booking.checkOut),
      checkInTime: formatLocalTime(booking.checkIn),
      checkOutTime: formatLocalTime(booking.checkOut),
      notes: booking.notes ?? '',
      priceOriginal: decimalToString(booking.priceOriginal),
      totalAmount: decimalToString(booking.totalAmount),
      depositAmount: decimalToString(booking.depositAmount),
      paidAmount: decimalToString(booking.paidAmount),
      remainingAmount: decimalToString(booking.remainingAmount),
      bedsTotal: String(booking.bedsTotal),
      adults: String(booking.adults),
      children: String(booking.children),
      infants: String(booking.infants),
      paymentStatus: booking.paymentStatus,
    };
  }

  private toSnapshot(
    booking: Parameters<BookingsService['toView']>[0],
  ): BookingSnapshot {
    return {
      bookingId: booking.id,
      publicCode: booking.publicCode,
      firstName: booking.customer.firstName,
      lastName: booking.customer.lastName,
      phone: booking.customer.phone,
      rooms: booking.bookingRooms.map((br) => ({
        number: br.room.number,
        cottageName: br.room.cottage.name,
        categoryCode: br.room.category.code,
        categoryName: br.room.category.name,
        capacity: br.room.capacity,
        bedsBooked: br.bedsBooked,
      })),
      bedsTotal: booking.bedsTotal,
      adults: booking.adults,
      children: booking.children,
      infants: booking.infants,
      checkIn: formatLocalDate(booking.checkIn),
      checkOut: formatLocalDate(booking.checkOut),
      checkInTime: formatLocalTime(booking.checkIn),
      checkOutTime: formatLocalTime(booking.checkOut),
      priceOriginal: decimalToString(booking.priceOriginal),
      totalAmount: decimalToString(booking.totalAmount),
      depositAmount: decimalToString(booking.depositAmount),
      paidAmount: decimalToString(booking.paidAmount),
      remainingAmount: decimalToString(booking.remainingAmount),
      paymentStatus: booking.paymentStatus,
      status: booking.status,
      source: booking.source,
      notes: booking.notes,
    };
  }

  private diffBookingFields(
    before: Record<string, string>,
    after: Record<string, string>,
  ): BookingFieldChange[] {
    const skip = new Set(['roomId']);
    const changes: BookingFieldChange[] = [];
    for (const key of Object.keys(after)) {
      if (skip.has(key)) {
        continue;
      }
      const from = before[key] ?? '';
      const to = after[key] ?? '';
      if (from !== to) {
        changes.push({ field: key, from, to });
      }
    }
    return changes;
  }

  private toView(
    booking: {
      id: string;
      publicCode: string;
      checkIn: Date;
      checkOut: Date;
      bedsTotal: number;
      adults: number;
      children: number;
      infants: number;
      priceOriginal: Decimal;
      totalAmount: Decimal;
      depositAmount: Decimal;
      paidAmount: Decimal;
      remainingAmount: Decimal;
      paymentStatus: PaymentStatus;
      status: BookingStatus;
      source: BookingSource;
      notes: string | null;
      expiresAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
      priceBreakdown?: Prisma.JsonValue | PriceBreakdown | null;
      customer: {
        id: string;
        firstName: string;
        lastName: string;
        phone: string;
      };
      bookingRooms: Array<{
        id: string;
        bedsBooked: number;
        checkIn: Date;
        checkOut: Date;
        isActive: boolean;
        segmentIndex?: number;
        amount?: Decimal | null;
        skipCleaningBuffer?: boolean;
        room: {
          id: string;
          number: string;
          capacity: number;
          cottage: { id: string; name: string };
          category: { id: string; code: string; name: string };
        };
      }>;
    },
  ) {
    const guests = guestsBySegment(
      booking.bookingRooms.map((br) => ({
        id: br.id,
        roomId: br.room.id,
        segmentIndex: br.segmentIndex ?? 0,
        bedsBooked: br.bedsBooked,
        checkIn: br.checkIn,
        checkOut: br.checkOut,
      })),
      booking,
      booking.priceBreakdown,
    );
    return {
      id: booking.id,
      publicCode: booking.publicCode,
      checkIn: formatLocalDate(booking.checkIn),
      checkOut: formatLocalDate(booking.checkOut),
      checkInTime: formatLocalTime(booking.checkIn),
      checkOutTime: formatLocalTime(booking.checkOut),
      checkInAt: booking.checkIn.toISOString(),
      checkOutAt: booking.checkOut.toISOString(),
      bedsTotal: booking.bedsTotal,
      adults: booking.adults,
      children: booking.children,
      infants: booking.infants,
      priceOriginal: decimalToString(booking.priceOriginal),
      totalAmount: decimalToString(booking.totalAmount),
      depositAmount: decimalToString(booking.depositAmount),
      paidAmount: decimalToString(booking.paidAmount),
      remainingAmount: decimalToString(booking.remainingAmount),
      paymentStatus: booking.paymentStatus,
      status: booking.status,
      source: booking.source,
      notes: booking.notes,
      expiresAt: booking.expiresAt,
      createdAt: booking.createdAt,
      updatedAt: booking.updatedAt,
      allowedTransitions: listAllowedTransitions(booking.status),
      customer: {
        id: booking.customer.id,
        firstName: booking.customer.firstName,
        lastName: booking.customer.lastName,
        phone: booking.customer.phone,
      },
      rooms: booking.bookingRooms.map((br) => ({
        bookingRoomId: br.id,
        roomId: br.room.id,
        number: br.room.number,
        capacity: br.room.capacity,
        bedsBooked: br.bedsBooked,
        adults: guests.get(br.id)!.adults,
        children: guests.get(br.id)!.children,
        infants: guests.get(br.id)!.infants,
        checkIn: formatLocalDate(br.checkIn),
        checkOut: formatLocalDate(br.checkOut),
        checkInTime: formatLocalTime(br.checkIn),
        checkOutTime: formatLocalTime(br.checkOut),
        checkInAt: br.checkIn.toISOString(),
        checkOutAt: br.checkOut.toISOString(),
        segmentIndex: br.segmentIndex ?? 0,
        amount: br.amount != null ? decimalToString(br.amount) : null,
        skipCleaningBuffer: Boolean(br.skipCleaningBuffer),
        cottageId: br.room.cottage.id,
        cottageName: br.room.cottage.name,
        categoryCode: br.room.category.code,
        isActive: br.isActive,
      })),
      priceBreakdown: (booking.priceBreakdown as PriceBreakdown | null) ?? null,
    };
  }

  /**
   * Erase a booking with everything that belongs to it. Its payments go too and the
   * revenue shrinks, so only an administrator may erase a booking somebody paid for.
   */
  async deleteBooking(
    id: string,
    actor: AuditActor,
    options: { mayDeletePaid: boolean },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const booking = await lockBooking(tx, id);
      const received = await tx.payment.findMany({
        where: { bookingId: id, status: PaymentRecordStatus.succeeded },
        orderBy: { createdAt: 'asc' },
      });
      const isPaid = booking.paidAmount.gt(0) || received.length > 0;
      if (isPaid && !options.mayDeletePaid) {
        throw new ForbiddenException(
          'По этой брони есть оплата, удалить её может только администратор.',
        );
      }

      // 1. Delete associated payments
      await tx.payment.deleteMany({ where: { bookingId: id } });
      // 2. Delete linked room locks
      await tx.roomLock.deleteMany({ where: { bookingId: id } });
      // 3. Delete bookingRooms (cascades automatically via FK, but explicit is fine)
      await tx.bookingRoom.deleteMany({ where: { bookingId: id } });
      // 4. Delete the booking
      await tx.booking.delete({ where: { id } });

      // 5. Audit log entry
      await this.auditService.write({
        actor,
        entity: 'booking',
        entityId: id,
        action: 'delete',
        diff: {
          publicCode: booking.publicCode,
          customerName: `${booking.customer.firstName} ${booking.customer.lastName}`,
          phone: booking.customer.phone,
          status: booking.status,
          totalAmount: decimalToString(booking.totalAmount),
          paidAmount: decimalToString(booking.paidAmount),
          payments: received.map((payment) => ({
            provider: payment.provider,
            amount: decimalToString(payment.amount),
            createdAt: payment.createdAt.toISOString(),
          })),
        },
        tx,
      });

      return { success: true, id, publicCode: booking.publicCode };
    });
  }
}
