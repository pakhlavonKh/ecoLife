import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  auditApi,
  availabilityApi,
  bookingsApi,
  inventoryApi,
  roomLocksApi,
} from '../api/adminApi';
import { getErrorMessage } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import type {
  AuditEntry,
  AvailableRoom,
  Booking,
  Category,
  ManualPaymentMethod,
  RoomLock,
} from '../api/types';
import { DateField } from '../components/DateField';
import { ExtendBookingModal } from '../components/ExtendBookingModal';
import { TimeField } from '../components/TimeField';
import { TransferBookingModal } from '../components/TransferBookingModal';
import {
  Button,
  Card,
  ErrorBox,
  Field,
  Input,
  MoneyInput,
  PageHeader,
  PaymentBadge,
  Select,
  StatusBadge,
  TextArea,
} from '../components/ui';
import {
  activeRooms,
  groupIntoLines,
  moveLine,
  planRooms,
  sameStay,
  stayOf,
  staysOverlap,
  sumGuests,
  withCurrentRoom,
  type Stay,
} from '../lib/booking-rooms';
import {
  calendarNights,
  calcAgeTotal,
  calcDeposit,
  cleaningBlockedUntil,
  DEFAULT_CHECK_IN_TIME,
  DEFAULT_CHECK_OUT_TIME,
  formatDate,
  formatDateTime,
  formatMoney,
  formatMoneyInput,
  formatUzPhone,
  unformatMoneyInput,
  nightsBetween,
  occupyingBeds,
  type GuestCounts,
} from '../lib/format';
import { canDeleteBooking, confirmDeleteBooking } from '../lib/delete-booking';
import { formatGuestName, splitGuestName } from '../lib/guest-name';
import {
  paymentProviderLabel,
  sourceLabel,
  statusActionLabel,
} from '../lib/labels';

const TRANSFER_EXTEND_STATUSES = new Set([
  'pending_payment',
  'deposit_paid',
  'confirmed',
  'checked_in',
]);

function segmentLetter(index: number): string {
  return String.fromCharCode(65 + Math.min(Math.max(index, 0), 25));
}

const ADJUSTMENT_OPS = new Set(['upgrade', 'transfer', 'downgrade', 'extend']);

const MANUAL_PAYMENT_METHODS: readonly ManualPaymentMethod[] = [
  'cash',
  'card',
  'transfer',
  'terminal',
];

const GUEST_FIELDS = ['adults', 'children', 'infants'] as const;

function liveRemaining(totalStr: string, paidStr: string): number {
  const total = Number(totalStr);
  const paid = Number(paidStr);
  if (!Number.isFinite(total) || !Number.isFinite(paid)) return NaN;
  return Math.max(0, total - paid);
}

function isValidDateRange(
  inDate?: string,
  outDate?: string,
  inTime = '14:00',
  outTime = '12:00',
): boolean {
  if (!inDate || !outDate) return false;
  if (inDate > outDate) return false;
  if (inDate === outDate) {
    return inTime < outTime;
  }
  return true;
}

