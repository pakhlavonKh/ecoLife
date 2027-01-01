import { BadRequestException } from '@nestjs/common';
import { parseLocalDateTime } from '../../common/utils/datetime';
import { toDecimal } from '../../common/utils/money';
import {
  calcExtendMoney,
  calcRoomsExtendMoney,
  calcTransferMoney,
  divideAmount,
  splitStayAtTransfer,
} from '../transfer-math';

const t = (date: string, time: string) => parseLocalDateTime(date, time);

const standart = {
  priceAdult: '600000',
  priceChild: '300000',
  priceInfant: '0',
};
const lux = {
  priceAdult: '800000',
  priceChild: '400000',
  priceInfant: '0',
};

describe('transfer-math — split dates (TRANSFER Phase 2)', () => {
  it('splits [checkIn, checkOut) at transfer_ts into A and B', () => {
    const checkIn = t('2026-08-01', '14:00');
    const checkOut = t('2026-08-05', '12:00');
    const transferAt = t('2026-08-03', '14:00');

    const split = splitStayAtTransfer(checkIn, checkOut, transferAt);

    expect(split.segmentA.checkIn).toEqual(checkIn);
    expect(split.segmentA.checkOut).toEqual(transferAt);
    expect(split.segmentB.checkIn).toEqual(transferAt);
    expect(split.segmentB.checkOut).toEqual(checkOut);
    // Aug1→Aug3 = 2 nights; Aug3→Aug5 = 2 nights
    expect(split.segmentA.nights).toBe(2);
    expect(split.segmentB.nights).toBe(2);
  });

  it('counts calendar days only — transfer hour does not add a night', () => {
    const checkIn = t('2026-08-01', '14:00');
    const checkOut = t('2026-08-05', '12:00');
    const morning = splitStayAtTransfer(checkIn, checkOut, t('2026-08-02', '10:00'));
    const evening = splitStayAtTransfer(checkIn, checkOut, t('2026-08-02', '18:00'));
    // Lived 1 calendar day, 3 remaining — same at 10:00 and 18:00.
    expect(morning.segmentA.nights).toBe(1);
    expect(morning.segmentB.nights).toBe(3);
    expect(evening.segmentA.nights).toBe(1);
    expect(evening.segmentB.nights).toBe(3);
  });

  it('same calendar day as check-in is 0 lived nights (not a phantom day-use night)', () => {
    const split = splitStayAtTransfer(
      t('2026-08-01', '14:00'),
      t('2026-08-05', '12:00'),
      t('2026-08-01', '18:00'),
    );
    expect(split.segmentA.nights).toBe(0);
    expect(split.segmentB.nights).toBe(4);
  });

  it('rejects transfer_ts at/before check-in or at/after check-out', () => {
    const checkIn = t('2026-08-01', '14:00');
    const checkOut = t('2026-08-05', '12:00');
    expect(() =>
      splitStayAtTransfer(checkIn, checkOut, checkIn),
    ).toThrow(BadRequestException);
    expect(() =>
      splitStayAtTransfer(checkIn, checkOut, checkOut),
    ).toThrow(BadRequestException);
    expect(() =>
      splitStayAtTransfer(checkIn, checkOut, t('2026-07-31', '14:00')),
    ).toThrow(BadRequestException);
  });
});

describe('transfer-math — surcharge with age pricing', () => {
  const counts = { adults: 2, children: 1, infants: 1 };

  it('upgrade: lived @ old price, remaining @ new; surcharge = newRem − oldRem', () => {
    // nightly standart = 2×600k + 1×300k + 0 = 1_500_000
    // nightly lux      = 2×800k + 1×400k + 0 = 2_000_000
    // 2 lived + 2 remaining
    const money = calcTransferMoney({
      livedNights: 2,
      remainingNights: 2,
      counts,
      oldPrices: standart,
      newPrices: lux,
      sameCategory: false,
    });

    expect(money.operation).toBe('upgrade');
    expect(money.livedAmount.toFixed(2)).toBe('3000000.00'); // 1.5M × 2
    expect(money.oldRemainingAmount.toFixed(2)).toBe('3000000.00');
    expect(money.newRemainingAmount.toFixed(2)).toBe('4000000.00'); // 2M × 2
    expect(money.suggestedSurcharge.toFixed(2)).toBe('1000000.00');
    expect(money.appliedSurcharge.toFixed(2)).toBe('1000000.00');
    expect(money.segmentAAmount.toFixed(2)).toBe('3000000.00');
    expect(money.segmentBAmount.toFixed(2)).toBe('4000000.00');
    expect(money.totalAmount.toFixed(2)).toBe('7000000.00');
  });

  it('upgrade: editable surcharge overrides catalog difference', () => {
    const money = calcTransferMoney({
      livedNights: 2,
      remainingNights: 2,
      counts,
      oldPrices: standart,
      newPrices: lux,
      sameCategory: false,
      surchargeOverride: '500000',
    });
    expect(money.suggestedSurcharge.toFixed(2)).toBe('1000000.00');
    expect(money.appliedSurcharge.toFixed(2)).toBe('500000.00');
    expect(money.segmentBAmount.toFixed(2)).toBe('3500000.00'); // 3M + 0.5M
    expect(money.totalAmount.toFixed(2)).toBe('6500000.00');
  });

  it('same-class transfer: surcharge = 0; paid path leaves total at catalog sum', () => {
    const money = calcTransferMoney({
      livedNights: 2,
      remainingNights: 2,
      counts,
      oldPrices: standart,
      newPrices: standart,
      sameCategory: true,
      surchargeOverride: '999999', // ignored
    });
    expect(money.operation).toBe('transfer');
    expect(money.appliedSurcharge.toFixed(2)).toBe('0.00');
    expect(money.totalAmount.toFixed(2)).toBe('6000000.00');
  });

  it('downgrade after 1 lived day: remaining nights at new price, by calendar days', () => {
    // 1 adult: lux 800k, standart 600k; 1 night lived + 3 remaining.
    const money = calcTransferMoney({
      livedNights: 1,
      remainingNights: 3,
      counts: { adults: 1, children: 0, infants: 0 },
      oldPrices: lux,
      newPrices: standart,
      sameCategory: false,
    });
    expect(money.operation).toBe('downgrade');
    expect(money.livedAmount.toFixed(2)).toBe('800000.00');
    expect(money.oldRemainingAmount.toFixed(2)).toBe('2400000.00');
    expect(money.newRemainingAmount.toFixed(2)).toBe('1800000.00');
    expect(money.suggestedSurcharge.toFixed(2)).toBe('-600000.00');
    expect(money.totalAmount.toFixed(2)).toBe('2600000.00');
  });

  it('infants at 0 price do not inflate upgrade surcharge', () => {
    const without = calcTransferMoney({
      livedNights: 1,
      remainingNights: 1,
      counts: { adults: 1, children: 0, infants: 0 },
      oldPrices: standart,
      newPrices: lux,
      sameCategory: false,
    });
    const withInfants = calcTransferMoney({
      livedNights: 1,
      remainingNights: 1,
      counts: { adults: 1, children: 0, infants: 3 },
      oldPrices: standart,
      newPrices: lux,
      sameCategory: false,
    });
    expect(withInfants.suggestedSurcharge.toFixed(2)).toBe(
      without.suggestedSurcharge.toFixed(2),
    );
  });
});

