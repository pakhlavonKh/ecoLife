import type {
  BookingFieldChange,
  BookingSnapshot,
  BookingTransferredPayload,
} from '../bookings/events/booking.events';
import { formatGuestName } from '../common/utils/guest-name';
import type {
  PaymentFailedPayload,
  PaymentLateManualReviewPayload,
  PaymentReceivedPayload,
} from '../payments/events/payment.events';
import type { RoomLockCreatedPayload } from '../room-locks/events/room-lock.events';
import {
  DEFAULT_TELEGRAM_LANG,
  dict,
  tt,
  type TelegramLang,
  type TelegramMessageKey,
} from './i18n';
import type { MessageScope } from './telegram.routing';

export type { TelegramLang };

/** Escape user-controlled text for Telegram HTML parse mode. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** YYYY-MM-DD → DD/MM/YYYY */
export function formatDateRu(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return escapeHtml(iso);
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/** YYYY-MM-DD + HH:mm → DD/MM/YYYY HH:mm */
export function formatDateTimeRu(isoDate: string, time?: string): string {
  const date = formatDateRu(isoDate);
  const t = String(time || '').trim();
  if (!t) return date;
  return `${date} ${escapeHtml(t)}`;
}

/** YYYY-MM-DD → DD.MM (short range for room-lock alerts) */
export function formatDateShort(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return escapeHtml(iso);
  return `${m[3]}.${m[2]}`;
}

/** YYYY-MM-DD + HH:mm → DD.MM HH:mm */
export function formatDateTimeShort(isoDate: string, time?: string): string {
  const date = formatDateShort(isoDate);
  const t = String(time || '').trim();
  if (!t) return date;
  return `${date} ${escapeHtml(t)}`;
}

function cottageLabel(name: string, lang: TelegramLang): string {
  const mapped = (dict(lang).cottages as Record<string, string>)[name];
  return escapeHtml(mapped ?? name);
}

function fmtMoney(amount: string, lang: TelegramLang): string {
  return `${fmtMoneyAmount(amount, lang)} UZS`;
}

function fmtMoneyAmount(amount: string, lang: TelegramLang): string {
  const n = Number(amount);
  const locale = lang === 'uz' ? 'uz-UZ' : 'ru-RU';
  if (!Number.isFinite(n)) {
    return escapeHtml(amount);
  }
  return n.toLocaleString(locale);
}

function roomsLine(booking: BookingSnapshot, lang: TelegramLang): string {
  if (booking.rooms.length === 0) {
    return tt(lang, 'common.emDash');
  }
  return booking.rooms
    .map(
      (r) =>
        `${cottageLabel(r.cottageName, lang)} / ${escapeHtml(r.number)}`,
    )
    .join(', ');
}

/** Per-room occupancy lines: «мест в номере: X/Y занято». */
function bedsOccupancyLines(
  booking: BookingSnapshot,
  lang: TelegramLang,
): string[] {
  if (booking.rooms.length === 0) {
    return [];
  }
  return booking.rooms.map((r) =>
    tt(lang, 'common.bedsInRoom', {
      booked: String(r.bedsBooked),
      capacity: String(r.capacity),
    }),
  );
}

function guestLine(booking: BookingSnapshot): string {
  return escapeHtml(formatGuestName(booking.firstName, booking.lastName));
}

/** Compact core for admin/manager/owner alerts — bed-mode guests + occupancy. */
function compactBookingLines(
  booking: BookingSnapshot,
  lang: TelegramLang,
  opts?: { includePhone?: boolean; includeTotal?: boolean },
): string[] {
  const lines = [
    `${tt(lang, 'common.code')}: <code>${escapeHtml(booking.publicCode)}</code>`,
    `${tt(lang, 'common.guest')}: ${guestLine(booking)}`,
  ];
  if (opts?.includePhone !== false) {
    lines.push(
      `${tt(lang, 'common.phone')}: ${escapeHtml(booking.phone)}`,
    );
  }
  lines.push(
    `${tt(lang, 'common.guests')}: ${booking.adults} ${tt(lang, 'common.adults')} / ${booking.children} ${tt(lang, 'common.children')} / ${booking.infants} ${tt(lang, 'common.infants')} (${booking.bedsTotal} ${tt(lang, 'common.beds')})`,
    `${tt(lang, 'common.room')}: ${roomsLine(booking, lang)}`,
    ...bedsOccupancyLines(booking, lang),
    `${tt(lang, 'common.dates')}: ${formatDateTimeRu(booking.checkIn, booking.checkInTime)} → ${formatDateTimeRu(booking.checkOut, booking.checkOutTime)}`,
  );
  if (opts?.includeTotal) {
    lines.push(
      `${tt(lang, 'fields.totalAmount')}: ${fmtMoney(booking.totalAmount, lang)}`,
    );
  }
  return lines;
}

/** Cleaner checkout — room + checkout datetime only (no names/money/codes). */
export function formatCleanerCheckout(
  booking: BookingSnapshot,
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string {
  const when = formatDateTimeRu(booking.checkOut, booking.checkOutTime);
  if (booking.rooms.length === 0) {
    return [
      tt(lang, 'cleaner.freedGeneric'),
      tt(lang, 'cleaner.checkoutDate', { date: when }),
      tt(lang, 'cleaner.canClean'),
    ].join('\n');
  }
  return booking.rooms
    .map((r) =>
      tt(lang, 'cleaner.freedRoom', {
        number: escapeHtml(r.number),
        cottage: escapeHtml(r.cottageName),
        datetime: when,
      }),
    )
    .join('\n');
}

/**
 * Cleaner transfer-out — old room + freed beds only (TRANSFER.md §5).
 * No names / money / codes; cleaning buffer is NOT applied on transfer-out.
 */
export function formatCleanerTransferOut(
  payload: BookingTransferredPayload,
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string {
  return tt(lang, 'cleaner.transferOut', {
    number: escapeHtml(payload.from.roomNumber),
    cottage: escapeHtml(payload.from.cottageName),
    beds: String(payload.releasedBeds),
  });
}

function transferTitleKey(
  operation: BookingTransferredPayload['operation'],
): TelegramMessageKey {
  if (operation === 'upgrade') return 'events.upgrade';
  if (operation === 'downgrade') return 'events.downgrade';
  if (operation === 'extend') return 'events.extend';
  return 'events.transfer';
}

/** Parse `YYYY-MM-DD HH:mm` from formatTransferAt for display. */
function formatTransferAtDisplay(transferAt: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}:\d{2})/.exec(
    String(transferAt || '').trim(),
  );
  if (!m) return escapeHtml(transferAt);
  return `${m[3]}/${m[2]}/${m[1]} ${escapeHtml(m[4])}`;
}

/**
 * Upgrade / transfer / extend — staff see before→after (room, dates, surcharge);
 * cleaner gets transfer-out notice only when beds were vacated (releasedBeds > 0).
 */
export function formatTransferred(
  payload: BookingTransferredPayload,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    if (payload.releasedBeds <= 0) {
      return null;
    }
    return formatCleanerTransferOut(payload, lang);
  }

  const b = payload.booking;
  const others = payload.alsoExtended ?? [];
  const roomLines = (end: BookingTransferredPayload['from']): string[] => [
    `${tt(lang, 'common.room')}: ${[end, ...others]
      .map(
        (r) =>
          `${cottageLabel(r.cottageName, lang)} / ${escapeHtml(r.roomNumber)}`,
      )
      .join(', ')}`,
    // Rooms of a group may be of different classes.
    ...(others.length === 0
      ? [`${tt(lang, 'events.category')}: ${escapeHtml(end.categoryCode)}`]
      : []),
  ];
  const lines = [
    `<b>${tt(lang, transferTitleKey(payload.operation))}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(b.publicCode)}</code>`,
    `${tt(lang, 'common.guest')}: ${guestLine(b)}`,
    `${tt(lang, 'common.phone')}: ${escapeHtml(b.phone)}`,
    '',
    `<b>${tt(lang, 'events.was')}</b>`,
    ...roomLines(payload.from),
  ];

  if (payload.operation === 'extend' && payload.previousCheckOut) {
    lines.push(
      `${tt(lang, 'common.dates')}: ${formatDateTimeRu(b.checkIn, b.checkInTime)} → ${formatDateTimeRu(payload.previousCheckOut, payload.previousCheckOutTime)}`,
    );
  } else {
    lines.push(
      `${tt(lang, 'common.dates')}: ${formatDateTimeRu(b.checkIn, b.checkInTime)} → ${formatTransferAtDisplay(payload.transferAt)}`,
    );
  }

  lines.push(
    '',
    `<b>${tt(lang, 'events.now')}</b>`,
    ...roomLines(payload.to),
    `${tt(lang, 'common.dates')}: ${
      payload.operation === 'extend'
        ? `${formatDateTimeRu(b.checkIn, b.checkInTime)} → ${formatDateTimeRu(b.checkOut, b.checkOutTime)}`
        : `${formatTransferAtDisplay(payload.transferAt)} → ${formatDateTimeRu(b.checkOut, b.checkOutTime)}`
    }`,
  );

  if (payload.operation !== 'extend') {
    lines.push(
      `${tt(lang, 'events.transferAt')}: ${formatTransferAtDisplay(payload.transferAt)}`,
    );
  }

  const surcharge = Number(payload.surchargeAmount);
  if (Number.isFinite(surcharge) && surcharge > 0) {
    lines.push(
      `${tt(lang, 'events.surcharge')}: ${fmtMoney(payload.surchargeAmount, lang)}`,
    );
  } else if (Number.isFinite(surcharge) && surcharge < 0) {
    lines.push(
      `${tt(lang, 'events.discount')}: ${fmtMoney(payload.surchargeAmount, lang)}`,
    );
  } else {
    lines.push(tt(lang, 'events.noSurcharge'));
  }
  lines.push(
    `${tt(lang, 'fields.totalAmount')}: ${fmtMoney(b.totalAmount, lang)}`,
  );

  return lines.join('\n');
}

