import dotenv from 'dotenv';

dotenv.config({ quiet: true });

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function int(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

function nonNegInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

export type ForcePasswordChangePolicy = boolean | 'admin_only';

function forcePasswordPolicy(name: string, fallback: ForcePasswordChangePolicy): ForcePasswordChangePolicy {
  const v = (process.env[name] ?? '').trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'admin_only' || v === 'admin') return 'admin_only';
  if (['1', 'true', 'yes', 'on', 'all'].includes(v)) return true;
  return false;
}

export function requiresPasswordChangeFor(
  policy: ForcePasswordChangePolicy,
  isAdmin: boolean,
): boolean {
  if (policy === true) return true;
  if (policy === 'admin_only') return isAdmin;
  return false;
}

const env = process.env.NODE_ENV ?? 'development';

export const config = {
  env,
  isProduction: env === 'production',
  port: int('PORT', 4000),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL ?? '',
  testDatabaseUrl: process.env.TEST_DATABASE_URL ?? '',
  dbPoolMax: int('DB_POOL_MAX', 20),
  jwtSecret: process.env.JWT_SECRET ?? '',
  sessionDays: int('SESSION_DAYS', 180),
  /** Bật các API dành cho kiểm thử: quick-login, test-mode (bỏ khóa giờ), reset dữ liệu. TẮT khi chạy thật. */
  allowTestMode: bool('ALLOW_TEST_MODE', false),
  /** true = bắt buộc gửi authCode đúng mã công ty khi đăng nhập. */
  requireAuthCode: bool('REQUIRE_AUTH_CODE', false),
  companyAuthCode: (process.env.COMPANY_AUTH_CODE ?? '').trim(),
  /** 'flexible' (mặc định, giống app demo): người có quyền duyệt được duyệt cấp bất kỳ chưa duyệt.
   *  'strict': chỉ đúng người được chỉ định của cấp đó (hoặc admin:hr) và phải duyệt theo thứ tự 1 → 2 → 3. */
  otApprovalMode: (process.env.OT_APPROVAL_MODE === 'strict' ? 'strict' : 'flexible') as 'strict' | 'flexible',
  /** 'strict' (mặc định): PIN phải khớp PIN của công nhân. 'length': chỉ cần dài >= 3 ký tự (giống app demo). */
  pinCheck: (process.env.PIN_CHECK === 'length' ? 'length' : 'strict') as 'strict' | 'length',
  corsOrigin: process.env.CORS_ORIGIN ?? '*',
  /** Số lần đăng nhập tối đa mỗi phút cho cùng 1 mã nhân viên (chống dò mật khẩu). */
  loginRateLimit: int('LOGIN_RATE_LIMIT_PER_MINUTE', 10),
  /** Sai mật khẩu liên tiếp bao nhiêu lần thì khóa tạm tài khoản. */
  loginMaxFailed: int('LOGIN_MAX_FAILED', 5),
  /** Số phút khóa tạm sau khi sai mật khẩu quá số lần trên. */
  loginLockMinutes: int('LOGIN_LOCK_MINUTES', 5),
  /** 'admin_only' (mặc định): chỉ bắt đổi mật khẩu lần đầu/khi reset với Admin; 'true': mọi tài khoản; 'false': tắt. */
  forcePasswordChange: forcePasswordPolicy('FORCE_PASSWORD_CHANGE', 'admin_only'),
  /** Đơn hàng lấy từ API ngoài (không còn tạo tay trong app). */
  externalOrdersUrl: (process.env.EXTERNAL_ORDERS_URL ?? 'https://api.thienhanga.vn/api/orders').trim(),
  externalOrdersTimeoutMs: int('EXTERNAL_ORDERS_TIMEOUT_MS', 15000),
  externalOrdersTtlSeconds: int('EXTERNAL_ORDERS_TTL_SECONDS', 60),
  /** API không có thông tin May/Wash nên gán chung một loại cho đơn từ API: 'may' (mặc định) hoặc 'wash'. */
  externalOrdersType: (process.env.EXTERNAL_ORDERS_TYPE === 'wash' ? 'wash' : 'may') as 'may' | 'wash',
  webConcurrency: int('WEB_CONCURRENCY', 1),
  /** Bộ nhớ đệm auth theo sid trên 1 tiến trình (ms, 0 = tắt). Tự động xóa khi sửa phiên/quyền. */
  authCacheTtlMs: nonNegInt('AUTH_CACHE_TTL_MS', 10_000),
  logLevel: process.env.LOG_LEVEL ?? (env === 'production' ? 'info' : 'warn'),
};

export type AppConfig = typeof config;
