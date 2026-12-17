import { createExternalOrdersService, type ExternalOrdersFetcher, type ExternalOrdersService } from './services/external-orders.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { config as defaultConfig, requiresPasswordChangeFor, type AppConfig } from './config.js';
import { createPool, type Db } from './db.js';
import { AppError, forbidden, unauthorized } from './lib/errors.js';
import { permissionLabel, type PermissionKey } from './lib/rbac.js';
import { systemClock, type Clock } from './lib/time.js';
import { loadAuth, type AuthUser } from './services/org.js';
import { authRoutes } from './routes/auth.js';
import { mealRoutes } from './routes/meals.js';
import { otRoutes } from './routes/ot.js';
import { adminRoutes } from './routes/admin.js';
import { systemRoutes } from './routes/system.js';
import { notificationRoutes } from './routes/notifications.js';
import { productionRoutes } from './routes/production.js';
import { payrollRoutes } from './routes/payroll.js';

/** Các API vẫn gọi được khi nhân viên chưa đổi mật khẩu lần đầu */
const PASSWORD_CHANGE_ALLOWED = new Set(['/api/auth/me', '/api/auth/logout', '/api/auth/change-password']);

export interface AppDeps {
  pool: Db;
  clock: Clock;
  cfg: AppConfig;
  externalOrders: ExternalOrdersService;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: AppDeps;
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requirePerm: (...perms: PermissionKey[]) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireTestMode: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    clearAuthCache: () => void;
  }
  interface FastifyRequest {
    auth: AuthUser;
  }
}

export interface BuildOptions {
  /** Thay bộ lấy đơn hàng từ API (dùng cho test, tránh gọi mạng thật). */
  fetchExternalOrders?: ExternalOrdersFetcher;
  pool?: Db;
  clock?: Clock;
  cfg?: Partial<AppConfig>;
  logger?: boolean;
}

