import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BookingStatus } from '@prisma/client';
import { IsEnum, IsIn, IsOptional } from 'class-validator';
import {
  MANUAL_PAYMENT_PROVIDERS,
  type ManualPaymentProvider,
} from '../../payments/manual-payment.constants';

export class TransitionStatusDto {
  @ApiProperty({ enum: BookingStatus })
  @IsEnum(BookingStatus)
  status!: BookingStatus;

  @ApiPropertyOptional({
    description:
      'How the deposit was paid. Used with status=deposit_paid only, default: cash.',
    enum: MANUAL_PAYMENT_PROVIDERS,
  })
  @IsOptional()
  @IsIn([...MANUAL_PAYMENT_PROVIDERS])
  paymentMethod?: ManualPaymentProvider;
}
