/**
 * 5.3. Tăng ca OT & Phê duyệt 3 cấp
 * Luồng theo tài liệu "Hướng dẫn đăng kí tăng ca + duyệt tăng ca (CUT)":
 *   Tổ trưởng lập phiếu (ngày, ca OT, giờ làm, danh sách CN) → từng CN ký PIN (Confirm)
 *   → Quản lý duyệt 3 cấp → phiếu "Approved". Chỉ sửa/xóa khi phiếu chưa duyệt.
 */
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { tx, type Queryable } from '../db.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { verifySecret } from '../lib/password.js';
import { canViewAllOt } from '../lib/rbac.js';
import { otDisplayDate, vnDateTimeText, vnHHmm } from '../lib/time.js';
import { CUT_GROUPS, OT_APPROVERS } from '../seed/data.js';
import { audit, type AuthUser } from '../services/org.js';
import { getOrder, getPresets, isPastOtDeadline, listOrders, otTimeExceedsShift, type OrderView } from '../services/ot.js';
import { auth, CutGroupSchema, DateIso } from '../schemas.js';

const OrderBody = z.object({
  date: DateIso,
  otShift: z.string().trim().min(1).max(80).describe('Tên ca OT, VD "OT_17:00_19:00" (theo preset hoặc nhập tay)'),
  otTimeText: z.string().trim().min(1).max(80).describe('Giờ làm thực tế, VD "17:00 - 19:15"'),
  remark: z.string().trim().max(500).optional().default(''),
  group: CutGroupSchema,
  workerCodes: z.array(z.string().trim().min(1).max(32)).min(1, 'Phải chọn ít nhất 1 công nhân').max(300),
});
type OrderInput = z.infer<typeof OrderBody>;