/** New booking — guests, room, beds taken / capacity. */
export function formatNewBooking(
  booking: BookingSnapshot,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  const isRequest = booking.source === 'online_request';
  const lines = [
    `<b>${tt(lang, isRequest ? 'events.newRequest' : 'events.newBooking')}</b>`,
    ...compactBookingLines(booking, lang, { includeTotal: true }),
  ];
  if (isRequest) {
    lines.push(tt(lang, 'events.requestNeedsConfirm'));
  }
  return lines.join('\n');
}

export function formatPaymentReceived(
  payment: PaymentReceivedPayload,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  const lines = [
    `<b>${tt(lang, 'events.paymentReceived')}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(payment.publicCode)}</code>`,
    `${tt(lang, 'common.amount')}: ${fmtMoney(payment.amount, lang)}`,
  ];
  if (payment.priceAdjustment) {
    const a = payment.priceAdjustment;
    lines.push(
      tt(lang, 'events.paymentAmountAdjusted', {
        from: fmtMoneyAmount(a.priceOriginal, lang),
        to: fmtMoneyAmount(a.totalAmount, lang),
        deposit: fmtMoneyAmount(a.depositAmount, lang),
        remaining: fmtMoneyAmount(a.remainingAmount, lang),
      }),
    );
  }
  return lines.join('\n');
}

