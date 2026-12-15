import { IsArray, IsIn, IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

export class CreateEnvVarDto {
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
