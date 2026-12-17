/**
 * Nghiệp vụ Tổ chức & Phân quyền dùng chung (spec mục 3.1 và 3.5).
 */
import type { Queryable } from '../db.js';
import { effectiveRoleOf, fallbackPermissions, sortPermissions, type PermissionKey, type UserRole } from '../lib/rbac.js';

export interface AuthUser {
  sessionId: string;
  sessionExpiresAtMs?: number;
  employeeCode: string;
  employeeName: string;
  status: EmployeeStatus;
  activePositionId: string | null;
  permissionsRevoked: boolean;
  permissions: Set<string>;
  permissionList: PermissionKey[];
  effectiveRole: UserRole;
  bypassTimeLock: boolean;
  themePreference: 'system' | 'light' | 'dark';
  /** true = phải đổi mật khẩu trước khi dùng các chức năng khác */
  mustChangePassword: boolean;
}

export function has(user: AuthUser, perm: PermissionKey): boolean {
  return user.permissions.has(perm);
}

function resolveEffectivePermissions(
  role: UserRole,
  hasAsg: boolean,
  titlePerms: string[],
  grants: string[],
  revokes: string[],
  permissionsRevoked: boolean,
): PermissionKey[] {
  if (permissionsRevoked) return [];
  const base: string[] = hasAsg ? titlePerms : fallbackPermissions(role);
  const set = new Set<string>(base);
  for (const g of grants) set.add(g);
  for (const r of revokes) set.delete(r);
  return sortPermissions(set);
}

/** 1 câu SQL duy nhất: lấy phiên + quyền hiệu lực + cài đặt → nhanh khi nhiều người dùng cùng lúc. */
export async function loadAuth(q: Queryable, sessionId: string, now: Date): Promise<AuthUser | null> {
  const { rows } = await q.query({
    name: 'load_auth_v2', // prepared statement: PostgreSQL chỉ lập kế hoạch 1 lần cho mỗi kết nối
    text: `SELECT s.id, s.employee_code, s.active_position_id, s.revoked_at, s.expires_at, e.name, e.role, e.status,
            e.must_change_password, e.permissions_revoked,
            COALESCE(us.bypass_time_lock, false) AS bypass, COALESCE(us.theme_preference, 'system') AS theme,
            ARRAY(SELECT DISTINCT jtp.permission_key FROM employee_assignments a
                  JOIN job_title_permissions jtp ON jtp.title_id = a.title_id
                  WHERE a.employee_code = e.code) AS perms,
            EXISTS(SELECT 1 FROM employee_assignments a WHERE a.employee_code = e.code) AS has_asg,
            ARRAY(SELECT permission_key FROM employee_permission_overrides
                  WHERE employee_code = e.code AND mode = 'grant') AS grants,
            ARRAY(SELECT permission_key FROM employee_permission_overrides
                  WHERE employee_code = e.code AND mode = 'revoke') AS revokes
       FROM sessions s
       JOIN employees e ON e.code = s.employee_code
       LEFT JOIN user_settings us ON us.employee_code = e.code
      WHERE s.id = $1`,
    values: [sessionId],
  });
  const r = rows[0];
  const expiresAtMs = new Date(r.expires_at).getTime();
  if (!r || r.revoked_at || expiresAtMs <= now.getTime() || r.status === 'resigned') return null;
  const list = resolveEffectivePermissions(
    r.role,
    !!r.has_asg,
    r.perms ?? [],
    r.grants ?? [],
    r.revokes ?? [],
    !!r.permissions_revoked,
  );
  return {
    sessionId: r.id,
    sessionExpiresAtMs: expiresAtMs,
    employeeCode: r.employee_code,
    employeeName: r.name,
    status: (r.status ?? 'active') as EmployeeStatus,
    activePositionId: r.active_position_id,
    permissionsRevoked: !!r.permissions_revoked,
    permissions: new Set(list),
    permissionList: list,
    effectiveRole: effectiveRoleOf(list),
    bypassTimeLock: r.bypass,
    themePreference: r.theme,
    mustChangePassword: r.must_change_password,
  };
}

export async function permissionsOf(q: Queryable, code: string): Promise<PermissionKey[]> {
  const { rows } = await q.query(
    `SELECT e.role, e.permissions_revoked,
            ARRAY(SELECT DISTINCT jtp.permission_key FROM employee_assignments a
                  JOIN job_title_permissions jtp ON jtp.title_id = a.title_id WHERE a.employee_code = e.code) AS perms,
            EXISTS(SELECT 1 FROM employee_assignments a WHERE a.employee_code = e.code) AS has_asg,
            ARRAY(SELECT permission_key FROM employee_permission_overrides
                  WHERE employee_code = e.code AND mode = 'grant') AS grants,
            ARRAY(SELECT permission_key FROM employee_permission_overrides
                  WHERE employee_code = e.code AND mode = 'revoke') AS revokes
       FROM employees e WHERE e.code = $1`,
    [code],
  );
  if (!rows[0]) return [];
  return resolveEffectivePermissions(
    rows[0].role,
    !!rows[0].has_asg,
    rows[0].perms ?? [],
    rows[0].grants ?? [],
    rows[0].revokes ?? [],
    !!rows[0].permissions_revoked,
  );
}

