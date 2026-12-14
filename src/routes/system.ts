/**
 * 5.5. Kiểm tra hệ thống, Reset test, Bootstrap (PortalState) và Ma trận phân quyền.
 */
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { PERMISSION_CATALOG, ROLE_LABELS, sortPermissions } from '../lib/rbac.js';
import { vnDateIso } from '../lib/time.js';
import { resetDatabase } from '../seed/reset.js';
import { buildBootstrapPayload } from '../services/bootstrap.js';
import { auth } from '../schemas.js';

export async function systemRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock, cfg } = app.deps;

  app.get('/health', {
    schema: { tags: ['System'], summary: 'Kiểm tra server & CSDL còn sống' },
  }, async () => {
    let db = 'ok';
    try { await pool.query('SELECT 1'); } catch { db = 'down'; }
    return {
      status: db === 'ok' ? 'ok' : 'degraded', db, timestamp: clock().toISOString(),
      vnDate: vnDateIso(clock()), testMode: cfg.allowTestMode, otApprovalMode: cfg.otApprovalMode, pid: process.pid,
    };
  });

  app.post('/test/reset', {
    onRequest: [app.requireTestMode],
    schema: { tags: ['System'], summary: '[TEST] Khôi phục toàn bộ dữ liệu về seed gốc của ngày hôm nay' },
  }, async () => {
    const { today } = await resetDatabase(pool, clock);
    return { ok: true, today, message: `Đã khôi phục dữ liệu mẫu cho ngày ${today}.` };
  });

  /** Ma trận quyền cho màn hình "Phân quyền" — dễ hiểu cho người lớn tuổi. */
  app.get('/rbac/matrix', {
    onRequest: [app.authenticate],
    schema: { tags: ['System'], summary: 'Bảng phân quyền: chức vụ nào có quyền gì (nhãn tiếng Việt)', security: auth },
  }, async () => {
    const titles = (await pool.query(
      `SELECT t.*, ARRAY(SELECT permission_key FROM job_title_permissions WHERE title_id = t.id) AS perms,
              (SELECT count(DISTINCT employee_code) FROM employee_assignments a WHERE a.title_id = t.id) AS holders
         FROM job_titles t ORDER BY t.is_system DESC, t.base_role, t.code`,
    )).rows;
    return {
      ok: true,
      permissions: PERMISSION_CATALOG,
      roles: Object.entries(ROLE_LABELS).map(([key, v]) => ({ key, ...v })),
      titles: titles.map((t) => {
        const perms = sortPermissions(t.perms);
        return {
          id: t.id, code: t.code, name: t.name, baseRole: t.base_role, roleLabel: ROLE_LABELS[t.base_role as keyof typeof ROLE_LABELS].labelVi,
          description: t.description, isSystem: t.is_system, holderCount: Number(t.holders),
          permissions: perms,
          matrix: PERMISSION_CATALOG.map((p) => ({ key: p.key, labelVi: p.labelVi, granted: perms.includes(p.key) })),
        };
      }),
    };
  });

  /** Toàn bộ PortalState để app đồng bộ giao diện khi mở app / sau khi reset. */
  app.get('/bootstrap', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['System'],
      summary: 'Toàn bộ dữ liệu khởi động app (phạm vi theo quyền của người dùng)',
      security: auth,
      querystring: z.object({
        includeMeals: z.enum(['true', 'false', '1', '0']).optional(),
      }),
    },
  }, async (req) => {
    const includeMeals = req.query.includeMeals !== 'false' && req.query.includeMeals !== '0';
    return buildBootstrapPayload(app.deps, req.auth, { includeMeals });
  });
}
