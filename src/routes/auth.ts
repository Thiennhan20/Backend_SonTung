/**
 * 5.1. Auth, Session, Context & Cài đặt
 */
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requiresPasswordChangeFor } from '../config.js';
import { tx, type Queryable } from '../db.js';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { DEFAULT_PASSWORD } from '../seed/data.js';
import { hashSecret, verifySecret } from '../lib/password.js';
import { effectiveRoleOf, PERMISSION_CATALOG, ROLE_LABELS } from '../lib/rbac.js';
import { buildBootstrapPayload } from '../services/bootstrap.js';
import { sendNotification } from '../services/notifications.js';
import {
  assignmentsAtPosition,
  assignmentsOf,
  audit,
  EMPLOYEE_COLUMNS,
  employeeProfile,
  getEmployee,
  permissionsOf,
  publicEmployee,
  type AuthUser,
  type EmployeeStatus,
  type PublicEmployee,
} from '../services/org.js';
import { auth } from '../schemas.js';

/** Bí danh tài khoản GES → nhân viên 20061501 (spec 5.1) */
const ALIASES: Record<string, string> = { GES: '20061501' };

/** 423 Locked: tài khoản đang bị khóa tạm vì sai mật khẩu nhiều lần */
function accountLocked(until: Date, now: Date) {
  const minutes = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
  return new AppError(423, 'ACCOUNT_LOCKED',
    `Bạn nhập sai mật khẩu nhiều lần nên tài khoản tạm khóa. Vui lòng thử lại sau ${minutes} phút hoặc nhờ bộ phận Nhân sự đặt lại mật khẩu.`,
    { lockedUntil: until.toISOString(), minutes });
}