export function formatCheckIn(
  booking: BookingSnapshot,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  return [
    `<b>${tt(lang, 'events.checkIn')}</b>`,
    ...compactBookingLines(booking, lang),
  ].join('\n');
}

export function formatCheckOut(
  booking: BookingSnapshot,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return formatCleanerCheckout(booking, lang);
  }
  return [
    `<b>${tt(lang, 'events.checkOut')}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(booking.publicCode)}</code>`,
    `${tt(lang, 'common.guest')}: ${guestLine(booking)}`,
    `${tt(lang, 'common.guests')}: ${booking.adults} ${tt(lang, 'common.adults')} / ${booking.children} ${tt(lang, 'common.children')} / ${booking.infants} ${tt(lang, 'common.infants')} (${booking.bedsTotal} ${tt(lang, 'common.beds')})`,
    `${tt(lang, 'common.room')}: ${roomsLine(booking, lang)}`,
    ...bedsOccupancyLines(booking, lang),
    `${tt(lang, 'common.checkOut')}: ${formatDateTimeRu(booking.checkOut, booking.checkOutTime)}`,
  ].join('\n');
}

export function formatBookingCancelled(
  booking: BookingSnapshot,
  opts?: {
    holdExpired?: boolean;
    scope?: MessageScope;
    lang?: TelegramLang;
  },
): string | null {
  const scope = opts?.scope ?? 'full';
  const lang = opts?.lang ?? DEFAULT_TELEGRAM_LANG;
  if (scope === 'cleaner') {
    return null;
  }
  const title = opts?.holdExpired
    ? `<b>${tt(lang, 'events.cancelled')}</b> ${tt(lang, 'events.cancelledHoldSuffix')}`
    : `<b>${tt(lang, 'events.cancelled')}</b>`;
  return [title, ...compactBookingLines(booking, lang)].join('\n');
}

