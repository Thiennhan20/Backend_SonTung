/**
 * 5.4. Quản trị Nhân sự (Admin HR) — mọi API ở đây yêu cầu quyền "Quản trị nhân sự" (admin:hr).
 * Ràng buộc toàn vẹn theo spec mục 3.5:
 *   - Không xóa chính mình; mỗi nhân viên luôn còn ≥ 1 phân công; gỡ phân công chính → đôn cái khác lên chính;
 *   - Không tắt quyền admin:hr trên chức vụ gốc title-admin.
 */
import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requiresPasswordChangeFor } from '../config.js';
import { tx, type Queryable } from '../db.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { hashSecret } from '../lib/password.js';
import { permissionLabel, sortPermissions, type PermissionKey } from '../lib/rbac.js';
import { vnDateIso } from '../lib/time.js';
import { DEFAULT_PASSWORD, DEFAULT_PIN } from '../seed/data.js';
import {
  assignmentsAtPosition, assignmentsOf, audit, EMPLOYEE_COLUMNS, employeeProfile, publicEmployee, syncPrimary, syncPrimaryMany,
  type AssignmentView,
} from '../services/org.js';
import {
  buildEmployeesWorkbookBuffer, importEmployeesFromFile,
} from '../services/excel-employees.js';
import {
  auth, Code, DateIso, EmployeeStatusSchema, GenderSchema, OptionalDateIso, OptionalEmail, OptionalPhone, PermissionKeySchema, RoleSchema,
  ShiftIdSchema, TransferTypeSchema,
} from '../schemas.js';
import { sendNotification } from '../services/notifications.js';

const ADMIN_TITLE_ID = 'title-admin';
const tags = ['Admin'];