export async function authRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock, cfg } = app.deps;

  async function resolveIdentifierCode(identifier: string, asBadRequest = false): Promise<{ raw: string; code: string }> {
    const raw = identifier.trim().toUpperCase();
    let code = raw;
    if (ALIASES[raw]) {
      const target = ALIASES[raw];
      if ((await pool.query('SELECT 1 FROM employees WHERE code = $1', [target])).rowCount) {
        code = target;
      }
    }
    // Đăng nhập / tra cứu bằng phần SỐ phía sau mã NV (VD "0108" hoặc "108" → ST0108); mã toàn số vẫn gõ đầy đủ như cũ
    if (/^\d+$/.test(raw) && !(await pool.query('SELECT 1 FROM employees WHERE code = $1', [raw])).rowCount) {
      const matches = (await pool.query<{ code: string }>(
        `SELECT code FROM employees
          WHERE code ~ '^[A-Z]+[0-9]+$'
            AND ltrim(regexp_replace(code, '^[A-Z]+', ''), '0') = ltrim($1, '0')
          ORDER BY code LIMIT 5`,
        [raw],
      )).rows;
      if (matches.length > 1) {
        const msg = `Số "${raw}" trùng với nhiều mã nhân viên (${matches.map((m) => m.code).join(', ')}). Vui lòng nhập mã đầy đủ.`;
        throw asBadRequest ? badRequest('AMBIGUOUS_EMPLOYEE_CODE', msg) : unauthorized('AMBIGUOUS_EMPLOYEE_CODE', msg);
      }
      if (matches.length === 1) code = matches[0].code;
    }
    return { raw, code };
  }

  async function createSessionCore(
    q: Queryable,
    code: string,
    extra: {
      authCode?: string;
      gesAccount?: string;
      deviceId?: string;
      rememberMe?: boolean;
      auditLogin?: boolean;
    },
    preloaded?: {
      employee: PublicEmployee;
      themePreference: 'system' | 'light' | 'dark';
      bypassTimeLock: boolean;
      mustChangePassword: boolean;
    },
  ) {
    let employee: PublicEmployee;
    let assignments;
    let permissions;
    let effectiveRole;
    let themePreference: 'system' | 'light' | 'dark';
    let bypassTimeLock: boolean;
    let rawMustChangePassword: boolean;

    if (preloaded) {
      employee = preloaded.employee;
      themePreference = preloaded.themePreference;
      bypassTimeLock = preloaded.bypassTimeLock;
      rawMustChangePassword = preloaded.mustChangePassword;
      [assignments, permissions] = await Promise.all([assignmentsOf(q, [code]), permissionsOf(q, code)]);
      effectiveRole = effectiveRoleOf(permissions);
    } else {
      const profile = await employeeProfile(q, code);
      if (!profile) throw notFound('EMPLOYEE_NOT_FOUND', `Không tìm thấy mã nhân viên ${code}.`);
      employee = profile.employee;
      assignments = profile.assignments;
      permissions = profile.permissions;
      effectiveRole = profile.effectiveRole;
      const settings = (
        await q.query(
          `SELECT us.theme_preference, us.bypass_time_lock, e.must_change_password
             FROM employees e LEFT JOIN user_settings us ON us.employee_code = e.code WHERE e.code = $1`,
          [code],
        )
      ).rows[0];
      themePreference = (settings?.theme_preference ?? 'system') as 'system' | 'light' | 'dark';
      bypassTimeLock = Boolean(settings?.bypass_time_lock ?? false);
      rawMustChangePassword = Boolean(settings?.must_change_password);
    }

    if (employee.status === 'resigned') {
      throw forbidden('EMPLOYEE_RESIGNED', `Tài khoản ${code} hiện ở trạng thái "Đã nghỉ việc" nên không thể đăng nhập.`);
    }
    const primary = assignments.find((a) => a.isPrimary) ?? assignments[0];
    const now = clock();
    const remember = extra.rememberMe ?? true;
    const ttlMs = remember ? cfg.sessionDays * 86_400_000 : 12 * 3_600_000;
    const sessionInsert = q.query(
      `INSERT INTO sessions(employee_code, active_position_id, auth_code, ges_account, device_id, remember_me, logged_in_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [
        code,
        primary?.positionId ?? null,
        extra.authCode ?? '',
        extra.gesAccount ?? '',
        extra.deviceId ?? '',
        remember,
        now,
        new Date(now.getTime() + ttlMs),
      ],
    );
    const [sessionRes] = await Promise.all([
      sessionInsert,
      extra.auditLogin ? audit(q, code, 'auth.login', code, { deviceId: extra.deviceId ?? null }) : Promise.resolve(),
    ]);
    const sessionId = sessionRes.rows[0].id as string;
    const isAdmin = effectiveRole === 'admin' || permissions.includes('admin:hr');
    const mustChangePassword = requiresPasswordChangeFor(cfg.forcePasswordChange, isAdmin) && rawMustChangePassword;
    const token = app.jwt.sign({ sid: sessionId, code }, { expiresIn: Math.floor(ttlMs / 1000) });
    return {
      sessionId,
      payload: {
        ok: true as const,
        token,
        /** true → app phải chuyển ngay sang màn hình Đổi mật khẩu (các API khác trả 403 PASSWORD_CHANGE_REQUIRED) */
        mustChangePassword,
        session: {
          employeeCode: code,
          authCode: extra.authCode ?? '',
          gesAccount: extra.gesAccount ?? '',
          deviceId: extra.deviceId ?? '',
          rememberMe: remember,
          loggedInAt: now.toISOString(),
          activePositionId: primary?.positionId ?? null,
          themePreference,
          bypassTimeLock,
        },
        employee,
        assignments,
        permissionsRevoked: employee.permissionsRevoked,
        permissions,
        effectiveRole,
        roleLabel: ROLE_LABELS[effectiveRole].labelVi,
        permissionDetails: PERMISSION_CATALOG.filter((p) => permissions.includes(p.key)).map((p) => ({
          key: p.key,
          labelVi: p.labelVi,
          descriptionVi: p.descriptionVi,
        })),
      },
    };
  }

  async function createSession(
    q: Queryable,
    code: string,
    extra: { authCode?: string; gesAccount?: string; deviceId?: string; rememberMe?: boolean },
  ) {
    return (await createSessionCore(q, code, extra)).payload;
  }

  // ---------- POST /api/auth/login ----------
  const EMP_COLS_E = EMPLOYEE_COLUMNS.split(', ')
    .map((c) => `e.${c}`)
    .join(', ');

  app.post('/auth/login', {
    schema: {
      tags: ['Auth'],
      summary: 'Đăng nhập bằng mã nhân viên + mật khẩu',
      body: z.object({
        identifier: z.string().min(1).max(64),
        password: z.string().min(1).max(128),
        authCode: z.string().max(64).optional(),
        authPassword: z.string().max(64).optional(),
        gesAccount: z.string().max(64).optional(),
        deviceId: z.string().max(64).optional(),
        rememberMe: z.boolean().optional(),
        includeBootstrap: z.boolean().optional(),
        includeMeals: z.boolean().optional(),
      }),
    },
    config: {
      rateLimit: {
        max: cfg.loginRateLimit,
        timeWindow: '1 minute',
        hook: 'preHandler',
        keyGenerator: (req: any) => `login:${String(req.body?.identifier ?? '').trim().toUpperCase()}`,
      },
    },
  }, async (req) => {
    const b = req.body;
    if (cfg.requireAuthCode && (!cfg.companyAuthCode || b.authCode !== cfg.companyAuthCode)) {
      throw unauthorized('AUTH_CODE_INVALID', 'Mã xác thực công ty (Auth code) không đúng.');
    }
    const { raw, code } = await resolveIdentifierCode(b.identifier);
    const { rows } = await pool.query(
      `SELECT ${EMP_COLS_E}, e.password_hash, e.failed_login_count, e.locked_until, e.must_change_password,
              COALESCE(us.theme_preference, 'system') AS theme_preference,
              COALESCE(us.bypass_time_lock, false) AS bypass_time_lock
         FROM employees e
         LEFT JOIN user_settings us ON us.employee_code = e.code
        WHERE e.code = $1`,
      [code],
    );
    const emp = rows[0];
    if (!emp) throw unauthorized('EMPLOYEE_NOT_FOUND', `Không tìm thấy mã nhân viên "${raw}".`);
    if (emp.status === 'resigned') {
      throw forbidden('EMPLOYEE_RESIGNED', `Tài khoản ${code} hiện ở trạng thái "Đã nghỉ việc" nên không thể đăng nhập.`);
    }
    const now = clock();
    if (emp.locked_until && new Date(emp.locked_until) > now) throw accountLocked(new Date(emp.locked_until), now);
    if (!(await verifySecret(b.password, emp.password_hash))) {
      // Cộng lần sai trong 1 câu UPDATE (an toàn khi nhiều lần thử cùng lúc); đủ số lần → khóa tạm và đếm lại từ 0
      const lockUntil = new Date(now.getTime() + cfg.loginLockMinutes * 60_000);
      const upd = (await pool.query(
        `UPDATE employees SET
           locked_until       = CASE WHEN failed_login_count + 1 >= $2 THEN $3::timestamptz ELSE locked_until END,
           failed_login_count = CASE WHEN failed_login_count + 1 >= $2 THEN 0 ELSE failed_login_count + 1 END
         WHERE code = $1 RETURNING failed_login_count, locked_until`,
        [code, cfg.loginMaxFailed, lockUntil],
      )).rows[0];
      if (upd.failed_login_count === 0) {
        await audit(pool, code, 'auth.locked', code, { minutes: cfg.loginLockMinutes });
        throw accountLocked(new Date(upd.locked_until), now);
      }
      const left = cfg.loginMaxFailed - upd.failed_login_count;
      throw unauthorized('WRONG_PASSWORD',
        `Mật khẩu không đúng. Còn ${left} lần thử, sai tiếp sẽ bị khóa tạm ${cfg.loginLockMinutes} phút.`);
    }
    if (emp.failed_login_count > 0 || emp.locked_until) {
      await pool.query('UPDATE employees SET failed_login_count = 0, locked_until = NULL WHERE code = $1', [code]);
    }
    const employee = publicEmployee(emp);
    const { sessionId, payload } = await createSessionCore(
      pool,
      code,
      { ...b, auditLogin: true },
      {
        employee,
        themePreference: emp.theme_preference,
        bypassTimeLock: emp.bypass_time_lock,
        mustChangePassword: Boolean(emp.must_change_password),
      },
    );

    if (b.includeBootstrap && !payload.mustChangePassword) {
      const authUser: AuthUser = {
        sessionId,
        employeeCode: code,
        employeeName: employee.name,
        status: employee.status as EmployeeStatus,
        activePositionId: payload.session.activePositionId,
        permissionsRevoked: employee.permissionsRevoked,
        permissions: new Set(payload.permissions),
        permissionList: payload.permissions,
        effectiveRole: payload.effectiveRole,
        bypassTimeLock: payload.session.bypassTimeLock,
        themePreference: payload.session.themePreference,
        mustChangePassword: false,
      };
      const bootstrap = await buildBootstrapPayload(app.deps, authUser, {
        includeMeals: b.includeMeals ?? true,
        prefetchedEmployee: employee,
        prefetchedMyAssignments: payload.assignments,
      });
      return { ...payload, bootstrap };
    }
    return payload;
  });

  // ---------- POST /api/auth/forgot-password ----------
  app.post('/auth/forgot-password', {
    schema: {
      tags: ['Auth'],
      summary: 'Gửi yêu cầu đặt lại mật khẩu tới Quản trị / Nhân sự (khi nhân viên quên mật khẩu)',
      body: z.object({
        identifier: z.string().trim().min(1, 'Vui lòng nhập mã nhân viên').max(64),
        note: z.string().trim().max(250).optional().default(''),
      }),
    },
    config: {
      rateLimit: {
        max: cfg.loginRateLimit >= 1000 ? cfg.loginRateLimit : 5,
        timeWindow: '5 minutes',
        hook: 'preHandler',
        keyGenerator: (req: any) => `forgot:${String(req.body?.identifier ?? '').trim().toUpperCase()}`,
      },
    },
  }, async (req) => {
    const { raw, code } = await resolveIdentifierCode(req.body.identifier, true);
    const emp = (
      await pool.query<{
        code: string;
        name: string;
        department: string;
        phone: string;
        status: string;
      }>('SELECT code, name, department, phone, status FROM employees WHERE code = $1', [code])
    ).rows[0];
    if (!emp) {
      throw notFound(
        'EMPLOYEE_NOT_FOUND',
        `Không tìm thấy mã nhân viên "${raw}". Vui lòng kiểm tra lại hoặc liên hệ bộ phận Nhân sự.`,
      );
    }
    if (emp.status === 'resigned') {
      throw forbidden(
        'EMPLOYEE_RESIGNED',
        `Tài khoản ${code} hiện ở trạng thái "Đã nghỉ việc" nên không thể yêu cầu đặt lại mật khẩu.`,
      );
    }

    const adminRows = (
      await pool.query<{ code: string }>(
        `SELECT e.code
           FROM employees e
          WHERE e.status <> 'resigned'
            AND NOT e.permissions_revoked
            AND NOT EXISTS (
              SELECT 1 FROM employee_permission_overrides o
               WHERE o.employee_code = e.code
                 AND o.permission_key = 'admin:hr'
                 AND o.mode = 'revoke'
            )
            AND (
              EXISTS (
                SELECT 1 FROM employee_permission_overrides o
                 WHERE o.employee_code = e.code
                   AND o.permission_key = 'admin:hr'
                   AND o.mode = 'grant'
              )
              OR EXISTS (
                SELECT 1 FROM employee_assignments a
                JOIN job_title_permissions jtp ON jtp.title_id = a.title_id
                 WHERE a.employee_code = e.code
                   AND jtp.permission_key = 'admin:hr'
              )
              OR (
                NOT EXISTS (SELECT 1 FROM employee_assignments a WHERE a.employee_code = e.code)
                AND e.role = 'admin'
              )
            )
          ORDER BY e.code`,
      )
    ).rows;
    const adminCodes = adminRows.map((r) => r.code);
    const otherAdmins = adminCodes.filter((c) => c !== emp.code);
    const targetAdmins = otherAdmins.length > 0 ? otherAdmins : adminCodes;

    if (targetAdmins.length > 0) {
      const noteText = req.body.note.trim();
      const lines = [
        `Nhân viên ${emp.name} (${emp.code})${emp.department ? ` · Bộ phận: ${emp.department}` : ''} báo quên mật khẩu và đề nghị đặt lại về mặc định.`,
        emp.phone ? `SĐT hồ sơ: ${emp.phone}` : '',
        noteText ? `Ghi chú: ${noteText}` : '',
        'Vui lòng vào Quản trị → Nhân sự để bấm "Đặt lại mật khẩu".',
      ].filter(Boolean);
      await sendNotification({
        q: pool,
        title: `Yêu cầu đặt lại mật khẩu: ${emp.code} — ${emp.name}`,
        body: lines.join('\n'),
        category: 'urgent',
        targetType: 'employees',
        targetValue: 'Quản trị / Nhân sự',
        targetEmployeeCodes: targetAdmins,
        isPinned: false,
        senderCode: emp.code,
        senderName: emp.name,
        sendPush: true,
      });
    }

    await audit(pool, emp.code, 'auth.forgot_password', emp.code, {
      notifiedAdmins: targetAdmins.length,
      ...(req.body.note.trim() ? { note: req.body.note.trim() } : {}),
    });

    const selfOnlyAdmin = otherAdmins.length === 0 && adminCodes.includes(emp.code);
    const message = selfOnlyAdmin
      ? `Đã ghi nhận yêu cầu cho ${emp.code} (${emp.name}). Vì đây là tài khoản Quản trị duy nhất, vui lòng liên hệ bộ phận IT để được đặt lại mật khẩu.`
      : targetAdmins.length > 0
        ? `Đã gửi yêu cầu đặt lại mật khẩu cho ${emp.code} (${emp.name}) tới bộ phận Quản trị / Nhân sự.`
        : `Đã ghi nhận yêu cầu cho ${emp.code} (${emp.name}). Vui lòng liên hệ trực tiếp bộ phận Nhân sự / IT để đặt lại mật khẩu.`;

    return {
      ok: true as const,
      employeeCode: emp.code,
      notifiedAdmins: targetAdmins.length,
      message,
    };
  });

  // ---------- POST /api/auth/quick-login (chỉ môi trường test) ----------
  app.post('/auth/quick-login', {
    onRequest: [app.requireTestMode],
    schema: {
      tags: ['Auth'],
      summary: '[TEST] Đăng nhập 1 chạm theo mã nhân viên (không cần mật khẩu)',
      body: z.object({ employeeCode: z.string().min(1).max(32) }),
    },
  }, async (req) => createSession(pool, req.body.employeeCode.trim().toUpperCase(), {}));

  // ---------- POST /api/auth/logout ----------
  app.post('/auth/logout', {
    onRequest: [app.authenticate],
    schema: { tags: ['Auth'], summary: 'Đăng xuất (hủy phiên hiện tại)', security: auth },
  }, async (req) => {
    await pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [req.auth.sessionId]);
    return { ok: true, message: 'Đã đăng xuất.' };
  });

  // ---------- GET /api/auth/me ----------
  app.get('/auth/me', {
    onRequest: [app.authenticate],
    schema: { tags: ['Auth'], summary: 'Thông tin người đang đăng nhập + quyền (kèm nhãn tiếng Việt)', security: auth },
  }, async (req) => meView(req.auth));

  async function meView(u: AuthUser) {
    // Quyền đã có sẵn trong req.auth → chỉ cần lấy hồ sơ + phân công (chạy song song)
    const [employee, assignments] = await Promise.all([getEmployee(pool, u.employeeCode), assignmentsOf(pool, [u.employeeCode])]);
    return {
      ok: true,
      employee: employee!,
      assignments,
      activePositionId: u.activePositionId,
      permissionsRevoked: u.permissionsRevoked,
      permissions: u.permissionList,
      effectiveRole: u.effectiveRole,
      roleLabel: ROLE_LABELS[u.effectiveRole].labelVi,
      permissionDetails: PERMISSION_CATALOG.map((p) => ({
        key: p.key, labelVi: p.labelVi, descriptionVi: p.descriptionVi, granted: u.permissions.has(p.key),
      })),
      settings: { themePreference: u.themePreference, bypassTimeLock: u.bypassTimeLock },
      mustChangePassword:
        requiresPasswordChangeFor(cfg.forcePasswordChange, u.effectiveRole === 'admin' || u.permissions.has('admin:hr')) &&
        u.mustChangePassword,
    };
  }

  // ---------- PATCH /api/auth/active-position ----------
  app.patch('/auth/active-position', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['Auth'], summary: 'Đổi vị trí đang làm việc (nhân viên có nhiều vị trí)', security: auth,
      body: z.object({ positionId: z.string().min(1) }),
    },
  }, async (req) => {
    const { rows } = await pool.query(
      'SELECT 1 FROM employee_assignments WHERE employee_code = $1 AND position_id = $2 LIMIT 1',
      [req.auth.employeeCode, req.body.positionId],
    );
    if (!rows[0]) throw badRequest('POSITION_NOT_ASSIGNED', 'Bạn không được phân công ở vị trí này.');
    await pool.query('UPDATE sessions SET active_position_id = $1 WHERE id = $2', [req.body.positionId, req.auth.sessionId]);
    return { ok: true, activePositionId: req.body.positionId };
  });

  // ---------- PATCH /api/auth/change-password (bổ sung mục 7.1) ----------
  app.patch('/auth/change-password', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['Auth'], summary: 'Đổi mật khẩu đăng nhập', security: auth,
      body: z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(6).max(128) }),
    },
  }, async (req) => {
    const { rows } = await pool.query('SELECT password_hash FROM employees WHERE code = $1', [req.auth.employeeCode]);
    if (!(await verifySecret(req.body.currentPassword, rows[0].password_hash))) {
      throw badRequest('WRONG_PASSWORD', 'Mật khẩu hiện tại không đúng.');
    }
    if (req.body.newPassword === req.body.currentPassword) {
      throw badRequest('NEW_PASSWORD_SAME', 'Mật khẩu mới phải khác mật khẩu hiện tại.');
    }
    if (req.body.newPassword === DEFAULT_PASSWORD) {
      throw badRequest('NEW_PASSWORD_DEFAULT', `Không được dùng mật khẩu mặc định ${DEFAULT_PASSWORD}. Vui lòng chọn mật khẩu khác.`);
    }
    await pool.query(
      'UPDATE employees SET password_hash = $1, must_change_password = false, updated_at = now() WHERE code = $2',
      [await hashSecret(req.body.newPassword), req.auth.employeeCode]);
    await pool.query(
      'UPDATE sessions SET revoked_at = now() WHERE employee_code = $1 AND id <> $2 AND revoked_at IS NULL',
      [req.auth.employeeCode, req.auth.sessionId]);
    await audit(pool, req.auth.employeeCode, 'auth.change_password', req.auth.employeeCode);
    return { ok: true, message: 'Đã đổi mật khẩu.' };
  });

  // ---------- PATCH /api/auth/change-pin (bổ sung mục 7.1) ----------
  app.patch('/auth/change-pin', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['Auth'], summary: 'Đổi mã PIN ký xác nhận tăng ca', security: auth,
      body: z.object({ currentPin: z.string().min(1), newPin: z.string().regex(/^\d{4,6}$/, 'PIN gồm 4–6 chữ số') }),
    },
  }, async (req) => {
    const { rows } = await pool.query('SELECT pin_hash FROM employees WHERE code = $1', [req.auth.employeeCode]);
    if (!(await verifySecret(req.body.currentPin, rows[0].pin_hash))) {
      throw badRequest('WRONG_PIN', 'Mã PIN hiện tại không đúng.');
    }
    await pool.query('UPDATE employees SET pin_hash = $1, updated_at = now() WHERE code = $2',
      [await hashSecret(req.body.newPin), req.auth.employeeCode]);
    await audit(pool, req.auth.employeeCode, 'auth.change_pin', req.auth.employeeCode);
    return { ok: true, message: 'Đã đổi mã PIN.' };
  });

  // ---------- GET /api/positions/:id/members ----------
  app.get('/positions/:id/members', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['Auth'], summary: 'Danh sách thành viên của 1 vị trí (PositionDetailModal)', security: auth,
      params: z.object({ id: z.string() }),
    },
  }, async (req) => {
    const pos = (await pool.query('SELECT * FROM work_positions WHERE id = $1', [req.params.id])).rows[0];
    if (!pos) throw notFound('POSITION_NOT_FOUND', 'Không tìm thấy vị trí công việc.');
    const asg = await assignmentsAtPosition(pool, req.params.id);
    const codes = [...new Set(asg.map((a) => a.employeeCode))];
    const emps = codes.length
      ? (await pool.query('SELECT code, name, card_uid, department, default_shift FROM employees WHERE code = ANY($1)', [codes])).rows
      : [];
    const byCode = new Map(emps.map((e) => [e.code, e]));
    return {
      ok: true,
      position: { id: pos.id, code: pos.code, name: pos.name, department: pos.department, location: pos.location, description: pos.description, isActive: pos.is_active },
      members: asg.map((a) => {
        const e = byCode.get(a.employeeCode);
        return {
          employee: { code: a.employeeCode, name: e?.name, cardUid: e?.card_uid, department: e?.department, defaultShift: e?.default_shift },
          assignment: { id: a.id, employeeCode: a.employeeCode, positionId: a.positionId, titleId: a.titleId, isPrimary: a.isPrimary, assignedAt: a.assignedAt },
          title: a.title,
        };
      }),
    };
  });

  // ---------- PATCH /api/settings/theme ----------
  app.patch('/settings/theme', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['Auth'], summary: 'Lưu giao diện Sáng / Tối', security: auth,
      body: z.object({ themePreference: z.enum(['system', 'light', 'dark']) }),
    },
  }, async (req) => {
    await pool.query(
      `INSERT INTO user_settings(employee_code, theme_preference) VALUES ($1,$2)
       ON CONFLICT (employee_code) DO UPDATE SET theme_preference = EXCLUDED.theme_preference`,
      [req.auth.employeeCode, req.body.themePreference],
    );
    return { ok: true, themePreference: req.body.themePreference };
  });

  // ---------- PATCH /api/settings/test-mode ----------
  app.patch('/settings/test-mode', {
    onRequest: [app.requireTestMode, app.authenticate],
    schema: {
      tags: ['Auth'], summary: '[TEST] Bật/tắt Test Lab: bỏ qua khóa 48h & hạn 08:15', security: auth,
      body: z.object({ bypassTimeLock: z.boolean() }),
    },
  }, async (req) => {
    await tx(pool, async (c) => {
      await c.query(
        `INSERT INTO user_settings(employee_code, bypass_time_lock) VALUES ($1,$2)
         ON CONFLICT (employee_code) DO UPDATE SET bypass_time_lock = EXCLUDED.bypass_time_lock`,
        [req.auth.employeeCode, req.body.bypassTimeLock],
      );
      await audit(c, req.auth.employeeCode, 'settings.test_mode', req.auth.employeeCode, { bypassTimeLock: req.body.bypassTimeLock });
    });
    return { ok: true, bypassTimeLock: req.body.bypassTimeLock };
  });

}