export function formatHoldExpired(
  booking: BookingSnapshot,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  return [
    `<b>${tt(lang, 'events.holdExpired')}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(booking.publicCode)}</code>`,
    `${tt(lang, 'common.guest')}: ${guestLine(booking)}`,
    `${tt(lang, 'common.guests')}: ${booking.adults} ${tt(lang, 'common.adults')} / ${booking.children} ${tt(lang, 'common.children')} / ${booking.infants} ${tt(lang, 'common.infants')} (${booking.bedsTotal} ${tt(lang, 'common.beds')})`,
    `${tt(lang, 'common.room')}: ${roomsLine(booking, lang)}`,
    ...bedsOccupancyLines(booking, lang),
    `${tt(lang, 'common.dates')}: ${formatDateTimeRu(booking.checkIn, booking.checkInTime)} → ${formatDateTimeRu(booking.checkOut, booking.checkOutTime)}`,
  ].join('\n');
}

export function formatStatusChanged(
  booking: BookingSnapshot,
  previousStatus: string,
  nextStatus: string,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  return [
    `<b>${tt(lang, 'events.statusChanged')}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(booking.publicCode)}</code>`,
    `${tt(lang, 'common.guest')}: ${guestLine(booking)}`,
    `${escapeHtml(previousStatus)} → ${escapeHtml(nextStatus)}`,
  ].join('\n');
}

const DATE_FIELDS = new Set(['checkIn', 'checkOut']);
const TIME_FIELDS = new Set(['checkInTime', 'checkOutTime']);

export function formatBookingEdited(
  publicCode: string,
  changes: BookingFieldChange[],
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  const fieldLabels = dict(lang).fields as Record<string, string>;
  const lines = changes.map((c) => {
    const label = fieldLabels[c.field] ?? c.field;
    const fmt = (v: string | null | undefined) => {
      if (v === '' || v == null) return tt(lang, 'common.emDash');
      if (DATE_FIELDS.has(c.field)) return formatDateRu(v);
      if (TIME_FIELDS.has(c.field)) return escapeHtml(v);
      return escapeHtml(v);
    };
    return `• ${escapeHtml(label)}: ${fmt(c.from)} → ${fmt(c.to)}`;
  });
  return [
    `<b>${tt(lang, 'events.bookingEdited')}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(publicCode)}</code>`,
    ...lines,
  ].join('\n');
}

export function formatPaymentFailed(
  payment: PaymentFailedPayload,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  return [
    `<b>${tt(lang, 'events.paymentFailed')}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(payment.publicCode)}</code>`,
    payment.reason
      ? `${tt(lang, 'common.reason')}: ${escapeHtml(payment.reason)}`
      : tt(lang, 'events.paymentFailedHint'),
  ].join('\n');
}

export function formatLatePaymentReview(
  payment: PaymentLateManualReviewPayload,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  return [
    `<b>${tt(lang, 'events.latePaymentReview')}</b>`,
    `${tt(lang, 'common.code')}: <code>${escapeHtml(payment.publicCode)}</code>`,
    `${tt(lang, 'common.amount')}: ${fmtMoney(payment.amount, lang)}`,
    `${tt(lang, 'common.bookingStatus')}: ${escapeHtml(payment.bookingStatus)}`,
  ].join('\n');
}

/** Whole-room lock — optional admin alert (no cleaner). */
export function formatRoomLocked(
  lock: RoomLockCreatedPayload,
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    return null;
  }
  const line = tt(lang, 'events.roomLocked', {
    number: escapeHtml(lock.roomNumber),
    from: formatDateTimeShort(lock.checkIn, lock.checkInTime),
    to: formatDateTimeShort(lock.checkOut, lock.checkOutTime),
  });
  const lines = [`<b>${line}</b>`];
  if (lock.cottageName) {
    lines.push(
      `${tt(lang, 'common.room')}: ${cottageLabel(lock.cottageName, lang)} / ${escapeHtml(lock.roomNumber)}`,
    );
  }
  if (lock.reason) {
    lines.push(
      `${tt(lang, 'common.reason')}: ${escapeHtml(lock.reason)}`,
    );
  }
  return lines.join('\n');
}

