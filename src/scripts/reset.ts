/** Xóa sạch và nạp lại dữ liệu mẫu (seed) cho ngày hôm nay. KHÔNG chạy trên CSDL thật đang dùng! */
import { config } from '../config.js';
import { createPool, isRemoteDbUrl } from '../db.js';
import { systemClock } from '../lib/time.js';
import { migrate } from '../seed/migrate.js';
import { resetDatabase } from '../seed/reset.js';

const url = process.argv.includes('--test') ? config.testDatabaseUrl : config.databaseUrl;
if ((config.isProduction || isRemoteDbUrl(url)) && !process.argv.includes('--force')) {
  console.error('❌ Đang ở NODE_ENV=production hoặc trỏ DB online. Thêm --force nếu thật sự muốn xóa toàn bộ dữ liệu.');
  process.exit(1);
}
const pool = createPool(url, 2);
await migrate(pool, (m) => console.log(m));
const { today } = await resetDatabase(pool, systemClock);
await pool.end();
console.log(`✅ Đã nạp dữ liệu mẫu cho ngày ${today}. Tài khoản: mã NV + mật khẩu 123456 (PIN ký OT 1234).`);
