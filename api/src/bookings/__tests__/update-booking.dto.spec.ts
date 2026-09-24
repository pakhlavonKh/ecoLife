import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { UpdateBookingDto } from '../dto/update-booking.dto';

describe('UpdateBookingDto contract', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  const metadata: ArgumentMetadata = {
    type: 'body',
    metatype: UpdateBookingDto,
    data: '',
  };

  async function transform(value: Record<string, unknown>) {
    return pipe.transform(value, metadata);
  }

  it('accepts segmentRooms array for multi-segment room changes', async () => {
    const dto = (await transform({
      firstName: 'Alisher',
      phone: '+998901234567',
      segmentRooms: [
        {
          bookingRoomId: '11111111-1111-4111-8111-111111111111',
          roomId: '22222222-2222-4222-8222-222222222222',
        },
        {
          bookingRoomId: '33333333-3333-4333-8333-333333333333',
          roomId: '44444444-4444-4444-8444-444444444444',
        },
      ],
    })) as UpdateBookingDto;

    expect(dto.segmentRooms).toHaveLength(2);
    expect(dto.segmentRooms?.[0]?.bookingRoomId).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
    expect(dto.segmentRooms?.[0]?.roomId).toBe(
      '22222222-2222-4222-8222-222222222222',
    );
  });

  it('accepts consolidateRoomId for single-room consolidation', async () => {
    const dto = (await transform({
      consolidateRoomId: '55555555-5555-4555-8555-555555555555',
    })) as UpdateBookingDto;

    expect(dto.consolidateRoomId).toBe(
      '55555555-5555-4555-8555-555555555555',
    );
  });
});
