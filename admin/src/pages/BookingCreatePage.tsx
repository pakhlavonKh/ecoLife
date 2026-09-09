import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { availabilityApi, bookingsApi } from '../api/adminApi';
import { getErrorMessage } from '../api/client';
import type { AvailableRoom } from '../api/types';
import { DateField } from '../components/DateField';
import { TimeField } from '../components/TimeField';
import {
  Button,
  Card,
  ErrorBox,
  Field,
  Input,
  PageHeader,
  Select,
  TextArea,
} from '../components/ui';
import {
  addDaysIso,
  calcAgeTotal,
  calcDeposit,
  cleaningBlockedUntil,
  DEFAULT_CHECK_IN_TIME,
  DEFAULT_CHECK_OUT_TIME,
  formatMoney,
  formatUzPhone,
  nightsBetween,
  occupyingBeds,
  todayIso,
} from '../lib/format';
import { splitGuestName } from '../lib/guest-name';

interface RoomGuestDivision {
  adults: number;
  children: number;
  infants: number;
  beds: number;
  room?: AvailableRoom;
  exceeds: boolean;
}

function divideGuestsAcrossRooms(
  adults: number,
  children: number,
  infants: number,
  selectedRooms: (AvailableRoom | undefined)[],
): RoomGuestDivision[] {
  if (selectedRooms.length === 0) return [];
  if (selectedRooms.length === 1) {
    const room = selectedRooms[0];
    const beds = occupyingBeds(adults, children);
    const maxAllowed = room ? room.capacity + 2 : 0;
    return [
      {
        adults,
        children,
        infants,
        beds,
        room,
        exceeds: room ? beds > maxAllowed : false,
      },
    ];
  }

  let remAdults = adults;
  let remChildren = children;
  let remInfants = infants;

  return selectedRooms.map((room, idx) => {
    const isLast = idx === selectedRooms.length - 1;
    if (isLast) {
      const roomAdults = remAdults;
      const roomChildren = remChildren;
      const roomInfants = remInfants;
      const beds = occupyingBeds(roomAdults, roomChildren);
      const maxAllowed = room ? room.capacity + 2 : 0;
      return {
        adults: roomAdults,
        children: roomChildren,
        infants: roomInfants,
        beds,
        room,
        exceeds: room ? beds > maxAllowed : false,
      };
    }

    const cap = room ? room.capacity : 0;
    const allocAdults = Math.min(remAdults, cap);
    remAdults -= allocAdults;

    const bedsLeft = Math.max(0, cap - allocAdults);
    const allocChildren = Math.min(remChildren, bedsLeft);
    remChildren -= allocChildren;

    const allocInfants = Math.min(
      remInfants,
      Math.ceil(infants / selectedRooms.length),
    );
    remInfants -= allocInfants;

    const beds = occupyingBeds(allocAdults, allocChildren);
    const maxAllowed = room ? room.capacity + 2 : 0;

    return {
      adults: allocAdults,
      children: allocChildren,
      infants: allocInfants,
      beds,
      room,
      exceeds: room ? beds > maxAllowed : false,
    };
  });
}

