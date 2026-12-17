import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createPool, type Db } from '../src/db.js';
import { migrate } from '../src/seed/migrate.js';
import { resetDatabase } from '../src/seed/reset.js';

/** Đồng hồ giả: mặc định 18/11/2026 10:00 giờ Việt Nam (= 03:00 UTC) */
export const DEFAULT_NOW = '2026-11-18T03:00:00.000Z';
export const TODAY = '2026-11-18';
export const YESTERDAY = '2026-11-17';
let nowMs = Date.parse(DEFAULT_NOW);
export const clock = () => new Date(nowMs);
export function setNow(iso: string) { nowMs = Date.parse(iso); }

export interface Ctx { app: FastifyInstance; pool: Db }

export async function setup(cfg: Record<string, unknown> = {}): Promise<Ctx> {
  if (!config.testDatabaseUrl) throw new Error('Thiếu TEST_DATABASE_URL trong backend/.env');
  if (config.testDatabaseUrl === config.databaseUrl) throw new Error('TEST_DATABASE_URL phải khác DATABASE_URL (test sẽ xóa dữ liệu)');
  const pool = createPool(config.testDatabaseUrl, 10);
  await migrate(pool, () => undefined);
  const app = await buildApp({
    pool, clock, logger: false,
    // Test không gọi API đơn hàng thật: mặc định trả danh sách rỗng
    fetchExternalOrders: async () => ({ orders: [], invalid: 0, message: 'Orders retrieved successfully.', fetchedAt: new Date().toISOString() }),
    cfg: { allowTestMode: true, loginRateLimit: 10_000, otApprovalMode: 'flexible', pinCheck: 'strict',
      loginMaxFailed: 5, loginLockMinutes: 5, forcePasswordChange: true, ...cfg },
  });
  await app.ready();
  return { app, pool };
}

export async function reset(ctx: Ctx) {
  ctx.app.clearAuthCache();
  setNow(DEFAULT_NOW);
  await resetDatabase(ctx.pool, clock);
}

export async function teardown(ctx: Ctx) {
  await ctx.app.close();
  await ctx.pool.end();
}

export async function login(ctx: Ctx, identifier: string, password = '123456') {
  const res = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier, password } });
  if (res.statusCode !== 200) throw new Error(`Login ${identifier} thất bại: ${res.body}`);
  return res.json().token as string;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export function api(ctx: Ctx, token?: string) {
  return async (method: Method, url: string, payload?: unknown) => {
    const res = await ctx.app.inject({
      method, url: `/api${url}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload !== undefined ? { payload: payload as any } : {}),
    });
    let body: any = res.body;
    try { body = res.json(); } catch { /* CSV */ }
    return { status: res.statusCode, body, headers: res.headers };
  };
}
