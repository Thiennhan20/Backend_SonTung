/**
 * Khôi phục toàn bộ dữ liệu về trạng thái seed gốc của NGÀY HÔM NAY (giờ VN)
 * — tương đương createInitialPortalState() ở frontend.
 */
import type pg from 'pg';
import { tx, type Db } from '../db.js';
import { hashSecret } from '../lib/password.js';
import { PERMISSION_CATALOG } from '../lib/rbac.js';
import { addDaysIso, otDisplayDate, vnDateIso, weekdayLabel, type Clock } from '../lib/time.js';
import {
  CATEGORY_INFO, DEFAULT_PASSWORD, DEFAULT_PIN, DEPARTMENT_STATS, DISH_TEMPLATES, EMPLOYEES,
  JOB_TITLES, OT_APPROVERS, OT_SHIFT_PRESETS, POSITIONS, SEED_PRODUCTION_OPERATIONS, type MealCategory, type ShiftId,
} from './data.js';

let cachedHashes: { password: string; pin: string } | null = null;
async function seedHashes() {
  if (!cachedHashes) {
    cachedHashes = { password: await hashSecret(DEFAULT_PASSWORD), pin: await hashSecret(DEFAULT_PIN) };
  }
  return cachedHashes;
}

const DATA_TABLES = [
  'payslips', 'production_logs', 'production_order_operations', 'production_orders', 'production_operations',
  'push_devices', 'announcement_recipients', 'announcements', 'employee_transfers', 'employee_permission_overrides',
  'audit_logs', 'ot_workers', 'ot_approval_steps', 'ot_orders', 'ot_shift_presets',
  'scan_logs', 'meal_selections', 'department_meal_stats', 'shift_meal_plans', 'daily_menus',
  'user_settings', 'sessions', 'employee_assignments', 'employees',
  'job_title_permissions', 'job_titles', 'work_positions', 'factories', 'permissions',
];

