import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { bookingsApi, inventoryApi } from '../api/adminApi';
import { getErrorMessage, getErrorPayload } from '../api/client';
import type { Booking, Category, TransferOffer } from '../api/types';
import { addedNights, roomsUntilCheckOut } from '../lib/booking-rooms';
import {
  calcAgeTotal,
  formatDate,
  formatMoney,
  formatMoneyInput,
  unformatMoneyInput,
} from '../lib/format';
import { DateField } from './DateField';
import { TimeField } from './TimeField';
import { Button, ErrorBox, Field, MoneyInput, Select, TextArea } from './ui';

type Props = {
  booking: Booking;
  open: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
};

/** The server's answer when one room cannot be extended in place. */
type BlockedRoom = {
  message: string;
  bookingRoomId?: string;
  offers: TransferOffer[];
};

export function ExtendBookingModal({ booking, open, onClose, onDone }: Props) {
  const { t } = useTranslation();
  const staying = useMemo(() => roomsUntilCheckOut(booking), [booking]);

  const [newCheckOut, setNewCheckOut] = useState(booking.checkOut);
  const [newCheckOutTime, setNewCheckOutTime] = useState(
    booking.checkOutTime || '12:00',
  );
  const [addedAmount, setAddedAmount] = useState('');
  const [note, setNote] = useState('');
  const [categories, setCategories] = useState<Category[]>([]);
  const [blocked, setBlocked] = useState<BlockedRoom | null>(null);
  const [transferToRoomId, setTransferToRoomId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setNewCheckOut(booking.checkOut);
    setNewCheckOutTime(booking.checkOutTime || '12:00');
    setAddedAmount('');
    setNote('');
    setBlocked(null);
    setTransferToRoomId('');
    setError('');
    inventoryApi
      .categories()
      .then((res) => setCategories(res.data))
      .catch((err: unknown) => setError(getErrorMessage(err)));
  }, [open, booking]);

  const nights = addedNights(booking, newCheckOut);

  /** Price-list cost of the added nights per room; null until the prices are known. */
  const costs = useMemo(() => {
    if (nights < 1) return null;
    const offer = blocked?.offers.find((o) => o.id === transferToRoomId);
    const list = staying.map((room) => {
      const moves = offer && room.bookingRoomId === blocked?.bookingRoomId;
      const prices = moves
        ? offer
        : categories.find((c) => c.code === room.categoryCode);
      return prices
        ? {
            number: moves ? offer.number : room.number,
            guests: room.adults + room.children,
            amount: calcAgeTotal(prices, room, nights),
          }
        : null;
    });
    return list.every((cost) => cost !== null) ? list : null;
  }, [nights, staying, categories, blocked, transferToRoomId]);

  const catalogAdded =
    costs?.reduce((sum, cost) => sum + cost.amount, 0) ?? null;

  // Another term, room or price: start from the price list again, staff can bargain.
  useEffect(() => {
    setAddedAmount(catalogAdded === null ? '' : formatMoneyInput(catalogAdded));
  }, [catalogAdded]);

  if (!open) return null;

  function forgetOffers() {
    setBlocked(null);
    setTransferToRoomId('');
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (nights < 1) {
      setError(t('bookingDetail.extendMustBeLater'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const amount = unformatMoneyInput(addedAmount);
      const { data } = await bookingsApi.extend(booking.id, {
        newCheckOut,
        newCheckOutTime,
        ...(amount !== '' ? { addedAmount: Number(amount) } : {}),
        ...(transferToRoomId ? { transferToRoomId } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone(
        t('bookingDetail.extendSuccess', {
          nights: data.addedNights,
          amount: formatMoney(data.addedAmount),
        }),
      );
      onClose();
    } catch (err) {
      const payload = getErrorPayload<{
        code?: string;
        transferOffers?: TransferOffer[];
        requested?: { bookingRoomId?: string };
        message?: string;
      }>(err);
      if (
        payload?.code === 'EXTEND_BLOCKED' &&
        Array.isArray(payload.transferOffers)
      ) {
        setBlocked({
          message:
            typeof payload.message === 'string'
              ? payload.message
              : t('bookingDetail.extendBlocked'),
          bookingRoomId: payload.requested?.bookingRoomId,
          offers: payload.transferOffers,
        });
        setTransferToRoomId('');
      } else {
        setError(getErrorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 pt-10">
      <div className="w-full max-w-lg rounded-xl border border-[var(--line)] bg-[var(--surface)] shadow-xl">
        <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
          <h2 className="text-base font-semibold">
            {t('bookingDetail.extendTitle')}
          </h2>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('common.close')}
          </Button>
        </div>
        <form className="grid gap-3 p-4" onSubmit={onSubmit}>
          <ErrorBox message={error} />
          <p className="text-sm text-[var(--muted)]">
            {staying.length > 1
              ? t('bookingDetail.extendGroupRooms', {
                  rooms: staying.map((r) => `№${r.number}`).join(', '),
                  checkOut: `${formatDate(booking.checkOut)} ${booking.checkOutTime}`,
                })
              : staying.map((room) =>
                  t('bookingDetail.extendCurrentRoom', {
                    room: room.number,
                    category: room.categoryCode,
                    checkOut: `${formatDate(room.checkOut)} ${room.checkOutTime}`,
                  }),
                )}
          </p>

          <Field label={t('bookingDetail.extendNewCheckOut')}>
            <div className="grid grid-cols-[1fr_auto] gap-2">
              <DateField
                value={newCheckOut}
                min={booking.checkOut}
                onChange={(v) => {
                  setNewCheckOut(v);
                  forgetOffers();
                }}
                required
              />
              <TimeField
                value={newCheckOutTime}
                onChange={(v) => {
                  setNewCheckOutTime(v);
                  forgetOffers();
                }}
                required
              />
            </div>
          </Field>

          {costs ? (
            <div className="rounded-md border border-emerald-100 bg-emerald-50/70 px-3 py-2 text-sm">
              <p>
                {t('bookingDetail.extendCostPreview', {
                  nights,
                  catalog: formatMoney(catalogAdded),
                })}
              </p>
              {costs.length > 1 ? (
                <ul className="mt-1 text-xs text-[var(--muted)]">
                  {costs.map((cost) => (
                    <li key={cost.number}>
                      {t('bookingDetail.extendRoomCost', {
                        room: cost.number,
                        guests: cost.guests,
                        amount: formatMoney(cost.amount),
                      })}
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="mt-2">
                <Field label={t('bookingDetail.extendAmountLabel')}>
                  <MoneyInput
                    value={addedAmount}
                    onValueChange={(val) => setAddedAmount(val)}
                    required
                  />
                </Field>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  {t('bookingDetail.extendAmountHint')}
                </p>
              </div>
            </div>
          ) : null}

          {blocked && blocked.offers.length === 0 ? (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
              <p className="font-medium">{blocked.message}</p>
              <p className="mt-1 text-xs">
                {t('bookingDetail.transferNoRooms')}
              </p>
            </div>
          ) : null}

          {blocked && blocked.offers.length > 0 ? (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
              <p className="font-medium">{blocked.message}</p>
              <p className="mt-1 text-xs">
                {t('bookingDetail.extendOffersHint')}
              </p>
              <div className="mt-2">
                <Field label={t('bookingDetail.extendOfferRoom')}>
                  <Select
                    value={transferToRoomId}
                    onChange={(e) => setTransferToRoomId(e.target.value)}
                    required
                  >
                    <option value="">
                      {t('bookingDetail.extendPickOffer')}
                    </option>
                    {blocked.offers.map((o) => (
                      <option key={o.id} value={o.id}>
                        {t('bookingDetail.extendOfferOption', {
                          number: o.number,
                          cottage: o.cottageName,
                          category: o.categoryCode,
                          capacity: o.capacity,
                          price: formatMoney(o.priceAdult),
                        })}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            </div>
          ) : null}

          <Field label={t('bookingDetail.extendNoteLabel')}>
            <TextArea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              maxLength={500}
            />
          </Field>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={
                busy || nights < 1 || (blocked != null && !transferToRoomId)
              }
            >
              {blocked
                ? t('bookingDetail.extendConfirmWithTransfer')
                : t('bookingDetail.extendConfirm')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
