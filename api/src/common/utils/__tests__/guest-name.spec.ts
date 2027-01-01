import { formatGuestName, isSameGuestName } from '../guest-name';

const person = (firstName: string, lastName = '') => ({ firstName, lastName });

describe('guest name', () => {
  it('does not repeat an empty or identical surname', () => {
    expect(formatGuestName(' Алишер ', '')).toBe('Алишер');
    expect(formatGuestName('Алишер', 'Алишер')).toBe('Алишер');
    expect(formatGuestName('Алишер', 'Каримов')).toBe('Алишер Каримов');
  });

  it('ignores case, spaces, word order and the kind of apostrophe', () => {
    const saved = person('O‘tkir', 'Karimov');
    expect(isSameGuestName(saved, person("o'tkir", ' KARIMOV '))).toBe(true);
    expect(isSameGuestName(saved, person('Karimov', 'Oʻtkir'))).toBe(true);
    expect(isSameGuestName(saved, person('O’tkir  Karimov'))).toBe(true);
  });

  it('tells different people with one phone apart', () => {
    const saved = person('Алишер', 'Каримов');
    expect(isSameGuestName(saved, person('Малика', 'Каримова'))).toBe(false);
    expect(isSameGuestName(saved, person('Алишер'))).toBe(false);
  });
});
