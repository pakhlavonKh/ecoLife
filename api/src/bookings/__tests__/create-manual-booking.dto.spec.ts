import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { CreateManualBookingDto } from '../dto/create-manual-booking.dto';

describe('CreateManualBookingDto (admin POST /admin/bookings contract)', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  const metadata: ArgumentMetadata = {
    type: 'body',
    metatype: CreateManualBookingDto,
    data: '',
  };

  const base = {
    firstName: 'Ali',
    lastName: 'Karimov',
    phone: '+998901234567',
    checkIn: '2031-08-01',
    checkOut: '2031-08-03',
  };

  async function transform(value: Record<string, unknown>) {
    return pipe.transform(value, metadata);
  }

  it('accepts single-room manual booking', async () => {
    const dto = (await transform({
      ...base,
      roomId: '11111111-1111-4111-8111-111111111111',
      adults: 2,
      children: 1,
      infants: 0,
    })) as CreateManualBookingDto;

    expect(dto.roomId).toBe('11111111-1111-4111-8111-111111111111');
    expect(dto.adults).toBe(2);
    expect(dto.children).toBe(1);
    expect(dto.infants).toBe(0);
  });

  it('accepts multi-room manual booking with rooms array', async () => {
    const dto = (await transform({
      ...base,
      rooms: [
        {
          roomId: '11111111-1111-4111-8111-111111111111',
          adults: 4,
          children: 2,
          infants: 0,
        },
        {
          roomId: '22222222-2222-4222-8222-222222222222',
          adults: 3,
          children: 1,
          infants: 1,
        },
      ],
    })) as CreateManualBookingDto;

    expect(dto.rooms).toBeDefined();
    expect(dto.rooms).toHaveLength(2);
    expect(dto.rooms![0].roomId).toBe('11111111-1111-4111-8111-111111111111');
    expect(dto.rooms![0].adults).toBe(4);
    expect(dto.rooms![0].children).toBe(2);
    expect(dto.rooms![1].adults).toBe(3);
  });
});