export type TodayBrief = {
  publicCode: string;
  customerName: string;
  phone: string;
  rooms: string[];
  checkIn: string;
  checkOut: string;
  checkInTime?: string;
  checkOutTime?: string;
  status: string;
};

/** Admin /today — arrivals + departures with guest PII + times. */
export function formatToday(
  date: string,
  arrivals: TodayBrief[],
  departures: TodayBrief[],
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
  scope: MessageScope = 'full',
): string {
  if (scope === 'cleaner') {
    return formatCleanerToday(date, departures, lang);
  }

  const fmtList = (
    items: TodayBrief[],
    empty: string,
    timeOf: (b: TodayBrief) => string | undefined,
  ): string => {
    if (items.length === 0) return empty;
    return items
      .map((b, i) => {
        const rooms = b.rooms.length
          ? b.rooms.map(escapeHtml).join(', ')
          : tt(lang, 'common.emDash');
        const time = String(timeOf(b) || '').trim();
        const timeSuffix = time ? ` · ${escapeHtml(time)}` : '';
        return (
          `${i + 1}. <code>${escapeHtml(b.publicCode)}</code> — ` +
          `${escapeHtml(b.customerName)}, ${escapeHtml(b.phone)}\n` +
          `   ${rooms}${timeSuffix}`
        );
      })
      .join('\n');
  };

  return [
    `<b>${tt(lang, 'today.title', { date: formatDateRu(date) })}</b>`,
    '',
    `<b>${tt(lang, 'today.arrivals', { count: arrivals.length })}</b>`,
    fmtList(arrivals, tt(lang, 'today.noArrivals'), (b) => b.checkInTime),
    '',
    `<b>${tt(lang, 'today.departures', { count: departures.length })}</b>`,
    fmtList(departures, tt(lang, 'today.noDepartures'), (b) => b.checkOutTime),
  ].join('\n');
}

