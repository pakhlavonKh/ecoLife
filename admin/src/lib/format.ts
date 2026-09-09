import dayjs from 'dayjs';
import i18n from '../i18n';

/** Resort defaults — match API CHECK_IN_TIME / CHECK_OUT_TIME. */
export const DEFAULT_CHECK_IN_TIME = '14:00';
export const DEFAULT_CHECK_OUT_TIME = '12:00';

export function formatMoney(value: string | number | null | undefined): string {
  if (value == null || value === '') return i18n.t('common.emDash');
  const n = typeof value === 'number' ? value : Number(value);
  if (Number.isNaN(n)) return String(value);
  const amount = Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return i18n.t('common.money', { amount });
}

/** Format input fields with space grouping without currency suffix (e.g. "1200000.00" -> "1 200 000"). */
export function formatMoneyInput(value: string | number | null | undefined): string {
  if (value == null || value === '') return '';
  const raw = String(value).replace(/\s+/g, '');
  const negative = raw.startsWith('-');
  const digits = (raw.split('.')[0] ?? '').replace(/\D/g, '');
  if (!digits) return negative ? '-' : '';
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return negative ? `-${grouped}` : grouped;
}

/** Convert formatted money input back to plain digits for API payload (e.g. "1 200 000" -> "1200000"). */
export function unformatMoneyInput(value: string | number | null | undefined): string {
  if (value == null) return '';
  const str = String(value).replace(/\s+/g, '');
  const negative = str.startsWith('-');
  const digits = str.split('.')[0].replace(/\D/g, '');
  if (!digits) return '';
  return negative ? `-${digits}` : digits;
}

/** Display dates as DD/MM/YYYY everywhere in the admin UI. */
export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return i18n.t('common.emDash');
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    const iso = value.slice(0, 10);
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }
  return dayjs(value).format('DD/MM/YYYY');
}

export function formatDateTime(value: string | Date | null | undefined): string {
  if (!value) return i18n.t('common.emDash');
  return dayjs(value).format('DD/MM/YYYY HH:mm');
}

export function todayIso(): string {
  return dayjs().format('YYYY-MM-DD');
}

export function addDaysIso(days: number, from = todayIso()): string {
  return dayjs(from).add(days, 'day').format('YYYY-MM-DD');
}

/**
 * Calendar nights between local dates. Times do not change the count.
 * Same calendar day → 0 (unlike `nightsBetween`, which bills day-use as 1).
 */
export function calendarNights(checkIn: string, checkOut: string): number {
  if (!checkIn || !checkOut) return 0;
  const n = dayjs(checkOut.slice(0, 10)).diff(dayjs(checkIn.slice(0, 10)), 'day');
  return n > 0 ? n : 0;
}

/**
 * Calendar nights between local dates (HOURLY.md §5).
 * Same-day day-use (dates equal, stay still valid) = 1 night.
 */
export function nightsBetween(checkIn: string, checkOut: string): number {
  if (!checkIn || !checkOut) return 0;
  const n = calendarNights(checkIn, checkOut);
  if (n > 0) return n;
  const inDate = checkIn.slice(0, 10);
  const outDate = checkOut.slice(0, 10);
  if (inDate === outDate) return 1;
  return 0;
}

/** Add minutes to HH:mm; returns { dateOffset, time } where dateOffset is days spilled. */
export function addMinutesToTime(
  hhmm: string,
  minutes: number,
): { dateOffset: number; time: string } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) return { dateOffset: 0, time: hhmm };
  const total = Number(match[1]) * 60 + Number(match[2]) + minutes;
  const dateOffset = Math.floor(total / (24 * 60));
  const rem = ((total % (24 * 60)) + 24 * 60) % (24 * 60);
  const h = Math.floor(rem / 60);
  const m = rem % 60;
  return {
    dateOffset,
    time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
  };
}

/** Beds blocked until this local time after check-out (+ cleaning buffer). */
export function cleaningBlockedUntil(
  checkOutDate: string,
  checkOutTime: string,
  bufferMinutes: number,
): { date: string; time: string; label: string } {
  const { dateOffset, time } = addMinutesToTime(checkOutTime, bufferMinutes);
  const date = dayjs(checkOutDate.slice(0, 10))
    .add(dateOffset, 'day')
    .format('YYYY-MM-DD');
  const label =
    dateOffset === 0
      ? time
      : `${dayjs(date).format('DD/MM')} ${time}`;
  return { date, time, label };
}