describe('transfer-math — extend amount', () => {
  it('adds catalog nights × age pricing; override editable', () => {
    const money = calcExtendMoney({
      previousCheckIn: t('2026-08-01', '14:00'),
      previousCheckOut: t('2026-08-03', '12:00'),
      newCheckOut: t('2026-08-05', '12:00'),
      counts: { adults: 2, children: 1, infants: 0 },
      prices: standart,
      previousTotal: '3000000',
    });
    // previous 2 nights, new 4 → added 2; nightly 1.5M → 3M
    expect(money.addedNights).toBe(2);
    expect(money.catalogAddedAmount.toFixed(2)).toBe('3000000.00');
    expect(money.newTotal.toFixed(2)).toBe('6000000.00');

    const bargained = calcExtendMoney({
      previousCheckIn: t('2026-08-01', '14:00'),
      previousCheckOut: t('2026-08-03', '12:00'),
      newCheckOut: t('2026-08-05', '12:00'),
      counts: { adults: 2, children: 1, infants: 0 },
      prices: standart,
      previousTotal: '3000000',
      addedAmountOverride: '2000000',
    });
    expect(bargained.appliedAddedAmount.toFixed(2)).toBe('2000000.00');
    expect(bargained.newTotal.toFixed(2)).toBe('5000000.00');
  });

  it('a later hour on the same day is paid as one night', () => {
    const money = calcExtendMoney({
      previousCheckIn: t('2026-08-01', '14:00'),
      previousCheckOut: t('2026-08-03', '12:00'),
      newCheckOut: t('2026-08-03', '20:00'),
      counts: { adults: 2, children: 0, infants: 0 },
      prices: standart,
      previousTotal: '2400000',
    });
    expect(money.addedNights).toBe(1);
    expect(money.catalogAddedAmount.toFixed(2)).toBe('1200000.00');
  });

  describe('group booking', () => {
    const group = {
      previousCheckIn: t('2026-08-01', '14:00'),
      previousCheckOut: t('2026-08-03', '12:00'),
      newCheckOut: t('2026-08-04', '12:00'),
      rooms: [
        { counts: { adults: 2, children: 0, infants: 0 }, prices: lux },
        { counts: { adults: 1, children: 1, infants: 0 }, prices: standart },
      ],
      previousTotal: '5000000',
    };

    it('charges every room its own guests and prices', () => {
      const money = calcRoomsExtendMoney(group);
      expect(money.roomAmounts.map((a) => a.toFixed(2))).toEqual([
        '1600000.00',
        '900000.00',
      ]);
      expect(money.newTotal.toFixed(2)).toBe('7500000.00');
    });

    it('divides a negotiated amount between the rooms without losing a tiyin', () => {
      const money = calcRoomsExtendMoney({
        ...group,
        addedAmountOverride: '1000000',
      });
      expect(money.roomAmounts.map((a) => a.toFixed(2))).toEqual([
        '640000.00',
        '360000.00',
      ]);
      expect(money.newTotal.toFixed(2)).toBe('6000000.00');
    });

    it('the last share takes the rounding, free rooms share equally', () => {
      const shares = (amount: string, weights: number[]) =>
        divideAmount(toDecimal(amount), weights.map(toDecimal)).map((a) =>
          a.toFixed(2),
        );
      expect(shares('100', [1, 1, 1])).toEqual(['33.33', '33.33', '33.34']);
      expect(shares('100', [0, 0])).toEqual(['50.00', '50.00']);
    });
  });
});