export function BookingDetailPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const navigate = useNavigate();
  const { id = '' } = useParams();
  const [booking, setBooking] = useState<Booking | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [rooms, setRooms] = useState<AvailableRoom[] | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [depositByCategory, setDepositByCategory] = useState<
    Record<string, number>
  >({});
  const [bufferMinutes, setBufferMinutes] = useState(60);
  const [cashAmount, setCashAmount] = useState('');
  const [paymentMethod, setPaymentMethod] =
    useState<ManualPaymentMethod>('cash');
  const [depositMethod, setDepositMethod] =
    useState<ManualPaymentMethod>('cash');
  const [locks, setLocks] = useState<RoomLock[]>([]);
  const [lockReason, setLockReason] = useState('');
  /** Booking with several rooms: the one to close, by default the last. */
  const [lockRowId, setLockRowId] = useState('');
  /** Total typed by staff; null = as saved or, after a change, by the price list. */
  const [typedTotal, setTypedTotal] = useState<string | null>(null);
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferBookingRoomId, setTransferBookingRoomId] = useState('');
  const [extendOpen, setExtendOpen] = useState(false);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [segmentRooms, setSegmentRooms] = useState<Record<string, string>>({});
  const [segmentCandidates, setSegmentCandidates] = useState<
    Record<string, AvailableRoom[]>
  >({});
  /** Group booking: guests typed per party, keyed by the party's first room row. */
  const [partyGuests, setPartyGuests] = useState<Record<string, GuestCounts>>(
    {},
  );

  const [form, setForm] = useState({
    guestName: '',
    phone: '',
    checkIn: '',
    checkOut: '',
    checkInTime: DEFAULT_CHECK_IN_TIME,
    checkOutTime: DEFAULT_CHECK_OUT_TIME,
    roomId: '',
    adults: 1,
    children: 0,
    infants: 0,
    notes: '',
  });

  const datesValid = isValidDateRange(
    form.checkIn,
    form.checkOut,
    form.checkInTime,
    form.checkOutTime,
  );

  async function load() {
    const { data } = await bookingsApi.get(id);
    const rooms = Array.isArray(data.rooms) ? data.rooms : [];
    const active = activeRooms(data);
    const primary = active[active.length - 1] ?? rooms[0];
    const roomId = primary?.roomId ?? '';
    setSegmentRooms(
      Object.fromEntries(active.map((r) => [r.bookingRoomId, r.roomId])),
    );
    setPartyGuests(
      Object.fromEntries(
        active.map(({ bookingRoomId, adults, children, infants }) => [
          bookingRoomId,
          { adults, children, infants },
        ]),
      ),
    );
    const adults = data.adults ?? primary?.bedsBooked ?? data.bedsTotal;
    const children = data.children ?? 0;
    const infants = data.infants ?? 0;
    const checkInTime = data.checkInTime || DEFAULT_CHECK_IN_TIME;
    const checkOutTime = data.checkOutTime || DEFAULT_CHECK_OUT_TIME;
    setTypedTotal(null);
    setBooking({ ...data, rooms });
    setForm({
      guestName: formatGuestName(
        data.customer?.firstName ?? '',
        data.customer?.lastName ?? '',
      ),
      phone: formatUzPhone(data.customer?.phone ?? ''),
      checkIn: data.checkIn,
      checkOut: data.checkOut,
      checkInTime,
      checkOutTime,
      roomId,
      adults,
      children,
      infants,
      notes: data.notes ?? '',
    });
    setCashAmount(formatMoneyInput(data.remainingAmount));
  }

  async function loadAudit() {
    if (!id) return;
    const { data } = await auditApi.list({
      entity: 'booking',
      entityId: id,
      limit: 20,
    });
    setAuditEntries(data);
  }

  /** Statuses, amounts and payments from the server; typed changes stay in the form. */
  async function refreshBooking() {
    const { data } = await bookingsApi.get(id);
    setBooking(data);
    setCashAmount(formatMoneyInput(data.remainingAmount));
  }

  /** Closures of the given rooms and those made for this booking in any room. */
  async function loadLocks(roomIds: readonly string[]) {
    const lists = await Promise.all([
      roomLocksApi.list({ bookingId: id }),
      ...[...new Set(roomIds)]
        .filter(Boolean)
        .map((roomId) => roomLocksApi.list({ roomId })),
    ]);
    const byId = new Map(
      lists.flatMap(({ data }) => data.map((l) => [l.id, l] as const)),
    );
    setLocks([...byId.values()]);
  }

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await load();
        await loadAudit().catch(() => {
          if (!cancelled) setAuditEntries([]);
        });
        if (!cancelled) setError('');
      } catch (err) {
        if (!cancelled) setError(getErrorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    inventoryApi
      .categories()
      .then((res) => setCategories(res.data))
      .catch((err: unknown) => setError(getErrorMessage(err)));
  }, []);

  const activeSegments = useMemo(
    () => (booking ? activeRooms(booking) : []),
    [booking],
  );
  const multiSegment = activeSegments.length > 1;
  const lines = useMemo(() => groupIntoLines(activeSegments), [activeSegments]);
  /** Several parties with their own rooms — not one party that was moved. */
  const isGroup = lines.length > 1;

  const formStay = useMemo<Stay>(
    () => ({
      checkIn: form.checkIn,
      checkInTime: form.checkInTime,
      checkOut: form.checkOut,
      checkOutTime: form.checkOutTime,
    }),
    [form.checkIn, form.checkInTime, form.checkOut, form.checkOutTime],
  );

  /** Dates every room of the booking gets with the dates typed in the form. */
  const segmentStays = useMemo(() => {
    const stays = new Map<string, Stay>();
    if (!booking || !datesValid) return stays;
    for (const line of lines) {
      moveLine(line.map(stayOf), stayOf(booking), formStay).forEach(
        (stay, index) => stays.set(line[index]!.bookingRoomId, stay),
      );
    }
    return stays;
  }, [booking, lines, formStay, datesValid]);

  const canTransferExtend =
    !!booking && TRANSFER_EXTEND_STATUSES.has(booking.status);

  const currentRoomId =
    activeSegments[activeSegments.length - 1]?.roomId ??
    booking?.rooms?.[0]?.roomId;

  /** What "close the room" works with: the form or, with several rooms, the chosen one. */
  const lockRow = multiSegment
    ? (activeSegments.find((r) => r.bookingRoomId === lockRowId) ??
      activeSegments[activeSegments.length - 1]!)
    : null;
  const lockRoomId = lockRow?.roomId ?? form.roomId;
  const lockStay = lockRow ? stayOf(lockRow) : formStay;
  const lockRoomIds = multiSegment
    ? activeSegments.map((r) => r.roomId)
    : [form.roomId];

  useEffect(() => {
    if (!lockRoomId) return;
    let cancelled = false;
    (async () => {
      try {
        await loadLocks(lockRoomIds);
      } catch {
        if (!cancelled) setLocks([]);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockRoomIds.join(), booking?.id]);

  useEffect(() => {
    if (!multiSegment) return;
    let cancelled = false;
    (async () => {
      const loaded = new Map<string, Promise<AvailableRoom[]>>();
      const freeRooms = ({
        checkIn,
        checkOut,
        checkInTime,
        checkOutTime,
      }: Stay): Promise<AvailableRoom[]> => {
        const key = [checkIn, checkInTime, checkOut, checkOutTime].join('|');
        const known = loaded.get(key);
        if (known) return known;
        const request = availabilityApi
          .admin(checkIn, checkOut, {
            excludeBookingId: id || undefined,
            checkInTime,
            checkOutTime,
          })
          .then(({ data }) =>
            data.categories.flatMap((c) => c.availableRooms ?? []),
          )
          .catch(() => []);
        loaded.set(key, request);
        return request;
      };
      const lists = await Promise.all(
        [...segmentStays].map(
          async ([segmentId, stay]) =>
            [segmentId, await freeRooms(stay)] as const,
        ),
      );
      if (!cancelled) setSegmentCandidates(Object.fromEntries(lists));
    })();
    return () => {
      cancelled = true;
    };
  }, [id, multiSegment, segmentStays]);

  useEffect(() => {
    if (!datesValid) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await availabilityApi.admin(
          form.checkIn,
          form.checkOut,
          {
            excludeBookingId: id || undefined,
            checkInTime: form.checkInTime,
            checkOutTime: form.checkOutTime,
          },
        );
        const deposits: Record<string, number> = {};
        for (const c of data.categories) {
          deposits[c.code] = c.depositPercent;
        }
        const list = data.categories.flatMap((c) => c.availableRooms ?? []);
        if (!cancelled) {
          setDepositByCategory(deposits);
          if (typeof data.cleaningBufferMinutes === 'number') {
            setBufferMinutes(data.cleaningBufferMinutes);
          }
          setRooms(list);
          setError('');
        }
      } catch (err) {
        if (!cancelled && datesValid) {
          setRooms([]);
          setError(getErrorMessage(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    form.checkIn,
    form.checkOut,
    form.checkInTime,
    form.checkOutTime,
    datesValid,
    id,
  ]);

  const roomOptions = useMemo(() => {
    if (!rooms) return [];
    const current =
      activeSegments[activeSegments.length - 1] ?? booking?.rooms?.[0];
    const category = categories.find((c) => c.code === current?.categoryCode);
    return withCurrentRoom(rooms, current, category);
  }, [rooms, activeSegments, booking, categories]);

  const selected = roomOptions.find((r) => r.id === form.roomId);
  const nights = nightsBetween(form.checkIn, form.checkOut);
  const bufferUntil = form.checkOut
    ? cleaningBlockedUntil(
        form.checkOut,
        form.checkOutTime,
        bufferMinutes,
      )
    : null;

  const calculated = useMemo(() => {
    if (!selected || nights < 1 || form.adults < 1) return null;
    const prices = {
      priceAdult: selected.priceAdult ?? selected.pricePerNight,
      priceChild: selected.priceChild ?? '0',
      priceInfant: selected.priceInfant ?? '0',
    };
    const counts = {
      adults: form.adults,
      children: form.children,
      infants: form.infants,
    };
    const total = calcAgeTotal(prices, counts, nights);
    const depositPercent = depositByCategory[selected.categoryCode] ?? 0;
    const deposit = calcDeposit(total, depositPercent);
    return {
      total,
      deposit,
      depositPercent,
      ...prices,
      ...counts,
      beds: occupyingBeds(form.adults, form.children),
    };
  }, [
    selected,
    nights,
    form.adults,
    form.children,
    form.infants,
    depositByCategory,
  ]);

  /** Price of a booking with several rooms; rooms that did not change keep theirs. */
  const roomsPlan = useMemo(() => {
    if (!booking || !multiSegment || !datesValid || form.adults < 1) return null;
    const totals = {
      adults: form.adults,
      children: form.children,
      infants: form.infants,
    };
    return planRooms({
      lines,
      guests: lines.map((line) =>
        isGroup ? (partyGuests[line[0]!.bookingRoomId] ?? totals) : totals,
      ),
      from: stayOf(booking),
      to: formStay,
      targetOf: (room) => {
        const roomId = segmentRooms[room.bookingRoomId] ?? room.roomId;
        const target = segmentCandidates[room.bookingRoomId]?.find(
          (r) => r.id === roomId,
        );
        const code = target?.categoryCode ?? room.categoryCode;
        return {
          number: target?.number ?? room.number,
          category: categories.find((c) => c.code === code),
        };
      },
    });
  }, [
    booking,
    multiSegment,
    isGroup,
    datesValid,
    lines,
    partyGuests,
    form.adults,
    form.children,
    form.infants,
    formStay,
    segmentRooms,
    segmentCandidates,
    categories,
  ]);

  const guestsDiffer = (a: GuestCounts, b: GuestCounts) =>
    GUEST_FIELDS.some((field) => a[field] !== b[field]);
  /** Anything in the form that the price depends on differs from the saved booking. */
  const inventoryChanged =
    booking !== null &&
    activeSegments.length > 0 &&
    (!sameStay(formStay, stayOf(booking)) ||
      guestsDiffer(form, booking) ||
      (multiSegment
        ? lines.some((line) =>
            line.some(
              (room) =>
                segmentRooms[room.bookingRoomId] !== room.roomId ||
                (isGroup &&
                  guestsDiffer(
                    partyGuests[line[0]!.bookingRoomId] ?? room,
                    room,
                  )),
            ),
          )
        : form.roomId !== currentRoomId));

  // On guests / dates / times / room change: always drop the bargained total.
  const inventoryKey = JSON.stringify([
    formStay,
    form.roomId,
    form.adults,
    form.children,
    form.infants,
    segmentRooms,
    partyGuests,
  ]);
  useEffect(() => setTypedTotal(null), [inventoryKey]);

  /** New price by the price list; null while the saved total still applies. */
  let autoTotal: number | null = null;
  if (inventoryChanged) {
    autoTotal = multiSegment
      ? roomsPlan?.repriced
        ? roomsPlan.total
        : null
      : (calculated?.total ?? null);
  }
  const savedTotal = formatMoneyInput(booking?.totalAmount);
  const shownTotal =
    typedTotal ?? (autoTotal === null ? savedTotal : formatMoneyInput(autoTotal));
  const totalWasReset = typedTotal === null && shownTotal !== savedTotal;

  const previewRemaining = useMemo(() => {
    if (!booking) return null;
    const rem = liveRemaining(unformatMoneyInput(shownTotal), booking.paidAmount);
    if (!Number.isFinite(rem)) return null;
    return rem;
  }, [booking, shownTotal]);

  const roomAlreadyLocked =
    Boolean(lockRoomId && lockStay.checkIn && lockStay.checkOut) &&
    locks.some(
      (l) =>
        l.roomId === lockRoomId &&
        l.checkIn < lockStay.checkOut &&
        l.checkOut > lockStay.checkIn,
    );

  function onPartyGuestsChange(
    firstRoomId: string,
    field: (typeof GUEST_FIELDS)[number],
    value: number,
  ) {
    const next = {
      ...partyGuests,
      [firstRoomId]: { ...partyGuests[firstRoomId]!, [field]: value },
    };
    setPartyGuests(next);
    setForm((f) => ({
      ...f,
      ...sumGuests(lines.map((line) => next[line[0]!.bookingRoomId]!)),
    }));
  }

  async function onSave(e: FormEvent) {
    e.preventDefault();
    if (!datesValid) {
      setError(
        t(
          'bookingDetail.invalidDates',
          'Дата заезда должна быть строго раньше даты выезда',
        ),
      );
      return;
    }
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const { firstName, lastName } = splitGuestName(form.guestName);
      const payload: Record<string, unknown> = {
        firstName,
        lastName,
        phone: form.phone,
        checkIn: form.checkIn,
        checkOut: form.checkOut,
        checkInTime: form.checkInTime,
        checkOutTime: form.checkOutTime,
        adults: form.adults,
        children: form.children,
        infants: form.infants,
        notes: form.notes,
      };
      // After a change the server sets the price, unless staff typed their own total.
      if (typedTotal !== null || !inventoryChanged) {
        payload.totalAmount = unformatMoneyInput(shownTotal);
      }

      if (multiSegment) {
        payload.segmentRooms = lines.flatMap((line) => {
          const guests = isGroup ? partyGuests[line[0]!.bookingRoomId] : {};
          return line.map((room) => ({
            bookingRoomId: room.bookingRoomId,
            roomId: segmentRooms[room.bookingRoomId] ?? room.roomId,
            ...guests,
          }));
        });
      } else {
        payload.roomId = form.roomId;
      }

      await bookingsApi.update(id, payload);
      await load();
      void loadAudit().catch(() => setAuditEntries([]));
      setMessage(t('common.saved'));
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onTransition(status: string) {
    if (status === 'cancelled' && !confirm(t('bookingDetail.confirmCancel'))) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await bookingsApi.transition(
        id,
        status,
        status === 'deposit_paid' ? depositMethod : undefined,
      );
      await refreshBooking();
      void loadLocks(lockRoomIds).catch(() => setLocks([]));
      void loadAudit().catch(() => setAuditEntries([]));
      setMessage(
        t('bookingDetail.statusChanged', {
          action: statusActionLabel(status),
        }),
      );
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onMarkPayment() {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await bookingsApi.markPayment(
        id,
        paymentMethod,
        unformatMoneyInput(cashAmount) || undefined,
      );
      await load();
      setCashAmount('');
      void loadAudit().catch(() => setAuditEntries([]));
      setMessage(t('bookingDetail.cashRecorded'));
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onCloseRoom() {
    if (!lockRoomId) return;
    if (!confirm(t('bookingDetail.confirmCloseRoom'))) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await roomLocksApi.create({
        roomId: lockRoomId,
        ...lockStay,
        bookingId: id,
        reason:
          lockReason.trim() ||
          t('bookingDetail.closeRoomDefaultReason', {
            code: booking?.publicCode ?? id,
          }),
      });
      await loadLocks(lockRoomIds);
      setLockReason('');
      setMessage(t('bookingDetail.roomClosed'));
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onOpenRoom(lock: RoomLock) {
    const room = lock.roomNumber;
    if (!confirm(t('bookingDetail.confirmOpenRoom', { room }))) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await roomLocksApi.remove(lock.id);
      await loadLocks(lockRoomIds);
      setMessage(t('bookingDetail.roomOpened', { room }));
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!booking && !error) {
    return <div className="text-[var(--muted)]">{t('common.loading')}</div>;
  }

  const depositPaid =
    booking != null &&
    Number(booking.paidAmount) > 0 &&
    Number(booking.paidAmount) >= Number(booking.depositAmount);

  const debt = booking ? Number(booking.remainingAmount) : 0;
  const checkOutBlockedByDebt =
    debt > 0 &&
    (booking?.allowedTransitions ?? []).includes('checked_out');

  const missingDeposit = booking
    ? Math.min(Number(booking.depositAmount), Number(booking.totalAmount)) -
      Number(booking.paidAmount)
    : 0;

  const relevantLocks = locks.filter(
    (l) =>
      l.bookingId === id ||
      !form.checkIn ||
      !form.checkOut ||
      (l.checkIn < form.checkOut && l.checkOut > form.checkIn),
  );

  async function onDeleteBooking() {
    if (!booking) return;
    if (!confirmDeleteBooking(booking)) {
      return;
    }
    setBusy(true);
    try {
      await bookingsApi.delete(booking.id);
      navigate('/bookings');
    } catch (err) {
      setError(getErrorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div>
      <PageHeader
        title={booking?.publicCode ?? t('bookingDetail.fallbackTitle')}
        subtitle={
          booking
            ? t('bookingDetail.createdSubtitle', {
                datetime: formatDateTime(booking.createdAt),
                source: sourceLabel(booking.source),
              })
            : undefined
        }
        actions={
          <div className="flex items-center gap-2">
            {booking && canDeleteBooking(user, booking) ? (
              <Button
                variant="danger"
                disabled={busy}
                onClick={onDeleteBooking}
              >
                {t('common.delete')}
              </Button>
            ) : null}
            <Link to="/bookings">
              <Button variant="secondary">{t('common.backToList')}</Button>
            </Link>
          </div>
        }
      />
      <ErrorBox message={error} />
      {message ? (
        <div className="mb-4 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {message}
        </div>
      ) : null}

      {booking ? (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <StatusBadge status={booking.status} />
          <PaymentBadge status={booking.paymentStatus} />
          <span
            className={
              booking.source === 'online_request'
                ? 'rounded-md bg-amber-50 px-2 py-0.5 text-sm font-medium text-amber-800 ring-1 ring-amber-200'
                : 'text-sm text-[var(--muted)]'
            }
          >
            {sourceLabel(booking.source)}
          </span>
          <span className="text-sm text-[var(--muted)]">
            {t('bookingDetail.amountsSummary', {
              total: formatMoney(booking.totalAmount),
              deposit: formatMoney(booking.depositAmount),
              paid: formatMoney(booking.paidAmount),
              remaining: formatMoney(booking.remainingAmount),
            })}
          </span>
        </div>
      ) : null}

      {booking?.source === 'online_request' &&
      booking.status === 'pending_payment' ? (
        <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <Trans
            i18nKey="bookingDetail.onlineRequestWarning"
            values={{ phone: booking.customer?.phone ?? '' }}
            components={{
              phoneLink: (
                <a
                  className="font-medium underline"
                  href={`tel:${booking.customer?.phone ?? ''}`}
                />
              ),
            }}
          />
        </div>
      ) : null}

      {activeSegments.length > 0 ? (
        <Card className="mb-4 p-4">
          <div className="mb-3 text-sm font-medium">
            {t('bookingDetail.segmentsTitle')}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {activeSegments.map((seg) => {
              const letter = segmentLetter(seg.segmentIndex ?? 0);
              const nights = calendarNights(
                seg.checkIn ?? booking!.checkIn,
                seg.checkOut ?? booking!.checkOut,
              );
              return (
                <div
                  key={seg.bookingRoomId}
                  className="flex flex-col justify-between rounded-md border border-stone-200 bg-stone-50 px-3 py-2 text-sm"
                >
                  <div>
                    <div className="font-medium">
                      {t('bookingDetail.segmentHeading', {
                        letter,
                        room: seg.number,
                        category: seg.categoryCode,
                      })}
                    </div>
                    <div className="mt-1 text-[var(--muted)]">
                      {t('bookingDetail.segmentDates', {
                        checkIn: `${formatDate(seg.checkIn ?? booking!.checkIn)} ${seg.checkInTime || booking!.checkInTime}`,
                        checkOut: `${formatDate(seg.checkOut ?? booking!.checkOut)} ${seg.checkOutTime || booking!.checkOutTime}`,
                        nights,
                      })}
                    </div>
                    <div className="mt-1">
                      {t('bookingDetail.segmentAmount', {
                        amount: formatMoney(seg.amount),
                        cottage: seg.cottageName,
                      })}
                    </div>
                    {seg.skipCleaningBuffer ? (
                      <div className="mt-1 text-xs text-amber-800">
                        {t('bookingDetail.segmentTransferExit')}
                      </div>
                    ) : null}
                  </div>
                  {canTransferExtend ? (
                    <div className="mt-3 flex justify-end border-t border-stone-200/80 pt-2">
                      <Button
                        type="button"
                        className="px-2.5 py-1 text-xs"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          setTransferBookingRoomId(
                            seg.bookingRoomId || (seg as any).id,
                          );
                          setTransferOpen(true);
                        }}
                      >
                        {t('bookingDetail.transferAction')}
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          {booking?.priceBreakdown?.lastAdjustment &&
          ADJUSTMENT_OPS.has(booking.priceBreakdown.lastAdjustment.operation) ? (
            <p className="mt-3 text-xs text-[var(--muted)]">
              {t('bookingDetail.lastAdjustment', {
                operation: t(
                  `bookingDetail.operation.${booking.priceBreakdown.lastAdjustment.operation}`,
                ),
                amount: formatMoney(
                  booking.priceBreakdown.lastAdjustment.amount,
                ),
              })}
            </p>
          ) : null}
        </Card>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[1fr_280px]">
        <Card className="p-4">
          <form className="grid gap-3 sm:grid-cols-2" onSubmit={onSave}>
            <Field label={t('common.guest')}>
              <Input
                value={form.guestName}
                onChange={(e) =>
                  setForm((f) => ({ ...f, guestName: e.target.value }))
                }
                placeholder={t('common.guestNamePlaceholder')}
                required
              />
            </Field>
            <Field label={t('common.phone')}>
              <Input
                value={form.phone}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    phone: formatUzPhone(e.target.value, f.phone),
                  }))
                }
                placeholder="+998 90 123 45 67"
                required
              />
            </Field>
            <Field label={t('common.adults')}>
              <Input
                type="number"
                min={1}
                value={form.adults}
                disabled={isGroup}
                onChange={(e) =>
                  setForm((f) => ({ ...f, adults: Number(e.target.value) }))
                }
              />
            </Field>
            <Field label={t('common.children')}>
              <Input
                type="number"
                min={0}
                value={form.children}
                disabled={isGroup}
                onChange={(e) =>
                  setForm((f) => ({ ...f, children: Number(e.target.value) }))
                }
              />
            </Field>
            <Field label={t('common.infants')}>
              <Input
                type="number"
                min={0}
                value={form.infants}
                disabled={isGroup}
                onChange={(e) =>
                  setForm((f) => ({ ...f, infants: Number(e.target.value) }))
                }
              />
            </Field>
            <p className="sm:col-span-2 -mt-1 text-xs text-[var(--muted)]">
              {t('common.guestAgeHint', {
                beds: occupyingBeds(form.adults, form.children),
              })}
              {isGroup ? ` ${t('bookingDetail.groupGuestsHint')}` : ''}
            </p>
            <Field label={t('common.checkIn')}>
              <div className="grid grid-cols-[1fr_auto] gap-2">
                <DateField
                  value={form.checkIn}
                  onChange={(checkIn) => setForm((f) => ({ ...f, checkIn }))}
                  required
                />
                <TimeField
                  value={form.checkInTime}
                  onChange={(checkInTime) =>
                    setForm((f) => ({ ...f, checkInTime }))
                  }
                  required
                />
              </div>
            </Field>
            <Field label={t('common.checkOut')}>
              <div className="grid grid-cols-[1fr_auto] gap-2">
                <DateField
                  value={form.checkOut}
                  min={form.checkIn || undefined}
                  onChange={(checkOut) => setForm((f) => ({ ...f, checkOut }))}
                  required
                />
                <TimeField
                  value={form.checkOutTime}
                  onChange={(checkOutTime) =>
                    setForm((f) => ({ ...f, checkOutTime }))
                  }
                  required
                />
              </div>
            </Field>
            {!datesValid ? (
              <p className="sm:col-span-2 -mt-1 text-xs font-medium text-rose-600">
                {t(
                  'bookingDetail.invalidDates',
                  'Дата заезда должна быть строго раньше даты выезда',
                )}
              </p>
            ) : null}
            {bufferUntil && bufferMinutes > 0 ? (
              <p className="sm:col-span-2 -mt-1 text-xs text-[var(--muted)]">
                {t('bookingDetail.cleaningBufferHint', {
                  until: bufferUntil.label,
                  minutes: bufferMinutes,
                })}
              </p>
            ) : null}
            {!multiSegment ? (
              <Field label={t('common.room')}>
                <Select
                  value={form.roomId}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, roomId: e.target.value }))
                  }
                  required
                >
                  {roomOptions.map((r) => (
                    <option key={r.id} value={r.id}>
                      {t('bookingDetail.roomOption', {
                        number: r.number,
                        cottage: r.cottageName,
                        remaining: r.remainingBeds,
                        capacity: r.capacity,
                        category: r.categoryCode,
                      })}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <div className="sm:col-span-2 space-y-3 rounded-lg border border-stone-200 bg-stone-50/70 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200/80 pb-2.5">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-stone-800">
                        {t('bookingDetail.roomsTitle', {
                          defaultValue: 'Номера / Сегменты',
                        })}
                      </span>
                      <span className="rounded-full bg-stone-200 px-2 py-0.5 text-xs font-medium text-stone-700">
                        {activeSegments.length}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-[var(--muted)]">
                      {t('bookingDetail.changeRoomHint', {
                        defaultValue: 'Выберите номер для каждого сегмента / комнаты',
                      })}
                    </p>
                  </div>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2 pt-1">
                  {lines.flatMap((line) =>
                    line.map((seg, indexInLine) => {
                      const segId = seg.bookingRoomId;
                      const stay = segmentStays.get(segId) ?? stayOf(seg);
                      const guests = isGroup
                        ? (partyGuests[line[0]!.bookingRoomId] ?? seg)
                        : form;
                      const options = withCurrentRoom(
                        segmentCandidates[segId] ?? [],
                        seg,
                        categories.find((c) => c.code === seg.categoryCode),
                      );
                      return (
                        <div
                          key={segId}
                          className="rounded-md border border-stone-200 bg-white p-2.5 shadow-sm space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-stone-800">
                              {t('bookingDetail.segmentHeading', {
                                letter: segmentLetter(seg.segmentIndex ?? 0),
                                room: seg.number,
                                category: seg.categoryCode,
                              })}
                            </span>
                            <span className="text-[var(--muted)]">
                              {t('bookingDetail.segmentGuests', {
                                beds: occupyingBeds(
                                  guests.adults,
                                  guests.children,
                                ),
                              })}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--muted)]">
                            {t('bookingDetail.segmentDates', {
                              checkIn: `${formatDate(stay.checkIn)} ${stay.checkInTime}`,
                              checkOut: `${formatDate(stay.checkOut)} ${stay.checkOutTime}`,
                              nights: calendarNights(
                                stay.checkIn,
                                stay.checkOut,
                              ),
                            })}
                          </div>
                          <Select
                            value={segmentRooms[segId] ?? seg.roomId}
                            onChange={(e) => {
                              const newRid = e.target.value;
                              setSegmentRooms((prev) => ({
                                ...prev,
                                [segId]: newRid,
                              }));
                            }}
                            required
                          >
                            {options.map((r) => {
                              const isTakenInOther = activeSegments.some(
                                (other) =>
                                  other.bookingRoomId !== segId &&
                                  (segmentRooms[other.bookingRoomId] ??
                                    other.roomId) === r.id &&
                                  staysOverlap(
                                    segmentStays.get(other.bookingRoomId) ??
                                      stayOf(other),
                                    stay,
                                  ),
                              );
                              return (
                                <option
                                  key={r.id}
                                  value={r.id}
                                  disabled={isTakenInOther}
                                >
                                  {t('bookingDetail.roomOption', {
                                    number: r.number,
                                    cottage: r.cottageName,
                                    remaining: r.remainingBeds,
                                    capacity: r.capacity,
                                    category: r.categoryCode,
                                  })}
                                  {isTakenInOther
                                    ? ` ${t('bookingDetail.alreadySelectedInOther', { defaultValue: '(выбран в другом)' })}`
                                    : ''}
                                </option>
                              );
                            })}
                          </Select>
                          {isGroup && indexInLine === 0 ? (
                            <div className="grid grid-cols-3 items-end gap-2">
                              {GUEST_FIELDS.map((field) => (
                                <Field key={field} label={t(`common.${field}`)}>
                                  <Input
                                    type="number"
                                    min={0}
                                    value={guests[field]}
                                    onChange={(e) =>
                                      onPartyGuestsChange(
                                        segId,
                                        field,
                                        Number(e.target.value),
                                      )
                                    }
                                  />
                                </Field>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    }),
                  )}
                </div>
              </div>
            )}

            {calculated && !multiSegment ? (
              <div className="sm:col-span-2 rounded-md border border-emerald-100 bg-emerald-50/60 px-3 py-2 text-sm text-emerald-900">
                {t('bookingDetail.livePrice', {
                  adults: calculated.adults,
                  priceAdult: formatMoney(calculated.priceAdult),
                  children: calculated.children,
                  priceChild: formatMoney(calculated.priceChild),
                  infants: calculated.infants,
                  priceInfant: formatMoney(calculated.priceInfant),
                  nights,
                  total: formatMoney(calculated.total),
                  percent: calculated.depositPercent,
                  deposit: formatMoney(calculated.deposit),
                })}
              </div>
            ) : null}

            {roomsPlan?.repriced ? (
              <div className="sm:col-span-2 rounded-md border border-emerald-100 bg-emerald-50/60 px-3 py-2 text-sm text-emerald-900">
                {t('bookingDetail.livePriceRooms', {
                  rooms: roomsPlan.rooms
                    .map(({ number, amount }) => `№${number} ${formatMoney(amount)}`)
                    .join(' + '),
                  total: formatMoney(roomsPlan.total),
                  deposit: formatMoney(roomsPlan.deposit),
                })}
              </div>
            ) : null}

            {totalWasReset ? (
              <div className="sm:col-span-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                {t('bookingDetail.priceResetNotice', {
                  from: formatMoney(booking?.totalAmount),
                  to: formatMoney(autoTotal),
                })}
              </div>
            ) : null}

            {booking ? (
              <div className="sm:col-span-2 grid gap-3 sm:grid-cols-2 rounded-md border border-stone-200 bg-stone-50 p-3">
                <Field label={t('bookingDetail.priceOriginalLabel')}>
                  <Input
                    value={formatMoney(booking.priceOriginal)}
                    readOnly
                    disabled
                  />
                </Field>
                <Field label={t('bookingDetail.totalAmountLabel')}>
                  <MoneyInput
                    value={shownTotal}
                    onValueChange={setTypedTotal}
                    required
                  />
                </Field>
                <div className="sm:col-span-2 text-sm text-[var(--muted)]">
                  {t(
                    depositPaid
                      ? 'bookingDetail.totalAmountHint'
                      : 'bookingDetail.totalAmountHintUnpaid',
                    {
                      deposit: formatMoney(booking.depositAmount),
                      remaining:
                        previewRemaining == null
                          ? formatMoney(booking.remainingAmount)
                          : formatMoney(previewRemaining),
                    },
                  )}
                </div>
              </div>
            ) : null}

            <div className="sm:col-span-2">
              <Field label={t('common.notes')}>
                <TextArea
                  value={form.notes}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, notes: e.target.value }))
                  }
                />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Button type="submit" disabled={busy || !datesValid}>
                {t('bookingDetail.saveChanges')}
              </Button>
            </div>
          </form>
        </Card>

        <div className="space-y-4">
          <Card className="p-4">
            <div className="mb-3 text-sm font-medium">
              {t('bookingDetail.actionsTitle')}
            </div>
            {checkOutBlockedByDebt ? (
              <div className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                {t('bookingDetail.checkOutDebtNotice', {
                  amount: formatMoney(booking?.remainingAmount),
                })}
              </div>
            ) : null}
            <div className="flex flex-col gap-2">
              {(booking?.allowedTransitions ?? []).map((s) => {
                const blocked = s === 'checked_out' && checkOutBlockedByDebt;
                if (s === 'deposit_paid' && missingDeposit > 0) {
                  return (
                    <div
                      key={s}
                      className="space-y-2 rounded-md border border-stone-200 bg-stone-50 p-2"
                    >
                      <Field label={t('bookingDetail.depositMethodLabel')}>
                        <Select
                          value={depositMethod}
                          onChange={(e) =>
                            setDepositMethod(
                              e.target.value as ManualPaymentMethod,
                            )
                          }
                        >
                          {MANUAL_PAYMENT_METHODS.map((m) => (
                            <option key={m} value={m}>
                              {paymentProviderLabel(m)}
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Button
                        className="w-full"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void onTransition(s)}
                      >
                        {statusActionLabel(s)}
                      </Button>
                      <p className="text-xs text-[var(--muted)]">
                        {t('bookingDetail.depositPaymentHint', {
                          amount: formatMoney(missingDeposit),
                        })}
                      </p>
                    </div>
                  );
                }
                return (
                  <Button
                    key={s}
                    variant={s === 'cancelled' ? 'danger' : 'secondary'}
                    disabled={busy || blocked}
                    title={
                      blocked
                        ? t('bookingDetail.checkOutDebtNotice', {
                            amount: formatMoney(booking?.remainingAmount),
                          })
                        : undefined
                    }
                    onClick={() => void onTransition(s)}
                  >
                    {blocked
                      ? t('bookingDetail.checkOutWithDebt', {
                          action: statusActionLabel(s),
                          amount: formatMoney(booking?.remainingAmount),
                        })
                      : statusActionLabel(s)}
                  </Button>
                );
              })}
              {(booking?.allowedTransitions ?? []).length === 0 ? (
                <div className="text-sm text-[var(--muted)]">
                  {t('bookingDetail.noTransitions')}
                </div>
              ) : null}
              {canTransferExtend ? (
                <>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setTransferBookingRoomId('');
                      setTransferOpen(true);
                    }}
                  >
                    {t('bookingDetail.transferAction')}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setExtendOpen(true)}
                  >
                    {t('bookingDetail.extendAction')}
                  </Button>
                </>
              ) : null}
            </div>
          </Card>

          <Card className="p-4">
            <div className="mb-3 text-sm font-medium">
              {t('bookingDetail.closeRoomTitle')}
            </div>
            <p className="mb-2 text-xs text-[var(--muted)]">
              {t('bookingDetail.closeRoomHint')}
            </p>
            {relevantLocks.length > 0 ? (
              <ul className="mb-3 space-y-1 text-xs">
                {relevantLocks.map((l) => (
                  <li
                    key={l.id}
                    className="flex items-center justify-between gap-2 rounded border border-stone-200 bg-stone-50 px-2 py-1"
                  >
                    <span>
                      {t('bookingDetail.lockLine', {
                        room: l.roomNumber,
                        checkIn: formatDate(l.checkIn),
                        checkOut: formatDate(l.checkOut),
                        reason: l.reason ?? t('common.emDash'),
                      })}
                    </span>
                    <Button
                      className="shrink-0 px-2 py-1 text-xs"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void onOpenRoom(l)}
                    >
                      {t('bookingDetail.openRoomAction')}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mb-3 text-xs text-[var(--muted)]">
                {t('bookingDetail.noLocks')}
              </p>
            )}
            {lockRow ? (
              <div className="mb-3">
                <Field label={t('common.room')}>
                  <Select
                    value={lockRow.bookingRoomId}
                    onChange={(e) => setLockRowId(e.target.value)}
                  >
                    {activeSegments.map((r) => (
                      <option key={r.bookingRoomId} value={r.bookingRoomId}>
                        {t('bookingDetail.lockRoomOption', {
                          room: r.number,
                          checkIn: formatDate(r.checkIn),
                          checkOut: formatDate(r.checkOut),
                        })}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            ) : null}
            <Field label={t('bookingDetail.lockReasonLabel')}>
              <Input
                value={lockReason}
                onChange={(e) => setLockReason(e.target.value)}
                placeholder={t('bookingDetail.lockReasonPlaceholder')}
              />
            </Field>
            <Button
              className="mt-3 w-full"
              variant="secondary"
              disabled={busy || !lockRoomId || roomAlreadyLocked}
              onClick={() => void onCloseRoom()}
            >
              {roomAlreadyLocked
                ? t('bookingDetail.alreadyLocked')
                : t('bookingDetail.closeRoomAction')}
            </Button>
          </Card>

          <Card className="p-4">
            <div className="mb-3 text-sm font-medium">
              {t('bookingDetail.cashTitle')}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('bookingDetail.cashAmountLabel')}>
                <MoneyInput
                  value={cashAmount}
                  onValueChange={(val) => setCashAmount(val)}
                  placeholder={
                    previewRemaining != null
                      ? formatMoneyInput(previewRemaining)
                      : formatMoneyInput(booking?.remainingAmount)
                  }
                />
              </Field>
              <Field label={t('bookingDetail.paymentMethodLabel')}>
                <Select
                  value={paymentMethod}
                  onChange={(e) =>
                    setPaymentMethod(e.target.value as ManualPaymentMethod)
                  }
                >
                  {MANUAL_PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {paymentProviderLabel(m)}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Button
              className="mt-3 w-full"
              disabled={busy || booking?.paymentStatus === 'paid_full'}
              onClick={() => void onMarkPayment()}
            >
              {t('bookingDetail.markCashPaid')}
            </Button>
          </Card>

          <Card className="p-4">
            <div className="mb-3 text-sm font-medium">
              {t('bookingDetail.paymentsTitle')}
            </div>
            {(booking?.payments?.length ?? 0) > 0 ? (
              <ul className="space-y-1.5 text-xs text-[var(--muted)]">
                {booking!.payments!.map((p) => (
                  <li key={p.id}>
                    {t('bookingDetail.paymentLine', {
                      date: formatDateTime(p.createdAt),
                      amount: formatMoney(p.amount),
                      method: paymentProviderLabel(p.provider),
                      who:
                        p.recordedByName ??
                        t('bookingDetail.paymentRecordedBySystem'),
                    })}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-[var(--muted)]">
                {t('bookingDetail.paymentsEmpty')}
              </p>
            )}
          </Card>

          <Card className="p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="text-sm font-medium">
                {t('bookingDetail.auditTitle')}
              </div>
              <Link
                to={`/audit?entity=booking&entityId=${id}`}
                className="text-xs text-[var(--accent)] underline"
              >
                {t('bookingDetail.auditAll')}
              </Link>
            </div>
            {auditEntries.length > 0 ? (
              <ul className="space-y-1.5 text-xs text-[var(--muted)]">
                {auditEntries.slice(0, 8).map((a) => (
                  <li key={a.id}>
                    {t('bookingDetail.auditLine', {
                      date: formatDateTime(a.createdAt),
                      action: a.action,
                      actor: a.actorType,
                    })}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-[var(--muted)]">
                {t('bookingDetail.auditEmpty')}
              </p>
            )}
          </Card>
        </div>
      </div>

      {booking ? (
        <>
          <TransferBookingModal
            booking={booking}
            open={transferOpen}
            initialBookingRoomId={transferBookingRoomId}
            onClose={() => {
              setTransferOpen(false);
              setTransferBookingRoomId('');
            }}
            onDone={(msg) => {
              setMessage(msg);
              void load();
              void loadAudit().catch(() => setAuditEntries([]));
            }}
          />
          <ExtendBookingModal
            booking={booking}
            open={extendOpen}
            onClose={() => setExtendOpen(false)}
            onDone={(msg) => {
              setMessage(msg);
              void load();
              void loadAudit().catch(() => setAuditEntries([]));
            }}
          />
        </>
      ) : null}
    </div>
  );
}