function newId(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}${randomInt(1000, 9999)}`;
}

async function uniqueCardUid(q: Queryable): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const uid = `490459${randomInt(0, 10000).toString().padStart(4, '0')}`;
    const { rowCount } = await q.query('SELECT 1 FROM employees WHERE card_uid = $1', [uid]);
    if (!rowCount) return uid;
  }
  return `49${Date.now().toString().slice(-8)}`;
}

function mapPosition(r: any) {
  return {
    id: r.id, code: r.code, name: r.name, department: r.department, location: r.location,
    description: r.description, isActive: r.is_active,
    factoryId: r.factory_id ?? null, factoryName: r.factory_name ?? '', unitName: r.unit_name ?? '',
  };
}

function mapTitle(r: any) {
  return {
    id: r.id, code: r.code, name: r.name, baseRole: r.base_role, description: r.description, isSystem: r.is_system,
    permissions: sortPermissions(r.perms ?? []),
    permissionDetails: sortPermissions(r.perms ?? []).map((k) => ({ key: k, labelVi: permissionLabel(k) })),
    memberCount: Number(r.member_count ?? 0),
  };
}

const TITLE_SQL = `SELECT t.*, ARRAY(SELECT permission_key FROM job_title_permissions WHERE title_id = t.id) AS perms,
    (SELECT count(*) FROM employee_assignments a WHERE a.title_id = t.id) AS member_count FROM job_titles t`;

async function getTitle(q: Queryable, id: string) {
  const r = (await q.query(`${TITLE_SQL} WHERE t.id = $1`, [id])).rows[0];
  if (!r) throw notFound('TITLE_NOT_FOUND', 'Không tìm thấy chức vụ.');
  return mapTitle(r);
}

async function ensureExists(q: Queryable, table: 'work_positions' | 'job_titles' | 'employees', col: string, v: string, code: string, msg: string) {
  const { rowCount } = await q.query(`SELECT 1 FROM ${table} WHERE ${col} = $1`, [v]);
  if (!rowCount) throw notFound(code, msg);
}

const PositionBody = z.object({
  code: Code.describe('Mã vị trí, tự viết hoa'),
  name: z.string().trim().min(1).max(200),
  department: z.string().trim().min(1).max(200),
  location: z.string().trim().max(200).optional().default(''),
  description: z.string().trim().max(1000).optional().default(''),
  isActive: z.boolean().optional(),
  /** Nhà máy chứa vị trí; null / bỏ trống = chưa gắn nhà máy */
  factoryId: z.string().trim().max(100).nullable().optional(),
});

const FactoryBody = z.object({
  code: Code.describe('Mã nhà máy, tự viết hoa'),
  name: z.string().trim().min(1, 'Tên nhà máy không được trống').max(200),
  unitName: z.string().trim().max(200).optional().default(''),
  address: z.string().trim().max(300).optional().default(''),
  description: z.string().trim().max(1000).optional().default(''),
  isActive: z.boolean().optional(),
});

function mapFactory(r: any) {
  return {
    id: r.id, code: r.code, name: r.name, unitName: r.unit_name, address: r.address,
    description: r.description, isActive: r.is_active,
  };
}

/** SELECT vị trí kèm tên nhà máy / đơn vị */
const POSITION_SELECT = `SELECT p.*, f.name AS factory_name, f.unit_name AS unit_name
  FROM work_positions p LEFT JOIN factories f ON f.id = p.factory_id`;

async function assertFactory(q: Queryable, factoryId: string | null | undefined) {
  if (!factoryId) return;
  const r = (await q.query('SELECT is_active FROM factories WHERE id = $1', [factoryId])).rows[0];
  if (!r) throw notFound('FACTORY_NOT_FOUND', 'Không tìm thấy nhà máy.');
}

const TitleBody = z.object({
  code: Code,
  name: z.string().trim().min(1).max(200),
  baseRole: RoleSchema,
  permissions: z.array(PermissionKeySchema).optional().default([]),
  description: z.string().trim().max(1000).optional().default(''),
});

export async function adminRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock, cfg } = app.deps;
  app.addHook('onRequest', app.requirePerm('admin:hr'));

  // =============================== NHÂN VIÊN ===============================
  app.get('/admin/employees', {
    schema: {
      tags, summary: 'Danh sách / tìm nhân viên (mã, tên, SĐT, RFID, vị trí, trạng thái) kèm phân công', security: auth,
      querystring: z.object({
        q: z.string().max(100).optional(),
        status: EmployeeStatusSchema.optional(),
        department: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(5000).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      }),
    },
  }, async (req) => {
    const term = req.query.q?.trim().toLowerCase();
    const params: unknown[] = [];
    const where: string[] = [];
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`e.status = $${params.length}`);
    }
    if (req.query.department?.trim()) {
      params.push(req.query.department.trim());
      where.push(`e.department = $${params.length}`);
    }
    if (term) {
      params.push(`%${term}%`);
      const pIdx = params.length;
      where.push(`(lower(e.code) LIKE $${pIdx} OR lower(e.name) LIKE $${pIdx} OR e.card_uid LIKE $${pIdx} OR e.phone LIKE $${pIdx} OR lower(e.email) LIKE $${pIdx}
        OR EXISTS (SELECT 1 FROM employee_assignments a JOIN work_positions p ON p.id = a.position_id
                   JOIN job_titles t ON t.id = a.title_id
                   WHERE a.employee_code = e.code AND (lower(p.name) LIKE $${pIdx} OR lower(p.code) LIKE $${pIdx} OR lower(t.name) LIKE $${pIdx})))`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number((await pool.query(`SELECT count(*) AS n FROM employees e ${whereSql}`, params)).rows[0].n);
    const limitSql = req.query.limit ? `LIMIT $${params.length + 1} OFFSET $${params.length + 2}` : '';
    const queryParams = req.query.limit ? [...params, req.query.limit, req.query.offset ?? 0] : params;
    const rows = (await pool.query(`SELECT ${EMPLOYEE_COLUMNS} FROM employees e ${whereSql} ORDER BY e.code ${limitSql}`, queryParams)).rows;
    const employees = rows.map(publicEmployee);
    const asg = await assignmentsOf(pool, employees.map((e) => e.code));
    // Nhóm phân công bằng Map O(N) thay vì filter O(N^2) để chịu tải 1.000–5.000 nhân sự mượt mà
    const asgByCode = new Map<string, AssignmentView[]>();
    for (const a of asg) {
      let arr = asgByCode.get(a.employeeCode);
      if (!arr) {
        arr = [];
        asgByCode.set(a.employeeCode, arr);
      }
      arr.push(a);
    }
    return {
      ok: true, total,
      employees: employees.map((e) => ({ ...e, assignments: asgByCode.get(e.code) ?? [] })),
    };
  });

  app.get('/admin/employees/export.xlsx', {
    schema: {
      tags,
      summary: 'Xuất danh sách nhân sự (hoặc file mẫu nhập liệu) ra file Excel .xlsx chuẩn 7 cột',
      security: auth,
      querystring: z.object({
        template: z.enum(['true', 'false', '1', '0']).optional(),
        q: z.string().max(100).optional(),
        status: EmployeeStatusSchema.optional(),
        department: z.string().max(200).optional(),
      }),
    },
  }, async (req, reply) => {
    const templateOnly = req.query.template === 'true' || req.query.template === '1';
    const { buffer, filename } = await buildEmployeesWorkbookBuffer({
      pool,
      templateOnly,
      q: req.query.q,
      status: req.query.status,
      department: req.query.department,
    });
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${filename}"`);
    return buffer;
  });

  app.post('/admin/employees/import', {
    schema: {
      tags,
      summary: 'Nhập hàng loạt nhân sự (~1.000+ người) từ file Excel .xlsx hoặc .csv (hỗ trợ xem trước dryRun)',
      security: auth,
      querystring: z.object({
        dryRun: z.enum(['true', 'false', '1', '0']).optional().default('false'),
        mode: z.enum(['skip_existing', 'upsert']).optional().default('skip_existing'),
        autoCreatePositions: z.enum(['true', 'false', '1', '0']).optional().default('true'),
      }),
    },
  }, async (req) => {
    const file = await req.file();
    if (!file) {
      throw unprocessable('FILE_REQUIRED', 'Vui lòng chọn file Excel (.xlsx hoặc .csv) để tải lên.');
    }
    const buffer = await file.toBuffer();
    return importEmployeesFromFile({
      pool,
      actorCode: req.auth.employeeCode,
      now: clock(),
      forcePasswordChange: cfg.forcePasswordChange,
      fileName: file.filename || 'import.xlsx',
      buffer,
      dryRun: req.query.dryRun === 'true' || req.query.dryRun === '1',
      mode: req.query.mode,
      autoCreatePositions: req.query.autoCreatePositions !== 'false' && req.query.autoCreatePositions !== '0',
    });
  });

  app.get('/admin/employees/:code', {
    schema: { tags, summary: 'Hồ sơ 1 nhân viên + phân công + quyền hiệu lực', security: auth, params: z.object({ code: Code }) },
  }, async (req) => {
    const p = await employeeProfile(pool, req.params.code);
    if (!p) throw notFound('EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${req.params.code}.`);
    return { ok: true, ...p };
  });

  app.post('/admin/employees', {
    schema: {
      tags, summary: 'Thêm nhân viên (≥ 1 phân công; phần tử đầu là vị trí chính; mật khẩu mặc định 123456, PIN 1234)', security: auth,
      body: z.object({
        code: Code,
        name: z.string().trim().min(1, 'Họ tên không được để trống').max(200),
        gender: GenderSchema.optional().default(''),
        status: EmployeeStatusSchema.optional().default('active'),
        phone: OptionalPhone.optional().default(''),
        email: OptionalEmail.optional().default(''),
        dateOfBirth: OptionalDateIso.optional().default(''),
        joinDate: OptionalDateIso.optional().default(''),
        cardUid: z.string().trim().max(32).optional(),
        pin: z.string().trim().min(3).max(32).optional(),
        password: z.string().min(4).max(128).optional(),
        defaultShift: ShiftIdSchema.optional().default('noon'),
        baseSalary: z.coerce.number().min(0).max(500_000_000).optional().default(0),
        allowance: z.coerce.number().min(0).max(500_000_000).optional().default(0),
        otHourlyRate: z.coerce.number().min(0).max(10_000_000).optional().default(0),
        initialAssignments: z.array(z.object({ positionId: z.string(), titleId: z.string() }))
          .min(1, 'Phải chọn ít nhất 1 vị trí + chức vụ'),
      }),
    },
  }, async (req, reply) => {
    const b = req.body;
    if (b.code === 'GES' && (await pool.query("SELECT 1 FROM employees WHERE code = '20061501'")).rowCount) {
      throw conflict('EMPLOYEE_CODE_RESERVED', 'Mã GES là bí danh đăng nhập dành riêng cho tài khoản 20061501.');
    }
    const [pinHash, passwordHash] = await Promise.all([
      hashSecret(b.pin ?? DEFAULT_PIN),
      hashSecret(b.password ?? DEFAULT_PASSWORD),
    ]);
    const result = await tx(pool, async (c) => {
      if ((await c.query('SELECT 1 FROM employees WHERE code = $1', [b.code])).rowCount) {
        throw conflict('EMPLOYEE_CODE_EXISTS', `Mã nhân viên ${b.code} đã tồn tại.`);
      }
      const cardUid = b.cardUid || (await uniqueCardUid(c));
      if ((await c.query('SELECT 1 FROM employees WHERE card_uid = $1', [cardUid])).rowCount) {
        throw conflict('CARD_UID_EXISTS', `Mã thẻ ${cardUid} đã được cấp cho người khác.`);
      }
      const posIds = [...new Set(b.initialAssignments.map((a) => a.positionId))];
      const titleIds = [...new Set(b.initialAssignments.map((a) => a.titleId))];
      const [foundPosRows, foundTitleRows] = await Promise.all([
        c.query('SELECT id FROM work_positions WHERE id = ANY($1)', [posIds]).then((r) => r.rows),
        c.query('SELECT id FROM job_titles WHERE id = ANY($1)', [titleIds]).then((r) => r.rows),
      ]);
      const foundPosSet = new Set(foundPosRows.map((r) => r.id));
      const foundTitleSet = new Set(foundTitleRows.map((r) => r.id));
      const pairs = new Set<string>();
      for (const a of b.initialAssignments) {
        if (!foundPosSet.has(a.positionId)) throw notFound('POSITION_NOT_FOUND', `Không tìm thấy vị trí ${a.positionId}.`);
        if (!foundTitleSet.has(a.titleId)) throw notFound('TITLE_NOT_FOUND', `Không tìm thấy chức vụ ${a.titleId}.`);
        const k = `${a.positionId}|${a.titleId}`;
        if (pairs.has(k)) throw conflict('ASSIGNMENT_EXISTS', 'Danh sách phân công bị trùng (cùng vị trí + chức vụ).');
        pairs.add(k);
      }
      const isAdminNew = Boolean(
        (
          await c.query(
            `SELECT 1 FROM job_titles t
              WHERE t.id = ANY($1)
                AND (t.base_role = 'admin' OR EXISTS (
                  SELECT 1 FROM job_title_permissions jtp
                   WHERE jtp.title_id = t.id AND jtp.permission_key = 'admin:hr'
                ))
              LIMIT 1`,
            [titleIds],
          )
        ).rowCount,
      );
      const mustChange = requiresPasswordChangeFor(cfg.forcePasswordChange, isAdminNew);
      await c.query(
        `INSERT INTO employees(id, code, card_uid, name, gender, status, phone, email, date_of_birth, join_date, pin_hash, password_hash, default_shift, must_change_password, base_salary, allowance, ot_hourly_rate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [`emp-${b.code.toLowerCase()}`, b.code, cardUid, b.name, b.gender, b.status, b.phone, b.email.toLowerCase(),
          b.dateOfBirth || null, b.joinDate || null, pinHash, passwordHash, b.defaultShift, mustChange,
          b.baseSalary, b.allowance, b.otHourlyRate],
      );
      const today = vnDateIso(clock());
      await c.query(
        `INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary, assigned_at)
         SELECT u.id, $1, u.pos_id, u.title_id, u.is_primary, $2::date
           FROM unnest($3::text[], $4::text[], $5::text[], $6::boolean[]) AS u(id, pos_id, title_id, is_primary)`,
        [
          b.code,
          today,
          b.initialAssignments.map(() => newId('asg')),
          b.initialAssignments.map((a) => a.positionId),
          b.initialAssignments.map((a) => a.titleId),
          b.initialAssignments.map((_, i) => i === 0),
        ],
      );
      await syncPrimary(c, b.code);
      await audit(c, req.auth.employeeCode, 'employee.create', b.code, { name: b.name });
      return (await employeeProfile(c, b.code))!;
    });
    reply.status(201);
    return { ok: true, ...result, message: `Đã thêm nhân viên ${b.code} — ${b.name}.` };
  });

  app.put('/admin/employees/:code', {
    schema: {
      tags, summary: 'Sửa thông tin nhân viên (tên, giới tính, tình trạng, SĐT, thẻ, PIN, ca cơm mặc định)', security: auth, params: z.object({ code: Code }),
      body: z.object({
        name: z.string().trim().min(1, 'Họ tên không được để trống').max(200),
        gender: GenderSchema.optional(),
        status: EmployeeStatusSchema.optional(),
        phone: OptionalPhone.optional(),
        email: OptionalEmail.optional(),
        dateOfBirth: OptionalDateIso.optional(),
        joinDate: OptionalDateIso.optional(),
        cardUid: z.string().trim().min(1).max(32).optional(),
        pin: z.string().trim().min(3).max(32).optional(),
        defaultShift: ShiftIdSchema.optional(),
        baseSalary: z.coerce.number().min(0).max(500_000_000).optional(),
        allowance: z.coerce.number().min(0).max(500_000_000).optional(),
        otHourlyRate: z.coerce.number().min(0).max(10_000_000).optional(),
      }),
    },
  }, async (req) => {
    const b = req.body;
    const code = req.params.code;
    const nextPinHash = b.pin ? await hashSecret(b.pin) : null;
    return tx(pool, async (c) => {
      await ensureExists(c, 'employees', 'code', code, 'EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${code}.`);
      if (b.cardUid && (await c.query('SELECT 1 FROM employees WHERE card_uid = $1 AND code <> $2', [b.cardUid, code])).rowCount) {
        throw conflict('CARD_UID_EXISTS', `Mã thẻ ${b.cardUid} đã được cấp cho người khác.`);
      }
      await c.query(
        `UPDATE employees SET name = $2, gender = COALESCE($3, gender), status = COALESCE($4, status), phone = COALESCE($5, phone),
           email = COALESCE($6, email),
           date_of_birth = CASE WHEN $7::boolean THEN $8::date ELSE date_of_birth END,
           join_date = CASE WHEN $9::boolean THEN $10::date ELSE join_date END,
           card_uid = COALESCE($11, card_uid), pin_hash = COALESCE($12, pin_hash),
           default_shift = COALESCE($13, default_shift),
           base_salary = COALESCE($14, base_salary),
           allowance = COALESCE($15, allowance),
           ot_hourly_rate = COALESCE($16, ot_hourly_rate),
           updated_at = now() WHERE code = $1`,
        [
          code, b.name, b.gender ?? null, b.status ?? null, b.phone ?? null,
          b.email !== undefined ? b.email.toLowerCase() : null,
          b.dateOfBirth !== undefined, b.dateOfBirth ? b.dateOfBirth : null,
          b.joinDate !== undefined, b.joinDate ? b.joinDate : null,
          b.cardUid ?? null, nextPinHash, b.defaultShift ?? null,
          b.baseSalary ?? null, b.allowance ?? null, b.otHourlyRate ?? null,
        ],
      );
      if (b.status === 'resigned') {
        await c.query('UPDATE sessions SET revoked_at = now() WHERE employee_code = $1 AND revoked_at IS NULL', [code]);
      }
      await audit(c, req.auth.employeeCode, 'employee.update', code, { name: b.name, status: b.status, pinChanged: !!b.pin });
      return { ok: true, ...(await employeeProfile(c, code))!, message: `Đã cập nhật nhân viên ${code}.` };
    });
  });

  app.post('/admin/employees/:code/reset-password', {
    schema: { tags, summary: 'Đặt lại mật khẩu về mặc định 123456 (khi nhân viên quên)', security: auth, params: z.object({ code: Code }) },
  }, async (req) => {
    const code = req.params.code;
    const prof = await employeeProfile(pool, code);
    if (!prof) throw notFound('EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${code}.`);
    const isAdminTarget =
      prof.effectiveRole === 'admin' ||
      prof.permissions.includes('admin:hr') ||
      prof.employee.role === 'admin';
    const mustChange = requiresPasswordChangeFor(cfg.forcePasswordChange, isAdminTarget);
    // Đặt lại mật khẩu cũng mở khóa tạm (nếu đang bị khóa vì sai nhiều lần)
    await pool.query(
      `UPDATE employees SET password_hash = $2, must_change_password = $3, failed_login_count = 0, locked_until = NULL,
         updated_at = now() WHERE code = $1`,
      [code, await hashSecret(DEFAULT_PASSWORD), mustChange]);
    await pool.query('UPDATE sessions SET revoked_at = now() WHERE employee_code = $1 AND revoked_at IS NULL', [code]);
    await audit(pool, req.auth.employeeCode, 'employee.reset_password', code);
    return { ok: true, message: `Đã đặt lại mật khẩu của ${code} về ${DEFAULT_PASSWORD}. Nhân viên cần đăng nhập lại${mustChange ? ' và đổi mật khẩu mới' : ''}.` };
  });

  app.delete('/admin/employees/:code', {
    schema: { tags, summary: 'Xóa nhân viên (không được tự xóa chính mình)', security: auth, params: z.object({ code: Code }) },
  }, async (req) => {
    const code = req.params.code;
    if (code === req.auth.employeeCode) {
      throw conflict('CANNOT_DELETE_SELF', 'Bạn không thể xóa chính tài khoản đang đăng nhập.');
    }
    return tx(pool, async (c) => {
      const r = (await c.query('DELETE FROM employees WHERE code = $1 RETURNING name', [code])).rows[0];
      if (!r) throw notFound('EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${code}.`);
      await audit(c, req.auth.employeeCode, 'employee.delete', code, { name: r.name });
      return { ok: true, message: `Đã xóa nhân viên ${code} — ${r.name}.` };
    });
  });

  app.post('/admin/employees/:code/revoke-permissions', {
    schema: {
      tags,
      summary: 'Thu hồi toàn bộ phân quyền của 1 user (vẫn giữ tài khoản & toàn bộ lịch sử)',
      security: auth,
      params: z.object({ code: Code }),
    },
  }, async (req) => {
    const code = req.params.code;
    if (code === req.auth.employeeCode) {
      throw conflict('CANNOT_REVOKE_SELF', 'Bạn không thể tự thu hồi quyền của chính tài khoản đang đăng nhập.');
    }
    return tx(pool, async (c) => {
      await ensureExists(c, 'employees', 'code', code, 'EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${code}.`);
      await c.query('UPDATE employees SET permissions_revoked = true, updated_at = now() WHERE code = $1', [code]);
      await c.query('DELETE FROM employee_permission_overrides WHERE employee_code = $1', [code]);
      await audit(c, req.auth.employeeCode, 'employee.revoke_permissions', code);
      return {
        ok: true,
        ...(await employeeProfile(c, code))!,
        message: `Đã thu hồi toàn bộ quyền thao tác của ${code} (vẫn giữ nguyên tài khoản & lịch sử).`,
      };
    });
  });

  app.post('/admin/employees/:code/restore-permissions', {
    schema: {
      tags,
      summary: 'Khôi phục phân quyền theo chức vụ cho 1 user',
      security: auth,
      params: z.object({ code: Code }),
      querystring: z.object({ clearOverrides: z.enum(['true', 'false', '1', '0']).optional() }),
    },
  }, async (req) => {
    const code = req.params.code;
    const clearOverrides = req.query.clearOverrides !== 'false' && req.query.clearOverrides !== '0';
    return tx(pool, async (c) => {
      await ensureExists(c, 'employees', 'code', code, 'EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${code}.`);
      await c.query('UPDATE employees SET permissions_revoked = false, updated_at = now() WHERE code = $1', [code]);
      if (clearOverrides) {
        await c.query('DELETE FROM employee_permission_overrides WHERE employee_code = $1', [code]);
      }
      await audit(c, req.auth.employeeCode, 'employee.restore_permissions', code, { clearOverrides });
      return {
        ok: true,
        ...(await employeeProfile(c, code))!,
        message: `Đã khôi phục phân quyền cho ${code}.`,
      };
    });
  });

  app.put('/admin/employees/:code/permissions', {
    schema: {
      tags,
      summary: 'Cập nhật phân quyền riêng theo từng user (bật/tắt quyền ghi đè hoặc khóa quyền)',
      security: auth,
      params: z.object({ code: Code }),
      body: z.object({
        grants: z.array(PermissionKeySchema).optional().default([]),
        revokes: z.array(PermissionKeySchema).optional().default([]),
        permissionsRevoked: z.boolean().optional(),
      }),
    },
  }, async (req) => {
    const code = req.params.code;
    const b = req.body;
    if (code === req.auth.employeeCode && (b.permissionsRevoked || b.revokes.includes('admin:hr'))) {
      throw conflict('CANNOT_REVOKE_SELF', 'Bạn không thể tự tắt quyền "Quản trị nhân sự" của chính mình.');
    }
    return tx(pool, async (c) => {
      await ensureExists(c, 'employees', 'code', code, 'EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${code}.`);
      if (b.permissionsRevoked !== undefined) {
        await c.query('UPDATE employees SET permissions_revoked = $2, updated_at = now() WHERE code = $1', [code, b.permissionsRevoked]);
      }
      const revokeSet = new Set(b.revokes);
      const grantList = [...new Set(b.grants)].filter((k) => !revokeSet.has(k));
      const revokeList = [...revokeSet];
      await c.query('DELETE FROM employee_permission_overrides WHERE employee_code = $1', [code]);
      const allPerms = [...grantList, ...revokeList];
      const allModes = [...grantList.map(() => 'grant'), ...revokeList.map(() => 'revoke')];
      if (allPerms.length > 0) {
        await c.query(
          `INSERT INTO employee_permission_overrides(employee_code, permission_key, mode, updated_by)
           SELECT $1, u.perm, u.mode, $4
             FROM unnest($2::text[], $3::text[]) AS u(perm, mode)`,
          [code, allPerms, allModes, req.auth.employeeCode],
        );
      }
      await audit(c, req.auth.employeeCode, 'employee.set_permissions', code, {
        grants: grantList,
        revokes: revokeList,
        permissionsRevoked: b.permissionsRevoked,
      });
      return {
        ok: true,
        ...(await employeeProfile(c, code))!,
        message: `Đã lưu cấu hình phân quyền cho ${code}.`,
      };
    });
  });

  // =============================== LUÂN CHUYỂN NHÂN SỰ THEO BỘ PHẬN ===============================
  app.get('/admin/transfers', {
    schema: {
      tags,
      summary: 'Lịch sử luân chuyển nhân sự theo bộ phận / vị trí',
      security: auth,
      querystring: z.object({
        employeeCode: Code.optional(),
        department: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional().default(100),
      }),
    },
  }, async (req) => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (req.query.employeeCode) {
      params.push(req.query.employeeCode);
      where.push(`employee_code = $${params.length}`);
    }
    if (req.query.department?.trim()) {
      params.push(req.query.department.trim());
      where.push(`(lower(from_department) = lower($${params.length}) OR lower(to_department) = lower($${params.length}))`);
    }
    params.push(req.query.limit);
    const { rows } = await pool.query(
      `SELECT * FROM employee_transfers ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY effective_date DESC, created_at DESC LIMIT $${params.length}`,
      params,
    );
    return {
      ok: true,
      transfers: rows.map((r) => ({
        id: r.id,
        employeeCode: r.employee_code,
        employeeName: r.employee_name,
        transferType: r.transfer_type,
        fromFactory: r.from_factory ?? '',
        toFactory: r.to_factory ?? '',
        fromDepartment: r.from_department,
        fromPositionId: r.from_position_id,
        fromPositionName: r.from_position_name,
        fromTitleId: r.from_title_id,
        fromTitleName: r.from_title_name,
        toDepartment: r.to_department,
        toPositionId: r.to_position_id,
        toPositionName: r.to_position_name,
        toTitleId: r.to_title_id,
        toTitleName: r.to_title_name,
        effectiveDate: r.effective_date,
        reason: r.reason,
        createdByCode: r.created_by_code,
        createdByName: r.created_by_name,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    };
  });

  app.post('/admin/transfers', {
    schema: {
      tags,
      summary: 'Luân chuyển 1 hoặc nhiều nhân sự sang bộ phận / vị trí khác (lưu lịch sử & thông báo)',
      security: auth,
      body: z.object({
        employeeCodes: z.array(Code).min(1, 'Phải chọn ít nhất 1 nhân viên').max(500),
        transferType: TransferTypeSchema.optional().default('transfer'),
        toPositionId: z.string().min(1).optional(),
        /** Nhà máy đích: khi chọn theo Bộ phận thì chỉ tìm / tạo vị trí trong nhà máy này */
        toFactoryId: z.string().min(1).optional(),
        toDepartment: z.string().trim().min(1).max(200).optional(),
        toPositionName: z.string().trim().min(1).max(200).optional(),
        toTitleId: z.string().min(1).optional(),
        makePrimary: z.boolean().optional().default(true),
        effectiveDate: DateIso.optional(),
        reason: z.string().trim().max(500).optional().default(''),
        notifyEmployees: z.boolean().optional().default(true),
      }),
    },
  }, async (req, reply) => {
    const b = req.body;
    const codes = [...new Set(b.employeeCodes)];
    const effectiveDate = b.effectiveDate ?? vnDateIso(clock());

    const result = await tx(pool, async (c) => {
      let targetPos: { id: string; code: string; name: string; department: string; factory_name?: string | null } | undefined;
      if (b.toFactoryId) {
        const fac = (await c.query('SELECT is_active FROM factories WHERE id = $1', [b.toFactoryId])).rows[0];
        if (!fac) throw notFound('FACTORY_NOT_FOUND', 'Không tìm thấy nhà máy đích.');
        if (!fac.is_active) throw unprocessable('FACTORY_INACTIVE', 'Nhà máy đích đang Tạm ngưng, không thể luân chuyển tới.');
      }
      if (b.toPositionId) {
        targetPos = (
          await c.query(
            `SELECT p.id, p.code, p.name, p.department, p.factory_id, f.name AS factory_name
               FROM work_positions p LEFT JOIN factories f ON f.id = p.factory_id WHERE p.id = $1`,
            [b.toPositionId],
          )
        ).rows[0];
        if (!targetPos) throw notFound('POSITION_NOT_FOUND', 'Không tìm thấy vị trí đích.');
        if (b.toFactoryId && (targetPos as any).factory_id !== b.toFactoryId) {
          throw unprocessable('POSITION_FACTORY_MISMATCH', `Vị trí ${targetPos.name} không thuộc nhà máy đã chọn.`);
        }
      } else if (b.toDepartment) {
        const deptName = b.toDepartment.trim();
        const desiredPosName = b.toPositionName?.trim() || `Nhân viên ${deptName}`;
        targetPos = (
          await c.query(
            `SELECT p.id, p.code, p.name, p.department, f.name AS factory_name
               FROM work_positions p LEFT JOIN factories f ON f.id = p.factory_id
              WHERE lower(btrim(p.department)) = lower(btrim($1))
                AND ($2::text = '' OR lower(btrim(p.name)) = lower(btrim($2)))
                AND ($3::text IS NULL OR p.factory_id = $3)
              ORDER BY p.is_active DESC, p.id LIMIT 1`,
            [deptName, b.toPositionName?.trim() ?? '', b.toFactoryId ?? null],
          )
        ).rows[0];
        if (!targetPos) {
          const baseCode = `DEPT-${deptName
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/đ/g, 'd')
            .replace(/Đ/g, 'D')
            .replace(/[^a-zA-Z0-9]+/g, '')
            .toUpperCase()
            .slice(0, 14) || 'POS'}-${randomInt(100, 999)}`;
          const posId = newId('pos');
          await c.query(
            `INSERT INTO work_positions(id, code, name, department, location, description, is_active, factory_id)
             VALUES ($1,$2,$3,$4,$5,$6,true,$7)`,
            [posId, baseCode, desiredPosName, deptName, deptName, `Khởi tạo khi luân chuyển sang ${deptName}`, b.toFactoryId ?? null],
          );
          targetPos = (
            await c.query(
              `SELECT p.id, p.code, p.name, p.department, f.name AS factory_name
                 FROM work_positions p LEFT JOIN factories f ON f.id = p.factory_id WHERE p.id = $1`,
              [posId],
            )
          ).rows[0];
        }
      } else {
        throw unprocessable('TARGET_REQUIRED', 'Vui lòng chọn Bộ phận hoặc Vị trí công việc đích để luân chuyển.');
      }

      const titlesRows = (await c.query('SELECT id, name FROM job_titles')).rows;
      const titleNameMap = new Map<string, string>(titlesRows.map((t) => [t.id, t.name]));
      if (b.toTitleId && !titleNameMap.has(b.toTitleId)) {
        throw notFound('TITLE_NOT_FOUND', 'Không tìm thấy chức vụ đích.');
      }

      const empRows = (
        await c.query('SELECT code, name, department, team, title FROM employees WHERE code = ANY($1)', [codes])
      ).rows;
      const empMap = new Map(empRows.map((e) => [e.code, e]));
      const missing = codes.filter((x) => !empMap.has(x));
      if (missing.length) throw unprocessable('EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên: ${missing.join(', ')}.`);

      // Nạp sẵn toàn bộ phân công + vị trí + nhà máy + chức vụ của nhóm nhân sự (1 truy vấn thay vì N truy vấn)
      const curRows = (
        await c.query(
          `SELECT a.id, a.employee_code, a.position_id, a.title_id, a.is_primary,
                  p.name AS p_name, p.department AS p_dept, t.name AS t_name, COALESCE(f.name, '') AS f_name
             FROM employee_assignments a
             JOIN work_positions p ON p.id = a.position_id
             LEFT JOIN factories f ON f.id = p.factory_id
             JOIN job_titles t ON t.id = a.title_id
            WHERE a.employee_code = ANY($1)
            ORDER BY a.employee_code, a.is_primary DESC, a.assigned_at, a.id`,
          [codes],
        )
      ).rows;
      const asgByEmp = new Map<string, any[]>();
      for (const row of curRows) {
        let list = asgByEmp.get(row.employee_code);
        if (!list) {
          list = [];
          asgByEmp.set(row.employee_code, list);
        }
        list.push(row);
      }

      const samePlace = codes.filter((code) => {
        const mine = asgByEmp.get(code) ?? [];
        const primary = mine.find((a) => a.is_primary) ?? mine[0];
        const titleId = b.toTitleId ?? primary?.title_id ?? 'title-worker';
        if (b.transferType === 'transfer') {
          return !!primary && primary.position_id === targetPos!.id && primary.title_id === titleId;
        }
        return mine.some((a) => a.position_id === targetPos!.id && a.title_id === titleId);
      });
      if (samePlace.length) {
        throw unprocessable(
          'ALREADY_AT_TARGET',
          `${samePlace.join(', ')} đang làm tại ${targetPos!.name} (${targetPos!.department}) với chức vụ này rồi. Hãy bỏ chọn hoặc chọn nơi khác.`,
          { employeeCodes: samePlace },
        );
      }

      const clearPrimaryCodes: string[] = [];
      const promoteTargetIds: string[] = [];
      const deleteAsgIds: string[] = [];
      const updatePrimaryRows: { id: string; posId: string; titleId: string }[] = [];
      const insertAsgRows: { id: string; code: string; posId: string; titleId: string; isPrimary: boolean }[] = [];
      const transferRecords: {
        id: string;
        code: string;
        empName: string;
        fromDept: string;
        fromPosId: string | null;
        fromPosName: string;
        fromTitleId: string | null;
        fromTitleName: string;
        toTitleId: string;
        toTitleName: string;
        fromFactory: string;
      }[] = [];

      for (const code of codes) {
        const emp = empMap.get(code)!;
        const asgRows = asgByEmp.get(code) ?? [];
        const primary = asgRows[0];
        const targetTitleId = b.toTitleId ?? primary?.title_id ?? 'title-worker';
        const targetTitleName = titleNameMap.get(targetTitleId) ?? 'Công nhân / Nhân viên';
        const existingTarget = asgRows.find(
          (a) => a.position_id === targetPos!.id && a.title_id === targetTitleId,
        );

        if (b.transferType === 'transfer') {
          if (existingTarget) {
            if (!existingTarget.is_primary) {
              clearPrimaryCodes.push(code);
              promoteTargetIds.push(existingTarget.id);
            }
            if (primary && primary.id !== existingTarget.id) {
              deleteAsgIds.push(primary.id);
            }
          } else if (primary) {
            updatePrimaryRows.push({ id: primary.id, posId: targetPos!.id, titleId: targetTitleId });
          } else {
            insertAsgRows.push({
              id: newId('asg'),
              code,
              posId: targetPos!.id,
              titleId: targetTitleId,
              isPrimary: true,
            });
          }
        } else {
          // Tăng cường / kiêm nhiệm: giữ vị trí cũ
          if (existingTarget) {
            if (b.makePrimary && !existingTarget.is_primary) {
              clearPrimaryCodes.push(code);
              promoteTargetIds.push(existingTarget.id);
            }
          } else {
            const setAsPrimary = b.makePrimary || asgRows.length === 0;
            if (setAsPrimary && asgRows.length > 0) {
              clearPrimaryCodes.push(code);
            }
            insertAsgRows.push({
              id: newId('asg'),
              code,
              posId: targetPos!.id,
              titleId: targetTitleId,
              isPrimary: setAsPrimary,
            });
          }
        }

        transferRecords.push({
          id: newId('trf'),
          code,
          empName: emp.name,
          fromDept: primary?.p_dept ?? emp.department ?? '',
          fromPosId: primary?.position_id ?? null,
          fromPosName: primary?.p_name ?? emp.team ?? '',
          fromTitleId: primary?.title_id ?? null,
          fromTitleName: primary?.t_name ?? emp.title ?? '',
          toTitleId: targetTitleId,
          toTitleName: targetTitleName,
          fromFactory: primary?.f_name ?? '',
        });
      }

      if (clearPrimaryCodes.length > 0) {
        await c.query('UPDATE employee_assignments SET is_primary = false WHERE employee_code = ANY($1)', [
          clearPrimaryCodes,
        ]);
      }
      if (promoteTargetIds.length > 0) {
        await c.query('UPDATE employee_assignments SET is_primary = true, assigned_at = $2::date WHERE id = ANY($1)', [
          promoteTargetIds,
          effectiveDate,
        ]);
      }
      if (deleteAsgIds.length > 0) {
        await c.query('DELETE FROM employee_assignments WHERE id = ANY($1)', [deleteAsgIds]);
      }
      if (updatePrimaryRows.length > 0) {
        await c.query(
          `UPDATE employee_assignments AS a
              SET position_id = u.pos_id, title_id = u.title_id, is_primary = true, assigned_at = $4::date
             FROM unnest($1::text[], $2::text[], $3::text[]) AS u(id, pos_id, title_id)
            WHERE a.id = u.id`,
          [
            updatePrimaryRows.map((x) => x.id),
            updatePrimaryRows.map((x) => x.posId),
            updatePrimaryRows.map((x) => x.titleId),
            effectiveDate,
          ],
        );
      }
      if (insertAsgRows.length > 0) {
        await c.query(
          `INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary, assigned_at)
           SELECT u.id, u.code, u.pos_id, u.title_id, u.is_primary, $6::date
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[])
               AS u(id, code, pos_id, title_id, is_primary)`,
          [
            insertAsgRows.map((x) => x.id),
            insertAsgRows.map((x) => x.code),
            insertAsgRows.map((x) => x.posId),
            insertAsgRows.map((x) => x.titleId),
            insertAsgRows.map((x) => x.isPrimary),
            effectiveDate,
          ],
        );
      }

      await syncPrimaryMany(c, codes);

      const trRows = (
        await c.query(
          `INSERT INTO employee_transfers(
             id, employee_code, employee_name, transfer_type,
             from_department, from_position_id, from_position_name, from_title_id, from_title_name,
             to_department, to_position_id, to_position_name, to_title_id, to_title_name,
             effective_date, reason, created_by_code, created_by_name, from_factory, to_factory
           )
           SELECT u.id, u.code, u.emp_name, $1,
                  u.from_dept, u.from_pos_id, u.from_pos_name, u.from_title_id, u.from_title_name,
                  $2, $3, $4, u.to_title_id, u.to_title_name,
                  $5::date, $6, $7, $8, u.from_factory, $9
             FROM unnest(
               $10::text[], $11::text[], $12::text[],
               $13::text[], $14::text[], $15::text[], $16::text[], $17::text[],
               $18::text[], $19::text[], $20::text[]
             ) AS u(
               id, code, emp_name,
               from_dept, from_pos_id, from_pos_name, from_title_id, from_title_name,
               to_title_id, to_title_name, from_factory
             )
           RETURNING *`,
          [
            b.transferType,
            targetPos!.department,
            targetPos!.id,
            targetPos!.name,
            effectiveDate,
            b.reason,
            req.auth.employeeCode,
            req.auth.employeeName,
            targetPos!.factory_name ?? '',
            transferRecords.map((x) => x.id),
            transferRecords.map((x) => x.code),
            transferRecords.map((x) => x.empName),
            transferRecords.map((x) => x.fromDept),
            transferRecords.map((x) => x.fromPosId),
            transferRecords.map((x) => x.fromPosName),
            transferRecords.map((x) => x.fromTitleId),
            transferRecords.map((x) => x.fromTitleName),
            transferRecords.map((x) => x.toTitleId),
            transferRecords.map((x) => x.toTitleName),
            transferRecords.map((x) => x.fromFactory),
          ],
        )
      ).rows;

      const createdTransfers = trRows.map((trRow) => ({
        id: trRow.id,
        employeeCode: trRow.employee_code,
        employeeName: trRow.employee_name,
        transferType: trRow.transfer_type,
        fromFactory: trRow.from_factory,
        toFactory: trRow.to_factory,
        fromDepartment: trRow.from_department,
        fromPositionName: trRow.from_position_name,
        toDepartment: trRow.to_department,
        toPositionId: trRow.to_position_id,
        toPositionName: trRow.to_position_name,
        toTitleName: trRow.to_title_name,
        effectiveDate: trRow.effective_date,
        reason: trRow.reason,
      }));

      if (b.notifyEmployees) {
        await sendNotification({
          q: c,
          title: b.transferType === 'transfer'
            ? `Điều chuyển sang ${targetPos!.department}`
            : `Tăng cường làm việc tại ${targetPos!.department}`,
          body: `Từ ngày ${effectiveDate}, bạn được phân công tại ${targetPos!.name} (${targetPos!.department}${targetPos!.factory_name ? ` – ${targetPos!.factory_name}` : ''})${b.reason ? `. Lý do: ${b.reason}` : '.'}`,
          category: 'general',
          targetType: 'employees',
          targetEmployeeCodes: codes,
          senderCode: req.auth.employeeCode,
          senderName: req.auth.employeeName,
        });
      }

      await audit(c, req.auth.employeeCode, 'employee.transfer', targetPos!.id, {
        codes,
        transferType: b.transferType,
        toFactory: targetPos!.factory_name ?? '',
        toDepartment: targetPos!.department,
        toPositionName: targetPos!.name,
        effectiveDate,
      });

      return { targetPos: targetPos!, transfers: createdTransfers };
    });

    reply.status(201);
    return {
      ok: true,
      transferredCount: result.transfers.length,
      transfers: result.transfers,
      message: `Đã luân chuyển ${result.transfers.length} nhân sự sang ${result.targetPos.department} (${result.targetPos.name}).`,
    };
  });

  // =============================== PHÂN CÔNG ===============================
  app.post('/admin/assignments', {
    schema: {
      tags, summary: 'Thêm phân công (nhân viên ↔ vị trí ↔ chức vụ)', security: auth,
      body: z.object({ employeeCode: Code, positionId: z.string(), titleId: z.string(), makePrimary: z.boolean().optional().default(false) }),
    },
  }, async (req, reply) => {
    const b = req.body;
    const result = await tx(pool, async (c) => {
      await ensureExists(c, 'employees', 'code', b.employeeCode, 'EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên ${b.employeeCode}.`);
      await ensureExists(c, 'work_positions', 'id', b.positionId, 'POSITION_NOT_FOUND', 'Không tìm thấy vị trí.');
      await ensureExists(c, 'job_titles', 'id', b.titleId, 'TITLE_NOT_FOUND', 'Không tìm thấy chức vụ.');
      const dup = await c.query('SELECT 1 FROM employee_assignments WHERE employee_code = $1 AND position_id = $2 AND title_id = $3',
        [b.employeeCode, b.positionId, b.titleId]);
      if (dup.rowCount) throw conflict('ASSIGNMENT_EXISTS', 'Nhân viên đã có đúng vị trí + chức vụ này.');
      const count = Number((await c.query('SELECT count(*) AS n FROM employee_assignments WHERE employee_code = $1', [b.employeeCode])).rows[0].n);
      const primary = b.makePrimary || count === 0;
      if (primary) await c.query('UPDATE employee_assignments SET is_primary = false WHERE employee_code = $1', [b.employeeCode]);
      const id = newId('asg');
      await c.query(
        'INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary, assigned_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, b.employeeCode, b.positionId, b.titleId, primary, vnDateIso(clock())],
      );
      await syncPrimary(c, b.employeeCode);
      await audit(c, req.auth.employeeCode, 'assignment.create', id, b);
      return { assignmentId: id, ...(await employeeProfile(c, b.employeeCode))! };
    });
    reply.status(201);
    return { ok: true, ...result, message: 'Đã thêm phân công.' };
  });

  app.patch('/admin/employees/:code/primary-assignment/:assignmentId', {
    schema: { tags, summary: 'Đặt 1 phân công làm vị trí chính', security: auth, params: z.object({ code: Code, assignmentId: z.string() }) },
  }, async (req) => {
    const { code, assignmentId } = req.params;
    return tx(pool, async (c) => {
      const r = await c.query('SELECT 1 FROM employee_assignments WHERE id = $1 AND employee_code = $2', [assignmentId, code]);
      if (!r.rowCount) throw notFound('ASSIGNMENT_NOT_FOUND', 'Không tìm thấy phân công của nhân viên này.');
      await c.query('UPDATE employee_assignments SET is_primary = false WHERE employee_code = $1', [code]);
      await c.query('UPDATE employee_assignments SET is_primary = true WHERE id = $1', [assignmentId]);
      await syncPrimary(c, code);
      await audit(c, req.auth.employeeCode, 'assignment.set_primary', assignmentId, { code });
      return { ok: true, ...(await employeeProfile(c, code))!, message: 'Đã đổi vị trí chính.' };
    });
  });

  app.delete('/admin/assignments/:id', {
    schema: { tags, summary: 'Gỡ phân công (chặn nếu nhân viên chỉ còn 1 phân công)', security: auth, params: z.object({ id: z.string() }) },
  }, async (req) => {
    return tx(pool, async (c) => {
      const a = (await c.query('SELECT * FROM employee_assignments WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!a) throw notFound('ASSIGNMENT_NOT_FOUND', 'Không tìm thấy phân công.');
      await c.query('SELECT 1 FROM employees WHERE code = $1 FOR UPDATE', [a.employee_code]);
      const count = Number((await c.query('SELECT count(*) AS n FROM employee_assignments WHERE employee_code = $1', [a.employee_code])).rows[0].n);
      if (count <= 1) {
        throw unprocessable('LAST_ASSIGNMENT', 'Mỗi nhân viên phải còn ít nhất 1 vị trí. Hãy thêm vị trí khác trước khi gỡ vị trí này.');
      }
      await c.query('DELETE FROM employee_assignments WHERE id = $1', [a.id]);
      await syncPrimary(c, a.employee_code);
      await audit(c, req.auth.employeeCode, 'assignment.delete', a.id, { code: a.employee_code, wasPrimary: a.is_primary });
      return { ok: true, ...(await employeeProfile(c, a.employee_code))!, message: 'Đã gỡ phân công.' };
    });
  });

  // =============================== NHÀ MÁY / ĐƠN VỊ ===============================
  app.get('/admin/factories', {
    schema: { tags, summary: 'Danh sách nhà máy kèm số vị trí / số nhân sự', security: auth },
  }, async () => {
    const { rows } = await pool.query(
      `SELECT f.*,
              (SELECT count(*) FROM work_positions p WHERE p.factory_id = f.id) AS position_count,
              (SELECT count(DISTINCT a.employee_code) FROM employee_assignments a
                 JOIN work_positions p ON p.id = a.position_id WHERE p.factory_id = f.id) AS member_count
         FROM factories f ORDER BY f.unit_name, f.code`,
    );
    return {
      ok: true,
      factories: rows.map((r) => ({
        ...mapFactory(r), positionCount: Number(r.position_count), memberCount: Number(r.member_count),
      })),
    };
  });

  app.post('/admin/factories', {
    schema: { tags, summary: 'Thêm nhà máy', security: auth, body: FactoryBody },
  }, async (req, reply) => {
    const b = req.body;
    if ((await pool.query('SELECT 1 FROM factories WHERE code = $1', [b.code])).rowCount) {
      throw conflict('FACTORY_CODE_EXISTS', `Mã nhà máy ${b.code} đã tồn tại.`);
    }
    const id = newId('fac');
    const r = (await pool.query(
      `INSERT INTO factories(id, code, name, unit_name, address, description, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [id, b.code, b.name, b.unitName, b.address, b.description, b.isActive ?? true],
    )).rows[0];
    await audit(pool, req.auth.employeeCode, 'factory.create', id, { code: b.code });
    reply.status(201);
    return { ok: true, factory: mapFactory(r), message: `Đã thêm nhà máy ${b.name}.` };
  });

  app.put('/admin/factories/:id', {
    schema: { tags, summary: 'Sửa nhà máy (Tạm ngưng bằng isActive=false)', security: auth, params: z.object({ id: z.string() }), body: FactoryBody },
  }, async (req) => {
    const b = req.body;
    if ((await pool.query('SELECT 1 FROM factories WHERE code = $1 AND id <> $2', [b.code, req.params.id])).rowCount) {
      throw conflict('FACTORY_CODE_EXISTS', `Mã nhà máy ${b.code} đã tồn tại.`);
    }
    const r = (await pool.query(
      `UPDATE factories SET code = $2, name = $3, unit_name = $4, address = $5, description = $6,
         is_active = COALESCE($7, is_active) WHERE id = $1 RETURNING *`,
      [req.params.id, b.code, b.name, b.unitName, b.address, b.description, b.isActive ?? null],
    )).rows[0];
    if (!r) throw notFound('FACTORY_NOT_FOUND', 'Không tìm thấy nhà máy.');
    await audit(pool, req.auth.employeeCode, 'factory.update', r.id, { code: b.code });
    return { ok: true, factory: mapFactory(r), message: `Đã cập nhật nhà máy ${b.name}.` };
  });

  app.delete('/admin/factories/:id', {
    schema: { tags, summary: 'Xóa nhà máy (chỉ khi không còn vị trí nào)', security: auth, params: z.object({ id: z.string() }) },
  }, async (req) => {
    return tx(pool, async (c) => {
      const n = Number((await c.query('SELECT count(*) AS n FROM work_positions WHERE factory_id = $1', [req.params.id])).rows[0].n);
      if (n > 0) {
        throw conflict('FACTORY_IN_USE', `Nhà máy còn ${n} vị trí / chuyền. Hãy chuyển các vị trí sang nhà máy khác hoặc dùng "Tạm ngưng".`);
      }
      const r = (await c.query('DELETE FROM factories WHERE id = $1 RETURNING code, name', [req.params.id])).rows[0];
      if (!r) throw notFound('FACTORY_NOT_FOUND', 'Không tìm thấy nhà máy.');
      await audit(c, req.auth.employeeCode, 'factory.delete', req.params.id, { code: r.code });
      return { ok: true, message: `Đã xóa nhà máy ${r.name}.` };
    });
  });

  // =============================== VỊ TRÍ ===============================
  app.get('/admin/positions', {
    schema: { tags, summary: 'Danh sách vị trí kèm số lượng & danh sách thành viên', security: auth },
  }, async () => {
    const positions = (await pool.query(`${POSITION_SELECT} ORDER BY f.name NULLS LAST, p.department, p.code`)).rows.map(mapPosition);
    const all = (await pool.query(
      `SELECT a.position_id, a.id AS assignment_id, a.is_primary, a.title_id, t.name AS title_name, e.code, e.name
         FROM employee_assignments a JOIN employees e ON e.code = a.employee_code JOIN job_titles t ON t.id = a.title_id
        ORDER BY e.code`,
    )).rows;
    return {
      ok: true,
      positions: positions.map((p) => {
        const members = all.filter((m) => m.position_id === p.id).map((m) => ({
          employeeCode: m.code, employeeName: m.name, assignmentId: m.assignment_id, titleId: m.title_id,
          titleName: m.title_name, isPrimary: m.is_primary,
        }));
        return { ...p, memberCount: members.length, members };
      }),
    };
  });

  app.post('/admin/positions', {
    schema: { tags, summary: 'Thêm vị trí công việc', security: auth, body: PositionBody },
  }, async (req, reply) => {
    const b = req.body;
    if ((await pool.query('SELECT 1 FROM work_positions WHERE code = $1', [b.code])).rowCount) {
      throw conflict('POSITION_CODE_EXISTS', `Mã vị trí ${b.code} đã tồn tại.`);
    }
    await assertFactory(pool, b.factoryId);
    const id = newId('pos');
    await pool.query(
      `INSERT INTO work_positions(id, code, name, department, location, description, is_active, factory_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, b.code, b.name, b.department, b.location, b.description, b.isActive ?? true, b.factoryId || null],
    );
    const r = (await pool.query(`${POSITION_SELECT} WHERE p.id = $1`, [id])).rows[0];
    await audit(pool, req.auth.employeeCode, 'position.create', id, { code: b.code, factoryId: b.factoryId || null });
    reply.status(201);
    return { ok: true, position: mapPosition(r), message: `Đã thêm vị trí ${b.code}.` };
  });

  app.put('/admin/positions/:id', {
    schema: { tags, summary: 'Sửa vị trí (có thể Tạm ngưng bằng isActive=false)', security: auth, params: z.object({ id: z.string() }), body: PositionBody },
  }, async (req) => {
    const b = req.body;
    return tx(pool, async (c) => {
      if ((await c.query('SELECT 1 FROM work_positions WHERE code = $1 AND id <> $2', [b.code, req.params.id])).rowCount) {
        throw conflict('POSITION_CODE_EXISTS', `Mã vị trí ${b.code} đã tồn tại.`);
      }
      await assertFactory(c, b.factoryId);
      const updated = (await c.query(
        `UPDATE work_positions SET code = $2, name = $3, department = $4, location = $5, description = $6,
           is_active = COALESCE($7, is_active),
           factory_id = CASE WHEN $8::boolean THEN $9 ELSE factory_id END
         WHERE id = $1 RETURNING id`,
        [req.params.id, b.code, b.name, b.department, b.location, b.description, b.isActive ?? null,
          b.factoryId !== undefined, b.factoryId || null],
      )).rows[0];
      if (!updated) throw notFound('POSITION_NOT_FOUND', 'Không tìm thấy vị trí.');
      const r = (await c.query(`${POSITION_SELECT} WHERE p.id = $1`, [updated.id])).rows[0];
      // Đồng bộ lại bộ phận / tên tổ cho những người có vị trí chính tại đây
      const codes = (await c.query('SELECT employee_code FROM employee_assignments WHERE position_id = $1 AND is_primary', [r.id])).rows.map(
        (x) => x.employee_code as string,
      );
      await syncPrimaryMany(c, codes);
      await audit(c, req.auth.employeeCode, 'position.update', r.id, { code: b.code });
      return { ok: true, position: mapPosition(r), message: `Đã cập nhật vị trí ${b.code}.` };
    });
  });

  app.delete('/admin/positions/:id', {
    schema: { tags, summary: 'Xóa vị trí (chỉ khi không còn thành viên)', security: auth, params: z.object({ id: z.string() }) },
  }, async (req) => {
    return tx(pool, async (c) => {
      const n = Number((await c.query('SELECT count(*) AS n FROM employee_assignments WHERE position_id = $1', [req.params.id])).rows[0].n);
      if (n > 0) throw conflict('POSITION_IN_USE', `Vị trí còn ${n} thành viên. Hãy chuyển họ sang vị trí khác hoặc dùng "Tạm ngưng".`);
      const r = (await c.query('DELETE FROM work_positions WHERE id = $1 RETURNING code', [req.params.id])).rows[0];
      if (!r) throw notFound('POSITION_NOT_FOUND', 'Không tìm thấy vị trí.');
      await audit(c, req.auth.employeeCode, 'position.delete', req.params.id, { code: r.code });
      return { ok: true, message: `Đã xóa vị trí ${r.code}.` };
    });
  });

  app.put('/admin/positions/:id/members', {
    schema: {
      tags, summary: 'Gán hàng loạt nhân viên vào vị trí (giữ lại người chỉ có 1 vị trí)', security: auth,
      params: z.object({ id: z.string() }),
      body: z.object({
        selectedCodes: z.array(z.string().trim().min(1)).max(5000),
        titleIdForNew: z.string().describe('Chức vụ gán cho người MỚI được thêm'),
        updateExistingTitle: z.boolean().optional().default(false).describe('true = đổi luôn chức vụ của người đã ở vị trí này'),
      }),
    },
  }, async (req) => {
    const positionId = req.params.id;
    const b = req.body;
    const selected = new Set(b.selectedCodes.map((c) => c.toUpperCase()));
    return tx(pool, async (c) => {
      await ensureExists(c, 'work_positions', 'id', positionId, 'POSITION_NOT_FOUND', 'Không tìm thấy vị trí.');
      await ensureExists(c, 'job_titles', 'id', b.titleIdForNew, 'TITLE_NOT_FOUND', 'Không tìm thấy chức vụ.');
      const known = new Set((await c.query('SELECT code FROM employees WHERE code = ANY($1)', [[...selected]])).rows.map((r) => r.code));
      const missing = [...selected].filter((x) => !known.has(x));
      if (missing.length) throw unprocessable('EMPLOYEE_NOT_FOUND', `Không tìm thấy nhân viên: ${missing.join(', ')}.`);

      const current = await assignmentsAtPosition(c, positionId);
      const currentCodes = new Set(current.map((a) => a.employeeCode));
      const added: string[] = [];
      const removed: string[] = [];
      const kept: { code: string; reason: string }[] = [];
      const today = vnDateIso(clock());
      const touched = new Set<string>();

      const allRelatedCodes = [...new Set([...selected, ...currentCodes])];
      const countRows = allRelatedCodes.length
        ? (
            await c.query(
              'SELECT employee_code, count(*) AS n FROM employee_assignments WHERE employee_code = ANY($1) GROUP BY employee_code',
              [allRelatedCodes],
            )
          ).rows
        : [];
      const countByCode = new Map<string, number>(countRows.map((r) => [r.employee_code, Number(r.n)]));

      const toInsert: { id: string; code: string; isPrimary: boolean }[] = [];
      const toUpdateTitleIds: string[] = [];
      const toRemoveCodes: string[] = [];

      for (const code of selected) {
        if (currentCodes.has(code)) {
          if (b.updateExistingTitle) {
            const existingHere = current.filter((a) => a.employeeCode === code);
            const alreadyHasTarget = existingHere.some((a) => a.titleId === b.titleIdForNew);
            if (!alreadyHasTarget && existingHere.length > 0) {
              const targetAsg = existingHere.find((a) => a.isPrimary) ?? existingHere[0];
              toUpdateTitleIds.push(targetAsg.id);
              touched.add(code);
            }
          }
          continue;
        }
        const has = countByCode.get(code) ?? 0;
        toInsert.push({ id: newId('asg'), code, isPrimary: has === 0 });
        added.push(code);
        touched.add(code);
      }
      for (const code of currentCodes) {
        if (selected.has(code)) continue;
        const total = countByCode.get(code) ?? 0;
        const here = current.filter((a) => a.employeeCode === code).length;
        if (total - here < 1) {
          kept.push({ code, reason: 'Đây là vị trí duy nhất của nhân viên nên được giữ lại.' });
          continue;
        }
        toRemoveCodes.push(code);
        removed.push(code);
        touched.add(code);
      }
      if (toUpdateTitleIds.length > 0) {
        await c.query('UPDATE employee_assignments SET title_id = $2 WHERE id = ANY($1)', [
          toUpdateTitleIds,
          b.titleIdForNew,
        ]);
      }
      if (toInsert.length > 0) {
        await c.query(
          `INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary, assigned_at)
           SELECT u.id, u.code, $1, $2, u.is_primary, $3::date
             FROM unnest($4::text[], $5::text[], $6::boolean[]) AS u(id, code, is_primary)`,
          [
            positionId,
            b.titleIdForNew,
            today,
            toInsert.map((x) => x.id),
            toInsert.map((x) => x.code),
            toInsert.map((x) => x.isPrimary),
          ],
        );
      }
      if (toRemoveCodes.length > 0) {
        await c.query('DELETE FROM employee_assignments WHERE position_id = $1 AND employee_code = ANY($2)', [
          positionId,
          toRemoveCodes,
        ]);
      }
      await syncPrimaryMany(c, [...touched]);
      await audit(c, req.auth.employeeCode, 'position.assign_members', positionId, { added, removed, kept: kept.map((k) => k.code) });
      const members = await assignmentsAtPosition(c, positionId);
      return {
        ok: true, added, removed, kept, members,
        message: `Đã thêm ${added.length}, gỡ ${removed.length}` + (kept.length ? `, giữ lại ${kept.length} người (chỉ có 1 vị trí).` : '.'),
      };
    });
  });

  // =============================== CHỨC VỤ & QUYỀN ===============================
  app.get('/admin/job-titles', {
    schema: { tags, summary: 'Danh sách chức vụ và bộ quyền (kèm nhãn tiếng Việt)', security: auth },
  }, async () => ({
    ok: true,
    jobTitles: (await pool.query(`${TITLE_SQL} ORDER BY t.is_system DESC, t.base_role, t.code`)).rows.map(mapTitle),
  }));

  app.post('/admin/job-titles', {
    schema: { tags, summary: 'Tạo chức vụ mới (không chọn quyền → mặc định Đặt cơm + Xem OT)', security: auth, body: TitleBody },
  }, async (req, reply) => {
    const b = req.body;
    const perms: PermissionKey[] = b.permissions.length ? sortPermissions(b.permissions) : ['meal:order', 'ot:view'];
    const id = newId('title');
    await tx(pool, async (c) => {
      if ((await c.query('SELECT 1 FROM job_titles WHERE code = $1', [b.code])).rowCount) {
        throw conflict('TITLE_CODE_EXISTS', `Mã chức vụ ${b.code} đã tồn tại.`);
      }
      await c.query('INSERT INTO job_titles(id, code, name, base_role, description) VALUES ($1,$2,$3,$4,$5)',
        [id, b.code, b.name, b.baseRole, b.description]);
      if (perms.length > 0) {
        await c.query('INSERT INTO job_title_permissions(title_id, permission_key) SELECT $1, unnest($2::text[])', [id, perms]);
      }
      await audit(c, req.auth.employeeCode, 'title.create', id, { code: b.code, permissions: perms });
    });
    reply.status(201);
    return { ok: true, jobTitle: await getTitle(pool, id), message: `Đã tạo chức vụ ${b.name}.` };
  });

  app.put('/admin/job-titles/:id', {
    schema: { tags, summary: 'Sửa tên / mã / vai trò nền / mô tả chức vụ (quyền sửa bằng API PATCH riêng)', security: auth,
      params: z.object({ id: z.string() }), body: TitleBody.omit({ permissions: true }) },
  }, async (req) => {
    const b = req.body;
    const id = req.params.id;
    return tx(pool, async (c) => {
      const cur = await getTitle(c, id);
      if ((await c.query('SELECT 1 FROM job_titles WHERE code = $1 AND id <> $2', [b.code, id])).rowCount) {
        throw conflict('TITLE_CODE_EXISTS', `Mã chức vụ ${b.code} đã tồn tại.`);
      }
      if (id === ADMIN_TITLE_ID && b.baseRole !== 'admin') {
        throw unprocessable('PROTECTED_TITLE', 'Chức vụ Quản trị gốc phải giữ vai trò nền "admin".');
      }
      await c.query('UPDATE job_titles SET code = $2, name = $3, base_role = $4, description = $5 WHERE id = $1',
        [id, b.code, b.name, b.baseRole, b.description]);
      const holders = (await c.query('SELECT DISTINCT employee_code FROM employee_assignments WHERE title_id = $1 AND is_primary', [id])).rows.map(
        (h) => h.employee_code as string,
      );
      await syncPrimaryMany(c, holders);
      await audit(c, req.auth.employeeCode, 'title.update', id, { from: cur.name, to: b.name });
      return { ok: true, jobTitle: await getTitle(c, id), message: `Đã cập nhật chức vụ ${b.name}.` };
    });
  });

  app.delete('/admin/job-titles/:id', {
    schema: { tags, summary: 'Xóa chức vụ (không xóa được chức vụ gốc hoặc chức vụ đang có người giữ)', security: auth, params: z.object({ id: z.string() }) },
  }, async (req) => {
    return tx(pool, async (c) => {
      const t = await getTitle(c, req.params.id);
      if (t.isSystem) throw unprocessable('PROTECTED_TITLE', `"${t.name}" là chức vụ gốc của hệ thống, không thể xóa.`);
      if (t.memberCount > 0) throw conflict('TITLE_IN_USE', `Còn ${t.memberCount} phân công đang dùng chức vụ này. Hãy đổi chức vụ cho họ trước.`);
      await c.query('DELETE FROM job_titles WHERE id = $1', [t.id]);
      await audit(c, req.auth.employeeCode, 'title.delete', t.id, { code: t.code });
      return { ok: true, message: `Đã xóa chức vụ ${t.name}.` };
    });
  });

  app.patch('/admin/job-titles/:id/permissions', {
    schema: {
      tags, summary: 'Bật/tắt 1 quyền trên chức vụ (gửi enabled để đặt cố định, bỏ trống = đảo trạng thái)', security: auth,
      params: z.object({ id: z.string() }),
      body: z.object({ permission: PermissionKeySchema, enabled: z.boolean().optional() }),
    },
  }, async (req) => {
    const { id } = req.params;
    const { permission } = req.body;
    return tx(pool, async (c) => {
      await c.query('SELECT 1 FROM job_titles WHERE id = $1 FOR UPDATE', [id]);
      const t = await getTitle(c, id);
      const hasIt = t.permissions.includes(permission);
      const enable = req.body.enabled ?? !hasIt;
      if (!enable && id === ADMIN_TITLE_ID && permission === 'admin:hr') {
        throw unprocessable('PROTECTED_PERMISSION', 'Không được tắt quyền "Quản trị nhân sự" trên chức vụ Quản trị gốc — nếu tắt sẽ không còn ai quản trị hệ thống.');
      }
      if (enable && !hasIt) {
        await c.query('INSERT INTO job_title_permissions(title_id, permission_key) VALUES ($1,$2)', [id, permission]);
      } else if (!enable && hasIt) {
        await c.query('DELETE FROM job_title_permissions WHERE title_id = $1 AND permission_key = $2', [id, permission]);
      }
      await audit(c, req.auth.employeeCode, 'title.toggle_permission', id, { permission, enabled: enable });
      return {
        ok: true, jobTitle: await getTitle(c, id), permission, enabled: enable,
        message: `${enable ? 'Đã BẬT' : 'Đã TẮT'} quyền "${permissionLabel(permission)}" cho chức vụ ${t.name}.`,
      };
    });
  });

  // =============================== NHẬT KÝ ===============================
  app.get('/admin/audit-logs', {
    schema: {
      tags, summary: 'Nhật ký thao tác (ai làm gì, lúc nào)', security: auth,
      querystring: z.object({
        limit: z.coerce.number().int().min(1).max(500).optional().default(100),
        actor: z.string().optional(), action: z.string().optional(),
      }),
    },
  }, async (req) => {
    const params: unknown[] = [];
    const where: string[] = [];
    if (req.query.actor) { params.push(req.query.actor.toUpperCase()); where.push(`actor_code = $${params.length}`); }
    if (req.query.action) { params.push(`${req.query.action}%`); where.push(`action LIKE $${params.length}`); }
    params.push(req.query.limit);
    const { rows } = await pool.query(
      `SELECT * FROM audit_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT $${params.length}`, params,
    );
    return { ok: true, logs: rows.map((r) => ({ id: r.id, at: r.at, actorCode: r.actor_code, action: r.action, target: r.target, detail: r.detail })) };
  });
}
