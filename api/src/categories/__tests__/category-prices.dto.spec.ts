import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateCategoryDto } from '../dto/update-category.dto';

const refused = (body: object) =>
  validateSync(plainToInstance(UpdateCategoryDto, body)).map((e) => e.property);

describe('category prices', () => {
  it.each(['800000', '800000.00', '1'])('accepts %s', (price) => {
    expect(refused({ priceAdult: price, priceChild: price })).toEqual([]);
  });

  it.each(['-800000', '1e6', '800 000', '800000.001', ''])(
    'refuses %p',
    (price) => {
      expect(refused({ priceAdult: price, priceInfant: price })).toEqual([
        'priceAdult',
        'priceInfant',
      ]);
    },
  );

  it('lets children stay for free, adults never', () => {
    expect(
      refused({ priceAdult: '0.00', priceChild: '0', priceInfant: '0' }),
    ).toEqual(['priceAdult']);
  });
});
