/**
 * Quản lý Phiếu lương tự tạm tính:
 *  - Tự tổng hợp từ Sản lượng công đoạn đã duyệt (May / Wash) + Giờ OT đã duyệt + Lương cơ bản & Phụ cấp
 *  - Admin/Kế toán điều chỉnh khoản cộng/trừ, phát hành phiếu lương (tự gửi Thông báo In-app + Push) & xuất Excel
 *  - Nhân viên dùng mã PIN 4 số mở xem chi tiết bảng kê sản phẩm & xác nhận / phản hồi phiếu lương
 */
import { randomInt } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { tx } from '../db.js';
import { forbidden, notFound, unauthorized, unprocessable } from '../lib/errors.js';
import { verifySecret } from '../lib/password.js';
import { vnDateIso } from '../lib/time.js';
import { auth, Code, MonthIso } from '../schemas.js';
import { sendNotification } from '../services/notifications.js';
import { audit } from '../services/org.js';

const tags = ['Payroll'];

function newId(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}${randomInt(1000, 9999)}`;
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Tính tổng số giờ từ chuỗi giờ OT (VD "17:00 - 19:00" = 2, "06:30 - 07:30  17:00 - 19:00" = 3) */
export function parseOtHours(otTimeText: string): number {
  const re = /(\d{1,2}):(\d{2})\s*[-–~]\s*(\d{1,2}):(\d{2})/g;
  let totalMins = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(otTimeText)) !== null) {
    const start = Number(m[1]) * 60 + Number(m[2]);
    let end = Number(m[3]) * 60 + Number(m[4]);
    if (end <= start) end += 24 * 60;
    totalMins += Math.max(0, end - start);
  }
  return Math.round((totalMins / 60) * 100) / 100;
}

function mapPayslip(r: any, includeSensitive = true) {
  const base = {
    id: r.id,
    periodMonth: r.period_month,
    employeeCode: r.employee_code,
    employeeName: r.employee_name,
    department: r.department ?? '',
    positionName: r.position_name ?? '',
    productionQty: Number(r.production_qty ?? 0),
    otCount: Number(r.ot_count ?? 0),
    otHours: Number(r.ot_hours ?? 0),
    status: r.status as 'draft' | 'published',
    workerConfirmed: Boolean(r.worker_confirmed),
    confirmedAt: r.confirmed_at ? new Date(r.confirmed_at).toISOString() : null,
    workerFeedback: r.worker_feedback ?? '',
    publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
  if (!includeSensitive) {
    return { ...base, locked: true as const };
  }
  return {
    ...base,
    locked: false as const,
    baseSalary: roundMoney(Number(r.base_salary ?? 0)),
    allowance: roundMoney(Number(r.allowance ?? 0)),
    productionAmount: roundMoney(Number(r.production_amount ?? 0)),
    otAmount: roundMoney(Number(r.ot_amount ?? 0)),
    bonus: roundMoney(Number(r.bonus ?? 0)),
    deduction: roundMoney(Number(r.deduction ?? 0)),
    netSalary: roundMoney(Number(r.net_salary ?? 0)),
    note: r.note ?? '',
    breakdown: Array.isArray(r.breakdown_json) ? r.breakdown_json : [],
  };
}

export async function payrollRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock } = app.deps;

  // =============================== QUẢN LÝ PHIẾU LƯƠNG ===============================
  app.get('/payroll', {
    onRequest: [app.requirePerm('payroll:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Danh sách phiếu lương tạm tính / đã phát hành theo tháng',
      security: auth,
      querystring: z.object({
        month: MonthIso.optional(),
        department: z.string().max(200).optional(),
        status: z.enum(['draft', 'published']).optional(),
        q: z.string().max(100).optional(),
      }),
    },
  }, async (req) => {
    const month = req.query.month ?? vnDateIso(clock()).slice(0, 7);
    const where: string[] = ['period_month = $1'];
    const params: unknown[] = [month];
    if (req.query.department?.trim()) {
      params.push(req.query.department.trim());
      where.push(`lower(department) = lower($${params.length})`);
    }
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`status = $${params.length}`);
    }
    if (req.query.q?.trim()) {
      params.push(`%${req.query.q.trim().toLowerCase()}%`);
      where.push(`(lower(employee_code) LIKE $${params.length} OR lower(employee_name) LIKE $${params.length})`);
    }
    const { rows } = await pool.query(
      `SELECT * FROM payslips WHERE ${where.join(' AND ')} ORDER BY net_salary DESC, employee_code ASC`,
      params,
    );
    const payslips = rows.map((r) => mapPayslip(r, true));
    return {
      ok: true,
      month,
      totalCount: payslips.length,
      totalNetSalary: roundMoney(payslips.reduce((s, p: any) => s + p.netSalary, 0)),
      totalProductionAmount: roundMoney(payslips.reduce((s, p: any) => s + p.productionAmount, 0)),
      payslips,
    };
  });

  app.post('/payroll/calculate', {
    onRequest: [app.requirePerm('payroll:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Tự tạm tính phiếu lương tháng từ sản lượng công đoạn + OT + lương/phụ cấp nhân viên',
      security: auth,
      body: z.object({
        month: MonthIso,
        department: z.string().trim().max(200).optional(),
        employeeCodes: z.array(Code).max(5000).optional(),
        defaultOtHourlyRate: z.coerce.number().min(0).max(10_000_000).optional().default(0),
        overwriteDrafts: z.boolean().optional().default(true),
      }),
    },
  }, async (req) => {
    const b = req.body;
    const result = await tx(pool, async (c) => {
      const empWhere: string[] = [`status <> 'resigned'`];
      const empParams: unknown[] = [];
      if (b.department?.trim()) {
        empParams.push(b.department.trim());
        empWhere.push(`lower(btrim(department)) = lower(btrim($${empParams.length}))`);
      }
      if (b.employeeCodes && b.employeeCodes.length > 0) {
        empParams.push(b.employeeCodes);
        empWhere.push(`code = ANY($${empParams.length})`);
      }

      const emps = (
        await c.query(
          `SELECT code, name, department, team, base_salary, allowance, ot_hourly_rate
             FROM employees WHERE ${empWhere.join(' AND ')} ORDER BY code`,
          empParams,
        )
      ).rows;
      if (emps.length === 0) {
        return { createdOrUpdated: 0, skippedPublished: 0, payslips: [] };
      }
      const codes = emps.map((e) => e.code);

      const monthStart = `${b.month}-01`;
      const [prodRows, otRows, existingRows] = await Promise.all([
        c
          .query(
            `SELECT l.employee_code, l.order_code, l.order_type, l.operation_code, l.operation_name, l.unit_price,
                    COALESCE(o.external->>'sku', o.external->>'skuName', '') AS ps_code,
                    SUM(l.quantity) AS qty, SUM(l.total_amount) AS amount
               FROM production_logs l
               LEFT JOIN production_orders o ON o.id = l.order_id
              WHERE l.status = 'approved'
                AND l.work_date >= $1::date
                AND l.work_date < ($1::date + interval '1 month')
                AND l.employee_code = ANY($2)
              GROUP BY l.employee_code, l.order_code, l.order_type, l.operation_code, l.operation_name, l.unit_price, ps_code
              ORDER BY l.order_code, l.operation_code`,
            [monthStart, codes],
          )
          .then((r) => r.rows),
        c
          .query(
            `SELECT w.employee_code, o.id AS order_id, o.ot_time_text
               FROM ot_workers w
               JOIN ot_orders o ON o.id = w.order_id
              WHERE o.status = 'approved'
                AND o.date >= $1::date
                AND o.date < ($1::date + interval '1 month')
                AND w.employee_code = ANY($2)`,
            [monthStart, codes],
          )
          .then((r) => r.rows),
        c
          .query(`SELECT id, employee_code, status, bonus, deduction, note FROM payslips WHERE period_month = $1 AND employee_code = ANY($2)`, [
            b.month,
            codes,
          ])
          .then((r) => r.rows),
      ]);

      const prodByEmp = new Map<string, any[]>();
      for (const r of prodRows) {
        let list = prodByEmp.get(r.employee_code);
        if (!list) {
          list = [];
          prodByEmp.set(r.employee_code, list);
        }
        list.push({
          orderCode: r.order_code,
          psCode: typeof r.ps_code === 'string' ? r.ps_code.trim() : '',
          orderType: r.order_type,
          operationCode: r.operation_code,
          operationName: r.operation_name,
          unitPrice: roundMoney(Number(r.unit_price ?? 0)),
          quantity: Number(r.qty ?? 0),
          amount: roundMoney(Number(r.amount ?? 0)),
        });
      }

      const otByEmp = new Map<string, { count: number; hours: number }>();
      for (const r of otRows) {
        const cur = otByEmp.get(r.employee_code) ?? { count: 0, hours: 0 };
        cur.count += 1;
        cur.hours = Math.round((cur.hours + parseOtHours(r.ot_time_text ?? '')) * 100) / 100;
        otByEmp.set(r.employee_code, cur);
      }

      const existingMap = new Map(existingRows.map((x) => [x.employee_code, x]));
      let skippedPublished = 0;
      const toSave: {
        id: string;
        code: string;
        name: string;
        department: string;
        positionName: string;
        baseSalary: number;
        allowance: number;
        prodQty: number;
        prodAmount: number;
        otCount: number;
        otHours: number;
        otAmount: number;
        bonus: number;
        deduction: number;
        netSalary: number;
        breakdownJson: string;
        note: string;
      }[] = [];

      for (const emp of emps) {
        const existing = existingMap.get(emp.code);
        if (existing?.status === 'published' || (existing && !b.overwriteDrafts)) {
          skippedPublished++;
          continue;
        }
        const breakdown = prodByEmp.get(emp.code) ?? [];
        const prodQty = breakdown.reduce((s, x) => s + x.quantity, 0);
        const prodAmount = roundMoney(breakdown.reduce((s, x) => s + x.amount, 0));

        const otStat = otByEmp.get(emp.code) ?? { count: 0, hours: 0 };
        const effectiveOtRate = Number(emp.ot_hourly_rate ?? 0) > 0 ? Number(emp.ot_hourly_rate) : b.defaultOtHourlyRate;
        const otAmount = roundMoney(otStat.hours * effectiveOtRate);

        const baseSalary = roundMoney(Number(emp.base_salary ?? 0));
        const allowance = roundMoney(Number(emp.allowance ?? 0));
        const bonus = roundMoney(Number(existing?.bonus ?? 0));
        const deduction = roundMoney(Number(existing?.deduction ?? 0));
        const netSalary = roundMoney(baseSalary + allowance + prodAmount + otAmount + bonus - deduction);
        toSave.push({
          id: existing?.id ?? newId('pay'),
          code: emp.code,
          name: emp.name,
          department: emp.department ?? '',
          positionName: emp.team ?? '',
          baseSalary,
          allowance,
          prodQty,
          prodAmount,
          otCount: otStat.count,
          otHours: otStat.hours,
          otAmount,
          bonus,
          deduction,
          netSalary,
          breakdownJson: JSON.stringify(breakdown),
          note: existing?.note ?? '',
        });
      }

      let savedRows: any[] = [];
      if (toSave.length > 0) {
        const upserted = (
          await c.query(
            `INSERT INTO payslips(
               id, period_month, employee_code, employee_name, department, position_name,
               base_salary, allowance, production_qty, production_amount, ot_count, ot_hours, ot_amount,
               bonus, deduction, net_salary, breakdown_json, note, status, generated_by_code
             )
             SELECT u.id, $1, u.code, u.name, u.dept, u.pos,
                    u.base_sal, u.allow, u.p_qty, u.p_amt, u.o_cnt, u.o_hrs, u.o_amt,
                    u.bonus, u.deduct, u.net, u.bk, u.note, 'draft', $2
               FROM unnest(
                 $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
                 $8::numeric[], $9::numeric[], $10::int[], $11::numeric[], $12::int[], $13::numeric[], $14::numeric[],
                 $15::numeric[], $16::numeric[], $17::numeric[], $18::jsonb[], $19::text[]
               ) AS u(
                 id, code, name, dept, pos,
                 base_sal, allow, p_qty, p_amt, o_cnt, o_hrs, o_amt,
                 bonus, deduct, net, bk, note
               )
             ON CONFLICT (period_month, employee_code)
             DO UPDATE SET
               employee_name = EXCLUDED.employee_name,
               department = EXCLUDED.department,
               position_name = EXCLUDED.position_name,
               base_salary = EXCLUDED.base_salary,
               allowance = EXCLUDED.allowance,
               production_qty = EXCLUDED.production_qty,
               production_amount = EXCLUDED.production_amount,
               ot_count = EXCLUDED.ot_count,
               ot_hours = EXCLUDED.ot_hours,
               ot_amount = EXCLUDED.ot_amount,
               net_salary = EXCLUDED.net_salary,
               breakdown_json = EXCLUDED.breakdown_json,
               generated_by_code = EXCLUDED.generated_by_code,
               updated_at = now()
             RETURNING *`,
            [
              b.month,
              req.auth.employeeCode,
              toSave.map((x) => x.id),
              toSave.map((x) => x.code),
              toSave.map((x) => x.name),
              toSave.map((x) => x.department),
              toSave.map((x) => x.positionName),
              toSave.map((x) => x.baseSalary),
              toSave.map((x) => x.allowance),
              toSave.map((x) => x.prodQty),
              toSave.map((x) => x.prodAmount),
              toSave.map((x) => x.otCount),
              toSave.map((x) => x.otHours),
              toSave.map((x) => x.otAmount),
              toSave.map((x) => x.bonus),
              toSave.map((x) => x.deduction),
              toSave.map((x) => x.netSalary),
              toSave.map((x) => x.breakdownJson),
              toSave.map((x) => x.note),
            ],
          )
        ).rows;
        savedRows = upserted.map((r) => mapPayslip(r, true));
      }
      const createdOrUpdated = savedRows.length;

      await audit(c, req.auth.employeeCode, 'payroll.calculate', b.month, {
        createdOrUpdated, skippedPublished,
      });
      return { createdOrUpdated, skippedPublished, payslips: savedRows };
    });

    return {
      ok: true,
      month: b.month,
      ...result,
      message: `Đã tự tạm tính ${result.createdOrUpdated} phiếu lương tháng ${b.month}${result.skippedPublished ? ` (giữ nguyên ${result.skippedPublished} phiếu đã phát hành)` : ''}.`,
    };
  });

  app.put('/payroll/:id', {
    onRequest: [app.requirePerm('payroll:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Chỉnh sửa khoản lương / thưởng / khấu trừ trên phiếu lương',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        baseSalary: z.coerce.number().min(0).max(500_000_000).optional(),
        allowance: z.coerce.number().min(0).max(500_000_000).optional(),
        otAmount: z.coerce.number().min(0).max(500_000_000).optional(),
        bonus: z.coerce.number().min(0).max(500_000_000).optional(),
        deduction: z.coerce.number().min(0).max(500_000_000).optional(),
        note: z.string().trim().max(1000).optional(),
      }),
    },
  }, async (req) => {
    const b = req.body;
    const updated = await tx(pool, async (c) => {
      const cur = (await c.query('SELECT * FROM payslips WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!cur) throw notFound('PAYSLIP_NOT_FOUND', 'Không tìm thấy phiếu lương.');
      const baseSalary = roundMoney(b.baseSalary ?? Number(cur.base_salary));
      const allowance = roundMoney(b.allowance ?? Number(cur.allowance));
      const prodAmount = roundMoney(Number(cur.production_amount));
      const otAmount = roundMoney(b.otAmount ?? Number(cur.ot_amount));
      const bonus = roundMoney(b.bonus ?? Number(cur.bonus));
      const deduction = roundMoney(b.deduction ?? Number(cur.deduction));
      const netSalary = roundMoney(baseSalary + allowance + prodAmount + otAmount + bonus - deduction);
      const row = (
        await c.query(
          `UPDATE payslips
              SET base_salary = $2, allowance = $3, ot_amount = $4, bonus = $5, deduction = $6,
                  net_salary = $7, note = COALESCE($8, note), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [cur.id, baseSalary, allowance, otAmount, bonus, deduction, netSalary, b.note ?? null],
        )
      ).rows[0];
      await audit(c, req.auth.employeeCode, 'payroll.update', cur.id, { netSalary });
      return mapPayslip(row, true);
    });
    return { ok: true, payslip: updated, message: `Đã cập nhật phiếu lương của ${updated.employeeCode}.` };
  });

  app.post('/payroll/publish', {
    onRequest: [app.requirePerm('payroll:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Phát hành & gửi thông báo phiếu lương tháng (In-app + Push) tới nhân viên',
      security: auth,
      body: z.object({
        month: MonthIso,
        payslipIds: z.array(z.string().min(1)).max(5000).optional(),
        sendNotification: z.boolean().optional().default(true),
      }),
    },
  }, async (req) => {
    const b = req.body;
    const res = await tx(pool, async (c) => {
      const where = b.payslipIds && b.payslipIds.length > 0 ? 'id = ANY($1) AND period_month = $2' : 'period_month = $1';
      const params = b.payslipIds && b.payslipIds.length > 0 ? [b.payslipIds, b.month] : [b.month];
      const { rows } = await c.query(
        `UPDATE payslips
            SET status = 'published', published_at = COALESCE(published_at, now()), updated_at = now()
          WHERE ${where}
          RETURNING employee_code`,
        params,
      );
      const codes = [...new Set(rows.map((r) => r.employee_code))];
      if (codes.length === 0) {
        throw unprocessable('NO_PAYSLIPS_TO_PUBLISH', `Chưa có phiếu lương nào trong tháng ${b.month} để gửi. Hãy bấm Tự tạm tính trước.`);
      }

      let notifyRes = null;
      if (b.sendNotification) {
        notifyRes = await sendNotification({
          q: c,
          title: `Phiếu lương tạm tính tháng ${b.month}`,
          body: `Phòng Nhân sự đã phát hành phiếu lương tháng ${b.month}. Vui lòng mở mục Phiếu lương và nhập PIN để kiểm tra & xác nhận.`,
          category: 'payslip',
          targetType: 'employees',
          targetEmployeeCodes: codes,
          senderCode: req.auth.employeeCode,
          senderName: req.auth.employeeName,
        });
      }
      await audit(c, req.auth.employeeCode, 'payroll.publish', b.month, { count: codes.length });
      return { publishedCount: codes.length, notifyRes };
    });

    return {
      ok: true,
      month: b.month,
      ...res,
      message: `Đã phát hành phiếu lương tháng ${b.month} tới ${res.publishedCount} nhân sự.`,
    };
  });

  app.get('/payroll/export.xlsx', {
    onRequest: [app.requirePerm('payroll:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Xuất bảng lương tháng ra file Excel .xlsx',
      security: auth,
      querystring: z.object({ month: MonthIso }),
    },
  }, async (req, reply) => {
    const rows = (
      await pool.query('SELECT * FROM payslips WHERE period_month = $1 ORDER BY department, employee_code', [req.query.month])
    ).rows;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(`Luong_${req.query.month}`);
    ws.addRow([
      'Mã NV', 'Họ và tên', 'Bộ phận', 'Vị trí', 'Lương cơ bản', 'Phụ cấp',
      'SL sản phẩm', 'Tiền sản lượng', 'Số phiếu OT', 'Giờ OT', 'Tiền OT',
      'Thưởng', 'Khấu trừ', 'Thực lãnh', 'Trạng thái', 'NV xác nhận', 'Ghi chú',
    ]);
    ws.getRow(1).font = { bold: true };
    for (const r of rows) {
      ws.addRow([
        r.employee_code, r.employee_name, r.department, r.position_name,
        Number(r.base_salary), Number(r.allowance),
        Number(r.production_qty), Number(r.production_amount),
        Number(r.ot_count), Number(r.ot_hours), Number(r.ot_amount),
        Number(r.bonus), Number(r.deduction), Number(r.net_salary),
        r.status === 'published' ? 'Đã phát hành' : 'Tạm tính (Nháp)',
        r.worker_confirmed ? 'Đã xác nhận' : 'Chưa',
        r.worker_feedback || r.note || '',
      ]);
    }
    ws.columns.forEach((c) => { c.width = 18; });
    const buf = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="phieu-luong-${req.query.month}.xlsx"`);
    return buf;
  });

  // =============================== PHIẾU LƯƠNG CÁ NHÂN (MỌI USER ĐĂNG NHẬP) ===============================
  app.get('/payroll/my', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Danh sách các kỳ phiếu lương đã phát hành của bản thân (ẩn số tiền cho tới khi nhập PIN)',
      security: auth,
    },
  }, async (req) => {
    const { rows } = await pool.query(
      `SELECT * FROM payslips WHERE employee_code = $1 AND status = 'published' ORDER BY period_month DESC`,
      [req.auth.employeeCode],
    );
    return {
      ok: true,
      payslips: rows.map((r) => mapPayslip(r, false)),
    };
  });

  app.post('/payroll/my/:id/unlock', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Nhập mã PIN 4 số để mở xem chi tiết số tiền & bảng kê sản lượng của phiếu lương',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
      body: z.object({ pin: z.string().min(3).max(32) }),
    },
  }, async (req) => {
    const emp = (await pool.query('SELECT pin_hash FROM employees WHERE code = $1', [req.auth.employeeCode])).rows[0];
    if (!emp || !(await verifySecret(req.body.pin, emp.pin_hash))) {
      throw unauthorized('INVALID_PIN', 'Mã PIN không đúng. Vui lòng kiểm tra lại.');
    }
    const r = (
      await pool.query(`SELECT * FROM payslips WHERE id = $1 AND employee_code = $2 AND status = 'published'`, [
        req.params.id,
        req.auth.employeeCode,
      ])
    ).rows[0];
    if (!r) throw notFound('PAYSLIP_NOT_FOUND', 'Không tìm thấy phiếu lương.');
    return { ok: true, payslip: mapPayslip(r, true) };
  });

  app.post('/payroll/my/:id/confirm', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Nhân viên xác nhận phiếu lương hoặc gửi thắc mắc cho Nhân sự/Kế toán',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        confirmed: z.boolean().optional().default(true),
        feedback: z.string().trim().max(1000).optional().default(''),
      }),
    },
  }, async (req) => {
    const cur = (
      await pool.query(`SELECT * FROM payslips WHERE id = $1 AND employee_code = $2 AND status = 'published'`, [
        req.params.id,
        req.auth.employeeCode,
      ])
    ).rows[0];
    if (!cur) throw notFound('PAYSLIP_NOT_FOUND', 'Không tìm thấy phiếu lương.');
    if (req.auth.employeeCode !== cur.employee_code) {
      throw forbidden('FORBIDDEN', 'Bạn chỉ được xác nhận phiếu lương của chính mình.');
    }
    const r = (
      await pool.query(
        `UPDATE payslips
            SET worker_confirmed = $2,
                confirmed_at = CASE WHEN $2 THEN COALESCE(confirmed_at, now()) ELSE confirmed_at END,
                worker_feedback = COALESCE(NULLIF($3, ''), worker_feedback),
                updated_at = now()
          WHERE id = $1 RETURNING *`,
        [cur.id, req.body.confirmed, req.body.feedback],
      )
    ).rows[0];
    await audit(pool, req.auth.employeeCode, 'payroll.worker_feedback', cur.id, {
      confirmed: req.body.confirmed, hasFeedback: !!req.body.feedback,
    });
    return {
      ok: true,
      payslip: mapPayslip(r, true),
      message: req.body.feedback ? 'Đã gửi phản hồi phiếu lương tới bộ phận Nhân sự.' : 'Đã xác nhận phiếu lương.',
    };
  });
}