export async function permissionOverridesOf(q: Queryable, code: string): Promise<{ grants: PermissionKey[]; revokes: PermissionKey[] }> {
  const { rows } = await q.query(
    'SELECT permission_key, mode FROM employee_permission_overrides WHERE employee_code = $1',
    [code],
  );
  const grants: string[] = [];
  const revokes: string[] = [];
  for (const r of rows) {
    if (r.mode === 'grant') grants.push(r.permission_key);
    else if (r.mode === 'revoke') revokes.push(r.permission_key);
  }
  return { grants: sortPermissions(grants), revokes: sortPermissions(revokes) };
}

export type EmployeeStatus = 'active' | 'probation' | 'on_leave' | 'resigned';

export const EMPLOYEE_COLUMNS =
  'id, code, card_uid, name, gender, status, phone, email, date_of_birth, join_date, department, team, role, title, default_shift, permissions_revoked, base_salary, allowance, ot_hourly_rate';

export function publicEmployee(r: any) {
  return {
    id: r.id,
    code: r.code,
    cardUid: r.card_uid,
    name: r.name,
    gender: (r.gender ?? '') as string,
    status: (r.status ?? 'active') as EmployeeStatus,
    phone: (r.phone ?? '') as string,
    email: (r.email ?? '') as string,
    dateOfBirth: (r.date_of_birth ?? '') as string,
    joinDate: (r.join_date ?? '') as string,
    department: r.department,
    team: r.team,
    role: r.role as UserRole,
    title: r.title,
    defaultShift: r.default_shift,
    permissionsRevoked: Boolean(r.permissions_revoked),
    baseSalary: Number(r.base_salary ?? 0),
    allowance: Number(r.allowance ?? 0),
    otHourlyRate: Number(r.ot_hourly_rate ?? 0),
  };
}
export type PublicEmployee = ReturnType<typeof publicEmployee>;

const ASSIGNMENT_SQL = `
  SELECT a.id, a.employee_code, a.position_id, a.title_id, a.is_primary, a.assigned_at,
         p.code AS p_code, p.name AS p_name, p.department AS p_department, p.location AS p_location, p.is_active AS p_active,
         p.factory_id AS p_factory_id, COALESCE(f.name, '') AS p_factory_name, COALESCE(f.unit_name, '') AS p_unit_name,
         t.code AS t_code, t.name AS t_name, t.base_role AS t_role,
         ARRAY(SELECT permission_key FROM job_title_permissions WHERE title_id = t.id) AS t_perms
    FROM employee_assignments a
    JOIN work_positions p ON p.id = a.position_id
    LEFT JOIN factories f ON f.id = p.factory_id
    JOIN job_titles t ON t.id = a.title_id`;

export function mapAssignment(r: any) {
  return {
    id: r.id,
    employeeCode: r.employee_code,
    positionId: r.position_id,
    titleId: r.title_id,
    isPrimary: r.is_primary,
    assignedAt: r.assigned_at,
    position: {
      id: r.position_id, code: r.p_code, name: r.p_name, department: r.p_department, location: r.p_location, isActive: r.p_active,
      factoryId: r.p_factory_id ?? null, factoryName: r.p_factory_name ?? '', unitName: r.p_unit_name ?? '',
    },
    title: { id: r.title_id, code: r.t_code, name: r.t_name, baseRole: r.t_role, permissions: sortPermissions(r.t_perms) },
  };
}
export type AssignmentView = ReturnType<typeof mapAssignment>;

export async function assignmentsOf(q: Queryable, codes: string[]): Promise<AssignmentView[]> {
  if (codes.length === 0) return [];
  const { rows } = await q.query({
    name: 'assignments_of',
    text: `${ASSIGNMENT_SQL} WHERE a.employee_code = ANY($1) ORDER BY a.employee_code, a.is_primary DESC, a.assigned_at, a.id`,
    values: [codes],
  });
  return rows.map(mapAssignment);
}

