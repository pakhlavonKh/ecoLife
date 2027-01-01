import { customerSearchWhere } from '../customer-search';

const byName = (text: string) => [
  { firstName: { contains: text, mode: 'insensitive' } },
  { lastName: { contains: text, mode: 'insensitive' } },
];

describe('customerSearchWhere', () => {
  it('looks for every word of a name in both name columns', () => {
    expect(customerSearchWhere('  Каримов   Алишер ')).toEqual({
      AND: [{ OR: byName('Каримов') }, { OR: byName('Алишер') }],
    });
  });

  it.each([
    ['90 123-45-67', '901234567'],
    ['+998 (90) 123 45 67', '998901234567'],
    // Dialled the old way: +998… has an 8 in front of the number as well.
    ['8 90 123 45 67', '8901234567'],
    ['45 67', '4567'],
  ])('compares only the digits of a phone: %s', (typed, digits) => {
    expect('+998901234567').toContain(digits);
    expect(customerSearchWhere(typed)).toEqual({
      OR: [{ phone: { contains: digits } }, ...byName(typed)],
    });
  });

  it('takes a name together with a part of the phone', () => {
    expect(customerSearchWhere('Алишер 4567')).toEqual({
      AND: [
        { OR: byName('Алишер') },
        { OR: [...byName('4567'), { phone: { contains: '4567' } }] },
      ],
    });
  });
});