export async function otRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock, cfg } = app.deps;

  const canApproveAny = (u: AuthUser) => u.permissions.has('ot:approve') || u.permissions.has('admin:hr');

  function canApproveLevel(u: AuthUser, order: OrderView, level: number): string | null {
    const step = order.approvals.find((a: any) => a.level === level)!;
    const isAdmin = u.permissions.has('admin:hr');
    if (cfg.otApprovalMode === 'strict') {
      if (!isAdmin && step.approverCode !== u.employeeCode) {
        return `Cấp ${level} phải do ${step.approverName} (${step.approverCode}) duyệt.`;
      }
      const pendingBefore = order.approvals.find((a: any) => a.level < level && !a.approved);
      if (pendingBefore) return `Phải chờ cấp ${pendingBefore.level} duyệt trước.`;
      return null;
    }
    if (isAdmin || u.permissions.has('ot:approve') || step.approverCode === u.employeeCode) return null;
    return 'Bạn chưa được cấp quyền "Duyệt phiếu tăng ca" (ot:approve).';
  }

  async function visibleOrder(u: AuthUser, id: string, forUpdate = false, q: Queryable = pool) {
    const order = await getOrder(q, id, forUpdate);
    if (!order) throw notFound('OT_NOT_FOUND', 'Không tìm thấy phiếu tăng ca.');
    if (!canViewAllOt(u.permissions) && !order.workers.some((w: any) => w.employeeCode === u.employeeCode)) {
      throw notFound('OT_NOT_FOUND', 'Không tìm thấy phiếu tăng ca.');
    }
    return order;
  }

  /** Kiểm tra đầu vào chung khi tạo / sửa phiếu */
  async function validateInput(q: Queryable, u: AuthUser, b: OrderInput) {
    const now = clock();
    if (isPastOtDeadline(b.date, now, u.bypassTimeLock)) {
      throw unprocessable('OT_DEADLINE_PASSED',
        `Đã quá hạn nộp phiếu cho ngày ${b.date}. Phiếu tăng ca của ngày hôm trước phải nộp trước 08:15 sáng hôm sau.`);
    }
    const preset = (await q.query('SELECT end_time FROM ot_shift_presets WHERE label = $1', [b.otShift])).rows[0];
    const timeErr = otTimeExceedsShift(b.otTimeText, preset?.end_time ?? null);
    if (timeErr) throw unprocessable('OT_TIME_EXCEEDS_SHIFT', timeErr);
    const codes = [...new Set(b.workerCodes.map((c) => c.toUpperCase()))];
    const { rows } = await q.query(
      `SELECT e.code, e.name, COALESCE(p.department, e.department) AS dept
         FROM employees e
         LEFT JOIN employee_assignments a ON a.employee_code = e.code AND a.is_primary
         LEFT JOIN work_positions p ON p.id = a.position_id
        WHERE e.code = ANY($1)`,
      [codes],
    );
    const missing = codes.filter((c) => !rows.some((r) => r.code === c));
    if (missing.length) throw unprocessable('WORKER_NOT_FOUND', `Không tìm thấy công nhân: ${missing.join(', ')}.`);
    const byCode = new Map(rows.map((r) => [r.code, r]));
    return codes.map((c) => byCode.get(c)!);
  }

  // ---------- GET /api/ot/orders ----------
  app.get('/ot/orders', {
    onRequest: [app.requirePerm('ot:view')],
    schema: {
      tags: ['OT'],
      summary: 'Danh sách phiếu (công nhân chỉ thấy phiếu có tên mình). Lọc: trạng thái, từ khóa, từ ngày, đến ngày, ca OT',
      security: auth,
      querystring: z.object({
        status: z.enum(['all', 'unapproved', 'approved']).optional().default('all'),
        q: z.string().max(100).optional(),
        from: DateIso.optional(), to: DateIso.optional(),
        otShift: z.string().max(80).optional(), group: CutGroupSchema.optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
    },
  }, async (req) => {
    const u = req.auth;
    const onlyWorker = canViewAllOt(u.permissions) ? null : u.employeeCode;
    const orders = await listOrders(pool, { onlyWorker, ...req.query });
    const counts = (await pool.query(
      `SELECT status, count(*) AS n FROM ot_orders o
        ${onlyWorker ? 'WHERE EXISTS (SELECT 1 FROM ot_workers w WHERE w.order_id = o.id AND w.employee_code = $1)' : ''}
        GROUP BY status`, onlyWorker ? [onlyWorker] : [],
    )).rows;
    const n = (s: string) => Number(counts.find((c) => c.status === s)?.n ?? 0);
    let pendingMyApproval = 0;
    if (canApproveAny(u)) {
      const hasRestrictiveFilter =
        (req.query.status && req.query.status === 'approved') ||
        Boolean(req.query.q || req.query.from || req.query.to || req.query.otShift || req.query.group || req.query.limit);
      const unapprovedOrders = hasRestrictiveFilter
        ? await listOrders(pool, { onlyWorker, status: 'unapproved', limit: 500 })
        : orders.filter((o) => o.status === 'unapproved');
      pendingMyApproval = unapprovedOrders.filter(
        (o) => o.approvals.some((a: any) => !a.approved && !canApproveLevel(u, o, a.level)),
      ).length;
    }
    return {
      ok: true,
      orders,
      summary: { approved: n('approved'), unapproved: n('unapproved'), total: n('approved') + n('unapproved'), canApprove: canApproveAny(u), pendingMyApproval },
      presets: await getPresets(pool),
      cutGroups: CUT_GROUPS,
      approvalMode: cfg.otApprovalMode,
    };
  });

  // ---------- GET /api/ot/orders/:id ----------
  app.get('/ot/orders/:id', {
    onRequest: [app.requirePerm('ot:view')],
    schema: { tags: ['OT'], summary: 'Chi tiết 1 phiếu tăng ca', security: auth, params: z.object({ id: z.string() }) },
  }, async (req) => ({ ok: true, order: await visibleOrder(req.auth, req.params.id) }));

  // ---------- GET /api/ot/presets ----------
  app.get('/ot/presets', {
    onRequest: [app.requirePerm('ot:view')],
    schema: { tags: ['OT'], summary: 'Danh sách ca OT mẫu + 8 nhóm CUT', security: auth },
  }, async () => ({ ok: true, presets: await getPresets(pool), cutGroups: CUT_GROUPS }));

  // ---------- GET /api/ot/candidates (chọn công nhân khi lập phiếu) ----------
  app.get('/ot/candidates', {
    onRequest: [app.requirePerm('ot:create')],
    schema: {
      tags: ['OT'], summary: 'Tìm nhân viên để đưa vào phiếu (lọc theo vị trí / từ khóa)', security: auth,
      querystring: z.object({
        q: z.string().max(100).optional(),
        positionId: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(2000).optional().default(1000),
      }),
    },
  }, async (req) => {
    const params: unknown[] = [];
    const where: string[] = [`e.status <> 'resigned'`];
    if (req.query.positionId) {
      params.push(req.query.positionId);
      where.push(`EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_code = e.code AND a.position_id = $${params.length})`);
    }
    if (req.query.q?.trim()) {
      params.push(`%${req.query.q.trim().toLowerCase()}%`);
      where.push(`(lower(e.code) LIKE $${params.length} OR lower(e.name) LIKE $${params.length})`);
    }
    params.push(req.query.limit);
    const { rows } = await pool.query(
      `SELECT e.code, e.name, e.department, e.team FROM employees e WHERE ${where.join(' AND ')}
       ORDER BY e.department, e.name LIMIT $${params.length}`, params,
    );
    return { ok: true, employees: rows.map((r) => ({ code: r.code, name: r.name, department: r.department, team: r.team })) };
  });

  // ---------- POST /api/ot/orders ----------
  app.post('/ot/orders', {
    onRequest: [app.requirePerm('ot:create')],
    schema: { tags: ['OT'], summary: 'Lập phiếu tăng ca (kiểm tra hạn 08:15 và giờ làm ≤ giờ kết thúc ca)', security: auth, body: OrderBody },
  }, async (req, reply) => {
    const u = req.auth;
    const b = req.body;
    const order = await tx(pool, async (c) => {
      const workers = await validateInput(c, u, b);
      const now = clock();
      const numericId = Number((await c.query("SELECT nextval('ot_numeric_seq') AS n")).rows[0].n);
      const id = `ot-${numericId}`;
      await c.query(
        `INSERT INTO ot_orders(id, numeric_id, date, display_date, ot_shift, ot_time_text, remark, input_by_code,
           input_by_name, created_at_text, created_ts, group_name, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'unapproved')`,
        [id, numericId, b.date, otDisplayDate(b.date), b.otShift, b.otTimeText, b.remark || `Đăng ký tăng ca nhóm ${b.group}`,
          u.employeeCode, u.employeeName, vnDateTimeText(now), now, b.group],
      );
      const sampleApprovers = (
        await c.query<{ code: string; name: string }>(
          'SELECT code, name FROM employees WHERE code = ANY($1)',
          [OT_APPROVERS.map((a) => a.code)],
        )
      ).rows;
      if (sampleApprovers.length > 0) {
        const names = new Map(sampleApprovers.map((r) => [r.code, r.name]));
        for (const a of OT_APPROVERS) {
          await c.query('INSERT INTO ot_approval_steps(order_id, level, approver_code, approver_name) VALUES ($1,$2,$3,$4)',
            [id, a.level, a.code, names.get(a.code) ?? a.name]);
        }
      } else {
        const candRows = (
          await c.query<{ code: string; name: string; title_id: string | null }>(
            `SELECT DISTINCT e.code, e.name, a.title_id
               FROM employees e
               JOIN employee_assignments a ON a.employee_code = e.code
               JOIN job_title_permissions jtp ON jtp.title_id = a.title_id
              WHERE e.status <> 'resigned'
                AND NOT e.permissions_revoked
                AND jtp.permission_key IN ('ot:approve', 'admin:hr')`,
          )
        ).rows;
        const usedCodes = new Set<string>();
        const pickApprover = (preferredTitle: string, level: 1 | 2 | 3) => {
          const exact = candRows.find((r) => r.title_id === preferredTitle);
          if (exact) {
            usedCodes.add(exact.code);
            return { code: exact.code, name: exact.name };
          }
          const unused = candRows.find((r) => !usedCodes.has(r.code));
          if (unused) {
            usedCodes.add(unused.code);
            return { code: unused.code, name: unused.name };
          }
          return { code: `CAP_${level}`, name: `Quản lý duyệt cấp ${level}` };
        };
        for (const [level, titleId] of [
          [1, 'title-approver1'],
          [2, 'title-approver2'],
          [3, 'title-approver3'],
        ] as const) {
          const chosen = pickApprover(titleId, level);
          await c.query('INSERT INTO ot_approval_steps(order_id, level, approver_code, approver_name) VALUES ($1,$2,$3,$4)',
            [id, level, chosen.code, chosen.name]);
        }
      }
      for (const [i, w] of workers.entries()) {
        await c.query('INSERT INTO ot_workers(order_id, employee_code, employee_name, department, sort_order) VALUES ($1,$2,$3,$4,$5)',
          [id, w.code, w.name, w.dept, i]);
      }
      await audit(c, u.employeeCode, 'ot.create', id, { numericId, date: b.date, workers: workers.length });
      return (await getOrder(c, id))!;
    });
    reply.status(201);
    return { ok: true, order, message: `Đã lập phiếu tăng ca #${order.numericId}.` };
  });

  // ---------- PUT /api/ot/orders/:id ----------
  app.put('/ot/orders/:id', {
    onRequest: [app.requirePerm('ot:create')],
    schema: { tags: ['OT'], summary: 'Sửa phiếu (chỉ khi CHƯA DUYỆT; giữ chữ ký của công nhân cũ)', security: auth, params: z.object({ id: z.string() }), body: OrderBody },
  }, async (req) => {
    const u = req.auth;
    const b = req.body;
    const order = await tx(pool, async (c) => {
      const cur = await getOrder(c, req.params.id, true);
      if (!cur) throw notFound('OT_NOT_FOUND', 'Không tìm thấy phiếu tăng ca.');
      if (cur.status === 'approved') throw conflict('OT_ALREADY_APPROVED', 'Phiếu đã được duyệt nên không thể chỉnh sửa.');
      const workers = await validateInput(c, u, b);
      await c.query(
        `UPDATE ot_orders SET date = $2, display_date = $3, ot_shift = $4, ot_time_text = $5, remark = $6, group_name = $7 WHERE id = $1`,
        [cur.id, b.date, otDisplayDate(b.date), b.otShift, b.otTimeText, b.remark || `Đăng ký tăng ca nhóm ${b.group}`, b.group],
      );
      const prev = new Map(cur.workers.map((w: any) => [w.employeeCode, w]));
      await c.query('DELETE FROM ot_workers WHERE order_id = $1', [cur.id]);
      for (const [i, w] of workers.entries()) {
        const old: any = prev.get(w.code);
        await c.query(
          `INSERT INTO ot_workers(order_id, employee_code, employee_name, department, signed, signed_at, signed_by_code, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [cur.id, w.code, w.name, w.dept, old?.signed ?? false, old?.signedAt ?? null, old?.signedByCode ?? null, i],
        );
      }
      await audit(c, u.employeeCode, 'ot.update', cur.id, { date: b.date, workers: workers.length });
      return (await getOrder(c, cur.id))!;
    });
    return { ok: true, order, message: `Đã cập nhật phiếu #${order.numericId}.` };
  });

  // ---------- DELETE /api/ot/orders/:id ----------
  app.delete('/ot/orders/:id', {
    onRequest: [app.requirePerm('ot:create')],
    schema: { tags: ['OT'], summary: 'Xóa phiếu (phiếu đã duyệt chỉ Quản trị nhân sự mới xóa được)', security: auth, params: z.object({ id: z.string() }) },
  }, async (req) => {
    const u = req.auth;
    return tx(pool, async (c) => {
      const cur = await getOrder(c, req.params.id, true);
      if (!cur) throw notFound('OT_NOT_FOUND', 'Không tìm thấy phiếu tăng ca.');
      if (cur.status === 'approved' && !u.permissions.has('admin:hr')) {
        throw conflict('OT_ALREADY_APPROVED', 'Phiếu đã được duyệt. Chỉ Quản trị nhân sự mới được xóa.');
      }
      await c.query('DELETE FROM ot_orders WHERE id = $1', [cur.id]);
      await audit(c, u.employeeCode, 'ot.delete', cur.id, { numericId: cur.numericId, status: cur.status });
      return { ok: true, message: `Đã xóa phiếu #${cur.numericId}.` };
    });
  });

  // ---------- POST /api/ot/orders/:id/workers/:workerCode/confirm ----------
  app.post('/ot/orders/:id/workers/:workerCode/confirm', {
    onRequest: [app.requirePerm('ot:view')],
    schema: {
      tags: ['OT'], summary: 'Công nhân ký xác nhận bằng PIN (tổ trưởng / nhân sự có thể ký hộ)', security: auth,
      params: z.object({ id: z.string(), workerCode: z.string() }),
      body: z.object({ pin: z.string().max(32) }),
    },
  }, async (req) => {
    const u = req.auth;
    const workerCode = req.params.workerCode.toUpperCase();
    return tx(pool, async (c) => {
      const order = await visibleOrder(u, req.params.id, true, c);
      const worker: any = order.workers.find((w: any) => w.employeeCode === workerCode);
      if (!worker) throw notFound('WORKER_NOT_IN_ORDER', `Nhân viên ${workerCode} không có trong phiếu này.`);
      const isSelf = workerCode === u.employeeCode;
      if (!isSelf && !u.permissions.has('ot:create') && !u.permissions.has('admin:hr')) {
        throw forbidden('CANNOT_SIGN_FOR_OTHERS', 'Bạn chỉ được ký xác nhận cho chính mình.');
      }
      if (order.status === 'approved') throw conflict('OT_ALREADY_APPROVED', 'Phiếu đã duyệt, không cần ký thêm.');
      const pin = req.body.pin.trim();
      if (pin.length < 3) throw unprocessable('PIN_INVALID', 'Mã PIN phải có ít nhất 3 ký tự.');
      if (cfg.pinCheck === 'strict') {
        const row = (await c.query('SELECT pin_hash FROM employees WHERE code = $1', [workerCode])).rows[0];
        if (!row || !(await verifySecret(pin, row.pin_hash))) {
          throw unprocessable('PIN_WRONG', `Mã PIN của ${worker.employeeName} không đúng.`);
        }
      }
      if (worker.signed) return { ok: true, alreadySigned: true, order, message: `${worker.employeeName} đã ký trước đó.` };
      await c.query(
        'UPDATE ot_workers SET signed = true, signed_at = $3, signed_by_code = $4 WHERE order_id = $1 AND employee_code = $2',
        [order.id, workerCode, vnHHmm(clock()), u.employeeCode],
      );
      await audit(c, u.employeeCode, 'ot.confirm_worker', order.id, { workerCode, onBehalf: !isSelf });
      const updated = (await getOrder(c, order.id))!;
      return { ok: true, alreadySigned: false, order: updated, message: `Đã ký xác nhận cho ${worker.employeeName}.` };
    });
  });

  // ---------- POST /api/ot/orders/:id/approvals/:level ----------
  app.post('/ot/orders/:id/approvals/:level', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['OT'], summary: 'Duyệt 1 cấp (1 | 2 | 3). Đủ 3 cấp → phiếu chuyển "approved"', security: auth,
      params: z.object({ id: z.string(), level: z.coerce.number().int().min(1).max(3) }),
      body: z.object({}).passthrough().optional(),
    },
  }, async (req) => {
    const u = req.auth;
    const level = req.params.level;
    return tx(pool, async (c) => {
      const order = await getOrder(c, req.params.id, true);
      if (!order) throw notFound('OT_NOT_FOUND', 'Không tìm thấy phiếu tăng ca.');
      const step: any = order.approvals.find((a: any) => a.level === level);
      if (!step) throw notFound('LEVEL_NOT_FOUND', `Phiếu không có cấp duyệt ${level}.`);
      if (step.approved) throw conflict('LEVEL_ALREADY_APPROVED', `Cấp ${level} đã được duyệt lúc ${step.approvedAt}.`);
      const denied = canApproveLevel(u, order, level);
      if (denied) throw forbidden('CANNOT_APPROVE', denied);
      await c.query(
        'UPDATE ot_approval_steps SET approved = true, approved_at = $3, approved_by_code = $4 WHERE order_id = $1 AND level = $2',
        [order.id, level, vnHHmm(clock()), u.employeeCode],
      );
      const left = Number((await c.query('SELECT count(*) AS n FROM ot_approval_steps WHERE order_id = $1 AND NOT approved', [order.id])).rows[0].n);
      if (left === 0) await c.query("UPDATE ot_orders SET status = 'approved' WHERE id = $1", [order.id]);
      await audit(c, u.employeeCode, 'ot.approve', order.id, { level, completed: left === 0 });
      const updated = (await getOrder(c, order.id))!;
      return {
        ok: true, order: updated,
        message: left === 0 ? `Phiếu #${updated.numericId} đã đủ 3 cấp duyệt — ĐÃ DUYỆT.` : `Đã duyệt cấp ${level}. Còn ${left} cấp chờ duyệt.`,
      };
    });
  });
}
