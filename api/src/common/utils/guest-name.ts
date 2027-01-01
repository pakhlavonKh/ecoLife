/** Join first/last without duplicating when surname is empty or identical. */
export function formatGuestName(firstName: string, lastName: string): string {
  const first = (firstName || '').trim();
  const last = (lastName || '').trim();
  if (!last || last === first) {
    return first;
  }
  return `${first} ${last}`;
}

type PersonName = { firstName: string; lastName: string };

/** Same name regardless of letter case, spacing, word order or apostrophe style. */
export function isSameGuestName(a: PersonName, b: PersonName): boolean {
  return guestNameKey(a) === guestNameKey(b);
}

function guestNameKey({ firstName, lastName }: PersonName): string {
  return formatGuestName(firstName, lastName)
    .normalize('NFC')
    .toLowerCase()
    .replace(/[\u02BB\u02BC\u2018\u2019`\u00B4]/g, "'")
    .split(/\s+/)
    .sort()
    .join(' ');
}
