import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { availabilityApi, bookingsApi, inventoryApi } from '../api/adminApi';
import { getErrorMessage } from '../api/client';
import type { AvailableRoom, Booking, Category } from '../api/types';
import {
  calcAgeTotal,
  calendarNights,
  formatDate,
  formatMoney,
  formatMoneyInput,
  occupyingBeds,
  todayIso,
  unformatMoneyInput,
} from '../lib/format';
import { DateField } from './DateField';
import { TimeField } from './TimeField';
import { Button, ErrorBox, Field, MoneyInput, Select, TextArea } from './ui';

function segmentLabel(index: number): string {
  return String.fromCharCode(65 + Math.min(index, 25));
}

function bookingRooms(booking: Booking) {
  return Array.isArray(booking.rooms) ? booking.rooms : [];
}

function defaultTransferInstant(
  booking: Booking,
  segCheckIn?: string,
  segCheckOut?: string,
  segCheckInTime?: string,
): { date: string; time: string } {
  const start = (segCheckIn || booking.checkIn || '').slice(0, 10);
  const end = (segCheckOut || booking.checkOut || '').slice(0, 10);
  const today = todayIso();
  const time = segCheckInTime || booking.checkInTime || '14:00';
  // In-house guest: split at today so already-lived calendar days keep the old price.
  if (start && end && today > start && today < end) {
    return { date: today, time };
  }
  return { date: start || today, time };
}

type Props = {
  booking: Booking;
  open: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
  initialBookingRoomId?: string;
};

