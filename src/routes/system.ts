/**
 * 5.5. Kiểm tra hệ thống, Reset test, Bootstrap (PortalState) và Ma trận phân quyền.
 */
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { PERMISSION_CATALOG, ROLE_LABELS, sortPermissions } from '../lib/rbac.js';
import { addDaysIso, vnDateIso, weekdayLabel } from '../lib/time.js';
import { resetDatabase } from '../seed/reset.js';
import { CATEGORY_INFO, COUNTER_LABELS, CUT_GROUPS, MEAL_SHIFTS } from '../seed/data.js';
import { getMenus, mapSelection, withLocks } from '../services/meals.js';
import { assignmentsOf, EMPLOYEE_COLUMNS, employeeProfile, publicEmployee } from '../services/org.js';
import { getPresets, listOrders } from '../services/ot.js';
import { canViewAllOt } from '../lib/rbac.js';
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
    schema: { tags: ['System'], summary: 'Toàn bộ dữ liệu khởi động app (phạm vi theo quyền của người dùng)', security: auth },
  }, async (req) => {
    const u = req.auth;
    const now = clock();
    const today = vnDateIso(now);
    const has = (p: string) => u.permissions.has(p);
    const isHr = has('admin:hr');
    const canReport = has('meal:report');
    const canScan = has('meal:scan') || canReport;
    const seesAllOt = canViewAllOt(u.permissions);
    const seesLiteEmployees = seesAllOt || has('notify:send') || has('payroll:manage') || has('prod:approve') || has('prod:manage');

    // Phạm vi danh sách nhân viên (bảo mật: chỉ Nhân sự mới thấy mã thẻ RFID của người khác)
    //   admin:hr                       → đầy đủ
    //   ot / notify / payroll / prod   → rút gọn (mã, tên, bộ phận, tổ) để chọn nhân sự
    //   còn lại                        → không gửi
    const employeesQuery = isHr
      ? pool.query(`SELECT ${EMPLOYEE_COLUMNS} FROM employees ORDER BY code`).then((r) => r.rows.map(publicEmployee))
      : seesLiteEmployees
        ? pool.query(`SELECT code, name, department, team FROM employees WHERE status <> 'resigned' ORDER BY code`).then((r) => r.rows)
        : Promise.resolve([]);
    const none = Promise.resolve([] as any[]);

    // Các truy vấn độc lập chạy song song để màn hình mở app nhanh
    const [profile, employees, positions, jobTitles, menus, mealSelections, shiftPlans, departmentStats, scanLogs, otOrders, otPresets, unreadNotifications, myPayslipsCount] = await Promise.all([
      employeeProfile(pool, u.employeeCode),
      employeesQuery,
      pool.query(
        `SELECT p.*, f.name AS factory_name, f.unit_name AS unit_name
           FROM work_positions p LEFT JOIN factories f ON f.id = p.factory_id ORDER BY p.department, p.code`,
      ).then((r) => r.rows.map((x) => ({
        id: x.id, code: x.code, name: x.name, department: x.department, location: x.location, description: x.description, isActive: x.is_active,
        factoryId: x.factory_id ?? null, factoryName: x.factory_name ?? '', unitName: x.unit_name ?? '',
      }))),
      pool.query(`SELECT t.*, ARRAY(SELECT permission_key FROM job_title_permissions WHERE title_id = t.id) AS perms FROM job_titles t ORDER BY t.code`)
        .then((r) => r.rows.map((x) => ({ id: x.id, code: x.code, name: x.name, baseRole: x.base_role, description: x.description, isSystem: x.is_system, permissions: sortPermissions(x.perms) }))),
      getMenus(pool, today, addDaysIso(today, 6)).then((ms) => ms.map((m) => withLocks(m, now, u.bypassTimeLock))),
      pool.query('SELECT * FROM meal_selections WHERE employee_code = $1 AND date >= $2 ORDER BY date, shift_id', [u.employeeCode, today])
        .then((r) => r.rows.map(mapSelection)),
      canReport
        ? pool.query('SELECT * FROM shift_meal_plans WHERE date >= $1 ORDER BY date LIMIT 31', [today])
          .then((r) => r.rows.map((x) => ({ date: x.date, weekdayLabel: weekdayLabel(x.date), noon: x.noon, afternoon: x.afternoon, night: x.night })))
        : none,
      canReport
        ? pool.query('SELECT * FROM department_meal_stats ORDER BY sort_order').then((r) => r.rows.map((x) => ({
          department: x.report_label, departmentName: x.department_name, plannedCount: x.planned_count, savoryCount: x.savory_count,
          noodleCount: x.noodle_count, vegCount: x.veg_count, scannedCount: x.scanned_count,
        })))
        : none,
      canScan
        ? pool.query('SELECT * FROM scan_logs ORDER BY scanned_at DESC, id DESC LIMIT 50').then((r) => r.rows.map((x) => ({
          id: String(x.id), timestamp: new Date(x.scanned_at).toISOString(), timeText: x.time_text, date: x.service_date,
          employeeCode: x.employee_code, employeeName: x.employee_name, department: x.department, shiftId: x.shift_id,
          dishName: x.dish_name, category: x.category, counter: x.counter, source: x.source, status: x.status,
        })))
        : none,
      has('ot:view') ? listOrders(pool, { onlyWorker: seesAllOt ? null : u.employeeCode, limit: 100 }) : none,
      getPresets(pool),
      pool.query('SELECT count(*) AS n FROM announcement_recipients WHERE employee_code = $1 AND NOT is_read', [u.employeeCode])
        .then((r) => Number(r.rows[0]?.n ?? 0)),
      pool.query(`SELECT count(*) AS n FROM payslips WHERE employee_code = $1 AND status = 'published'`, [u.employeeCode])
        .then((r) => Number(r.rows[0]?.n ?? 0)),
    ]);
    const assignments = isHr ? await assignmentsOf(pool, (employees as { code: string }[]).map((e) => e.code)) : profile!.assignments;
    const departments = [...new Set(positions.map((p: any) => p.department).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'vi'));

    return {
      ok: true,
      serverTime: now.toISOString(),
      today,
      session: {
        employeeCode: u.employeeCode,
        activePositionId: u.activePositionId,
        themePreference: u.themePreference,
        bypassTimeLock: u.bypassTimeLock,
      },
      employee: profile!.employee,
      myAssignments: profile!.assignments,
      permissionsRevoked: u.permissionsRevoked,
      permissions: u.permissionList,
      effectiveRole: u.effectiveRole,
      roleLabel: ROLE_LABELS[u.effectiveRole].labelVi,
      permissionDetails: PERMISSION_CATALOG.map((p) => ({ key: p.key, labelVi: p.labelVi, descriptionVi: p.descriptionVi, granted: u.permissions.has(p.key) })),
      employees,
      positions,
      factories: (await pool.query('SELECT * FROM factories ORDER BY unit_name, code')).rows.map((x) => ({
        id: x.id, code: x.code, name: x.name, unitName: x.unit_name, address: x.address, description: x.description, isActive: x.is_active,
      })),
      departments,
      jobTitles,
      assignments,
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
      settings: { themePreference: u.themePreference, bypassTimeLock: u.bypassTimeLock, testModeAvailable: cfg.allowTestMode, otApprovalMode: cfg.otApprovalMode },
    };
  });
}
