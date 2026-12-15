import {
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { STAFF_ROLES, type StaffRole } from './admin.constants';

export class AdminLoginDto {
  @IsEmail()
  email: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  password: string;
}

export class CreateAdminNoteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  body: string;
}

export class UpdateStaffRoleDto {
  @IsEmail()
  email: string;

  @ValidateIf((_, value) => value !== null)
  @IsIn(STAFF_ROLES)
  staffRole: StaffRole | null;
}
