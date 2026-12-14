/**
 * Tổng hợp dữ liệu khởi động app (GET /api/bootstrap và tùy chọn nhúng vào POST /api/auth/login).
 * Mọi truy vấn độc lập được gom vào 1 lượt Promise.all duy nhất để giảm tối đa độ trễ mạng với DB cloud.
 */
import type { AppDeps } from '../app.js';
import { canViewAllOt, PERMISSION_CATALOG, ROLE_LABELS, sortPermissions } from '../lib/rbac.js';
import { addDaysIso, vnDateIso, weekdayLabel } from '../lib/time.js';
import { CATEGORY_INFO, COUNTER_LABELS, CUT_GROUPS, MEAL_SHIFTS } from '../seed/data.js';
import { getMenus, mapSelection, withLocks } from './meals.js';
import {
  allAssignments,
  assignmentsOf,
  EMPLOYEE_COLUMNS,
  getEmployee,
  publicEmployee,
  type AssignmentView,
  type AuthUser,
  type PublicEmployee,
} from './org.js';
import { getPresets, listOrders } from './ot.js';

export interface BootstrapBuildOptions {
  /** false = bỏ qua 5 truy vấn module Suất ăn QR khi app đang ẩn tính năng này. */
  includeMeals?: boolean;
  /** Hồ sơ đã nạp sẵn từ luồng đăng nhập (tránh truy vấn lặp lại bảng employees). */
  prefetchedEmployee?: PublicEmployee;
  /** Phân công của bản thân đã nạp sẵn từ luồng đăng nhập (tránh truy vấn lặp khi không phải admin:hr). */
  prefetchedMyAssignments?: AssignmentView[];
}