/** Cleaner /today — checkout room + time only, no names/phones/codes/money. */
export function formatCleanerToday(
  date: string,
  departures: TodayBrief[],
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string {
  const rooms = uniqueCheckoutRooms(departures);
  const lines = [
    `<b>${tt(lang, 'today.cleanerTitle', { date: formatDateRu(date) })}</b>`,
    tt(lang, 'today.cleanerDepartures', { count: rooms.length }),
  ];
  if (rooms.length === 0) {
    lines.push(tt(lang, 'today.noDepartures'));
  } else {
    rooms.forEach((row, i) => {
      lines.push(`${i + 1}. ${escapeHtml(row.label)}`);
    });
  }
  return lines.join('\n');
}

/** Morning digest — full staff vs cleaner (checkout room + time only). */
export function formatMorningDigest(
  date: string,
  arrivals: TodayBrief[],
  departures: TodayBrief[],
  scope: MessageScope = 'full',
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string | null {
  if (scope === 'cleaner') {
    const rooms = uniqueCheckoutRooms(departures);
    const lines = [
      `<b>${tt(lang, 'cleaner.digestTitle', { date: formatDateRu(date) })}</b>`,
    ];
    if (rooms.length === 0) {
      lines.push(tt(lang, 'cleaner.digestNoDepartures'));
    } else {
      lines.push(
        tt(lang, 'cleaner.digestDepartures', { count: rooms.length }),
      );
      rooms.forEach((row, i) => {
        lines.push(`${i + 1}. ${escapeHtml(row.label)}`);
      });
    }
    return lines.join('\n');
  }

  return formatToday(date, arrivals, departures, lang, 'full');
}

/** Room + checkout time for cleaners (dedupe room@time). */
function uniqueCheckoutRooms(
  briefs: TodayBrief[],
): Array<{ label: string }> {
  const seen = new Set<string>();
  const out: Array<{ label: string }> = [];
  for (const b of briefs) {
    const time = String(b.checkOutTime || '').trim();
    for (const room of b.rooms) {
      const key = room.trim();
      if (!key) continue;
      const dedupe = `${key}|${time}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({ label: time ? `${key} · ${time}` : key });
    }
  }
  return out;
}

/** Payment methods shown in owner /stats (zero amounts are hidden). */
const STATS_PAYMENT_ORDER = [
  'click',
  'payme',
  'cash',
  'card',
  'transfer',
  'terminal',
  'mock',
] as const;

const STATS_METHOD_KEYS: Record<(typeof STATS_PAYMENT_ORDER)[number], TelegramMessageKey> = {
  click: 'stats.methodClick',
  payme: 'stats.methodPayme',
  cash: 'stats.methodCash',
  card: 'stats.methodCard',
  transfer: 'stats.methodTransfer',
  terminal: 'stats.methodTerminal',
  mock: 'stats.methodMock',
};

export type OwnerPeriodStatsInput = {
  period: { from: string; to: string };
  arrivalsBookings: number;
  arrivalsGuests: number;
  departures: number;
  stayingGuests: number;
  paymentsByProvider: Record<string, string>;
  revenue: string;
};

function monthGenitive(month: number, lang: TelegramLang): string {
  const key = `stats.months.m${month}` as TelegramMessageKey;
  return tt(lang, key);
}

function parseYmd(iso: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
  };
}

/** Human-readable period label without leading «за» (e.g. «1–7 августа 2026»). */
export function formatStatsPeriodLabel(
  fromIso: string,
  toIso: string,
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string {
  const from = parseYmd(fromIso);
  const to = parseYmd(toIso);
  if (!from || !to) {
    return `${escapeHtml(fromIso)} – ${escapeHtml(toIso)}`;
  }

  if (from.year === to.year && from.month === to.month && from.day === to.day) {
    return tt(lang, 'stats.periodDay', {
      day: from.day,
      month: monthGenitive(from.month, lang),
      year: from.year,
    });
  }

  if (from.year === to.year && from.month === to.month) {
    return tt(lang, 'stats.periodRangeSameMonth', {
      fromDay: from.day,
      toDay: to.day,
      month: monthGenitive(from.month, lang),
      year: from.year,
    });
  }

  if (from.year === to.year) {
    return tt(lang, 'stats.periodRange', {
      fromDay: from.day,
      fromMonth: monthGenitive(from.month, lang),
      toDay: to.day,
      toMonth: monthGenitive(to.month, lang),
      year: from.year,
    });
  }

  return tt(lang, 'stats.periodRangeYears', {
    fromDay: from.day,
    fromMonth: monthGenitive(from.month, lang),
    fromYear: from.year,
    toDay: to.day,
    toMonth: monthGenitive(to.month, lang),
    toYear: to.year,
  });
}

/** Owner /stats cash-in report (HTML). */
export function formatOwnerStats(
  stats: OwnerPeriodStatsInput,
  lang: TelegramLang = DEFAULT_TELEGRAM_LANG,
): string {
  const periodLabel = formatStatsPeriodLabel(
    stats.period.from,
    stats.period.to,
    lang,
  );

  const lines: string[] = [
    `<b>${tt(lang, 'stats.title', { period: periodLabel })}</b>`,
    tt(lang, 'stats.arrivals', {
      guests: stats.arrivalsGuests,
    }),
    tt(lang, 'stats.departures', { count: stats.departures }),
    tt(lang, 'stats.staying', { guests: stats.stayingGuests }),
    '',
    `<b>${tt(lang, 'stats.paymentsTitle')}</b>`,
  ];

  const paymentLines: string[] = [];
  for (const provider of STATS_PAYMENT_ORDER) {
    const amount = stats.paymentsByProvider[provider];
    if (!amount || Number(amount) <= 0) continue;
    paymentLines.push(
      `${tt(lang, STATS_METHOD_KEYS[provider])}: ${fmtMoneyAmount(amount, lang)}`,
    );
  }
  for (const [provider, amount] of Object.entries(stats.paymentsByProvider)) {
    if ((STATS_PAYMENT_ORDER as readonly string[]).includes(provider)) continue;
    if (!amount || Number(amount) <= 0) continue;
    paymentLines.push(
      `${escapeHtml(provider)}: ${fmtMoneyAmount(amount, lang)}`,
    );
  }

  if (paymentLines.length === 0) {
    lines.push(tt(lang, 'stats.noPayments'));
  } else {
    lines.push(...paymentLines);
  }

  lines.push('');
  lines.push(
    `<b>${tt(lang, 'stats.total', {
      amount: fmtMoneyAmount(stats.revenue, lang),
    })}</b>`,
  );

  return lines.join('\n');
}