export async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance> {
  const cfg: AppConfig = { ...defaultConfig, ...opts.cfg };
  if (!cfg.jwtSecret || cfg.jwtSecret.length < 16) {
    throw new Error('JWT_SECRET chưa đặt hoặc quá ngắn (tối thiểu 16 ký tự). Xem backend/.env.example');
  }
  const pool = opts.pool ?? createPool(cfg.databaseUrl, cfg.dbPoolMax);
  const clock = opts.clock ?? systemClock;

  const app = Fastify({
    logger: opts.logger === false ? false : { level: cfg.logLevel },
    trustProxy: true,
    bodyLimit: 1024 * 1024,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const externalOrders = createExternalOrdersService(
    pool,
    { url: cfg.externalOrdersUrl, timeoutMs: cfg.externalOrdersTimeoutMs, ttlSeconds: cfg.externalOrdersTtlSeconds, defaultOrderType: cfg.externalOrdersType },
    opts.fetchExternalOrders,
  );
  app.decorate('deps', { pool, clock, cfg, externalOrders });
  app.decorateRequest('auth', null as unknown as AuthUser);

  await app.register(cors, {
    origin: cfg.corsOrigin === '*' ? true : cfg.corsOrigin.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: ['Content-Disposition'],
  });
  await app.register(compress, {
    global: true,
    threshold: 1024,
    encodings: ['br', 'gzip', 'deflate'],
  });
  await app.register(jwt, { secret: cfg.jwtSecret });
  await app.register(multipart, {
    limits: {
      fileSize: 10 * 1024 * 1024, // Tối đa 10MB cho file Excel/CSV
      files: 1,
    },
  });
  await app.register(rateLimit, { global: false });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Sơn Tùng Portal API',
        description:
          'Backend Suất ăn QR/RFID, Tăng ca OT 3 cấp và Quản trị nhân sự. ' +
          'Bấm **Authorize** và dán token lấy từ POST /api/auth/login để thử các API cần đăng nhập.',
        version: '1.0.0',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: [
        { name: 'Auth', description: 'Đăng nhập, phiên làm việc, cài đặt' },
        { name: 'Meals', description: 'Đặt cơm, quét QR/RFID, báo cơm & báo cáo' },
        { name: 'OT', description: 'Phiếu tăng ca & duyệt 3 cấp' },
        { name: 'Production', description: 'Danh mục công đoạn May/Wash, Đơn hàng & Sản lượng công nhân' },
        { name: 'Notifications', description: 'Thông báo nội bộ (In-app + Push)' },
        { name: 'Payroll', description: 'Phiếu lương tạm tính & xác nhận PIN' },
        { name: 'Admin', description: 'Quản trị nhân sự & luân chuyển (cần quyền admin:hr)' },
        { name: 'System', description: 'Kiểm tra hệ thống, phân quyền & reset dữ liệu test' },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // ---------------- Xác thực & phân quyền (kèm cache ngắn khi chạy 1 process) ----------------
  const authCache = new Map<string, { user: AuthUser; cachedUntilMs: number }>();
  const authCacheTtlMs = cfg.webConcurrency > 1 ? 0 : (cfg.authCacheTtlMs ?? 0);

  const clearAuthCache = () => {
    authCache.clear();
  };
  const evictAuthCacheByEmployee = (employeeCode: string) => {
    for (const [sid, entry] of authCache) {
      if (entry.user.employeeCode === employeeCode) {
        authCache.delete(sid);
      }
    }
  };
  app.decorate('clearAuthCache', clearAuthCache);

  app.addHook('onSend', async (req) => {
    if (authCache.size === 0) return;
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    const url = req.routeOptions.url ?? req.url;
    if (url.startsWith('/api/admin') || url.startsWith('/api/test')) {
      clearAuthCache();
    } else if (url.startsWith('/api/auth') || url.startsWith('/api/settings')) {
      if (req.auth?.employeeCode) {
        evictAuthCacheByEmployee(req.auth.employeeCode);
      } else {
        clearAuthCache();
      }
    }
  });

  app.decorate('authenticate', async (req: FastifyRequest) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) throw unauthorized('AUTH_REQUIRED', 'Bạn chưa đăng nhập. Vui lòng đăng nhập lại.');
    let payload: { sid?: string };
    try {
      payload = app.jwt.verify<{ sid: string }>(token);
    } catch {
      throw unauthorized('TOKEN_INVALID', 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Vui lòng đăng nhập lại.');
    }
    const sid = payload.sid;
    if (!sid) throw unauthorized('SESSION_EXPIRED', 'Phiên đăng nhập đã kết thúc. Vui lòng đăng nhập lại.');

    const now = clock();
    const nowWallMs = Date.now();
    let user: AuthUser | null = null;
    if (authCacheTtlMs > 0) {
      const cached = authCache.get(sid);
      if (cached) {
        if (
          nowWallMs < cached.cachedUntilMs &&
          cached.user.sessionExpiresAtMs !== undefined &&
          cached.user.sessionExpiresAtMs > now.getTime()
        ) {
          user = cached.user;
        } else {
          authCache.delete(sid);
        }
      }
    }
    if (!user) {
      user = await loadAuth(pool, sid, now);
      if (user && authCacheTtlMs > 0) {
        if (authCache.size >= 5000) authCache.clear();
        authCache.set(sid, { user, cachedUntilMs: Date.now() + authCacheTtlMs });
      }
    }
    if (!user) throw unauthorized('SESSION_EXPIRED', 'Phiên đăng nhập đã kết thúc. Vui lòng đăng nhập lại.');
    // Mật khẩu mới cấp / vừa đặt lại: chỉ cho xem hồ sơ, đổi mật khẩu, đăng xuất
    const isAdmin = user.effectiveRole === 'admin' || user.permissions.has('admin:hr');
    if (
      requiresPasswordChangeFor(cfg.forcePasswordChange, isAdmin) &&
      user.mustChangePassword &&
      !PASSWORD_CHANGE_ALLOWED.has(req.routeOptions.url ?? '')
    ) {
      throw forbidden('PASSWORD_CHANGE_REQUIRED', 'Bạn cần đổi mật khẩu trước khi sử dụng app (đây là lần đăng nhập đầu hoặc mật khẩu vừa được đặt lại).');
    }
    req.auth = user;
  });

  app.decorate('requirePerm', (...perms: PermissionKey[]) => async (req: FastifyRequest, reply: FastifyReply) => {
    await app.authenticate(req, reply);
    if (!perms.some((p) => req.auth.permissions.has(p))) {
      const need = perms.map((p) => `"${permissionLabel(p)}" (${p})`).join(' hoặc ');
      throw forbidden('PERMISSION_DENIED', `Bạn chưa được cấp quyền ${need}. Vui lòng liên hệ bộ phận Nhân sự.`);
    }
  });

  app.decorate('requireTestMode', async () => {
    if (!cfg.allowTestMode) {
      throw forbidden('TEST_MODE_DISABLED', 'Chức năng kiểm thử đang tắt trên máy chủ này (ALLOW_TEST_MODE=false).');
    }
  });

  // ---------------- Định dạng lỗi thống nhất ----------------
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ ok: false, message: err.message, code: err.code, details: err.details });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v: any) => ({
        field: String(v.instancePath || v.params?.issue?.path?.join('.') || '').replace(/^\//, '').replace(/\//g, '.'),
        message: v.message,
      }));
      return reply.status(400).send({
        ok: false, code: 'VALIDATION_ERROR',
        message: 'Dữ liệu chưa đúng — ' + details.map((d: any) => (d.field ? `${d.field}: ${d.message}` : d.message)).join('; '),
        details,
      });
    }
    if (err.statusCode === 429) {
      return reply.status(429).send({ ok: false, code: 'TOO_MANY_REQUESTS', message: 'Bạn thao tác quá nhanh. Vui lòng thử lại sau 1 phút.' });
    }
    if (err.code === '23505') {
      return reply.status(409).send({ ok: false, code: 'DUPLICATE', message: 'Dữ liệu bị trùng với bản ghi đã có.' });
    }
    if (err.code === '23503') {
      return reply.status(409).send({ ok: false, code: 'IN_USE', message: 'Dữ liệu đang được sử dụng ở nơi khác nên không thể thao tác.' });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ ok: false, code: err.code ?? 'BAD_REQUEST', message: err.message });
    }
    req.log.error(err);
    return reply.status(500).send({ ok: false, code: 'INTERNAL_ERROR', message: 'Máy chủ gặp lỗi. Vui lòng thử lại hoặc báo bộ phận IT.' });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ ok: false, code: 'ROUTE_NOT_FOUND', message: `Không có API ${req.method} ${req.url}` });
  });

  // ---------------- Đăng ký các nhóm API ----------------
  await app.register(systemRoutes, { prefix: '/api' });
  await app.register(authRoutes, { prefix: '/api' });
  await app.register(mealRoutes, { prefix: '/api' });
  await app.register(otRoutes, { prefix: '/api' });
  await app.register(adminRoutes, { prefix: '/api' });
  await app.register(notificationRoutes, { prefix: '/api' });
  await app.register(productionRoutes, { prefix: '/api' });
  await app.register(payrollRoutes, { prefix: '/api' });

  app.addHook('onClose', async () => {
    if (!opts.pool) await pool.end();
  });

  return app;
}

export type App = FastifyInstance;