export async function buildBootstrapPayload(
  deps: AppDeps,
  u: AuthUser,
  opts: BootstrapBuildOptions = {},
) {
  const { pool, clock, cfg } = deps;
  const includeMeals = opts.includeMeals !== false;
  const now = clock();
  const today = vnDateIso(now);
  const has = (p: string) => u.permissions.has(p);
  const isHr = has('admin:hr');
  const canReport = has('meal:report');
  const canScan = has('meal:scan') || canReport;
  const seesAllOt = canViewAllOt(u.permissions);
  const seesLiteEmployees = seesAllOt || has('notify:send') || has('payroll:manage') || has('prod:approve') || has('prod:manage');

  // Phạm vi danh sách nhân viên (bảo mật: chỉ Nhân sự mới thấy mã thẻ RFID của người khác)
  const employeesQuery = isHr
    ? pool.query(`SELECT ${EMPLOYEE_COLUMNS} FROM employees ORDER BY code`).then((r) => r.rows.map(publicEmployee))
    : seesLiteEmployees
      ? pool.query(`SELECT code, name, department, team FROM employees WHERE status <> 'resigned' ORDER BY code`).then((r) => r.rows)
      : Promise.resolve([]);

  // Với admin:hr, employeesQuery đã chứa đầy đủ hồ sơ của chính user → không cần gọi lại getEmployee
  const myEmployeeQuery: Promise<PublicEmployee | null> = opts.prefetchedEmployee
    ? Promise.resolve(opts.prefetchedEmployee)
    : isHr
      ? Promise.resolve(null)
      : getEmployee(pool, u.employeeCode);

  const assignmentsQuery: Promise<AssignmentView[]> = isHr
    ? allAssignments(pool)
    : opts.prefetchedMyAssignments
      ? Promise.resolve(opts.prefetchedMyAssignments)
      : assignmentsOf(pool, [u.employeeCode]);

  const none = Promise.resolve([] as any[]);

  const [
    myEmpRaw,
    employees,
    allOrMyAssignments,
    positions,
    factories,
    jobTitles,
    menus,
    mealSelections,
    shiftPlans,
    departmentStats,
    scanLogs,
    otOrders,
    otPresets,
    unreadNotifications,
    myPayslipsCount,
  ] = await Promise.all([
    myEmployeeQuery,
    employeesQuery,
    assignmentsQuery,
    pool
      .query(
        `SELECT p.*, f.name AS factory_name, f.unit_name AS unit_name
           FROM work_positions p LEFT JOIN factories f ON f.id = p.factory_id ORDER BY p.department, p.code`,
      )
      .then((r) =>
        r.rows.map((x) => ({
          id: x.id,
          code: x.code,
          name: x.name,
          department: x.department,
          location: x.location,
          description: x.description,
          isActive: x.is_active,
          factoryId: x.factory_id ?? null,
          factoryName: x.factory_name ?? '',
          unitName: x.unit_name ?? '',
        })),
      ),
    pool.query('SELECT * FROM factories ORDER BY unit_name, code').then((r) =>
      r.rows.map((x) => ({
        id: x.id,
        code: x.code,
        name: x.name,
        unitName: x.unit_name,
        address: x.address,
        description: x.description,
        isActive: x.is_active,
      })),
    ),
    pool
      .query(
        `SELECT t.*, ARRAY(SELECT permission_key FROM job_title_permissions WHERE title_id = t.id) AS perms
           FROM job_titles t ORDER BY t.code`,
      )
      .then((r) =>
        r.rows.map((x) => ({
          id: x.id,
          code: x.code,
          name: x.name,
          baseRole: x.base_role,
          description: x.description,
          isSystem: x.is_system,
          permissions: sortPermissions(x.perms),
        })),
      ),
    includeMeals
      ? getMenus(pool, today, addDaysIso(today, 6)).then((ms) => ms.map((m) => withLocks(m, now, u.bypassTimeLock)))
      : none,
    includeMeals
      ? pool
          .query('SELECT * FROM meal_selections WHERE employee_code = $1 AND date >= $2 ORDER BY date, shift_id', [
            u.employeeCode,
            today,
          ])
          .then((r) => r.rows.map(mapSelection))
      : none,
    includeMeals && canReport
      ? pool
          .query('SELECT * FROM shift_meal_plans WHERE date >= $1 ORDER BY date LIMIT 31', [today])
          .then((r) =>
            r.rows.map((x) => ({
              date: x.date,
              weekdayLabel: weekdayLabel(x.date),
              noon: x.noon,
              afternoon: x.afternoon,
              night: x.night,
            })),
          )
      : none,
    includeMeals && canReport
      ? pool.query('SELECT * FROM department_meal_stats ORDER BY sort_order').then((r) =>
          r.rows.map((x) => ({
            department: x.report_label,
            departmentName: x.department_name,
            plannedCount: x.planned_count,
            savoryCount: x.savory_count,
            noodleCount: x.noodle_count,
            vegCount: x.veg_count,
            scannedCount: x.scanned_count,
          })),
        )
      : none,
    includeMeals && canScan
      ? pool.query('SELECT * FROM scan_logs ORDER BY scanned_at DESC, id DESC LIMIT 50').then((r) =>
          r.rows.map((x) => ({
            id: String(x.id),
            timestamp: new Date(x.scanned_at).toISOString(),
            timeText: x.time_text,
            date: x.service_date,
            employeeCode: x.employee_code,
            employeeName: x.employee_name,
            department: x.department,
            shiftId: x.shift_id,
            dishName: x.dish_name,
            category: x.category,
            counter: x.counter,
            source: x.source,
            status: x.status,
          })),
        )
      : none,
    has('ot:view') ? listOrders(pool, { onlyWorker: seesAllOt ? null : u.employeeCode, limit: 100 }) : none,
    getPresets(pool),
    pool
      .query('SELECT count(*) AS n FROM announcement_recipients WHERE employee_code = $1 AND NOT is_read', [u.employeeCode])
      .then((r) => Number(r.rows[0]?.n ?? 0)),
    pool
      .query(`SELECT count(*) AS n FROM payslips WHERE employee_code = $1 AND status = 'published'`, [u.employeeCode])
      .then((r) => Number(r.rows[0]?.n ?? 0)),
  ]);

  const myEmployee =
    myEmpRaw ??
    (isHr ? (employees as PublicEmployee[]).find((e) => e.code === u.employeeCode) : undefined) ??
    (await getEmployee(pool, u.employeeCode));

  const myAssignments = isHr
    ? allOrMyAssignments.filter((a) => a.employeeCode === u.employeeCode)
    : allOrMyAssignments;

  const departments = [...new Set(positions.map((p: any) => p.department).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'vi'),
  );

  return {
    ok: true as const,
    serverTime: now.toISOString(),
    today,
    session: {
      employeeCode: u.employeeCode,
      activePositionId: u.activePositionId,
      themePreference: u.themePreference,
      bypassTimeLock: u.bypassTimeLock,
    },
    employee: myEmployee!,
    myAssignments,
    permissionsRevoked: u.permissionsRevoked,
    permissions: u.permissionList,
    effectiveRole: u.effectiveRole,
    roleLabel: ROLE_LABELS[u.effectiveRole].labelVi,
    permissionDetails: PERMISSION_CATALOG.map((p) => ({
      key: p.key,
      labelVi: p.labelVi,
      descriptionVi: p.descriptionVi,
      granted: u.permissions.has(p.key),
    })),
    employees,
    positions,
    factories,
    departments,
    jobTitles,
    assignments: allOrMyAssignments,
    unreadNotificationCount: unreadNotifications,
    myPayslipsCount,
    shifts: MEAL_SHIFTS,
    categories: Object.entries(CATEGORY_INFO).map(([id, v]) => ({ id, ...v, counterLabel: COUNTER_LABELS[v.counter] })),
    menus,
    mealSelections,
    shiftPlans,
    departmentStats,
    scanLogs,
    otOrders,
    otPresets,
    cutGroups: CUT_GROUPS,
    settings: {
      themePreference: u.themePreference,
      bypassTimeLock: u.bypassTimeLock,
      testModeAvailable: cfg.allowTestMode,
      otApprovalMode: cfg.otApprovalMode,
    },
  };
}
