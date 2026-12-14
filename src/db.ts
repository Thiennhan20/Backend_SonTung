import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// Cột kiểu `date` trả về chuỗi 'YYYY-MM-DD' (không bị lệch múi giờ khi chuyển sang Date)
pg.types.setTypeParser(1082, (v: string) => v);
// bigint/count trả về number
pg.types.setTypeParser(20, (v: string) => Number(v));

export type Db = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

export interface PoolOptions {
  /** Đóng kết nối nhàn rỗi sau bao lâu (ms). 0 = giữ mãi (dùng cho server chạy lâu dài). */
  idleTimeoutMillis?: number;
  /** Số kết nối tối thiểu giữ ấm sẵn trong pool. */
  min?: number;
}

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Trả về true nếu connectionString trỏ tới máy chủ DB từ xa (không phải localhost). */
export function isRemoteDbUrl(connectionString: string): boolean {
  try {
    const u = new URL(connectionString);
    const h = u.hostname.toLowerCase();
    return h !== 'localhost' && h !== '127.0.0.1' && h !== '::1' && h !== '[::1]';
  } catch {
    return false;
  }
}

function resolveSslAndUrl(connectionString: string): {
  sanitizedUrl: string;
  ssl?: false | { ca?: string; rejectUnauthorized: boolean };
} {
  try {
    const u = new URL(connectionString);
    const sslMode = (u.searchParams.get('sslmode') ?? '').toLowerCase();
    const sslParam = (u.searchParams.get('ssl') ?? '').toLowerCase();
    const remote = isRemoteDbUrl(connectionString);

    if (sslMode === 'disable' || sslParam === 'false' || sslParam === '0') {
      return { sanitizedUrl: connectionString };
    }

    const wantsSsl =
      sslMode === 'require' ||
      sslMode === 'verify-ca' ||
      sslMode === 'verify-full' ||
      sslMode === 'no-verify' ||
      sslParam === 'true' ||
      sslParam === '1' ||
      remote;

    if (!wantsSsl) {
      return { sanitizedUrl: connectionString };
    }

    // Xóa sslmode/ssl khỏi URL để pg-connection-string không ghi đè object ssl bên dưới
    u.searchParams.delete('sslmode');
    u.searchParams.delete('ssl');
    const sanitizedUrl = u.toString();

    const caCandidates = [
      process.env.DATABASE_SSL_CA ? path.resolve(BACKEND_ROOT, process.env.DATABASE_SSL_CA) : '',
      path.join(BACKEND_ROOT, 'aiven-ca.pem'),
      path.join(BACKEND_ROOT, 'ca.pem'),
    ].filter(Boolean);

    for (const caPath of caCandidates) {
      if (fs.existsSync(caPath)) {
        return {
          sanitizedUrl,
          ssl: { ca: fs.readFileSync(caPath, 'utf8'), rejectUnauthorized: true },
        };
      }
    }

    return {
      sanitizedUrl,
      ssl: { rejectUnauthorized: false },
    };
  } catch {
    return { sanitizedUrl: connectionString };
  }
}

export function createPool(connectionString: string, max: number, opts: PoolOptions = {}): Db {
  if (!connectionString) {
    throw new Error('Thiếu DATABASE_URL. Hãy copy backend/.env.example thành backend/.env và điền thông tin.');
  }
  const { sanitizedUrl, ssl } = resolveSslAndUrl(connectionString);
  const pool = new pg.Pool({
    connectionString: sanitizedUrl,
    ...(ssl ? { ssl } : {}),
    max,
    min: opts.min ?? 0,
    idleTimeoutMillis: opts.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    application_name: 'son-tung-portal',
    // Đặt múi giờ phiên ngay lúc kết nối (không tốn thêm 1 câu lệnh)
    options: '-c TimeZone=Asia/Ho_Chi_Minh',
  });
  pool.on('error', (err) => console.error('[pg] Lỗi kết nối nhàn rỗi:', err.message));
  return pool;
}

/**
 * Mở sẵn toàn bộ kết nối khi server khởi động. Lúc cao điểm (VD 1000 người cùng đăng nhập),
 * server không phải mở kết nối mới — việc này trên Windows rất chậm khi CPU đang bận.
 */
export async function warmPool(pool: Db, n: number): Promise<void> {
  const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
  clients.forEach((c) => c.release());
}

/** Chạy 1 giao dịch (transaction): lỗi ở bất kỳ bước nào sẽ hoàn tác toàn bộ. */
export async function tx<T>(pool: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
