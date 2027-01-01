/**
 * Rules that protect places, money and guest data: extra beds, deposits marked by
 * staff, part-paid requests, group bookings, closed rooms, guests who share a phone,
 * the public page of a booking, and what staff see and may do.
 *
 * Requires PostgreSQL (DATABASE_URL) with seeded inventory.
 */
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import {
  BookingStatus,
  PaymentProvider,
  PaymentRecordStatus,
  UserRole,
} from '@prisma/client';
import request from 'supertest';
import { BookingsService } from '../src/bookings/bookings.service';
import {
  addLocalDays,
  formatLocalDate,
  startOfLocalDay,
} from '../src/common/utils/datetime';
import { PrismaService } from '../src/prisma/prisma.service';
import { createE2eApp } from './e2e-app';

jest.setTimeout(120_000);

const ROOMS = {
  /** 7 beds, lux */
  lux: '201',
  /** 7 beds, standart */
  standart: '205',
  /** 2 beds, standart */
  small: '401',
  otherSmall: '402',
} as const;

describe('Booking rules', () => {
  const checkIn = '2031-05-01';
  const checkOut = '2031-05-03';
  const nextDay = '2031-05-04';

  let app: INestApplication;
  let prisma: PrismaService;
  let token: string;
  const roomIds = {} as Record<keyof typeof ROOMS, string>;
  const price = { lux: 0, standart: 0, standartChild: 0 };

  beforeAll(async () => {
    app = await createE2eApp();
    prisma = app.get(PrismaService);

    const login = await signIn(
      process.env.ADMIN_EMAIL ?? 'admin@ecolife.local',
      process.env.ADMIN_PASSWORD ?? 'ChangeMeAdmin123!',
    );
    token = login.body.tokens.accessToken as string;

    for (const [key, number] of Object.entries(ROOMS)) {
      const room = await prisma.room.findFirstOrThrow({ where: { number } });
      roomIds[key as keyof typeof ROOMS] = room.id;
    }
    for (const category of await prisma.roomCategory.findMany()) {
      if (category.code === 'lux') {
        price.lux = Number(category.priceAdult);
      } else {
        price.standart = Number(category.priceAdult);
        price.standartChild = Number(category.priceChild);
      }
    }
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const dates = {
      checkIn: { lt: new Date('2031-05-20') },
      checkOut: { gt: new Date('2031-04-30') },
    };
    const rows = await prisma.bookingRoom.findMany({
      where: dates,
      select: { bookingId: true },
    });
    const ids = [...new Set(rows.map((r) => r.bookingId))];
    await prisma.roomLock.deleteMany({
      where: { OR: [dates, { bookingId: { in: ids } }] },
    });
    await prisma.bookingRoom.deleteMany({ where: { bookingId: { in: ids } } });
    await prisma.payment.deleteMany({ where: { bookingId: { in: ids } } });
    await prisma.auditLog.deleteMany({
      where: { entity: 'booking', entityId: { in: ids } },
    });
    await prisma.booking.deleteMany({ where: { id: { in: ids } } });
  });

  const guest = { firstName: 'Rules', lastName: 'Guest', phone: '+998901110001' };
  const stay = { checkIn, checkOut };

  const signIn = (email: string, password: string) =>
    request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password });

  const admin = (
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    body?: object,
    as = token,
  ) =>
    request(app.getHttpServer())
      [method](`/api/v1/admin${path}`)
      .set('Authorization', `Bearer ${as}`)
      .send(body);

  /** Booking entered by staff. */
  const byStaff = (body: object) =>
    admin('post', '/bookings', { ...guest, ...stay, ...body });

  /** Booking made by a guest on the site. */
  const onSite = (body: object) =>
    request(app.getHttpServer())
      .post('/api/v1/bookings')
      .send({ ...guest, ...stay, provider: 'mock', ...body });

  const group = (small: object, big: object, totals: object) =>
    byStaff({
      rooms: [
        { roomId: roomIds.lux, children: 0, infants: 0, ...small },
        { roomId: roomIds.standart, children: 0, infants: 0, ...big },
      ],
      ...totals,
    });

  describe('places', () => {
    it('extra beds are for one party that has the room to itself', async () => {
      const alone = await byStaff({ roomId: roomIds.otherSmall, adults: 4 });
      expect(alone.status).toBe(201);

      const first = await byStaff({ roomId: roomIds.small, adults: 2 });
      expect(first.status).toBe(201);
      for (const book of [byStaff, onSite]) {
        const second = await book({ roomId: roomIds.small, adults: 1 });
        expect(second.status).toBe(409);
      }
    });

    it('an edit cannot take nights or a room sold to somebody else', async () => {
      const own = await byStaff({ roomId: roomIds.small, adults: 2 });
      await byStaff({
        roomId: roomIds.small,
        adults: 2,
        checkIn: checkOut,
        checkOut: '2031-05-05',
      });
      await byStaff({ roomId: roomIds.otherSmall, adults: 2 });

      const longer = await admin('patch', `/bookings/${own.body.id}`, {
        checkOut: '2031-05-05',
      });
      expect(longer.status).toBe(409);
      const moved = await admin('patch', `/bookings/${own.body.id}`, {
        roomId: roomIds.otherSmall,
      });
      expect(moved.status).toBe(409);

      const after = await admin('get', `/bookings/${own.body.id}`);
      expect(after.body.checkOut).toBe(checkOut);
      expect(after.body.rooms[0].number).toBe(ROOMS.small);
    });

    it('a closed room can be opened again', async () => {
      const close = (bookingId?: string) =>
        admin('post', '/room-locks', {
          ...stay,
          roomId: roomIds.small,
          bookingId,
          reason: 'e2e',
        });
      const sells = async () =>
        (await onSite({ roomId: roomIds.small, adults: 1 })).status;

      const lock = await close();
      expect(lock.status).toBe(201);
      expect(await sells()).toBe(409);
      const opened = await admin('delete', `/room-locks/${lock.body.id}`);
      expect(opened.status).toBe(200);
      const own = await byStaff({ roomId: roomIds.small, adults: 1 });
      expect(own.status).toBe(201);

      // Closed for a booking: opens by itself when the booking is cancelled.
      expect((await close(own.body.id)).status).toBe(201);
      expect(await sells()).toBe(409);
      await admin('patch', `/bookings/${own.body.id}/status`, {
        status: BookingStatus.cancelled,
      });
      expect(await sells()).toBe(201);
    });
  });

  describe('money', () => {
    it('marking the deposit records a payment with the chosen method', async () => {
      const { body } = await onSite({ roomId: roomIds.small, adults: 2 });
      const mark = () =>
        admin('patch', `/bookings/${body.id}/status`, {
          status: BookingStatus.deposit_paid,
          paymentMethod: PaymentProvider.card,
        });

      const marked = await mark();
      expect(marked.status).toBe(200);
      expect(marked.body.paidAmount).toBe(body.depositAmount);
      expect((await mark()).status).toBe(422);

      const payments = await prisma.payment.findMany({
        where: {
          bookingId: body.id,
          status: PaymentRecordStatus.succeeded,
        },
      });
      expect(payments.map((p) => [p.provider, p.amount.toFixed(2)])).toEqual([
        [PaymentProvider.card, body.depositAmount],
      ]);
    });

    it('a part payment keeps the request when its hold runs out', async () => {
      const paid = await onSite({ roomId: roomIds.small, adults: 2 });
      const unpaid = await onSite({ roomId: roomIds.otherSmall, adults: 2 });
      const part = await admin('post', `/bookings/${paid.body.id}/payments`, {
        provider: PaymentProvider.cash,
        amount: '1000',
      });
      expect(part.status).toBe(201);

      await prisma.booking.updateMany({
        where: { id: { in: [paid.body.id, unpaid.body.id] } },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      await app.get(BookingsService).expireHolds();

      const statusOf = async (id: string) =>
        (await admin('get', `/bookings/${id}`)).body.status;
      expect(await statusOf(paid.body.id)).toBe(BookingStatus.pending_payment);
      expect(await statusOf(unpaid.body.id)).toBe(BookingStatus.cancelled);
      const taken = await onSite({ roomId: roomIds.small, adults: 1 });
      expect(taken.status).toBe(409);
    });
  });

  describe('group booking', () => {
    it('recalculates every room when dates and guests are edited', async () => {
      const created = await group(
        { adults: 2 },
        { adults: 2, children: 1 },
        { adults: 4, children: 1 },
      );
      expect(created.status).toBe(201);
      expect(Number(created.body.totalAmount)).toBe(
        2 * (2 * price.lux + 2 * price.standart + price.standartChild),
      );

      const edit = (segmentRooms?: object[]) =>
        admin('patch', `/bookings/${created.body.id}`, {
          checkOut: nextDay,
          adults: 4,
          children: 0,
          segmentRooms,
        });
      // The server never guesses who lives where.
      expect((await edit()).status).toBe(400);

      const [lux, standart] = created.body.rooms;
      const edited = await edit([
        {
          bookingRoomId: lux.bookingRoomId,
          roomId: lux.roomId,
          adults: 3,
          children: 0,
          infants: 0,
        },
        {
          bookingRoomId: standart.bookingRoomId,
          roomId: standart.roomId,
          adults: 1,
          children: 0,
          infants: 0,
        },
      ]);
      expect(edited.status).toBe(200);
      expect(Number(edited.body.totalAmount)).toBe(
        3 * (3 * price.lux + price.standart),
      );
      expect(
        edited.body.rooms.map(
          (r: { number: string; bedsBooked: number; checkOut: string }) => [
            r.number,
            r.bedsBooked,
            r.checkOut,
          ],
        ),
      ).toEqual([
        [ROOMS.lux, 3, nextDay],
        [ROOMS.standart, 1, nextDay],
      ]);
    });

    it('is extended in all its rooms', async () => {
      const created = await group({ adults: 5 }, { adults: 6 }, { adults: 11 });
      const extended = await admin(
        'post',
        `/bookings/${created.body.id}/extend`,
        { newCheckOut: nextDay, newCheckOutTime: '12:00' },
      );
      expect(extended.status).toBe(201);
      expect(
        extended.body.rooms.map((r: { checkOut: string }) => r.checkOut),
      ).toEqual([nextDay, nextDay]);
      expect(Number(extended.body.totalAmount)).toBe(
        3 * (5 * price.lux + 6 * price.standart),
      );

      const other = await onSite({
        roomId: roomIds.standart,
        adults: 2,
        checkIn: checkOut,
        checkOut: nextDay,
      });
      expect(other.status).toBe(409);
    });
  });

  describe('guest data', () => {
    it('the public page of a booking shows no personal data', async () => {
      const { body } = await onSite({
        roomId: roomIds.small,
        adults: 2,
        notes: 'secret',
      });
      const page = await request(app.getHttpServer()).get(
        `/api/v1/bookings/by-code/${body.publicCode}`,
      );
      expect(page.status).toBe(200);
      expect(Object.keys(page.body).sort()).toEqual([
        'checkIn',
        'checkOut',
        'depositAmount',
        'paidAmount',
        'paymentStatus',
        'publicCode',
        'remainingAmount',
        'rooms',
        'status',
        'totalAmount',
      ]);
      expect(page.body.rooms).toEqual([
        { number: ROOMS.small, cottageName: expect.any(String) },
      ]);
    });

    it('a new guest with a known phone does not rename the old one', async () => {
      const phone = '+998901110002';
      const book = (roomId: string, firstName: string, lastName: string) =>
        byStaff({ roomId, adults: 1, phone, firstName, lastName });

      const first = await book(roomIds.small, 'Алишер', 'Каримов');
      const wife = await book(roomIds.otherSmall, 'Малика', 'Каримова');
      const again = await book(roomIds.standart, 'каримов', 'АЛИШЕР');

      const customers = await prisma.booking.findMany({
        where: { id: { in: [first, wife, again].map((r) => r.body.id) } },
        select: { id: true, customerId: true, customer: true },
      });
      const of = (r: request.Response) =>
        customers.find((b) => b.id === r.body.id)!;
      expect(of(first).customer.firstName).toBe('Алишер');
      expect(of(wife).customer.firstName).toBe('Малика');
      expect(of(again).customerId).toBe(of(first).customerId);
    });
  });

  describe('staff pages', () => {
    /** A manager who exists only while `run` works. */
    const withManager = async (
      run: (manager: { id: string; email: string; password: string }) => Promise<void>,
    ) => {
      const manager = {
        email: `manager-${randomUUID()}@ecolife.local`,
        password: randomUUID(),
      };
      const created = await admin('post', '/users', {
        ...manager,
        name: 'E2E manager',
        role: UserRole.manager,
      });
      expect(created.status).toBe(201);
      try {
        await run({ ...manager, id: created.body.id });
      } finally {
        await prisma.user.delete({ where: { id: created.body.id } });
      }
    };

    it('a guest is found by the full name and by a phone with spaces', async () => {
      const { body } = await byStaff({
        roomId: roomIds.small,
        adults: 1,
        firstName: 'Anvar',
        lastName: 'Toshmatov',
        phone: '+998901110003',
      });
      const found = async (text: string) => {
        const search = encodeURIComponent(text);
        const bookings = await admin('get', `/bookings?search=${search}`);
        const customers = await admin('get', `/customers?search=${search}`);
        return [
          bookings.body.data.some((b: { id: string }) => b.id === body.id),
          customers.body.some(
            (c: { phone: string }) => c.phone === body.customer.phone,
          ),
        ];
      };

      for (const text of [
        'anvar toshmatov',
        'Toshmatov  Anvar',
        '90 111-00-03',
        '+998 (90) 111 00 03',
        'anvar 0003',
      ]) {
        expect([text, await found(text)]).toEqual([text, [true, true]]);
      }
      expect(await found('Anvar Karimov')).toEqual([false, false]);
    });

    it('guests of a switched-off room stay in sight and can be edited', async () => {
      const single = await byStaff({ roomId: roomIds.small, adults: 1 });
      const party = await group({ adults: 2 }, { adults: 2 }, { adults: 4 });
      const later = { checkIn: '2031-05-10', checkOut: '2031-05-11' };
      const turn = (isActive: boolean) =>
        Promise.all(
          [roomIds.small, roomIds.lux].map((id) =>
            admin('patch', `/rooms/${id}`, { isActive }),
          ),
        );
      const roomsOf = async (from: string, to: string) => {
        const { body } = await admin('get', `/calendar?from=${from}&to=${to}`);
        return body.rooms
          .filter((r: { isActive: boolean }) => !r.isActive)
          .map((r: { number: string }) => r.number);
      };

      await turn(false);
      try {
        expect(await roomsOf(checkIn, checkOut)).toEqual([
          ROOMS.lux,
          ROOMS.small,
        ]);
        expect(await roomsOf(later.checkIn, later.checkOut)).toEqual([]);

        for (const { body } of [single, party]) {
          const edited = await admin('patch', `/bookings/${body.id}`, {
            checkOut: nextDay,
          });
          expect([edited.status, edited.body.checkOut]).toEqual([200, nextDay]);
        }

        // Still not for sale, not even for a guest who is moved.
        const sold = await byStaff({ roomId: roomIds.small, adults: 1, ...later });
        expect(sold.status).toBe(400);
        const other = await byStaff({
          roomId: roomIds.otherSmall,
          adults: 1,
          ...later,
        });
        const moved = await admin('patch', `/bookings/${other.body.id}`, {
          roomId: roomIds.small,
        });
        expect(moved.status).toBe(400);
      } finally {
        await turn(true);
      }
    });

    it('a bed is counted once when one party leaves and another arrives', async () => {
      const day = (shift: number) =>
        formatLocalDate(addLocalDays(startOfLocalDay(new Date()), shift));
      const load = async () =>
        (await admin('get', '/dashboard')).body.occupiedBeds as number;

      const before = await load();
      const leaves = await byStaff({
        roomId: roomIds.small,
        adults: 2,
        checkIn: day(-1),
        checkOut: day(0),
      });
      const arrives = await byStaff({
        roomId: roomIds.small,
        adults: 2,
        checkIn: day(0),
        checkOut: day(1),
      });
      try {
        expect([leaves.status, arrives.status]).toEqual([201, 201]);
        expect(await load()).toBe(before + 2);
      } finally {
        await admin('delete', `/bookings/${leaves.body.id}`);
        await admin('delete', `/bookings/${arrives.body.id}`);
      }
    });

    it('the kitchen gets every room with its own guests and dates', async () => {
      await group({ adults: 3 }, { adults: 1, children: 1 }, { adults: 4, children: 1 });
      const moved = await byStaff({
        roomId: roomIds.small,
        adults: 2,
        checkOut: '2031-05-05',
      });
      const transfer = await admin('post', `/bookings/${moved.body.id}/transfer`, {
        roomId: roomIds.otherSmall,
        transferDate: '2031-05-02',
        transferTime: '12:00',
      });
      expect(transfer.status).toBe(201);

      const report = await admin(
        'get',
        `/exports/meal-forecast/preview?from=${checkIn}&to=${nextDay}`,
      );
      expect(
        report.body.rooms.map(
          (r: {
            roomNumber: string;
            adults: number;
            children: number;
            checkInLabel: string;
            checkOutLabel: string;
          }) => [
            r.roomNumber,
            r.adults,
            r.children,
            r.checkInLabel,
            r.checkOutLabel,
          ],
        ),
      ).toEqual([
        [ROOMS.lux, 3, 0, '01/05/2031 14:00', '03/05/2031 12:00'],
        [ROOMS.standart, 1, 1, '01/05/2031 14:00', '03/05/2031 12:00'],
        [ROOMS.small, 2, 0, '01/05/2031 14:00', '02/05/2031 12:00'],
        [ROOMS.otherSmall, 2, 0, '02/05/2031 12:00', '05/05/2031 12:00'],
      ]);
    });

    it('a manager cannot erase a paid booking or the change log', async () => {
      const paid = await byStaff({ roomId: roomIds.small, adults: 1 });
      await admin('post', `/bookings/${paid.body.id}/payments`, {
        provider: PaymentProvider.cash,
        amount: '1000',
      });
      const unpaid = await byStaff({ roomId: roomIds.otherSmall, adults: 1 });

      await withManager(async ({ email, password }) => {
        const { body } = await signIn(email, password);
        const erase = async (path: string) =>
          (await admin('delete', path, undefined, body.tokens.accessToken)).status;
        expect(await erase(`/bookings/${paid.body.id}`)).toBe(403);
        expect(await erase('/audit-log')).toBe(403);
        expect(await erase(`/bookings/${unpaid.body.id}`)).toBe(200);
      });

      const erased = await admin('delete', `/bookings/${paid.body.id}`);
      expect(erased.status).toBe(200);
      const trace = await prisma.auditLog.findFirstOrThrow({
        where: { entityId: paid.body.id, action: 'delete' },
      });
      expect(trace.diff).toMatchObject({
        paidAmount: '1000.00',
        payments: [{ provider: PaymentProvider.cash, amount: '1000.00' }],
      });
    });

    it('a new password signs the user out on every device', async () => {
      await withManager(async ({ id, email, password }) => {
        const devices = [
          await signIn(email, password),
          await signIn(email, password),
        ];
        const newPassword = randomUUID();
        const changed = await admin('patch', `/users/${id}`, {
          password: newPassword,
        });
        expect(changed.status).toBe(200);

        for (const { body } of devices) {
          const refreshed = await request(app.getHttpServer())
            .post('/api/v1/auth/refresh')
            .send({ refreshToken: body.tokens.refreshToken });
          expect(refreshed.status).toBe(401);
        }
        expect((await signIn(email, newPassword)).status).toBe(200);
      });
    });
  });
});