export function TransferBookingModal({
  booking,
  open,
  onClose,
  onDone,
  initialBookingRoomId,
}: Props) {
  const { t } = useTranslation();

  const activeSegments = useMemo(() => {
    return [...bookingRooms(booking)]
      .filter((r) => r.isActive)
      .sort((a, b) => (a.segmentIndex ?? 0) - (b.segmentIndex ?? 0));
  }, [booking]);

  const bookedRoomIds = useMemo(() => {
    return new Set(activeSegments.map((s) => s.roomId));
  }, [activeSegments]);

  const [selectedSegmentId, setSelectedSegmentId] = useState<string>('');

  const covering = useMemo(() => {
    if (activeSegments.length === 0) return null;
    if (selectedSegmentId) {
      const match = activeSegments.find(
        (r) => (r.bookingRoomId || (r as any).id) === selectedSegmentId,
      );
      if (match) return match;
    }
    return activeSegments[0]!;
  }, [activeSegments, selectedSegmentId]);

  const [transferDate, setTransferDate] = useState(() =>
    defaultTransferInstant(
      booking,
      covering?.checkIn,
      covering?.checkOut,
      covering?.checkInTime,
    ).date,
  );
  const [transferTime, setTransferTime] = useState(() =>
    defaultTransferInstant(
      booking,
      covering?.checkIn,
      covering?.checkOut,
      covering?.checkInTime,
    ).time,
  );
  const [categoryCode, setCategoryCode] = useState('');
  const [roomId, setRoomId] = useState('');
  const [surcharge, setSurcharge] = useState('');
  const [note, setNote] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [candidates, setCandidates] = useState<AvailableRoom[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadingRooms, setLoadingRooms] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    const initialId =
      initialBookingRoomId ||
      activeSegments[0]?.bookingRoomId ||
      (activeSegments[0] as any)?.id ||
      '';
    setSelectedSegmentId(initialId);
    const targetSeg =
      activeSegments.find(
        (r) => (r.bookingRoomId || (r as any).id) === initialId,
      ) ?? activeSegments[0];
    const at = defaultTransferInstant(
      booking,
      targetSeg?.checkIn,
      targetSeg?.checkOut,
      targetSeg?.checkInTime,
    );
    setTransferDate(at.date);
    setTransferTime(at.time);
    setCategoryCode('');
    setRoomId('');
    setSurcharge('');
    setNote('');
    setError('');
    void inventoryApi.categories().then((res) => setCategories(res.data));
  }, [open, booking, initialBookingRoomId, activeSegments]);

  const segmentEnd = covering?.checkOut ?? booking.checkOut;
  const segmentEndTime =
    covering?.checkOutTime || booking.checkOutTime || '12:00';

  const segmentBeds = useMemo(() => {
    if (covering?.bedsBooked && covering.bedsBooked > 0) {
      return covering.bedsBooked;
    }
    if (activeSegments.length === 1) {
      return occupyingBeds(booking.adults, booking.children);
    }
    return covering?.capacity ?? 1;
  }, [covering, activeSegments.length, booking.adults, booking.children]);

  useEffect(() => {
    if (!open || !transferDate || !segmentEnd) return;
    let cancelled = false;
    (async () => {
      setLoadingRooms(true);
      try {
        const { data } = await availabilityApi.admin(transferDate, segmentEnd, {
          excludeBookingId: booking.id,
          checkInTime: transferTime,
          checkOutTime: segmentEndTime,
        });
        const list = data.categories.flatMap((c) => c.availableRooms ?? []);
        if (!cancelled) {
          setCandidates(
            list.filter(
              (r) =>
                r.id !== covering?.roomId &&
                !bookedRoomIds.has(r.id) &&
                r.remainingBeds > 0 &&
                r.remainingBeds + 2 >= segmentBeds &&
                r.capacity + 2 >= segmentBeds,
            ),
          );
        }
      } catch (err) {
        if (!cancelled) {
          setCandidates([]);
          setError(getErrorMessage(err));
        }
      } finally {
        if (!cancelled) setLoadingRooms(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    open,
    transferDate,
    transferTime,
    segmentEnd,
    segmentEndTime,
    booking.id,
    covering?.roomId,
    segmentBeds,
    bookedRoomIds,
  ]);

  const filtered = useMemo(() => {
    if (!categoryCode) return candidates;
    return candidates.filter((r) => r.categoryCode === categoryCode);
  }, [candidates, categoryCode]);

  const selected = filtered.find((r) => r.id === roomId) ?? null;

  const oldCat = categories.find((c) => c.code === covering?.categoryCode);
  const livedNights = useMemo(() => {
    if (!covering) return 0;
    const start = covering.checkIn ?? booking.checkIn;
    return calendarNights(start, transferDate);
  }, [covering, booking, transferDate]);

  const remainingNights = useMemo(() => {
    if (!covering) return 0;
    const end = covering.checkOut ?? booking.checkOut;
    let remaining = calendarNights(transferDate, end);
    if (livedNights === 0 && remaining === 0) {
      remaining = calendarNights(covering.checkIn ?? booking.checkIn, end) || 1;
    }
    return remaining;
  }, [covering, booking, transferDate, livedNights]);

  const segmentCounts = useMemo(() => {
    if (activeSegments.length === 1) {
      return {
        adults: booking.adults,
        children: booking.children,
        infants: booking.infants,
      };
    }
    const pbRooms = (booking.priceBreakdown as any)?.rooms;
    const match = Array.isArray(pbRooms)
      ? pbRooms.find((r: any) => r.roomId === covering?.roomId)
      : null;
    if (match) {
      return {
        adults: match.adults ?? segmentBeds,
        children: match.children ?? 0,
        infants: match.infants ?? 0,
      };
    }
    return {
      adults: segmentBeds,
      children: 0,
      infants: 0,
    };
  }, [
    activeSegments.length,
    booking.adults,
    booking.children,
    booking.infants,
    booking.priceBreakdown,
    covering?.roomId,
    segmentBeds,
  ]);

  const moneyPreview = useMemo(() => {
    if (!selected || !oldCat) return null;
    const oldPrices = {
      priceAdult: oldCat.priceAdult,
      priceChild: oldCat.priceChild,
      priceInfant: oldCat.priceInfant,
    };
    const newPrices = {
      priceAdult: selected.priceAdult ?? selected.pricePerNight,
      priceChild: selected.priceChild ?? '0',
      priceInfant: selected.priceInfant ?? '0',
    };
    const sameCategory = selected.categoryCode === covering?.categoryCode;
    const totalSegmentNights = Math.max(1, livedNights + remainingNights);
    const oldNightly =
      covering?.amount && Number(covering.amount) > 0
        ? Number(covering.amount) / totalSegmentNights
        : calcAgeTotal(oldPrices, segmentCounts, 1);
    const newNightly = calcAgeTotal(newPrices, segmentCounts, 1);

    const livedAmount = oldNightly * livedNights;
    const oldRemaining = oldNightly * remainingNights;
    const newRemaining = newNightly * remainingNights;
    const suggested = sameCategory
      ? 0
      : Math.round((newRemaining - oldRemaining) * 100) / 100;
    return {
      sameCategory,
      livedAmount,
      oldRemaining,
      newRemaining,
      suggested,
      oldNightly,
      newNightly,
    };
  }, [
    selected,
    oldCat,
    covering?.categoryCode,
    covering?.amount,
    livedNights,
    remainingNights,
    segmentCounts,
  ]);

  useEffect(() => {
    if (!moneyPreview) return;
    if (moneyPreview.sameCategory) {
      setSurcharge('0');
    } else if (surcharge === '' || surcharge === '0') {
      setSurcharge(formatMoneyInput(moneyPreview.suggested));
    }
    // Only seed when room/category changes — do not fight admin edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, moneyPreview?.sameCategory, moneyPreview?.suggested]);

  const categoryOptions = useMemo(() => {
    const codes = new Set(candidates.map((r) => r.categoryCode));
    return categories.filter((c) => codes.has(c.code));
  }, [candidates, categories]);

  if (!open) return null;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!roomId) return;
    setBusy(true);
    setError('');
    try {
      const { data } = await bookingsApi.transfer(booking.id, {
        bookingRoomId: covering?.bookingRoomId || (covering as any)?.id,
        roomId,
        transferDate,
        transferTime,
        ...(moneyPreview && !moneyPreview.sameCategory
          ? { surchargeAmount: Number(unformatMoneyInput(surcharge) || 0) }
          : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      const msg =
        data.operation === 'upgrade'
          ? t('bookingDetail.transferSuccessUpgrade', {
              surcharge: formatMoney(data.surchargeAmount),
            })
          : data.operation === 'downgrade'
            ? t('bookingDetail.transferSuccessDowngrade', {
                surcharge: formatMoney(data.surchargeAmount),
              })
            : t('bookingDetail.transferSuccessSame');
      onDone(msg);
      onClose();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 pt-8 sm:pt-12">
      <div className="w-full max-w-2xl rounded-xl border border-[var(--line)] bg-[var(--surface)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-3.5">
          <h2 className="text-base font-semibold">
            {t('bookingDetail.transferTitle')}
          </h2>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('common.close')}
          </Button>
        </div>
        <form className="grid gap-4 p-5 sm:grid-cols-2" onSubmit={onSubmit}>
          {error ? (
            <div className="sm:col-span-2">
              <ErrorBox message={error} />
            </div>
          ) : null}

          {activeSegments.length > 1 ? (
            <div className="sm:col-span-2">
              <Field
                label={t('bookingDetail.transferSelectRoomLabel', {
                  defaultValue: 'Номер / сегмент для перевода',
                })}
              >
                <Select
                  value={selectedSegmentId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedSegmentId(id);
                    const seg = activeSegments.find(
                      (r) => (r.bookingRoomId || (r as any).id) === id,
                    );
                    if (seg) {
                      const at = defaultTransferInstant(
                        booking,
                        seg.checkIn,
                        seg.checkOut,
                        seg.checkInTime,
                      );
                      setTransferDate(at.date);
                      setTransferTime(at.time);
                    }
                    setRoomId('');
                    setSurcharge('');
                  }}
                >
                  {activeSegments.map((seg, idx) => (
                    <option
                      key={seg.bookingRoomId || (seg as any).id}
                      value={seg.bookingRoomId || (seg as any).id}
                    >
                      {segmentLabel(seg.segmentIndex ?? idx)}: №{seg.number} (
                      {seg.categoryCode}, {seg.bedsBooked || seg.capacity}{' '}
                      {t('common.bedsShort', { defaultValue: 'мест' })})
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          ) : null}

          {covering ? (
            <div className="sm:col-span-2 rounded-md bg-stone-100/70 px-3 py-2 text-sm text-[var(--muted)]">
              {t('bookingDetail.transferCurrentSegment', {
                letter: segmentLabel(covering.segmentIndex ?? 0),
                room: covering.number,
                category: covering.categoryCode,
                checkIn: `${formatDate(covering.checkIn ?? booking.checkIn)} ${covering.checkInTime || booking.checkInTime}`,
                checkOut: `${formatDate(covering.checkOut ?? booking.checkOut)} ${covering.checkOutTime || booking.checkOutTime}`,
              })}
            </div>
          ) : null}

          <Field label={t('bookingDetail.transferAtLabel')}>
            <div className="grid grid-cols-[1fr_auto] gap-2">
              <DateField
                value={transferDate}
                min={
                  (covering?.checkIn ?? booking.checkIn)?.slice(0, 10) ||
                  undefined
                }
                onChange={setTransferDate}
                required
              />
              <TimeField
                value={transferTime}
                onChange={setTransferTime}
                required
              />
            </div>
          </Field>

          <Field label={t('bookingDetail.transferCategoryLabel')}>
            <Select
              value={categoryCode}
              onChange={(e) => {
                setCategoryCode(e.target.value);
                setRoomId('');
              }}
            >
              <option value="">{t('bookingDetail.transferCategoryAll')}</option>
              {categoryOptions.map((c) => (
                <option key={c.id} value={c.code}>
                  {c.name} ({c.code})
                </option>
              ))}
            </Select>
          </Field>

          <div className="sm:col-span-2">
            <Field label={t('bookingDetail.transferRoomLabel')}>
              <Select
                value={roomId}
                onChange={(e) => {
                  setRoomId(e.target.value);
                  setSurcharge('');
                }}
                required
                disabled={loadingRooms || filtered.length === 0}
              >
                <option value="">
                  {loadingRooms
                    ? t('common.loading')
                    : filtered.length === 0
                      ? t('bookingDetail.transferNoRooms')
                      : t('bookingDetail.transferPickRoom')}
                </option>
                {filtered.map((r) => (
                  <option key={r.id} value={r.id}>
                    {t('bookingDetail.transferRoomOption', {
                      number: r.number,
                      cottage: r.cottageName,
                      remaining: r.remainingBeds,
                      capacity: r.capacity,
                      category: r.categoryCode,
                      price: formatMoney(r.priceAdult ?? r.pricePerNight),
                    })}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          {moneyPreview && selected ? (
            <div className="sm:col-span-2 rounded-md border border-emerald-100 bg-emerald-50/70 p-3 text-sm text-emerald-950">
              <div className="font-medium">
                {moneyPreview.sameCategory
                  ? t('bookingDetail.transferSameClass')
                  : moneyPreview.suggested < 0
                    ? t('bookingDetail.transferDowngrade')
                    : t('bookingDetail.transferUpgrade')}
              </div>
              <p className="mt-1 text-[var(--ink)]">
                {t('bookingDetail.transferBreakdown', {
                  lived: livedNights,
                  oldPrice: formatMoney(moneyPreview.oldNightly),
                  remaining: remainingNights,
                  newPrice: formatMoney(moneyPreview.newNightly),
                })}
              </p>
              <p className="mt-1 text-xs text-[var(--muted)]">
                {t('bookingDetail.transferNightsHint')}
              </p>
              {!moneyPreview.sameCategory ? (
                <div className="mt-2.5 max-w-xs">
                  <Field
                    label={
                      moneyPreview.suggested < 0
                        ? t('bookingDetail.transferDiscountLabel')
                        : t('bookingDetail.transferSurchargeLabel')
                    }
                  >
                    <MoneyInput
                      value={surcharge}
                      onValueChange={(val) => setSurcharge(val)}
                      required
                    />
                  </Field>
                  <p className="mt-1 text-xs text-[var(--muted)]">
                    {t('bookingDetail.transferSurchargeHint', {
                      suggested: formatMoney(moneyPreview.suggested),
                    })}
                  </p>
                </div>
              ) : (
                <p className="mt-1 text-xs text-[var(--muted)]">
                  {t('bookingDetail.transferNoSurcharge')}
                </p>
              )}
            </div>
          ) : null}

          <div className="sm:col-span-2">
            <Field label={t('bookingDetail.transferNoteLabel')}>
              <TextArea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={2}
                maxLength={500}
              />
            </Field>
          </div>

          <div className="sm:col-span-2 flex justify-end gap-2 pt-2 border-t border-[var(--line)]">
            <Button
              type="button"
              variant="secondary"
              onClick={onClose}
              disabled={busy}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy || !roomId}>
              {t('bookingDetail.transferConfirm')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
