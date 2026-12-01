/**
 * 5.2. Suất ăn, QR/RFID & Báo cơm
 * + Bổ sung theo "Báo cáo triển khai hệ thống quẹt thẻ nhận suất ăn" (PDF):
 *   đặt món hàng loạt theo tuần/tháng, màn hình quầy đếm lùi, 3 quầy riêng, báo cáo vắng không nhận.
 */
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { tx, type Queryable } from '../db.js';
import { badRequest, notFound, unprocessable } from '../lib/errors.js';
import { addDaysIso, vnDateIso, vnHHmmss, weekdayLabel } from '../lib/time.js';
import {
  CATEGORY_INFO, COUNTER_LABELS, MEAL_SHIFTS, type MealCategory, type ShiftId,
} from '../seed/data.js';
import {
  defaultMenuRange, getMenu, getMenus, isMealLocked, lockDeadline, mapSelection, resolveMeal, withLocks,
} from '../services/meals.js';
import { audit, getEmployee, primaryDepartment } from '../services/org.js';
import { auth, CategorySchema, DateIso, ShiftIdSchema } from '../schemas.js';

const SHIFT_LABEL = Object.fromEntries(MEAL_SHIFTS.map((s) => [s.id, s.label])) as Record<ShiftId, string>;

export async function mealRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock } = app.deps;
  const today = () => vnDateIso(clock());

  // ---------- GET /api/meals/menus ----------
  app.get('/meals/menus', {
    onRequest: [app.requirePerm('meal:order')],
    schema: {
      tags: ['Meals'], summary: 'Ca ăn + thực đơn (mặc định 7 ngày từ hôm nay) kèm cờ khóa 48h theo ca', security: auth,
      querystring: z.object({ from: DateIso.optional(), to: DateIso.optional() }),
    },
  }, async (req) => {
    const now = clock();
    const range = defaultMenuRange(today());
    const from = req.query.from ?? range.from;
    const to = req.query.to ?? (req.query.from ? addDaysIso(from, 6) : range.to);
    if (to < from || addDaysIso(from, 62) < to) throw badRequest('RANGE_INVALID', 'Khoảng ngày không hợp lệ (tối đa 62 ngày).');
    const menus = await getMenus(pool, from, to);
    return {
      ok: true,
      today: today(),
      lockHours: 48,
      bypassTimeLock: req.auth.bypassTimeLock,
      shifts: MEAL_SHIFTS.map(({ id, label, timeText }) => ({ id, label, timeText })),
      categories: Object.entries(CATEGORY_INFO).map(([id, v]) => ({ id, label: v.labelVi, counter: v.counter })),
      menus: menus.map((m) => withLocks(m, now, req.auth.bypassTimeLock)),
    };
  });

  // ---------- GET /api/meals/resolved ----------
  app.get('/meals/resolved', {
    onRequest: [app.requirePerm('meal:order')],
    schema: {
      tags: ['Meals'], summary: 'Suất ăn hiện tại của tôi (đã đăng ký hoặc tự gán Món Mặn 1) + chuỗi QR', security: auth,
      querystring: z.object({ date: DateIso.optional(), shiftId: ShiftIdSchema.optional() }),
    },
  }, async (req) => {
    const emp = (await getEmployee(pool, req.auth.employeeCode))!;
    const date = req.query.date ?? today();
    const shift = req.query.shiftId ?? (emp.defaultShift as ShiftId);
    return { ok: true, ...(await resolveMeal(pool, emp, date, shift)) };
  });

  // ---------- GET /api/meals/selections ----------
  app.get('/meals/selections', {
    onRequest: [app.requirePerm('meal:order')],
    schema: {
      tags: ['Meals'], summary: 'Các món tôi đã đăng ký trong khoảng ngày', security: auth,
      querystring: z.object({ from: DateIso.optional(), to: DateIso.optional() }),
    },
  }, async (req) => {
    const from = req.query.from ?? today();
    const to = req.query.to ?? addDaysIso(from, 30);
    const { rows } = await pool.query(
      'SELECT * FROM meal_selections WHERE employee_code = $1 AND date BETWEEN $2 AND $3 ORDER BY date, shift_id',
      [req.auth.employeeCode, from, to],
    );
    return { ok: true, selections: rows.map(mapSelection) };
  });

  async function upsertSelection(q: Queryable, code: string, date: string, shift: ShiftId, category: MealCategory, bypass: boolean) {
    const menu = await getMenu(q, date);
    if (!menu) throw notFound('MENU_NOT_FOUND', `Chưa có thực đơn cho ngày ${date}.`);
    if (isMealLocked(date, shift, clock(), bypass)) {
      throw unprocessable('MEAL_LOCKED_48H',
        `Đã quá hạn đặt món cho ${SHIFT_LABEL[shift]} ngày ${date}. Phải đặt trước giờ ăn ít nhất 48 giờ ` +
        `(hạn chót: ${vnDateIso(lockDeadline(date, shift))} ${vnHHmmss(lockDeadline(date, shift)).slice(0, 5)}).`);
    }
    const { rows } = await q.query(
      `INSERT INTO meal_selections(id, employee_code, date, shift_id, category, dish_name, counter, is_auto_default, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
       ON CONFLICT (employee_code, date, shift_id) DO UPDATE SET
         category = EXCLUDED.category, dish_name = EXCLUDED.dish_name, counter = EXCLUDED.counter,
         is_auto_default = EXCLUDED.is_auto_default, updated_at = now()
       RETURNING *`,
      [`sel-${code}-${date}-${shift}`, code, date, shift, category, menu[category], CATEGORY_INFO[category].counter, category === 'savory1'],
    );
    return mapSelection(rows[0]);
  }

  // ---------- PUT /api/meals/selections ----------
  app.put('/meals/selections', {
    onRequest: [app.requirePerm('meal:order')],
    schema: {
      tags: ['Meals'], summary: 'Đặt / đổi món cho 1 ca (chặn 422 nếu còn < 48 giờ)', security: auth,
      body: z.object({ date: DateIso, shiftId: ShiftIdSchema, category: CategorySchema }),
    },
  }, async (req) => {
    const b = req.body;
    const selection = await upsertSelection(pool, req.auth.employeeCode, b.date, b.shiftId, b.category, req.auth.bypassTimeLock);
    return { ok: true, selection, message: `Đã đăng ký ${CATEGORY_INFO[b.category].labelVi}: ${selection.dishName}.` };
  });

  // ---------- PUT /api/meals/selections/bulk (đặt cả tuần / cả tháng) ----------
  app.put('/meals/selections/bulk', {
    onRequest: [app.requirePerm('meal:order')],
    schema: {
      tags: ['Meals'], summary: 'Đặt món hàng loạt (cả tuần / cả tháng). Ca nào bị khóa 48h sẽ báo lỗi riêng ca đó', security: auth,
      body: z.object({
        items: z.array(z.object({ date: DateIso, shiftId: ShiftIdSchema, category: CategorySchema })).min(1).max(93),
      }),
    },
  }, async (req) => {
    const results = [];
    for (const it of req.body.items) {
      try {
        const selection = await upsertSelection(pool, req.auth.employeeCode, it.date, it.shiftId, it.category, req.auth.bypassTimeLock);
        results.push({ ...it, ok: true, selection });
      } catch (err: any) {
        results.push({ ...it, ok: false, code: err.code ?? 'ERROR', message: err.message });
      }
    }
    const saved = results.filter((r) => r.ok).length;
    return { ok: true, saved, failed: results.length - saved, results };
  });

  // ---------- DELETE /api/meals/selections (hủy chọn → quay về Món Mặn mặc định) ----------
  app.delete('/meals/selections', {
    onRequest: [app.requirePerm('meal:order')],
    schema: {
      tags: ['Meals'], summary: 'Hủy món đã chọn, quay về Món Mặn mặc định (cũng phải trước 48h)', security: auth,
      querystring: z.object({ date: DateIso, shiftId: ShiftIdSchema }),
    },
  }, async (req) => {
    const { date, shiftId } = req.query;
    if (isMealLocked(date, shiftId, clock(), req.auth.bypassTimeLock)) {
      throw unprocessable('MEAL_LOCKED_48H', 'Đã quá hạn 48 giờ nên không thể hủy món cho ca này.');
    }
    await pool.query('DELETE FROM meal_selections WHERE employee_code = $1 AND date = $2 AND shift_id = $3',
      [req.auth.employeeCode, date, shiftId]);
    return { ok: true, message: 'Đã hủy chọn. Bạn sẽ nhận Món Mặn mặc định.' };
  });

  // ---------- POST /api/meals/scan ----------
  app.post('/meals/scan', {
    onRequest: [app.requirePerm('meal:scan')],
    schema: {
      tags: ['Meals'],
      summary: 'Quét QR (ST_MEAL|...), mã NV hoặc thẻ RFID tại quầy → valid / duplicate / not_found / wrong_counter',
      security: auth,
      body: z.object({
        rawInput: z.string().trim().min(1).max(200),
        shiftId: ShiftIdSchema,
        source: z.enum(['QR', 'RFID']),
        counter: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional()
          .describe('Số quầy đang quét (tùy chọn). Gửi kèm để chặn lấy nhầm suất ở quầy khác.'),
      }),
    },
  }, async (req) => {
    const { rawInput, shiftId, source, counter } = req.body;
    const now = clock();
    const date = vnDateIso(now);
    const timeText = vnHHmmss(now);

    // 1) Nhận diện nhân viên
    let empRow: any;
    if (rawInput.toUpperCase().startsWith('ST_MEAL|')) {
      const parts = rawInput.split('|');
      const code = String(parts[1] ?? '').trim().toUpperCase();
      const card = String(parts[2] ?? '').trim();
      empRow = (await pool.query('SELECT code, name, card_uid FROM employees WHERE code = $1', [code])).rows[0];
      if (empRow && (!card || card !== empRow.card_uid)) empRow = undefined;
    } else {
      empRow = (await pool.query(
        'SELECT code, name, card_uid FROM employees WHERE code = $1 OR card_uid = $2 LIMIT 1',
        [rawInput.toUpperCase(), rawInput],
      )).rows[0];
    }
    if (!empRow) {
      return { ok: true, status: 'not_found' as const, rawInput, shiftId, timeText, message: 'KHÔNG TÌM THẤY NHÂN VIÊN — KIỂM TRA LẠI THẺ / MÃ QR' };
    }
    const meal = await resolveMeal(pool, { code: empRow.code, cardUid: empRow.card_uid }, date, shiftId);
    const department = (await primaryDepartment(pool, empRow.code)) ?? '';
    const base = {
      ok: true,
      employee: { code: empRow.code, name: empRow.name, cardUid: empRow.card_uid, department },
      dishName: meal.dishName,
      category: meal.category,
      categoryLabel: meal.categoryLabel,
      counter: meal.counter,
      counterLabel: COUNTER_LABELS[meal.counter],
      shiftId,
      shiftLabel: SHIFT_LABEL[shiftId],
      source,
      timeText,
    };

    // 2) Quét sai quầy (chỉ khi máy quầy gửi kèm số quầy).
    //    Người ĐÃ nhận cơm thì bỏ qua bước này để rơi xuống báo "QUÉT TRÙNG" (ưu tiên hơn "sai quầy").
    const alreadyServed = counter && counter !== meal.counter
      ? (await pool.query(
        `SELECT 1 FROM scan_logs WHERE employee_code = $1 AND service_date = $2 AND shift_id = $3 AND status = 'valid'`,
        [empRow.code, date, shiftId],
      )).rowCount
      : 0;
    if (counter && counter !== meal.counter && !alreadyServed) {
      return { ...base, status: 'wrong_counter' as const, message: `SAI QUẦY — MỜI SANG ${COUNTER_LABELS[meal.counter].toUpperCase()}` };
    }

    // 3) Ghi nhận; unique index trong CSDL bảo đảm chỉ 1 lượt hợp lệ / người / ngày / ca
    return tx(pool, async (c) => {
      const ins = await c.query(
        `INSERT INTO scan_logs(scanned_at, service_date, time_text, employee_code, employee_name, department, shift_id,
           dish_name, category, counter, source, status, scanned_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'valid',$12)
         ON CONFLICT (employee_code, service_date, shift_id) WHERE status = 'valid' DO NOTHING
         RETURNING id`,
        [now, date, timeText, empRow.code, empRow.name, department, shiftId, meal.dishName, meal.category, meal.counter, source, req.auth.employeeCode],
      );
      if (ins.rowCount === 1) {
        await c.query('UPDATE department_meal_stats SET scanned_count = scanned_count + 1 WHERE department_name = $1', [department]);
        return { ...base, status: 'valid' as const, message: 'HỢP LỆ — ĐÃ XÁC NHẬN NHẬN MÓN (1/1)' };
      }
      await c.query(
        `INSERT INTO scan_logs(scanned_at, service_date, time_text, employee_code, employee_name, department, shift_id,
           dish_name, category, counter, source, status, scanned_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'duplicate',$12)`,
        [now, date, timeText, empRow.code, empRow.name, department, shiftId, meal.dishName, meal.category, meal.counter, source, req.auth.employeeCode],
      );
      const first = (await c.query(
        `SELECT time_text FROM scan_logs WHERE employee_code = $1 AND service_date = $2 AND shift_id = $3 AND status = 'valid'`,
        [empRow.code, date, shiftId],
      )).rows[0];
      return {
        ...base, status: 'duplicate' as const, firstScanAt: first?.time_text ?? null,
        message: `ĐÃ NHẬN MÓN LÚC ${first?.time_text ?? '--:--:--'} — QUÉT TRÙNG, KHÔNG PHÁT THÊM`,
      };
    });
  });

  function mapLog(r: any) {
    return {
      id: String(r.id), timestamp: new Date(r.scanned_at).toISOString(), timeText: r.time_text, date: r.service_date,
      employeeCode: r.employee_code, employeeName: r.employee_name, department: r.department, shiftId: r.shift_id,
      dishName: r.dish_name, category: r.category, counter: r.counter, source: r.source, status: r.status,
    };
  }

  async function scanLogs(q: { limit?: number; shiftId?: ShiftId; status?: string; date?: string; from?: string; to?: string; department?: string; employeeCode?: string }) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (col: string, op: string, v: unknown) => { params.push(v); where.push(`${col} ${op} $${params.length}`); };
    if (q.date) add('service_date', '=', q.date);
    if (q.from) add('service_date', '>=', q.from);
    if (q.to) add('service_date', '<=', q.to);
    if (q.shiftId) add('shift_id', '=', q.shiftId);
    if (q.status) add('status', '=', q.status);
    if (q.department) add('department', '=', q.department);
    if (q.employeeCode) add('employee_code', '=', q.employeeCode.toUpperCase());
    params.push(Math.min(q.limit ?? 12, 1000));
    const { rows } = await pool.query(
      `SELECT * FROM scan_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY scanned_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(mapLog);
  }

  // ---------- GET /api/meals/scan-logs ----------
  app.get('/meals/scan-logs', {
    onRequest: [app.requirePerm('meal:scan', 'meal:report')],
    schema: {
      tags: ['Meals'], summary: 'Lịch sử quét mới nhất (lọc theo ngày, ca, trạng thái, bộ phận, nhân viên)', security: auth,
      querystring: z.object({
        limit: z.coerce.number().int().min(1).max(1000).optional(),
        shiftId: ShiftIdSchema.optional(),
        status: z.enum(['valid', 'duplicate']).optional(),
        date: DateIso.optional(), from: DateIso.optional(), to: DateIso.optional(),
        department: z.string().optional(), employeeCode: z.string().optional(),
      }),
    },
  }, async (req) => ({ ok: true, logs: await scanLogs(req.query) }));

  async function shiftSummary(date: string, shiftId: ShiftId) {
    const plan = (await pool.query('SELECT * FROM shift_meal_plans WHERE date = $1', [date])).rows[0];
    const planned: number = plan ? plan[shiftId] : 0;
    const reg = (await pool.query(
      `SELECT category, count(*) AS n FROM meal_selections WHERE date = $1 AND shift_id = $2 GROUP BY category`, [date, shiftId],
    )).rows;
    const scanned = (await pool.query(
      `SELECT category, count(*) AS n FROM scan_logs WHERE service_date = $1 AND shift_id = $2 AND status = 'valid' GROUP BY category`, [date, shiftId],
    )).rows;
    const r = (rows: any[], cat: string) => Number(rows.find((x) => x.category === cat)?.n ?? 0);
    const regNoodle = r(reg, 'noodle');
    const regVeg = r(reg, 'veg');
    const regSavory2 = r(reg, 'savory2');
    const savoryPlanned = Math.max(planned - regNoodle - regVeg, 0);
    const scSavory = r(scanned, 'savory1') + r(scanned, 'savory2');
    const scNoodle = r(scanned, 'noodle');
    const scVeg = r(scanned, 'veg');
    const scannedTotal = scSavory + scNoodle + scVeg;
    return {
      date, shiftId, shiftLabel: SHIFT_LABEL[shiftId],
      planned,
      registered: { savory: savoryPlanned, savory2: regSavory2, noodle: regNoodle, veg: regVeg },
      scanned: { total: scannedTotal, savory: scSavory, noodle: scNoodle, veg: scVeg },
      remaining: {
        total: Math.max(planned - scannedTotal, 0),
        savory: Math.max(savoryPlanned - scSavory, 0),
        noodle: Math.max(regNoodle - scNoodle, 0),
        veg: Math.max(regVeg - scVeg, 0),
      },
      percentScanned: planned > 0 ? Math.round((scannedTotal / planned) * 1000) / 10 : 0,
    };
  }

  // ---------- GET /api/meals/scan-summary (màn hình quầy đếm lùi) ----------
  app.get('/meals/scan-summary', {
    onRequest: [app.requirePerm('meal:scan', 'meal:report')],
    schema: {
      tags: ['Meals'], summary: 'Bảng đếm lùi tại quầy: đã nhận / báo cơm / còn lại theo Mặn-Bún-Chay', security: auth,
      querystring: z.object({ date: DateIso.optional(), shiftId: ShiftIdSchema }),
    },
  }, async (req) => ({ ok: true, ...(await shiftSummary(req.query.date ?? today(), req.query.shiftId)) }));

  async function departmentStats() {
    const { rows } = await pool.query('SELECT * FROM department_meal_stats ORDER BY sort_order');
    return rows.map((r) => ({
      department: r.report_label,
      departmentName: r.department_name,
      plannedCount: r.planned_count,
      savoryCount: r.savory_count,
      noodleCount: r.noodle_count,
      vegCount: r.veg_count,
      scannedCount: r.scanned_count,
      scanRate: r.planned_count > 0 ? Math.round((r.scanned_count / r.planned_count) * 1000) / 10 : 0,
    }));
  }

  async function shiftPlans(from: string, to: string) {
    const { rows } = await pool.query('SELECT * FROM shift_meal_plans WHERE date BETWEEN $1 AND $2 ORDER BY date', [from, to]);
    return rows.map((r) => ({ date: r.date, weekdayLabel: weekdayLabel(r.date), noon: r.noon, afternoon: r.afternoon, night: r.night, total: r.noon + r.afternoon + r.night }));
  }

  // ---------- GET /api/meals/report ----------
  app.get('/meals/report', {
    onRequest: [app.requirePerm('meal:report')],
    schema: {
      tags: ['Meals'], summary: 'Báo cáo: kế hoạch báo cơm, đối soát theo bộ phận, lịch sử quét, số liệu thực theo ca', security: auth,
      querystring: z.object({ date: DateIso.optional(), shiftId: ShiftIdSchema.optional() }),
    },
  }, async (req) => {
    const date = req.query.date ?? today();
    const stats = await departmentStats();
    const totals = stats.reduce((a, s) => ({
      plannedCount: a.plannedCount + s.plannedCount, savoryCount: a.savoryCount + s.savoryCount,
      noodleCount: a.noodleCount + s.noodleCount, vegCount: a.vegCount + s.vegCount, scannedCount: a.scannedCount + s.scannedCount,
    }), { plannedCount: 0, savoryCount: 0, noodleCount: 0, vegCount: 0, scannedCount: 0 });
    const shifts: ShiftId[] = req.query.shiftId ? [req.query.shiftId] : ['noon', 'afternoon', 'night'];
    return {
      ok: true,
      date,
      shiftPlans: await shiftPlans(date, addDaysIso(date, 6)),
      departmentStats: stats,
      totals: { ...totals, scanRate: totals.plannedCount ? Math.round((totals.scannedCount / totals.plannedCount) * 1000) / 10 : 0 },
      liveByShift: await Promise.all(shifts.map((s) => shiftSummary(date, s))),
      scanLogs: await scanLogs({ date, shiftId: req.query.shiftId, limit: 50 }),
    };
  });

  // ---------- GET /api/meals/report/no-shows ----------
  app.get('/meals/report/no-shows', {
    onRequest: [app.requirePerm('meal:report')],
    schema: {
      tags: ['Meals'], summary: 'Người đã đăng ký món nhưng chưa quét nhận (vắng / không nhận)', security: auth,
      querystring: z.object({ date: DateIso.optional(), shiftId: ShiftIdSchema }),
    },
  }, async (req) => {
    const date = req.query.date ?? today();
    const { rows } = await pool.query(
      `SELECT s.employee_code, e.name, e.department, s.category, s.dish_name, s.counter
         FROM meal_selections s JOIN employees e ON e.code = s.employee_code
        WHERE s.date = $1 AND s.shift_id = $2
          AND NOT EXISTS (SELECT 1 FROM scan_logs l WHERE l.employee_code = s.employee_code
                          AND l.service_date = s.date AND l.shift_id = s.shift_id AND l.status = 'valid')
        ORDER BY e.department, s.employee_code`,
      [date, req.query.shiftId],
    );
    return {
      ok: true, date, shiftId: req.query.shiftId,
      count: rows.length,
      employees: rows.map((r) => ({ employeeCode: r.employee_code, employeeName: r.name, department: r.department, category: r.category, dishName: r.dish_name, counter: r.counter })),
    };
  });

  // ---------- PATCH /api/meals/shift-plans/:date ----------
  app.patch('/meals/shift-plans/:date', {
    onRequest: [app.requirePerm('meal:report')],
    schema: {
      tags: ['Meals'], summary: 'Nhân sự điền số lượng báo cơm cho 1 ca (tự kẹp trong 0..2000)', security: auth,
      params: z.object({ date: DateIso }),
      body: z.object({ shiftId: ShiftIdSchema, count: z.number().int() }),
    },
  }, async (req) => {
    const count = Math.max(0, Math.min(2000, req.body.count));
    const col = req.body.shiftId; // đã kiểm tra bằng enum → an toàn khi ghép tên cột
    const { rows } = await pool.query(
      `INSERT INTO shift_meal_plans(date, ${col}) VALUES ($1, $2)
       ON CONFLICT (date) DO UPDATE SET ${col} = EXCLUDED.${col} RETURNING *`,
      [req.params.date, count],
    );
    await audit(pool, req.auth.employeeCode, 'meal.shift_plan', req.params.date, { shiftId: col, count });
    const r = rows[0];
    return { ok: true, clamped: count !== req.body.count, plan: { date: r.date, noon: r.noon, afternoon: r.afternoon, night: r.night } };
  });

  // ---------- PUT /api/admin/menus/:date (bổ sung mục 7.5) ----------
  app.put('/admin/menus/:date', {
    onRequest: [app.requirePerm('meal:report', 'admin:hr')],
    schema: {
      tags: ['Meals'], summary: 'Nhập / sửa thực đơn 1 ngày (Bếp / Nhân sự)', security: auth,
      params: z.object({ date: DateIso }),
      body: z.object({
        savory1: z.string().trim().min(1).max(120), savory2: z.string().trim().min(1).max(120),
        noodle: z.string().trim().min(1).max(120), veg: z.string().trim().min(1).max(120),
      }),
    },
  }, async (req) => {
    const d = req.params.date;
    const b = req.body;
    await tx(pool, async (c) => {
      await c.query(
        `INSERT INTO daily_menus(date, weekday_label, savory1, savory2, noodle, veg) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (date) DO UPDATE SET savory1 = $3, savory2 = $4, noodle = $5, veg = $6`,
        [d, weekdayLabel(d), b.savory1, b.savory2, b.noodle, b.veg],
      );
      // Đồng bộ tên món trong các đăng ký đã có của ngày đó
      for (const cat of ['savory1', 'savory2', 'noodle', 'veg'] as const) {
        await c.query('UPDATE meal_selections SET dish_name = $1 WHERE date = $2 AND category = $3', [b[cat], d, cat]);
      }
      await c.query('INSERT INTO shift_meal_plans(date) VALUES ($1) ON CONFLICT DO NOTHING', [d]);
      await audit(c, req.auth.employeeCode, 'meal.menu_upsert', d, b);
    });
    return { ok: true, menu: { date: d, weekdayLabel: weekdayLabel(d), ...b } };
  });

  // ---------- GET /api/meals/report/export.csv ----------
  app.get('/meals/report/export.csv', {
    onRequest: [app.requirePerm('meal:report')],
    schema: { tags: ['Meals'], summary: 'Tải báo cáo đối soát (CSV mở được bằng Excel)', security: auth },
  }, async (_req, reply) => {
    const stats = await departmentStats();
    const esc = (v: unknown) => {
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = ['BoPhan,SLBaoCom,MonMan,BunNuoc,MonChay,DaQuetThe'];
    const t = { p: 0, s: 0, n: 0, v: 0, sc: 0 };
    for (const s of stats) {
      lines.push([s.department, s.plannedCount, s.savoryCount, s.noodleCount, s.vegCount, s.scannedCount].map(esc).join(','));
      t.p += s.plannedCount; t.s += s.savoryCount; t.n += s.noodleCount; t.v += s.vegCount; t.sc += s.scannedCount;
    }
    lines.push(['TỔNG CỘNG TOÀN NHÀ MÁY', t.p, t.s, t.n, t.v, t.sc].map(esc).join(','));
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="bao-cao-doi-soat-${today()}.csv"`);
    return '﻿' + lines.join('\r\n') + '\r\n';
  });
}
