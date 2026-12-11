import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

export class CreateResourceDto {
  @IsString()
  @IsNotEmpty()
  title: string;

  @IsString()
  @IsNotEmpty()
  description: string;

  @IsString()
  @IsIn(['guide', 'api', 'tutorial', 'community'])
  category: string;

  @IsString()
  @IsOptional()
  readTime?: string;

  @IsString()
  @IsOptional()
  @Matches(/^https?:\/\//i, { message: 'URL must start with http:// or https://' })
  url?: string;

  @IsString()
  @IsOptional()
  content?: string;

  @IsBoolean()
  @IsOptional()
  featured?: boolean;
}