/**
 * Local day D overlaps stay [checkInDate checkInTime, checkOutDate checkOutTime).
 */
export function dayOverlapsInterval(
  day: string,
  startDate: string,
  startTime: string,
  endDate: string,
  endTime: string,
): boolean {
  const dayStart = `${day}T00:00`;
  const dayEnd = `${dayjs(day).add(1, 'day').format('YYYY-MM-DD')}T00:00`;
  const start = `${startDate.slice(0, 10)}T${startTime || '00:00'}`;
  const end = `${endDate.slice(0, 10)}T${endTime || '00:00'}`;
  return start < dayEnd && end > dayStart;
}

/** Occupying beds = adults + children (infants excluded). */
export function occupyingBeds(adults: number, children: number): number {
  return Math.max(0, adults) + Math.max(0, children);
}

export type AgePrices = {
  priceAdult: string | number;
  priceChild: string | number;
  priceInfant: string | number;
};

export type GuestCounts = {
  adults: number;
  children: number;
  infants: number;
};

/**
 * total = (adults×priceAdult + children×priceChild + infants×priceInfant) × nights
 */
export function calcAgeTotal(
  prices: AgePrices,
  counts: GuestCounts,
  nights: number,
): number {
  const adult = Number(prices.priceAdult) || 0;
  const child = Number(prices.priceChild) || 0;
  const infant = Number(prices.priceInfant) || 0;
  if (nights < 1) return 0;
  const nightly =
    adult * Math.max(0, counts.adults) +
    child * Math.max(0, counts.children) +
    infant * Math.max(0, counts.infants);
  return Math.round(nightly * nights * 100) / 100;
}

/** @deprecated use calcAgeTotal — kept for any leftover callers */
export function calcBedTotal(
  pricePerBed: string | number,
  guests: number,
  nights: number,
): number {
  return calcAgeTotal(
    { priceAdult: pricePerBed, priceChild: 0, priceInfant: 0 },
    { adults: guests, children: 0, infants: 0 },
    nights,
  );
}

export function calcDeposit(total: number, depositPercent: number): number {
  if (!Number.isFinite(total) || !Number.isFinite(depositPercent)) return 0;
  return Math.round(((total * depositPercent) / 100) * 100) / 100;
}

/** YYYY-MM-DD (or ISO datetime prefix) → DD/MM/YYYY */
export function isoToDisplayDate(iso: string | undefined | null): string {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return '';
  const dateOnly = `${m[1]}-${m[2]}-${m[3]}`;
  const parsed = dayjs(dateOnly);
  if (!parsed.isValid() || parsed.format('YYYY-MM-DD') !== dateOnly) return '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/** Native <input type="date"> only accepts YYYY-MM-DD. */
export function isoDateOnly(value: string | undefined | null): string {
  if (!value) return '';
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return m ? m[1] : '';
}

/** DD/MM/YYYY (or digits) → YYYY-MM-DD */
export function displayToIsoDate(display: string): string {
  const digits = String(display || '')
    .replace(/\D/g, '')
    .slice(0, 8);
  if (digits.length !== 8) return '';
  const day = digits.slice(0, 2);
  const month = digits.slice(2, 4);
  const year = digits.slice(4, 8);
  const iso = `${year}-${month}-${day}`;
  const parsed = dayjs(iso);
  if (!parsed.isValid() || parsed.format('YYYY-MM-DD') !== iso) return '';
  return iso;
}

export function maskDateInput(raw: string): string {
  const digits = String(raw || '')
    .replace(/\D/g, '')
    .slice(0, 8);
  const parts = [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4, 8)].filter(
    Boolean,
  );
  return parts.join('/');
}

/**
 * Auto-format Uzbek phone numbers while typing or pasting.
 * Formats 9 national digits into "+998 XX XXX XX XX".
 * Truncates extra digits to prevent invalid overflow.
 */
export function formatUzPhone(raw: string, prev = ''): string {
  let val = raw;
  if (prev && val.length === prev.length - 1 && prev.endsWith(' ')) {
    val = val.slice(0, -1);
  }

  let digits = val.replace(/\D/g, '');
  if (digits.startsWith('998')) {
    digits = digits.slice(3);
  }
  digits = digits.slice(0, 9);

  if (!digits) {
    return val.startsWith('+') ? '+998 ' : '';
  }

  const parts = [
    digits.slice(0, 2),
    digits.slice(2, 5),
    digits.slice(5, 7),
    digits.slice(7, 9),
  ].filter(Boolean);

  return `+998 ${parts.join(' ')}`;
}

