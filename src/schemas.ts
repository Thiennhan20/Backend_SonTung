import { z } from 'zod';
import { normalizePhone } from './lib/phone.js';
import { PERMISSION_KEYS, ROLES } from './lib/rbac.js';
import { CUT_GROUPS } from './seed/data.js';

// Thông báo lỗi kiểm tra dữ liệu bằng tiếng Việt, câu ngắn dễ hiểu
z.config(z.locales.vi());
z.config({
  customError: (iss) => {
    if (iss.code === 'invalid_type' && iss.input === undefined) return 'bắt buộc phải nhập';
    if (iss.code === 'too_small' && iss.origin === 'string' && Number(iss.minimum) === 1) return 'không được để trống';
    return undefined; // dùng thông báo tiếng Việt mặc định
  },
});

export const DateIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'phải có dạng YYYY-MM-DD');
export const MonthIso = z.string().regex(/^\d{4}-\d{2}$/, 'phải có dạng YYYY-MM');
export const OptionalDateIso = z.union([z.literal(''), DateIso]);
export const OptionalEmail = z
  .string()
  .trim()
  .max(200)
  .refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'Email không đúng định dạng');
/** SĐT không bắt buộc; nếu nhập thì phải gồm 9–12 chữ số, tự chuẩn hóa về dạng 0xxxxxxxxx */
export const OptionalPhone = z
  .string()
  .trim()
  .max(24)
  .refine((v) => !normalizePhone(v).error, 'SĐT phải gồm 9–12 chữ số (được có dấu cách, chấm, gạch, hoặc +84)')
  .transform((v) => normalizePhone(v).value);
export const ShiftIdSchema = z.enum(['noon', 'afternoon', 'night']);
export const CategorySchema = z.enum(['savory1', 'savory2', 'noodle', 'veg']);
export const PermissionKeySchema = z.enum(PERMISSION_KEYS);
export const RoleSchema = z.enum(ROLES);
export const CutGroupSchema = z.enum(CUT_GROUPS);
export const GenderSchema = z.enum(['', 'Nam', 'Nữ', 'Khác']);
export const EmployeeStatusSchema = z.enum(['active', 'probation', 'on_leave', 'resigned']);
export const ProductionTypeSchema = z.enum(['may', 'wash']);
export const ProductionWorkModeSchema = z.enum(['production', 'rework']);
export const ProductionOrderStatusSchema = z.enum(['draft', 'in_progress', 'completed', 'closed']);
export const TransferTypeSchema = z.enum(['transfer', 'secondment']);
export const Code = z.string().trim().min(1).max(32).transform((s) => s.toUpperCase());

export const auth = [{ bearerAuth: [] }];