/** Toàn bộ phân công của công ty (tránh gửi mảng mã nhân viên lớn vào ANY($1)). */
export async function allAssignments(q: Queryable): Promise<AssignmentView[]> {
  const { rows } = await q.query({
    name: 'all_assignments',
    text: `${ASSIGNMENT_SQL} ORDER BY a.employee_code, a.is_primary DESC, a.assigned_at, a.id`,
  });
  return rows.map(mapAssignment);
}

export async function assignmentsAtPosition(q: Queryable, positionId: string): Promise<AssignmentView[]> {
  const { rows } = await q.query(`${ASSIGNMENT_SQL} WHERE a.position_id = $1 ORDER BY a.employee_code`, [positionId]);
  return rows.map(mapAssignment);
}

export async function getEmployee(q: Queryable, code: string): Promise<PublicEmployee | null> {
  const { rows } = await q.query({ name: 'get_employee', text: `SELECT ${EMPLOYEE_COLUMNS} FROM employees WHERE code = $1`, values: [code] });
  return rows[0] ? publicEmployee(rows[0]) : null;
}

/** Hồ sơ đầy đủ: nhân viên + các phân công + quyền hiệu lực + ghi đè theo user */
export async function employeeProfile(q: Queryable, code: string) {
  const employee = await getEmployee(q, code);
  if (!employee) return null;
  const [assignments, permissions, permissionOverrides] = await Promise.all([
    assignmentsOf(q, [code]),
    permissionsOf(q, code),
    permissionOverridesOf(q, code),
  ]);
  return {
    employee,
    assignments,
    permissionsRevoked: employee.permissionsRevoked,
    permissions,
    permissionOverrides,
    effectiveRole: effectiveRoleOf(permissions),
  };
}

/** Bộ phận dùng cho đối soát cơm: theo vị trí chính, nếu không có thì theo employee.department */
export async function primaryDepartment(q: Queryable, code: string): Promise<string | null> {
  const { rows } = await q.query(
    `SELECT COALESCE(p.department, e.department) AS dept
       FROM employees e
       LEFT JOIN employee_assignments a ON a.employee_code = e.code AND a.is_primary
       LEFT JOIN work_positions p ON p.id = a.position_id
      WHERE e.code = $1`,
    [code],
  );
  return rows[0]?.dept ?? null;
}

/**
 * Bảo đảm nhân viên luôn có đúng 1 phân công chính (nếu mất thì đôn phân công sớm nhất),
 * rồi đồng bộ department/team/role/title trên bảng employees theo phân công chính.
 */
export async function syncPrimary(q: Queryable, code: string): Promise<void> {
  const { rows } = await q.query(
    'SELECT id, is_primary FROM employee_assignments WHERE employee_code = $1 ORDER BY assigned_at, id',
    [code],
  );
  if (rows.length > 0 && !rows.some((r) => r.is_primary)) {
    await q.query('UPDATE employee_assignments SET is_primary = true WHERE id = $1', [rows[0].id]);
  }
  await q.query(
    `UPDATE employees e SET department = p.department, team = p.name, role = t.base_role, title = t.name, updated_at = now()
       FROM employee_assignments a
       JOIN work_positions p ON p.id = a.position_id
       JOIN job_titles t ON t.id = a.title_id
      WHERE a.employee_code = e.code AND a.is_primary AND e.code = $1`,
    [code],
  );
}

/**
 * Phiên bản xử lý hàng loạt cho nhiều nhân viên cùng lúc (2 câu SQL thay vì 3N câu).
 */
export async function syncPrimaryMany(q: Queryable, codes: string[]): Promise<void> {
  const unique = [...new Set(codes)].filter(Boolean);
  if (unique.length === 0) return;
  await q.query(
    `WITH missing AS (
       SELECT DISTINCT ON (employee_code) id
         FROM employee_assignments
        WHERE employee_code = ANY($1)
          AND employee_code NOT IN (
            SELECT employee_code FROM employee_assignments WHERE employee_code = ANY($1) AND is_primary
          )
        ORDER BY employee_code, assigned_at, id
     )
     UPDATE employee_assignments SET is_primary = true WHERE id IN (SELECT id FROM missing)`,
    [unique],
  );
  await q.query(
    `UPDATE employees e
        SET department = p.department, team = p.name, role = t.base_role, title = t.name, updated_at = now()
       FROM employee_assignments a
       JOIN work_positions p ON p.id = a.position_id
       JOIN job_titles t ON t.id = a.title_id
      WHERE a.employee_code = e.code AND a.is_primary AND e.code = ANY($1)`,
    [unique],
  );
}

export async function audit(q: Queryable, actor: string | null, action: string, target: string | null, detail: object = {}) {
  await q.query('INSERT INTO audit_logs(actor_code, action, target, detail) VALUES ($1,$2,$3,$4)', [
    actor, action, target, JSON.stringify(detail),
  ]);
}