export async function resetDatabase(pool: Db, clock: Clock): Promise<{ today: string }> {
  const hashes = await seedHashes();
  const now = clock();
  const today = vnDateIso(now);
  await tx(pool, async (c) => {
    await c.query(`TRUNCATE ${DATA_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
    await seedCatalog(c);
    await seedOrg(c, hashes, today);
    await seedMeals(c, today);
    await seedOt(c, today);
    await seedProductionAndAnnouncements(c, today);
  });
  return { today };
}

async function seedCatalog(c: pg.PoolClient) {
  for (const p of PERMISSION_CATALOG) {
    await c.query(
      'INSERT INTO permissions(key, module, label_vi, description_vi, sort_order) VALUES ($1,$2,$3,$4,$5)',
      [p.key, p.module, p.labelVi, p.descriptionVi, p.sortOrder],
    );
  }
}

async function seedOrg(c: pg.PoolClient, hashes: { password: string; pin: string }, today: string) {
  for (const p of POSITIONS) {
    await c.query(
      'INSERT INTO work_positions(id, code, name, department, location, description) VALUES ($1,$2,$3,$4,$5,$6)',
      [p.id, p.code, p.name, p.department, p.location, p.description],
    );
  }
  for (const t of JOB_TITLES) {
    await c.query(
      'INSERT INTO job_titles(id, code, name, base_role, description, is_system) VALUES ($1,$2,$3,$4,$5,$6)',
      [t.id, t.code, t.name, t.baseRole, t.description, t.isSystem],
    );
    for (const perm of t.permissions) {
      await c.query('INSERT INTO job_title_permissions(title_id, permission_key) VALUES ($1,$2)', [t.id, perm]);
    }
  }
  for (const e of EMPLOYEES) {
    const primary = e.assignments.find((a) => a.isPrimary)!;
    const pos = POSITIONS.find((p) => p.id === primary.positionId)!;
    const title = JOB_TITLES.find((t) => t.id === primary.titleId)!;
    await c.query(
      `INSERT INTO employees(id, code, card_uid, name, gender, status, phone, email, date_of_birth, join_date, department, team, role, title, pin_hash, password_hash, default_shift)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [`emp-${e.code.toLowerCase()}`, e.code, e.cardUid, e.name, e.gender, e.status, e.phone, e.email ?? '',
        e.dateOfBirth || null, e.joinDate || null, pos.department, pos.name, title.baseRole,
        title.name, hashes.pin, hashes.password, e.defaultShift],
    );
    for (const a of e.assignments) {
      await c.query(
        `INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary, assigned_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [a.id, e.code, a.positionId, a.titleId, a.isPrimary, addDaysIso(today, -30)],
      );
    }
  }
}

function dishFor(menu: [string, string, string, string], category: MealCategory): string {
  return { savory1: menu[0], savory2: menu[1], noodle: menu[2], veg: menu[3] }[category];
}

async function seedMeals(c: pg.PoolClient, today: string) {
  for (let offset = 0; offset < 7; offset++) {
    const date = addDaysIso(today, offset);
    const [s1, s2, nd, vg] = DISH_TEMPLATES[offset];
    await c.query(
      'INSERT INTO daily_menus(date, weekday_label, savory1, savory2, noodle, veg) VALUES ($1,$2,$3,$4,$5,$6)',
      [date, weekdayLabel(date), s1, s2, nd, vg],
    );
    const noon = offset === 0 ? 520 : 510 + (offset % 3) * 10;
    await c.query('INSERT INTO shift_meal_plans(date, noon, afternoon, night) VALUES ($1,$2,190,90)', [date, noon]);
  }
  for (const d of DEPARTMENT_STATS) {
    await c.query(
      `INSERT INTO department_meal_stats(department_name, report_label, sort_order, planned_count, savory_count,
         noodle_count, veg_count, scanned_count) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [d.departmentName, d.reportLabel, d.sortOrder, d.planned, d.savory, d.noodle, d.veg, d.scanned],
    );
  }
  const selections: { code: string; offset: number; shift: ShiftId; category: MealCategory }[] = [
    { code: 'ST0108', offset: 0, shift: 'noon', category: 'veg' },
    { code: 'ST0215', offset: 0, shift: 'noon', category: 'noodle' },
    { code: 'ST0108', offset: 3, shift: 'noon', category: 'noodle' },
  ];
  for (const s of selections) {
    const date = addDaysIso(today, s.offset);
    await c.query(
      `INSERT INTO meal_selections(id, employee_code, date, shift_id, category, dish_name, counter, is_auto_default)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [`sel-${s.code}-${date}-${s.shift}`, s.code, date, s.shift, s.category,
        dishFor(DISH_TEMPLATES[s.offset], s.category), CATEGORY_INFO[s.category].counter, s.category === 'savory1'],
    );
  }
  const scans = [
    { code: 'ST0215', name: 'Trần Thị Ngọc Bích', dept: 'Bộ phận KCS & Đóng gói', time: '11:42:14', source: 'QR', category: 'noodle' as const },
    { code: 'ST0042', name: 'Lê Hoàng Nam', dept: 'Kho Nguyên liệu & Thành phẩm', time: '11:42:09', source: 'RFID', category: 'savory1' as const },
    { code: 'ST0189', name: 'Phạm Minh Tuấn', dept: 'Bộ phận Bảo trì & Bảo vệ', time: '11:42:03', source: 'RFID', category: 'savory1' as const },
  ];
  for (const s of scans) {
    await c.query(
      `INSERT INTO scan_logs(scanned_at, service_date, time_text, employee_code, employee_name, department, shift_id,
         dish_name, category, counter, source, status)
       VALUES (($1::date + $2::time) AT TIME ZONE 'Asia/Ho_Chi_Minh', $1, $2, $3, $4, $5, 'noon', $6, $7, $8, $9, 'valid')`,
      [today, s.time, s.code, s.name, s.dept, dishFor(DISH_TEMPLATES[0], s.category), s.category,
        CATEGORY_INFO[s.category].counter, s.source],
    );
  }
}

async function seedOt(c: pg.PoolClient, today: string) {
  for (const [i, p] of OT_SHIFT_PRESETS.entries()) {
    await c.query(
      'INSERT INTO ot_shift_presets(id, label, time_text, end_time, suggested_groups, sort_order) VALUES ($1,$2,$3,$4,$5,$6)',
      [p.id, p.label, p.timeText, p.endTime, p.suggestedGroups, i + 1],
    );
  }
  const yesterday = addDaysIso(today, -1);
  const deptOf = (code: string) => {
    const e = EMPLOYEES.find((x) => x.code === code)!;
    const pos = POSITIONS.find((p) => p.id === e.assignments.find((a) => a.isPrimary)!.positionId)!;
    return { name: e.name, dept: pos.department };
  };
  const orders = [
    { id: 'ot-337', numericId: 337, date: today, shift: 'OT_17:00_18:00', time: '17:00 - 18:00', group: 'Gerber ngày',
      by: '20071311', createdAt: `${today} 07:45`, approved: [] as number[],
      workers: [['ST0108', false], ['20062210', false], ['20071311', true], ['21092820', false]] as [string, boolean][] },
    { id: 'ot-329', numericId: 329, date: today, shift: 'OT_17:00_19:00', time: '17:00 - 19:00', group: 'ITD',
      by: '20061501', createdAt: `${today} 07:30`, approved: [2, 3],
      workers: [['19010701', true], ['20061501', true]] as [string, boolean][] },
    { id: 'ot-331', numericId: 331, date: yesterday, shift: 'OT_0730 BEFORE & AFTER2', time: '06:30 - 07:30  17:00 - 19:00',
      group: 'Trải vải', by: '20071311', createdAt: `${yesterday} 07:40`, approved: [1, 2, 3],
      workers: [['20062210', true], ['22010408', true], ['24092304', true]] as [string, boolean][] },
  ];
  for (const o of orders) {
    const status = o.approved.length === 3 ? 'approved' : 'unapproved';
    await c.query(
      `INSERT INTO ot_orders(id, numeric_id, date, display_date, ot_shift, ot_time_text, remark, input_by_code,
         input_by_name, created_at_text, group_name, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [o.id, o.numericId, o.date, otDisplayDate(o.date), o.shift, o.time, `Đăng ký tăng ca nhóm ${o.group}`,
        o.by, deptOf(o.by).name, o.createdAt, o.group, status],
    );
    for (const a of OT_APPROVERS) {
      const ok = o.approved.includes(a.level);
      await c.query(
        `INSERT INTO ot_approval_steps(order_id, level, approver_code, approver_name, approved, approved_at, approved_by_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [o.id, a.level, a.code, a.name, ok, ok ? `08:${10 + a.level * 5}` : null, ok ? a.code : null],
      );
    }
    for (const [i, [code, signed]] of o.workers.entries()) {
      const w = deptOf(code);
      await c.query(
        `INSERT INTO ot_workers(order_id, employee_code, employee_name, department, signed, signed_at, signed_by_code, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [o.id, code, w.name, w.dept, signed, signed ? '07:50' : null, signed ? code : null, i],
      );
    }
  }
  // Số phiếu tiếp theo = max(numericId, 337) + 1
  await c.query(`SELECT setval('ot_numeric_seq', GREATEST((SELECT COALESCE(MAX(numeric_id), 0) FROM ot_orders), 337), true)`);
}

async function seedProductionAndAnnouncements(c: pg.PoolClient, today: string) {
  for (const op of SEED_PRODUCTION_OPERATIONS) {
    await c.query(
      `INSERT INTO production_operations(id, stt, code, name, category, unit_price, note, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,true)`,
      [op.id, op.stt, op.code, op.name, op.category, op.unitPrice, op.note],
    );
  }

  const orders = [
    {
      id: 'ord-may-01',
      orderCode: 'PO-MAY-2611-01',
      orderType: 'may' as const,
      styleCode: 'ST-JEANS-882',
      customerName: 'Levi Partner VN',
      colorSpec: 'Indigo Classic',
      department: 'Xưởng Sản Xuất 1',
      targetQty: 500,
      dueDate: addDaysIso(today, 10),
      note: 'Đơn hàng may mẫu chuyền 01',
    },
    {
      id: 'ord-wash-01',
      orderCode: 'PO-WASH-2611-01',
      orderType: 'wash' as const,
      styleCode: 'ST-DENIM-WASH09',
      customerName: 'Zara Asia Line',
      colorSpec: 'Stone Enzyme Light',
      department: 'Xưởng Sản Xuất 2',
      targetQty: 300,
      dueDate: addDaysIso(today, 7),
      note: 'Đơn hàng wash hiệu ứng râu mèo + enzyme',
    },
  ];

  for (const ord of orders) {
    await c.query(
      `INSERT INTO production_orders(id, order_code, order_type, style_code, customer_name, color_spec, department,
         target_qty, start_date, due_date, status, note, created_by_code, created_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'in_progress',$11,'ADMIN','Trần Minh Tâm')`,
      [ord.id, ord.orderCode, ord.orderType, ord.styleCode, ord.customerName, ord.colorSpec, ord.department,
        ord.targetQty, today, ord.dueDate, ord.note],
    );
    const ops = SEED_PRODUCTION_OPERATIONS.filter((o) => o.category === ord.orderType);
    for (const op of ops) {
      await c.query(
        `INSERT INTO production_order_operations(id, order_id, operation_id, stt, operation_code, operation_name,
           category, unit_price, target_qty, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [`${ord.id}-${op.code.toLowerCase()}`, ord.id, op.id, op.stt, op.code, op.name, op.category,
          op.unitPrice, ord.targetQty, op.note],
      );
    }
  }

  // Hai dòng sản lượng mẫu của ST0108 (1 đã duyệt, 1 chờ duyệt)
  await c.query(
    `INSERT INTO production_logs(id, order_id, order_op_id, order_code, order_type, operation_code, operation_name,
       employee_code, employee_name, department, work_date, quantity, unit_price, total_amount, note, status,
       reviewed_by_code, reviewed_by_name, reviewed_at)
     VALUES
       ('plog-seed-1', 'ord-may-01', 'ord-may-01-may-01', 'PO-MAY-2611-01', 'may', 'MAY-01',
        'Vắt sổ thân trước & túi quần', 'ST0108', 'Nguyễn Văn An', 'Xưởng Sản Xuất 1', $1, 60, 1200, 72000,
        'Hoàn thành ca sáng', 'approved', '20071311', 'Nguyễn Thị Thái', now()),
       ('plog-seed-2', 'ord-may-01', 'ord-may-01-may-02', 'PO-MAY-2611-01', 'may', 'MAY-02',
        'Ráp sườn trong 5 chỉ', 'ST0108', 'Nguyễn Văn An', 'Xưởng Sản Xuất 1', $1, 40, 1800, 72000,
        'Chờ tổ trưởng duyệt', 'pending', NULL, NULL, NULL)`,
    [today],
  );

  await c.query(
    `INSERT INTO announcements(id, title, body, category, target_type, target_value, is_pinned, sender_code, sender_name)
     VALUES ('ann-seed-1', 'Triển khai ghi nhận sản lượng công đoạn & phiếu lương điện tử',
             'Công nhân có thể chọn đơn hàng May / Wash để tự báo sản lượng hằng ngày và xem phiếu lương tạm tính trên ứng dụng.',
             'general', 'all', 'Toàn công ty', true, 'ADMIN', 'Trần Minh Tâm')`,
  );
  for (const e of EMPLOYEES) {
    const pos = POSITIONS.find((p) => p.id === e.assignments.find((a) => a.isPrimary)!.positionId)!;
    await c.query(
      `INSERT INTO announcement_recipients(announcement_id, employee_code, employee_name, department)
       VALUES ('ann-seed-1', $1, $2, $3)`,
      [e.code, e.name, pos.department],
    );
  }
}
