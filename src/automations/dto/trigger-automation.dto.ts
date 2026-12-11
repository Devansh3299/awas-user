import { IsOptional, IsObject, IsString, IsNumber } from 'class-validator';

export class TriggerAutomationDto {
  @IsObject()
  @IsOptional()
  inputPayload?: any;

  @IsString()
  @IsOptional()
  triggerSource?: string; // 'manual' | 'schedule' | 'webhook' | 'sandbox' | 'studio'

  @IsString()
  @IsOptional()
  executionMode?: string; // 'cloud' | 'local'
}

export class RecordAutomationRunDto {
  @IsString()
  status: string; // 'Success' | 'Failed'

  @IsString()
  @IsOptional()
  triggerSource?: string;

  @IsNumber()
  @IsOptional()
  durationMs?: number;

  @IsObject()
  @IsOptional()
  inputPayload?: any;

  @IsOptional()
  result?: any;

  @IsString()
  @IsOptional()
  error?: string;
}
