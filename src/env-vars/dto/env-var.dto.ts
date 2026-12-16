import { Transform } from 'class-transformer';
import { IsArray, IsIn, IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

export class CreateEnvVarDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @Matches(/^[A-Za-z_][A-Za-z0-9_]*$/, {
    message: 'Variable key must contain only letters, numbers, and underscores (starting with a letter or _)',
  })
  key: string;

  @IsString()
  @IsNotEmpty()
  value: string;

  @IsString()
  @IsOptional()
  @IsIn(['Global', 'Production', 'Development'])
  scope?: string;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  tags?: string[];
}

export class UpdateEnvVarDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsOptional()
  @Matches(/^[A-Za-z_][A-Za-z0-9_]*$/, {
    message: 'Variable key must contain only letters, numbers, and underscores',
  })
  key?: string;

  @IsString()
  @IsOptional()
  value?: string;

  @IsString()
  @IsOptional()
  @IsIn(['Global', 'Production', 'Development'])
  scope?: string;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  tags?: string[];
}
