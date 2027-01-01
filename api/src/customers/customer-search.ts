import type { Prisma } from '@prisma/client';

/**
 * Search box of the staff pages. Staff type a full name in any order and a phone the
 * way it is written down ("90 123-45-67"), while the database keeps the name in two
 * columns and the phone as +998901234567.
 */
export function customerSearchWhere(query: string): Prisma.CustomerWhereInput {
  const text = query.trim();
  const phone = phoneDigits(text);
  if (phone) {
    return { OR: [{ phone: { contains: phone } }, ...nameContains(text)] };
  }
  return {
    AND: text.split(/\s+/).map((word) => {
      const digits = phoneDigits(word);
      return {
        OR: [
          ...nameContains(word),
          ...(digits ? [{ phone: { contains: digits } }] : []),
        ],
      };
    }),
  };
}

function nameContains(text: string): Prisma.CustomerWhereInput[] {
  return [
    { firstName: { contains: text, mode: 'insensitive' } },
    { lastName: { contains: text, mode: 'insensitive' } },
  ];
}

/** Digits of a phone or of a part of it; null when the text is anything else. */
function phoneDigits(text: string): string | null {
  return /^[\d\s()+.-]+$/.test(text) ? text.replace(/\D/g, '') || null : null;
}
