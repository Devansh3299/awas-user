import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class ChangePlanDto {
  @IsString()
  @IsIn(['starter', 'pro', 'enterprise'])
  planId: string;
}

export class ToggleRenewalDto {
  @IsBoolean()
  cancelAtPeriodEnd: boolean;
}

export class TopUpCreditsDto {
  @IsInt()
  @Min(100)
  @Max(1000000)
  credits: number;

  @IsNumber()
  @Min(1)
  @IsOptional()
  amountUsd?: number;
}

export class SavePaymentMethodDto {
  @IsString()
  @IsIn(['Visa', 'Mastercard', 'Amex', 'Discover'])
  @IsOptional()
  brand?: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{4}$/, { message: 'last4 must be exactly 4 digits' })
  last4: string;

  @IsInt()
  @Min(1)
  @Max(12)
  expMonth: number;

  @IsInt()
  @Min(new Date().getFullYear())
  @Max(2050)
  expYear: number;

  @IsString()
  @IsOptional()
  holder?: string;
}
