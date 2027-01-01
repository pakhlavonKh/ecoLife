import { ValidateBy } from 'class-validator';

const PRICE = /^\d{1,12}(\.\d{1,2})?$/;

/**
 * Price in UZS sent as a string, e.g. "800000.00": no minus and no exponent. Zero means
 * "free", so it is allowed only where staff may really give the place for free.
 */
export function IsPrice(label: string, options: { allowZero: boolean }) {
  return ValidateBy({
    name: 'isPrice',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' &&
        PRICE.test(value) &&
        (options.allowZero || Number(value) > 0),
      defaultMessage: () =>
        options.allowZero
          ? `${label}: введите сумму цифрами, без минуса`
          : `${label}: введите сумму цифрами, больше нуля`,
    },
  });
}