export function BookingCreatePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const [form, setForm] = useState({
    guestName: '',
    phone: '+998 ',
    checkIn: todayIso(),
    checkOut: addDaysIso(2),
    checkInTime: DEFAULT_CHECK_IN_TIME,
    checkOutTime: DEFAULT_CHECK_OUT_TIME,
    adults: 2,
    children: 0,
    infants: 0,
    notes: '',
  });

  const [roomIds, setRoomIds] = useState<string[]>(['']);
  const [rooms, setRooms] = useState<AvailableRoom[]>([]);
  const [depositByCategory, setDepositByCategory] = useState<
    Record<string, number>
  >({});
  const [bufferMinutes, setBufferMinutes] = useState(60);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const bedsNeeded = occupyingBeds(form.adults, form.children);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data } = await availabilityApi.admin(
          form.checkIn,
          form.checkOut,
          {
            checkInTime: form.checkInTime,
            checkOutTime: form.checkOutTime,
          },
        );
        const deposits: Record<string, number> = {};
        for (const c of data.categories) {
          deposits[c.code] = c.depositPercent;
        }
        const list = data.categories
          .flatMap((c) => c.availableRooms ?? [])
          .filter((r) => (r.remainingBeds ?? 0) > 0)
          .sort((a, b) => {
            if (a.capacity !== b.capacity) return a.capacity - b.capacity;
            return a.number.localeCompare(b.number, undefined, {
              numeric: true,
            });
          });

        if (!cancelled) {
          setDepositByCategory(deposits);
          setRooms(list);
          if (typeof data.cleaningBufferMinutes === 'number') {
            setBufferMinutes(data.cleaningBufferMinutes);
          }

          setRoomIds((prev) => {
            const used = new Set<string>();
            const next = prev.map((rid) => {
              if (!rid || !list.some((r) => r.id === rid) || used.has(rid)) {
                const free = list.find((r) => !used.has(r.id));
                const chosen = free ? free.id : '';
                if (chosen) used.add(chosen);
                return chosen;
              }
              used.add(rid);
              return rid;
            });
            return next.length > 0 ? next : [list[0]?.id ?? ''];
          });
          setError('');
        }
      } catch (err) {
        if (!cancelled) {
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
  ]);

  const nights = nightsBetween(form.checkIn, form.checkOut);
  const bufferUntil = cleaningBlockedUntil(
    form.checkOut,
    form.checkOutTime,
    bufferMinutes,
  );

  const selectedRooms = useMemo(() => {
    return roomIds.map((id) => rooms.find((r) => r.id === id));
  }, [roomIds, rooms]);

  const divisions = useMemo(() => {
    return divideGuestsAcrossRooms(
      form.adults,
      form.children,
      form.infants,
      selectedRooms,
    );
  }, [form.adults, form.children, form.infants, selectedRooms]);

  function onAddRoom() {
    const used = new Set(roomIds.filter(Boolean));
    const free = rooms.find((r) => !used.has(r.id));
    setRoomIds((prev) => [...prev, free?.id ?? '']);
  }

  function onRemoveRoom(index: number) {
    setRoomIds((prev) => prev.filter((_, i) => i !== index));
  }

  function onUpdateRoomId(index: number, newId: string) {
    setRoomIds((prev) => {
      const next = [...prev];
      next[index] = newId;
      return next;
    });
  }

  const priceCalculation = useMemo(() => {
    if (nights < 1 || form.adults < 1 || divisions.length === 0) return null;

    let total = 0;
    let deposit = 0;
    const roomBreakdowns: Array<{
      room: AvailableRoom;
      division: RoomGuestDivision;
      roomTotal: number;
      roomDeposit: number;
      depositPercent: number;
      nightly: number;
    }> = [];

    for (const div of divisions) {
      if (!div.room) continue;
      const prices = {
        priceAdult: div.room.priceAdult ?? div.room.pricePerNight,
        priceChild: div.room.priceChild ?? '0',
        priceInfant: div.room.priceInfant ?? '0',
      };
      const counts = {
        adults: div.adults,
        children: div.children,
        infants: div.infants,
      };
      const roomTotal = calcAgeTotal(prices, counts, nights);
      const depPercent = depositByCategory[div.room.categoryCode] ?? 0;
      const roomDeposit = calcDeposit(roomTotal, depPercent);

      total += roomTotal;
      deposit += roomDeposit;

      roomBreakdowns.push({
        room: div.room,
        division: div,
        roomTotal,
        roomDeposit,
        depositPercent: depPercent,
        nightly: roomTotal / Math.max(1, nights),
      });
    }

    const firstRoom = divisions[0]?.room;
    const depositPercent = firstRoom
      ? depositByCategory[firstRoom.categoryCode] ?? 0
      : 0;

    return {
      total,
      deposit,
      depositPercent,
      remaining: Math.max(0, total - deposit),
      roomBreakdowns,
    };
  }, [divisions, nights, form.adults, depositByCategory]);

  const totalCapacity = useMemo(() => {
    return selectedRooms.reduce((sum, r) => sum + (r?.capacity ?? 0), 0);
  }, [selectedRooms]);

  const totalMaxCapacity = useMemo(() => {
    return selectedRooms.reduce((sum, r) => sum + (r ? r.capacity + 2 : 0), 0);
  }, [selectedRooms]);

  const hasExceeded = useMemo(() => {
    return divisions.some((d) => d.exceeds);
  }, [divisions]);

  const canSubmit = useMemo(() => {
    return (
      !hasExceeded &&
      form.adults >= 1 &&
      roomIds.length > 0 &&
      roomIds.every(Boolean) &&
      nights >= 1
    );
  }, [hasExceeded, form.adults, roomIds, nights]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      const { firstName, lastName } = splitGuestName(form.guestName);
      const { data } = await bookingsApi.createManual({
        firstName,
        lastName,
        phone: form.phone.trim(),
        checkIn: form.checkIn,
        checkOut: form.checkOut,
        checkInTime: form.checkInTime,
        checkOutTime: form.checkOutTime,
        notes: form.notes.trim() || undefined,
        rooms: divisions.map((d) => ({
          roomId: d.room!.id,
          adults: d.adults,
          children: d.children,
          infants: d.infants,
        })),
        roomId: divisions[0]?.room?.id,
        adults: form.adults,
        children: form.children,
        infants: form.infants,
      });
      navigate(`/bookings/${data.id}`);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const primarySelected = selectedRooms[0];

  return (
    <div>
      <PageHeader
        title={t('bookingCreate.title')}
        subtitle={t('bookingCreate.subtitle')}
        actions={
          <Link to="/bookings">
            <Button variant="secondary">{t('common.cancel')}</Button>
          </Link>
        }
      />
      <Card className="max-w-3xl p-4 sm:p-6">
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={onSubmit}>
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
              onChange={(e) =>
                setForm((f) => ({ ...f, infants: Number(e.target.value) }))
              }
            />
          </Field>
          <p className="sm:col-span-2 -mt-1 text-xs text-[var(--muted)]">
            {t('common.guestAgeHint', { beds: bedsNeeded })}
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
          {bufferMinutes > 0 ? (
            <p className="sm:col-span-2 -mt-1 text-xs text-[var(--muted)]">
              {t('bookingCreate.cleaningBufferHint', {
                until: bufferUntil.label,
                minutes: bufferMinutes,
              })}
            </p>
          ) : null}

          {/* Rooms Section */}
          <div className="sm:col-span-2 space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-sm font-medium text-[var(--fg)]">
                {roomIds.length > 1
                  ? t('bookingCreate.roomsTitle', { defaultValue: 'Номера' })
                  : t('bookingCreate.freeRoom')}
              </label>
              <Button
                type="button"
                variant="secondary"
                onClick={onAddRoom}
                disabled={rooms.length === 0 || roomIds.length >= rooms.length}
                className="text-xs py-1 px-2.5"
              >
                + {t('bookingCreate.addRoom', { defaultValue: 'Добавить номер' })}
              </Button>
            </div>

            {roomIds.map((rid, index) => {
              const div = divisions[index];
              return (
                <div
                  key={index}
                  className="flex flex-wrap sm:flex-nowrap items-center gap-2"
                >
                  <div className="flex-1 min-w-[220px]">
                    <Select
                      value={rid}
                      onChange={(e) => onUpdateRoomId(index, e.target.value)}
                      required
                    >
                      <option value="" disabled>
                        {rooms.length
                          ? t('bookingCreate.selectRoom')
                          : t('bookingCreate.noFreeRooms')}
                      </option>
                      {rooms.map((r) => {
                        const isTakenElsewhere = roomIds.some(
                          (id, i) => i !== index && id === r.id,
                        );
                        return (
                          <option
                            key={r.id}
                            value={r.id}
                            disabled={isTakenElsewhere}
                          >
                            {t('bookingCreate.roomOption', {
                              number: r.number,
                              cottage: r.cottageName,
                              remaining: r.remainingBeds,
                              capacity: r.capacity,
                              category: r.categoryCode,
                              price: formatMoney(r.pricePerNight),
                            })}{' '}
                            {isTakenElsewhere
                              ? t('bookingCreate.alreadySelectedInOther')
                              : ''}
                          </option>
                        );
                      })}
                    </Select>
                  </div>

                  {roomIds.length > 1 && div && (
                    <div className="text-xs font-medium bg-stone-100 border border-stone-200 text-stone-700 rounded px-2.5 py-2 whitespace-nowrap">
                      {div.adults} взр., {div.children} дет.
                      {div.infants > 0 ? `, ${div.infants} мл.` : ''}
                      {' '}({div.beds}/{div.room?.capacity ?? '?'} мест)
                    </div>
                  )}

                  {roomIds.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => onRemoveRoom(index)}
                      className="text-xs text-red-600 hover:bg-red-50 py-1.5 px-2"
                      title={t('bookingCreate.removeRoom', {
                        defaultValue: 'Удалить номер',
                      })}
                    >
                      ✕
                    </Button>
                  )}
                </div>
              );
            })}

            {/* Selected Summary */}
            {roomIds.length === 1 && primarySelected ? (
              <p className="mt-1 text-sm text-[var(--muted)]">
                {t('bookingCreate.selectedSummary', {
                  number: primarySelected.number,
                  cottage: primarySelected.cottageName,
                  remaining: primarySelected.remainingBeds,
                  capacity: primarySelected.capacity,
                  price: formatMoney(primarySelected.pricePerNight),
                })}
              </p>
            ) : null}

            {roomIds.length > 1 ? (
              <p className="mt-1 text-xs text-[var(--muted)]">
                {t('bookingCreate.roomsCapacityHint', {
                  totalCap: totalCapacity,
                  bedsNeeded,
                  defaultValue: `Вместимость номеров: ${totalCapacity} мест (нужно ${bedsNeeded})`,
                })}
              </p>
            ) : null}

            {hasExceeded ? (
              <p className="rounded border border-red-200 bg-red-50 p-2 text-xs text-red-700 font-medium">
                ⚠️{' '}
                {t('bookingCreate.exceedsCapacityWarning', {
                  bedsNeeded,
                  totalMax: totalMaxCapacity,
                  defaultValue: `Превышена вместимость выбранных номеров (занято ${bedsNeeded}, максимум ${totalMaxCapacity}). Добавьте ещё номер.`,
                })}
              </p>
            ) : null}
          </div>

          {/* Price Preview */}
          {priceCalculation ? (
            <div className="sm:col-span-2 rounded-md border border-stone-200 bg-stone-50 p-3 text-sm">
              <div className="font-medium text-stone-800">
                {t('bookingCreate.pricePreviewTitle')}
              </div>

              {priceCalculation.roomBreakdowns.length === 1 ? (
                <div className="mt-1 text-[var(--muted)]">
                  {t('bookingCreate.pricePreviewFormula', {
                    adults: form.adults,
                    priceAdult: formatMoney(
                      priceCalculation.roomBreakdowns[0].room.priceAdult ??
                        priceCalculation.roomBreakdowns[0].room.pricePerNight,
                    ),
                    children: form.children,
                    priceChild: formatMoney(
                      priceCalculation.roomBreakdowns[0].room.priceChild ?? '0',
                    ),
                    infants: form.infants,
                    priceInfant: formatMoney(
                      priceCalculation.roomBreakdowns[0].room.priceInfant ?? '0',
                    ),
                    nightly: formatMoney(
                      priceCalculation.total / Math.max(1, nights),
                    ),
                    nights,
                  })}
                </div>
              ) : (
                <div className="mt-1 space-y-1 text-xs text-stone-600">
                  {priceCalculation.roomBreakdowns.map((rb, idx) => (
                    <div key={idx} className="flex justify-between">
                      <span>
                        № {rb.room.number} ({rb.room.cottageName}):{' '}
                        {rb.division.adults} взр., {rb.division.children} дет.
                        {rb.division.infants > 0 ? `, ${rb.division.infants} мл.` : ''}{' '}
                        ({formatMoney(rb.nightly)}/ночь)
                      </span>
                      <span className="font-medium text-stone-800">
                        {formatMoney(rb.roomTotal)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-2 grid gap-1 sm:grid-cols-3">
                <div>
                  {t('bookingCreate.priceTotal')}:{' '}
                  <strong>{formatMoney(priceCalculation.total)}</strong>
                </div>
                <div>
                  {t('bookingCreate.priceDeposit', {
                    percent: priceCalculation.depositPercent,
                  })}
                  : <strong>{formatMoney(priceCalculation.deposit)}</strong>
                </div>
                <div>
                  {t('bookingCreate.priceRemaining')}:{' '}
                  <strong>{formatMoney(priceCalculation.remaining)}</strong>
                </div>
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
          <div className="sm:col-span-2 space-y-3">
            <ErrorBox message={error} />
            <Button
              type="submit"
              disabled={busy || !canSubmit}
            >
              {busy ? t('bookingCreate.creating') : t('bookingCreate.create')}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
