/**
 * Quản lý Sản xuất:
 *  - Bộ danh mục công đoạn May / Wash (STT, Mã, Tên, Đơn giá, Ghi chú) + Nhập/Xuất Excel
 *  - Đơn hàng tách riêng loại (May riêng / Wash riêng) kiểu Semwash (chỉ tạo đơn, không nhập xuất)
 *  - Công nhân tự ghi nhận sản lượng công đoạn (chờ duyệt + chặn vượt số lượng đơn hàng)
 */
import { randomInt } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { tx } from '../db.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { vnDateIso } from '../lib/time.js';
import { auth, Code, DateIso, OptionalDateIso, ProductionOrderStatusSchema, ProductionTypeSchema } from '../schemas.js';
import { sendNotification } from '../services/notifications.js';
import { findGroupOperation } from '../services/operation-groups.js';
import { audit, type AuthUser } from '../services/org.js';

const tags = ['Production'];

function newId(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}${randomInt(1000, 9999)}`;
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

function normKey(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cellText(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '';
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('richText' in val && Array.isArray(val.richText)) return val.richText.map((r) => r.text).join('').trim();
    if ('result' in val && val.result !== undefined) return cellText(val.result as ExcelJS.CellValue);
  }
  return String(val).trim();
}

function parseOpCategory(raw: string): 'may' | 'wash' | null {
  const k = normKey(raw);
  if (!k) return null;
  if (k === 'may' || k.includes('sewing') || k.includes('may mac')) return 'may';
  if (k === 'wash' || k.includes('giat') || k.includes('ry')) return 'wash';
  return null;
}

function mapOperation(r: any) {
  return {
    id: r.id,
    stt: Number(r.stt ?? 1),
    code: r.code,
    name: r.name,
    category: r.category as 'may' | 'wash',
    unitPrice: roundMoney(Number(r.unit_price ?? 0)),
    note: r.note ?? '',
    isActive: Boolean(r.is_active),
  };
}

function mapLog(r: any) {
  return {
    id: r.id,
    orderId: r.order_id,
    orderOpId: r.order_op_id,
    orderCode: r.order_code,
    orderType: r.order_type as 'may' | 'wash',
    operationCode: r.operation_code,
    operationName: r.operation_name,
    operationGroupCode: r.operation_group_code ?? '',
    operationGroupName: r.operation_group_name ?? '',
    employeeCode: r.employee_code,
    employeeName: r.employee_name,
    department: r.department ?? '',
    workDate: r.work_date,
    quantity: Number(r.quantity),
    unitPrice: roundMoney(Number(r.unit_price ?? 0)),
    totalAmount: roundMoney(Number(r.total_amount ?? 0)),
    note: r.note ?? '',
    status: r.status as 'pending' | 'approved' | 'rejected',
    reviewedByCode: r.reviewed_by_code ?? null,
    reviewedByName: r.reviewed_by_name ?? null,
    reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
    reviewNote: r.review_note ?? '',
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/**
 * Số lượng còn được ghi cho 1 phiếu (không tính chính phiếu đó).
 *  - Phiếu gắn công đoạn của đơn (order_op_id): chỉ tiêu = chỉ tiêu công đoạn trong đơn.
 *  - Phiếu chọn theo Nhóm → Công đoạn (order_op_id trống): chỉ tiêu = số lượng đơn hàng, cộng dồn theo mã công đoạn.
 */
async function remainingForLog(c: any, cur: any): Promise<{ targetQty: number; otherUsed: number; remaining: number }> {
  let targetQty: number;
  let otherUsed: number;
  if (cur.order_op_id) {
    const opRow = (await c.query('SELECT target_qty FROM production_order_operations WHERE id = $1 FOR UPDATE', [cur.order_op_id])).rows[0];
    targetQty = Number(opRow?.target_qty ?? 0);
    otherUsed = Number((await c.query(
      `SELECT COALESCE(SUM(quantity), 0) AS n FROM production_logs
        WHERE order_op_id = $1 AND id <> $2 AND status IN ('pending', 'approved')`,
      [cur.order_op_id, cur.id],
    )).rows[0].n);
  } else {
    const ord = (await c.query('SELECT target_qty FROM production_orders WHERE id = $1 FOR UPDATE', [cur.order_id])).rows[0];
    targetQty = Number(ord?.target_qty ?? 0);
    otherUsed = Number((await c.query(
      `SELECT COALESCE(SUM(quantity), 0) AS n FROM production_logs
        WHERE order_id = $1 AND order_op_id IS NULL AND operation_code = $2 AND id <> $3 AND status IN ('pending', 'approved')`,
      [cur.order_id, cur.operation_code, cur.id ?? ''],
    )).rows[0].n);
  }
  return { targetQty, otherUsed, remaining: Math.max(0, targetQty - otherUsed) };
}

const OperationBody = z.object({
  stt: z.coerce.number().int().min(1).max(100_000).optional().default(1),
  code: Code,
  name: z.string().trim().min(1, 'Tên công đoạn không được trống').max(200),
  category: ProductionTypeSchema,
  unitPrice: z.coerce.number().min(0).max(50_000_000).default(0),
  note: z.string().trim().max(500).optional().default(''),
  isActive: z.boolean().optional().default(true),
});

const OrderOperationInput = z.object({
  operationId: z.string().min(1).optional(),
  stt: z.coerce.number().int().min(1).max(100_000).optional().default(1),
  operationCode: Code,
  operationName: z.string().trim().min(1).max(200),
  /** Bỏ trống = lấy đơn giá hiện hành trong danh mục công đoạn (operationId) */
  unitPrice: z.coerce.number().min(0).max(50_000_000).optional(),
  targetQty: z.coerce.number().int().min(1).max(1_000_000).optional(),
  note: z.string().trim().max(500).optional().default(''),
});

const OrderBody = z.object({
  orderCode: Code,
  orderType: ProductionTypeSchema,
  styleCode: z.string().trim().max(100).optional().default(''),
  customerName: z.string().trim().max(200).optional().default(''),
  colorSpec: z.string().trim().max(200).optional().default(''),
  department: z.string().trim().max(200).optional().default(''),
  targetQty: z.coerce.number().int().min(1, 'Số lượng đơn hàng phải > 0').max(1_000_000),
  startDate: OptionalDateIso.optional().default(''),
  dueDate: OptionalDateIso.optional().default(''),
  status: ProductionOrderStatusSchema.optional().default('in_progress'),
  note: z.string().trim().max(1000).optional().default(''),
  operations: z.array(OrderOperationInput).min(1, 'Đơn hàng phải có ít nhất 1 công đoạn').max(300),
});

export async function productionRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock } = app.deps;

  const canSeeAllLogs = (u: AuthUser) =>
    u.permissions.has('prod:approve') || u.permissions.has('prod:manage') || u.permissions.has('admin:hr');

  async function hydrateOrders(orderRows: any[]) {
    if (orderRows.length === 0) return [];
    const orderIds = orderRows.map((o) => o.id);
    const [opRows, aggRows] = await Promise.all([
      pool
        .query(
          `SELECT * FROM production_order_operations WHERE order_id = ANY($1)
            ORDER BY order_id, stt ASC, operation_code ASC`,
          [orderIds],
        )
        .then((r) => r.rows),
      pool
        .query(
          `SELECT order_op_id,
                  COALESCE(SUM(quantity) FILTER (WHERE status = 'approved'), 0) AS approved_qty,
                  COALESCE(SUM(quantity) FILTER (WHERE status = 'pending'), 0) AS pending_qty,
                  COALESCE(SUM(total_amount) FILTER (WHERE status = 'approved'), 0) AS approved_amount
             FROM production_logs
            WHERE order_id = ANY($1)
            GROUP BY order_op_id`,
          [orderIds],
        )
        .then((r) => r.rows),
    ]);

    const aggByOp = new Map(aggRows.map((a) => [a.order_op_id, a]));
    const opsByOrder = new Map<string, any[]>();
    for (const op of opRows) {
      const agg = aggByOp.get(op.id);
      const approvedQty = Number(agg?.approved_qty ?? 0);
      const pendingQty = Number(agg?.pending_qty ?? 0);
      const targetQty = Number(op.target_qty);
      const remainingQty = Math.max(0, targetQty - approvedQty - pendingQty);
      const mapped = {
        id: op.id,
        orderId: op.order_id,
        operationId: op.operation_id ?? null,
        stt: Number(op.stt),
        operationCode: op.operation_code,
        operationName: op.operation_name,
        category: op.category as 'may' | 'wash',
        unitPrice: roundMoney(Number(op.unit_price ?? 0)),
        targetQty,
        approvedQty,
        pendingQty,
        remainingQty,
        approvedAmount: roundMoney(Number(agg?.approved_amount ?? 0)),
        note: op.note ?? '',
      };
      let list = opsByOrder.get(op.order_id);
      if (!list) {
        list = [];
        opsByOrder.set(op.order_id, list);
      }
      list.push(mapped);
    }

    return orderRows.map((o) => {
      const operations = opsByOrder.get(o.id) ?? [];
      const totalTargetUnits = operations.reduce((s, x) => s + x.targetQty, 0);
      const totalApprovedUnits = operations.reduce((s, x) => s + x.approvedQty, 0);
      const totalPendingUnits = operations.reduce((s, x) => s + x.pendingQty, 0);
      const totalApprovedAmount = roundMoney(operations.reduce((s, x) => s + x.approvedAmount, 0));
      const progressPct = totalTargetUnits > 0 ? Math.min(100, Math.round((totalApprovedUnits / totalTargetUnits) * 100)) : 0;
      return {
        id: o.id,
        orderCode: o.order_code,
        orderType: o.order_type as 'may' | 'wash',
        styleCode: o.style_code ?? '',
        customerName: o.customer_name ?? '',
        colorSpec: o.color_spec ?? '',
        department: o.department ?? '',
        targetQty: Number(o.target_qty),
        startDate: o.start_date ?? '',
        dueDate: o.due_date ?? '',
        status: o.status as 'draft' | 'in_progress' | 'completed' | 'closed',
        note: o.note ?? '',
        createdByCode: o.created_by_code,
        createdByName: o.created_by_name,
        createdAt: new Date(o.created_at).toISOString(),
        progressPct,
        totalApprovedUnits,
        totalPendingUnits,
        totalApprovedAmount,
        operations,
      };
    });
  }

  // =============================== DANH MỤC CÔNG ĐOẠN (MAY / WASH) ===============================
  app.get('/production/operations', {
    onRequest: [app.requirePerm('prod:log', 'prod:approve', 'prod:manage')],
    schema: {
      tags,
      summary: 'Danh mục công đoạn sản xuất (May / Wash)',
      security: auth,
      querystring: z.object({
        category: ProductionTypeSchema.optional(),
        q: z.string().max(100).optional(),
        includeInactive: z.enum(['true', 'false', '1', '0']).optional(),
      }),
    },
  }, async (req) => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (req.query.category) {
      params.push(req.query.category);
      where.push(`category = $${params.length}`);
    }
    if (req.query.includeInactive !== 'true' && req.query.includeInactive !== '1') {
      where.push('is_active = true');
    }
    if (req.query.q?.trim()) {
      params.push(`%${req.query.q.trim().toLowerCase()}%`);
      where.push(`(lower(code) LIKE $${params.length} OR lower(name) LIKE $${params.length} OR lower(note) LIKE $${params.length})`);
    }
    const { rows } = await pool.query(
      `SELECT * FROM production_operations ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY category ASC, stt ASC, code ASC`,
      params,
    );
    return { ok: true, operations: rows.map(mapOperation) };
  });

  app.post('/production/operations', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: { tags, summary: 'Thêm công đoạn sản xuất mới (May / Wash)', security: auth, body: OperationBody },
  }, async (req, reply) => {
    const b = req.body;
    if ((await pool.query('SELECT 1 FROM production_operations WHERE code = $1', [b.code])).rowCount) {
      throw conflict('OPERATION_CODE_EXISTS', `Mã công đoạn ${b.code} đã tồn tại.`);
    }
    const id = newId('op');
    const r = (
      await pool.query(
        `INSERT INTO production_operations(id, stt, code, name, category, unit_price, note, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [id, b.stt, b.code, b.name, b.category, roundMoney(b.unitPrice), b.note, b.isActive],
      )
    ).rows[0];
    await audit(pool, req.auth.employeeCode, 'production_op.create', id, { code: b.code, category: b.category, unitPrice: b.unitPrice });
    reply.status(201);
    return { ok: true, operation: mapOperation(r), message: `Đã thêm công đoạn ${b.code} — ${b.name}.` };
  });

  app.put('/production/operations/:id', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Cập nhật công đoạn sản xuất (không ảnh hưởng đơn giá đã snapshot ở đơn cũ)',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
      body: OperationBody,
    },
  }, async (req) => {
    const b = req.body;
    const id = req.params.id;
    if ((await pool.query('SELECT 1 FROM production_operations WHERE code = $1 AND id <> $2', [b.code, id])).rowCount) {
      throw conflict('OPERATION_CODE_EXISTS', `Mã công đoạn ${b.code} đã tồn tại.`);
    }
    const r = (
      await pool.query(
        `UPDATE production_operations
            SET stt = $2, code = $3, name = $4, category = $5, unit_price = $6, note = $7, is_active = $8, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, b.stt, b.code, b.name, b.category, roundMoney(b.unitPrice), b.note, b.isActive],
      )
    ).rows[0];
    if (!r) throw notFound('OPERATION_NOT_FOUND', 'Không tìm thấy công đoạn.');
    await audit(pool, req.auth.employeeCode, 'production_op.update', id, { code: b.code, unitPrice: b.unitPrice });
    return { ok: true, operation: mapOperation(r), message: `Đã cập nhật công đoạn ${b.code}.` };
  });

  app.delete('/production/operations/:id', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: { tags, summary: 'Xóa công đoạn sản xuất', security: auth, params: z.object({ id: z.string().min(1) }) },
  }, async (req) => {
    const r = (await pool.query('DELETE FROM production_operations WHERE id = $1 RETURNING code, name', [req.params.id])).rows[0];
    if (!r) throw notFound('OPERATION_NOT_FOUND', 'Không tìm thấy công đoạn.');
    await audit(pool, req.auth.employeeCode, 'production_op.delete', req.params.id, { code: r.code });
    return { ok: true, message: `Đã xóa công đoạn ${r.code} — ${r.name}.` };
  });

  app.get('/production/operations/export.xlsx', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Xuất danh mục công đoạn May/Wash (hoặc file mẫu nhập liệu) ra Excel .xlsx',
      security: auth,
      querystring: z.object({
        template: z.enum(['true', 'false', '1', '0']).optional(),
        category: ProductionTypeSchema.optional(),
      }),
    },
  }, async (req, reply) => {
    const templateOnly = req.query.template === 'true' || req.query.template === '1';
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('CongDoanSanXuat');
    ws.addRow(['STT', 'Mã công đoạn', 'Tên công đoạn', 'Phân loại (May/Wash)', 'Đơn giá', 'Ghi chú']);
    ws.getRow(1).font = { bold: true };
    if (templateOnly) {
      ws.addRow([1, 'MAY-10', 'Vắt sổ tay áo', 'May', 1500, 'Mẫu công đoạn may']);
      ws.addRow([1, 'WASH-10', 'Giặt đá nhẹ', 'Wash', 3000, 'Mẫu công đoạn wash']);
    } else {
      const params: unknown[] = [];
      const where = req.query.category ? (params.push(req.query.category), 'WHERE category = $1') : '';
      const rows = (await pool.query(`SELECT * FROM production_operations ${where} ORDER BY category, stt, code`, params)).rows;
      for (const r of rows) {
        ws.addRow([Number(r.stt), r.code, r.name, r.category === 'may' ? 'May' : 'Wash', roundMoney(Number(r.unit_price)), r.note]);
      }
    }
    ws.columns.forEach((c) => { c.width = 22; });
    const buf = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    const filename = templateOnly ? 'mau-cong-doan-may-wash.xlsx' : 'danh-muc-cong-doan.xlsx';
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${filename}"`);
    return buf;
  });

  app.post('/production/operations/import', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Nhập hàng loạt danh mục công đoạn từ Excel .xlsx',
      security: auth,
      querystring: z.object({
        dryRun: z.enum(['true', 'false', '1', '0']).optional().default('false'),
        defaultCategory: ProductionTypeSchema.optional().default('may'),
      }),
    },
  }, async (req) => {
    const file = await req.file();
    if (!file) throw unprocessable('FILE_REQUIRED', 'Vui lòng chọn file Excel (.xlsx) danh mục công đoạn.');
    const dryRun = req.query.dryRun === 'true' || req.query.dryRun === '1';
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await file.toBuffer()) as any);
    const ws = wb.worksheets[0];
    if (!ws) throw unprocessable('EXCEL_EMPTY', 'File Excel không có sheet dữ liệu.');

    const rawRows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const vals = Array.isArray(row.values) ? row.values : [];
      rawRows.push(vals.slice(1).map((v) => cellText(v as ExcelJS.CellValue)));
    });
    if (rawRows.length < 2) throw unprocessable('EXCEL_EMPTY', 'File không có dòng dữ liệu.');

    let headerIdx = -1;
    let col = { stt: -1, code: -1, name: -1, category: -1, price: -1, note: -1 };
    for (let i = 0; i < Math.min(rawRows.length, 15); i++) {
      const row = rawRows[i];
      const next = { stt: -1, code: -1, name: -1, category: -1, price: -1, note: -1 };
      row.forEach((cell, idx) => {
        const k = normKey(cell);
        if (k === 'stt' || k === 'so thu tu') next.stt = idx;
        else if (k.includes('ma cong doan') || k === 'ma' || k === 'code') next.code = idx;
        else if (k.includes('ten cong doan') || k === 'ten' || k === 'name') next.name = idx;
        else if (k.includes('phan loai') || k === 'loai' || k === 'nhom' || k === 'category') next.category = idx;
        else if (k.includes('don gia') || k === 'gia' || k === 'price') next.price = idx;
        else if (k.includes('ghi chu') || k === 'note') next.note = idx;
      });
      if (next.code !== -1 && next.name !== -1) {
        headerIdx = i;
        col = next;
        break;
      }
    }
    if (headerIdx === -1) {
      throw unprocessable('EXCEL_MISSING_COLUMNS', 'File thiếu cột "Mã công đoạn" hoặc "Tên công đoạn".');
    }

    const errors: { row: number; message: string }[] = [];
    const items: { stt: number; code: string; name: string; category: 'may' | 'wash'; unitPrice: number; note: string }[] = [];
    const seen = new Set<string>();
    for (let i = headerIdx + 1; i < rawRows.length; i++) {
      const r = rawRows[i];
      const rawCode = col.code !== -1 ? (r[col.code] ?? '') : '';
      const code = rawCode.trim().toUpperCase().replace(/\s+/g, '');
      const name = (col.name !== -1 ? (r[col.name] ?? '') : '').trim();
      if (!code && !name) continue;
      const errs: string[] = [];
      if (!code) errs.push('Thiếu Mã công đoạn');
      else if (seen.has(code)) errs.push(`Trùng mã ${code} trong file`);
      if (!name) errs.push('Thiếu Tên công đoạn');

      const sttRaw = col.stt !== -1 ? Number((r[col.stt] ?? '').replace(/[^\d]/g, '')) : i - headerIdx;
      const stt = Number.isFinite(sttRaw) && sttRaw > 0 ? sttRaw : i - headerIdx;

      const rawPrice = col.price !== -1 ? (r[col.price] ?? '') : '0';
      const cleanedPrice = rawPrice.replace(/\s+/g, '').replace(/,/g, '');
      const unitPrice = rawPrice ? Number(cleanedPrice) : 0;
      if (!Number.isFinite(unitPrice) || unitPrice < 0) errs.push(`Đơn giá "${rawPrice}" không hợp lệ`);

      const catRaw = col.category !== -1 ? (r[col.category] ?? '') : '';
      const category = catRaw ? parseOpCategory(catRaw) : req.query.defaultCategory;
      if (!category) errs.push(`Phân loại "${catRaw}" phải là May hoặc Wash`);

      const note = col.note !== -1 ? (r[col.note] ?? '').trim() : '';
      if (errs.length) {
        errors.push({ row: i + 1, message: errs.join('; ') });
      } else {
        seen.add(code);
        items.push({ stt, code, name, category: category!, unitPrice: roundMoney(unitPrice), note });
      }
    }

    if (!dryRun && items.length > 0) {
      await tx(pool, async (c) => {
        await c.query(
          `INSERT INTO production_operations(id, stt, code, name, category, unit_price, note, is_active)
           SELECT u.id, u.stt, u.code, u.name, u.category, u.unit_price, u.note, true
             FROM unnest(
               $1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::text[]
             ) AS u(id, stt, code, name, category, unit_price, note)
           ON CONFLICT (code)
           DO UPDATE SET stt = EXCLUDED.stt, name = EXCLUDED.name, category = EXCLUDED.category,
                         unit_price = EXCLUDED.unit_price, note = EXCLUDED.note, is_active = true, updated_at = now()`,
          [
            items.map(() => newId('op')),
            items.map((it) => it.stt),
            items.map((it) => it.code),
            items.map((it) => it.name),
            items.map((it) => it.category),
            items.map((it) => it.unitPrice),
            items.map((it) => it.note),
          ],
        );
        await audit(c, req.auth.employeeCode, 'production_op.import', 'excel', { count: items.length, errors: errors.length });
      });
    }

    return {
      ok: true,
      dryRun,
      totalRows: items.length + errors.length,
      validCount: items.length,
      errorCount: errors.length,
      errors: errors.slice(0, 50),
      preview: items.slice(0, 30),
      message: dryRun
        ? `Kiểm tra xong ${items.length + errors.length} dòng: hợp lệ ${items.length}, lỗi ${errors.length}.`
        : `Đã nhập ${items.length} công đoạn vào danh mục${errors.length ? ` (bỏ qua ${errors.length} dòng lỗi)` : ''}.`,
    };
  });

  // =============================== ĐƠN HÀNG SẢN XUẤT (MAY / WASH TÁCH RIÊNG) ===============================
  app.get('/production/orders', {
    onRequest: [app.requirePerm('prod:log', 'prod:approve', 'prod:manage')],
    schema: {
      tags,
      summary: 'Danh sách đơn hàng sản xuất tách riêng May / Wash kèm tiến độ từng công đoạn',
      security: auth,
      querystring: z.object({
        orderType: ProductionTypeSchema.optional(),
        status: ProductionOrderStatusSchema.optional(),
        q: z.string().max(100).optional(),
      }),
    },
  }, async (req) => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (req.query.orderType) {
      params.push(req.query.orderType);
      where.push(`order_type = $${params.length}`);
    }
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`status = $${params.length}`);
    }
    if (req.query.q?.trim()) {
      params.push(`%${req.query.q.trim().toLowerCase()}%`);
      const p = params.length;
      where.push(`(lower(order_code) LIKE $${p} OR lower(style_code) LIKE $${p} OR lower(customer_name) LIKE $${p} OR lower(department) LIKE $${p})`);
    }
    const { rows } = await pool.query(
      `SELECT * FROM production_orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'draft' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END, created_at DESC
        LIMIT 200`,
      params,
    );
    return { ok: true, orders: await hydrateOrders(rows) };
  });

  app.get('/production/orders/:id', {
    onRequest: [app.requirePerm('prod:log', 'prod:approve', 'prod:manage')],
    schema: { tags, summary: 'Chi tiết 1 đơn hàng & tiến độ các công đoạn', security: auth, params: z.object({ id: z.string().min(1) }) },
  }, async (req) => {
    const row = (await pool.query('SELECT * FROM production_orders WHERE id = $1', [req.params.id])).rows[0];
    if (!row) throw notFound('ORDER_NOT_FOUND', 'Không tìm thấy đơn hàng.');
    const [order] = await hydrateOrders([row]);
    return { ok: true, order };
  });

  async function validateOrderOperations(
    c: any,
    orderType: 'may' | 'wash',
    defaultTargetQty: number,
    ops: z.infer<typeof OrderOperationInput>[],
  ) {
    const seen = new Set<string>();
    const catalogIds = ops.map((o) => o.operationId).filter(Boolean) as string[];
    const catById = new Map<string, any>();
    if (catalogIds.length > 0) {
      const rows = (await c.query('SELECT id, code, name, category, unit_price FROM production_operations WHERE id = ANY($1)', [catalogIds])).rows;
      for (const r of rows) catById.set(r.id, r);
    }

    return ops.map((o, idx) => {
      if (seen.has(o.operationCode)) {
        throw conflict('DUPLICATE_ORDER_OPERATION', `Công đoạn ${o.operationCode} bị lặp trong cùng đơn hàng.`);
      }
      seen.add(o.operationCode);
      const targetQty = o.targetQty ?? defaultTargetQty;
      if (targetQty > defaultTargetQty) {
        throw unprocessable(
          'OPERATION_QTY_EXCEEDS_ORDER',
          `Số lượng công đoạn ${o.operationCode} (${targetQty}) không được lớn hơn số lượng đơn hàng (${defaultTargetQty}).`,
        );
      }
      let catalogPrice: number | undefined;
      if (o.operationId) {
        const cat = catById.get(o.operationId);
        if (!cat) throw notFound('OPERATION_NOT_FOUND', `Không tìm thấy công đoạn danh mục ${o.operationCode}.`);
        if (cat.category !== orderType) {
          throw unprocessable(
            'ORDER_TYPE_MISMATCH',
            `Đơn hàng loại ${orderType === 'may' ? 'May' : 'Wash'} không được gắn công đoạn ${cat.category === 'may' ? 'May' : 'Wash'} (${o.operationCode}).`,
          );
        }
        catalogPrice = Number(cat.unit_price ?? 0);
      }
      return {
        stt: o.stt ?? idx + 1,
        operationId: o.operationId ?? null,
        operationCode: o.operationCode,
        operationName: o.operationName,
        // Quản lý được ghi đè đơn giá riêng cho đơn; không gửi thì lấy giá danh mục
        unitPrice: roundMoney(o.unitPrice ?? catalogPrice ?? 0),
        targetQty,
        note: o.note ?? '',
      };
    });
  }

  app.post('/production/orders', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Tạo đơn hàng mới (tách riêng Đơn hàng May / Đơn hàng Wash)',
      security: auth,
      body: OrderBody,
    },
  }, async (req, reply) => {
    const b = req.body;
    const orderId = newId(b.orderType === 'may' ? 'ordm' : 'ordw');
    await tx(pool, async (c) => {
      if ((await c.query('SELECT 1 FROM production_orders WHERE order_code = $1', [b.orderCode])).rowCount) {
        throw conflict('ORDER_CODE_EXISTS', `Mã đơn hàng ${b.orderCode} đã tồn tại.`);
      }
      const ops = await validateOrderOperations(c, b.orderType, b.targetQty, b.operations);
      await c.query(
        `INSERT INTO production_orders(
           id, order_code, order_type, style_code, customer_name, color_spec, department,
           target_qty, start_date, due_date, status, note, created_by_code, created_by_name
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          orderId, b.orderCode, b.orderType, b.styleCode, b.customerName, b.colorSpec, b.department,
          b.targetQty, b.startDate || null, b.dueDate || null, b.status, b.note,
          req.auth.employeeCode, req.auth.employeeName,
        ],
      );
      if (ops.length > 0) {
        await c.query(
          `INSERT INTO production_order_operations(
             id, order_id, operation_id, stt, operation_code, operation_name, category, unit_price, target_qty, note
           )
           SELECT u.id, $1, u.op_id, u.stt, u.op_code, u.op_name, $2, u.unit_price, u.target_qty, u.note
             FROM unnest(
               $3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::numeric[], $9::int[], $10::text[]
             ) AS u(id, op_id, stt, op_code, op_name, unit_price, target_qty, note)`,
          [
            orderId,
            b.orderType,
            ops.map(() => newId('oop')),
            ops.map((op) => op.operationId),
            ops.map((op) => op.stt),
            ops.map((op) => op.operationCode),
            ops.map((op) => op.operationName),
            ops.map((op) => op.unitPrice),
            ops.map((op) => op.targetQty),
            ops.map((op) => op.note),
          ],
        );
      }
      await audit(c, req.auth.employeeCode, 'production_order.create', orderId, {
        orderCode: b.orderCode, orderType: b.orderType, targetQty: b.targetQty, opCount: ops.length,
      });
    });
    const row = (await pool.query('SELECT * FROM production_orders WHERE id = $1', [orderId])).rows[0];
    const [order] = await hydrateOrders([row]);
    reply.status(201);
    return { ok: true, order, message: `Đã tạo đơn hàng ${b.orderType === 'may' ? 'May' : 'Wash'} ${b.orderCode}.` };
  });

  app.put('/production/orders/:id', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Cập nhật đơn hàng & danh sách công đoạn (bảo vệ sản lượng đã ghi)',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
      body: OrderBody,
    },
  }, async (req) => {
    const id = req.params.id;
    const b = req.body;
    await tx(pool, async (c) => {
      const cur = (await c.query('SELECT * FROM production_orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!cur) throw notFound('ORDER_NOT_FOUND', 'Không tìm thấy đơn hàng.');
      if ((await c.query('SELECT 1 FROM production_orders WHERE order_code = $1 AND id <> $2', [b.orderCode, id])).rowCount) {
        throw conflict('ORDER_CODE_EXISTS', `Mã đơn hàng ${b.orderCode} đã tồn tại.`);
      }
      if (cur.order_type !== b.orderType) {
        const hasLogs = Number((await c.query('SELECT count(*) AS n FROM production_logs WHERE order_id = $1', [id])).rows[0].n);
        if (hasLogs > 0) {
          throw conflict('ORDER_HAS_LOGS', 'Đơn hàng đã có sản lượng ghi nhận nên không thể đổi loại May ↔ Wash.');
        }
      }
      const ops = await validateOrderOperations(c, b.orderType, b.targetQty, b.operations);
      const existingOps = (await c.query('SELECT * FROM production_order_operations WHERE order_id = $1', [id])).rows;
      const loggedAgg = (
        await c.query(
          `SELECT order_op_id, COALESCE(SUM(quantity) FILTER (WHERE status IN ('pending','approved')), 0) AS used_qty
             FROM production_logs WHERE order_id = $1 GROUP BY order_op_id`,
          [id],
        )
      ).rows;
      const usedMap = new Map<string, number>(loggedAgg.map((r) => [r.order_op_id, Number(r.used_qty)]));
      const existingByCode = new Map(existingOps.map((o) => [o.operation_code, o]));
      const nextCodes = new Set(ops.map((o) => o.operationCode));

      for (const oldOp of existingOps) {
        if (!nextCodes.has(oldOp.operation_code) && (usedMap.get(oldOp.id) ?? 0) > 0) {
          throw conflict('ORDER_OP_IN_USE', `Công đoạn ${oldOp.operation_code} đã có công nhân ghi nhận sản lượng, không thể gỡ bỏ.`);
        }
      }

      await c.query(
        `UPDATE production_orders
            SET order_code = $2, order_type = $3, style_code = $4, customer_name = $5, color_spec = $6,
                department = $7, target_qty = $8, start_date = $9, due_date = $10, status = $11, note = $12, updated_at = now()
          WHERE id = $1`,
        [
          id, b.orderCode, b.orderType, b.styleCode, b.customerName, b.colorSpec,
          b.department, b.targetQty, b.startDate || null, b.dueDate || null, b.status, b.note,
        ],
      );

      const deleteIds = existingOps.filter((o) => !nextCodes.has(o.operation_code)).map((o) => o.id as string);
      const toUpdateOps: {
        id: string;
        operationId: string | null;
        stt: number;
        operationName: string;
        unitPrice: number;
        targetQty: number;
        note: string;
      }[] = [];
      const toInsertOps: typeof ops = [];

      for (const op of ops) {
        const old = existingByCode.get(op.operationCode);
        if (old) {
          const used = usedMap.get(old.id) ?? 0;
          if (op.targetQty < used) {
            throw unprocessable(
              'TARGET_BELOW_LOGGED',
              `Chỉ tiêu công đoạn ${op.operationCode} (${op.targetQty}) không thể nhỏ hơn sản lượng đã ghi (${used}).`,
            );
          }
          toUpdateOps.push({
            id: old.id,
            operationId: op.operationId,
            stt: op.stt,
            operationName: op.operationName,
            unitPrice: op.unitPrice,
            targetQty: op.targetQty,
            note: op.note,
          });
        } else {
          toInsertOps.push(op);
        }
      }

      if (deleteIds.length > 0) {
        await c.query('DELETE FROM production_order_operations WHERE id = ANY($1)', [deleteIds]);
      }
      if (toUpdateOps.length > 0) {
        await c.query(
          `UPDATE production_order_operations AS t
              SET operation_id = u.op_id, stt = u.stt, operation_name = u.op_name,
                  category = $1, unit_price = u.unit_price, target_qty = u.target_qty, note = u.note
             FROM unnest(
               $2::text[], $3::text[], $4::int[], $5::text[], $6::numeric[], $7::int[], $8::text[]
             ) AS u(id, op_id, stt, op_name, unit_price, target_qty, note)
            WHERE t.id = u.id`,
          [
            b.orderType,
            toUpdateOps.map((x) => x.id),
            toUpdateOps.map((x) => x.operationId),
            toUpdateOps.map((x) => x.stt),
            toUpdateOps.map((x) => x.operationName),
            toUpdateOps.map((x) => x.unitPrice),
            toUpdateOps.map((x) => x.targetQty),
            toUpdateOps.map((x) => x.note),
          ],
        );
      }
      if (toInsertOps.length > 0) {
        await c.query(
          `INSERT INTO production_order_operations(
             id, order_id, operation_id, stt, operation_code, operation_name, category, unit_price, target_qty, note
           )
           SELECT u.id, $1, u.op_id, u.stt, u.op_code, u.op_name, $2, u.unit_price, u.target_qty, u.note
             FROM unnest(
               $3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::numeric[], $9::int[], $10::text[]
             ) AS u(id, op_id, stt, op_code, op_name, unit_price, target_qty, note)`,
          [
            id,
            b.orderType,
            toInsertOps.map(() => newId('oop')),
            toInsertOps.map((op) => op.operationId),
            toInsertOps.map((op) => op.stt),
            toInsertOps.map((op) => op.operationCode),
            toInsertOps.map((op) => op.operationName),
            toInsertOps.map((op) => op.unitPrice),
            toInsertOps.map((op) => op.targetQty),
            toInsertOps.map((op) => op.note),
          ],
        );
      }
      await audit(c, req.auth.employeeCode, 'production_order.update', id, { orderCode: b.orderCode, status: b.status });
    });

    const row = (await pool.query('SELECT * FROM production_orders WHERE id = $1', [id])).rows[0];
    const [order] = await hydrateOrders([row]);
    return { ok: true, order, message: `Đã cập nhật đơn hàng ${b.orderCode}.` };
  });

  app.delete('/production/orders/:id', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: { tags, summary: 'Xóa đơn hàng (chặn nếu đã có sản lượng đã duyệt)', security: auth, params: z.object({ id: z.string().min(1) }) },
  }, async (req) => {
    const id = req.params.id;
    return tx(pool, async (c) => {
      const approvedCount = Number(
        (await c.query(`SELECT count(*) AS n FROM production_logs WHERE order_id = $1 AND status = 'approved'`, [id])).rows[0].n,
      );
      if (approvedCount > 0) {
        throw conflict('ORDER_HAS_APPROVED_LOGS', 'Đơn hàng đã có sản lượng được duyệt, hãy chuyển trạng thái sang "Đã đóng".');
      }
      const r = (await c.query('DELETE FROM production_orders WHERE id = $1 RETURNING order_code', [id])).rows[0];
      if (!r) throw notFound('ORDER_NOT_FOUND', 'Không tìm thấy đơn hàng.');
      await audit(c, req.auth.employeeCode, 'production_order.delete', id, { orderCode: r.order_code });
      return { ok: true, message: `Đã xóa đơn hàng ${r.order_code}.` };
    });
  });

  // =============================== CÔNG NHÂN TỰ GHI NHẬN & DUYỆT SẢN LƯỢNG ===============================
  app.get('/production/logs', {
    onRequest: [app.requirePerm('prod:log', 'prod:approve', 'prod:manage')],
    schema: {
      tags,
      summary: 'Danh sách phiếu sản lượng (công nhân xem của mình; Tổ trưởng/Quản lý xem tất cả)',
      security: auth,
      querystring: z.object({
        scope: z.enum(['mine', 'all']).optional(),
        orderId: z.string().optional(),
        orderType: ProductionTypeSchema.optional(),
        status: z.enum(['pending', 'approved', 'rejected']).optional(),
        employeeCode: Code.optional(),
        from: DateIso.optional(),
        to: DateIso.optional(),
        limit: z.coerce.number().int().min(1).max(500).optional().default(100),
      }),
    },
  }, async (req) => {
    const seesAll = canSeeAllLogs(req.auth);
    const where: string[] = [];
    const params: unknown[] = [];

    if (!seesAll || req.query.scope === 'mine') {
      params.push(req.auth.employeeCode);
      where.push(`employee_code = $${params.length}`);
    } else if (req.query.employeeCode) {
      params.push(req.query.employeeCode);
      where.push(`employee_code = $${params.length}`);
    }
    if (req.query.orderId) {
      params.push(req.query.orderId);
      where.push(`order_id = $${params.length}`);
    }
    if (req.query.orderType) {
      params.push(req.query.orderType);
      where.push(`order_type = $${params.length}`);
    }
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`status = $${params.length}`);
    }
    if (req.query.from) {
      params.push(req.query.from);
      where.push(`work_date >= $${params.length}::date`);
    }
    if (req.query.to) {
      params.push(req.query.to);
      where.push(`work_date <= $${params.length}::date`);
    }
    params.push(req.query.limit);

    const { rows } = await pool.query(
      `SELECT * FROM production_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, work_date DESC, created_at DESC
        LIMIT $${params.length}`,
      params,
    );
    return { ok: true, logs: rows.map(mapLog) };
  });

  app.post('/production/logs', {
    onRequest: [app.requirePerm('prod:log')],
    schema: {
      tags,
      summary: 'Công nhân tự ghi nhận sản lượng công đoạn (trạng thái chờ duyệt + chặn vượt số lượng đơn hàng)',
      security: auth,
      body: z.object({
        orderId: z.string().min(1),
        orderOpId: z.string().min(1),
        workDate: DateIso.optional(),
        quantity: z.coerce.number().int().min(1, 'Số lượng phải > 0').max(1_000_000),
        note: z.string().trim().max(500).optional().default(''),
      }),
    },
  }, async (req, reply) => {
    if (req.auth.status === 'on_leave') {
      throw forbidden('ON_LEAVE_BLOCKED', 'Tài khoản đang ở trạng thái Tạm nghỉ / Chờ nghỉ việc nên không thể báo sản lượng.');
    }
    const b = req.body;
    const workDate = b.workDate ?? vnDateIso(clock());

    const created = await tx(pool, async (c) => {
      const opRow = (
        await c.query(
          `SELECT op.*, o.order_code, o.order_type, o.status AS order_status
             FROM production_order_operations op
             JOIN production_orders o ON o.id = op.order_id
            WHERE op.id = $1 AND op.order_id = $2
            FOR UPDATE OF op`,
          [b.orderOpId, b.orderId],
        )
      ).rows[0];
      if (!opRow) throw notFound('ORDER_OP_NOT_FOUND', 'Không tìm thấy công đoạn trong đơn hàng này.');
      if (opRow.order_status !== 'in_progress') {
        throw unprocessable('ORDER_NOT_IN_PROGRESS', `Đơn hàng ${opRow.order_code} không ở trạng thái Đang sản xuất nên không thể ghi nhận.`);
      }

      const usedQty = Number(
        (
          await c.query(
            `SELECT COALESCE(SUM(quantity), 0) AS n FROM production_logs
              WHERE order_op_id = $1 AND status IN ('pending', 'approved')`,
            [b.orderOpId],
          )
        ).rows[0].n,
      );
      const targetQty = Number(opRow.target_qty);
      const remaining = Math.max(0, targetQty - usedQty);
      if (b.quantity > remaining) {
        throw unprocessable(
          'QUANTITY_EXCEEDS_ORDER_TARGET',
          `Vượt số lượng đơn hàng! Công đoạn "${opRow.operation_name}" chỉ còn tối đa ${remaining}/${targetQty} (đã ghi/chờ duyệt ${usedQty}).`,
          { targetQty, usedQty, remaining, requested: b.quantity },
        );
      }

      const empRow = (await c.query('SELECT department FROM employees WHERE code = $1', [req.auth.employeeCode])).rows[0];
      const unitPrice = roundMoney(Number(opRow.unit_price ?? 0));
      const totalAmount = roundMoney(b.quantity * unitPrice);
      const logId = newId('plog');
      const row = (
        await c.query(
          `INSERT INTO production_logs(
             id, order_id, order_op_id, order_code, order_type, operation_code, operation_name,
             employee_code, employee_name, department, work_date, quantity, unit_price, total_amount, note, status
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'pending')
           RETURNING *`,
          [
            logId, b.orderId, b.orderOpId, opRow.order_code, opRow.order_type, opRow.operation_code, opRow.operation_name,
            req.auth.employeeCode, req.auth.employeeName, empRow?.department ?? '',
            workDate, b.quantity, unitPrice, totalAmount, b.note,
          ],
        )
      ).rows[0];

      await audit(c, req.auth.employeeCode, 'production_log.create', logId, {
        orderCode: opRow.order_code, operationCode: opRow.operation_code, quantity: b.quantity,
      });
      return mapLog(row);
    });

    reply.status(201);
    return {
      ok: true,
      log: created,
      message: `Đã ghi nhận ${created.quantity} sản phẩm (${created.operationName}) — đang chờ Tổ trưởng duyệt.`,
    };
  });

  app.post('/production/logs/by-operation', {
    onRequest: [app.requirePerm('prod:log')],
    schema: {
      tags,
      summary: 'Công nhân chọn đơn hàng → Nhóm công đoạn → Công đoạn rồi nhập số lượng (bản demo, chờ duyệt)',
      security: auth,
      body: z.object({
        orderId: z.string().min(1),
        groupCode: z.string().trim().min(1, 'Vui lòng chọn Nhóm công đoạn').max(20),
        operationCode: z.string().trim().min(1, 'Vui lòng chọn Công đoạn').max(20),
        workDate: DateIso.optional(),
        quantity: z.coerce.number().int().min(1, 'Số lượng phải > 0').max(1_000_000),
        note: z.string().trim().max(500).optional().default(''),
      }),
    },
  }, async (req, reply) => {
    if (req.auth.status === 'on_leave') {
      throw forbidden('ON_LEAVE_BLOCKED', 'Tài khoản đang ở trạng thái Tạm nghỉ / Chờ nghỉ việc nên không thể báo sản lượng.');
    }
    const b = req.body;
    const workDate = b.workDate ?? vnDateIso(clock());

    const created = await tx(pool, async (c) => {
      const order = (await c.query('SELECT * FROM production_orders WHERE id = $1 FOR UPDATE', [b.orderId])).rows[0];
      if (!order) throw notFound('ORDER_NOT_FOUND', 'Không tìm thấy đơn hàng.');
      if (order.status !== 'in_progress') {
        throw unprocessable('ORDER_NOT_IN_PROGRESS', `Đơn hàng ${order.order_code} không ở trạng thái Đang sản xuất nên không thể ghi nhận.`);
      }
      const found = findGroupOperation(order.order_type, b.groupCode, b.operationCode);
      if (!found) {
        throw unprocessable(
          'OPERATION_NOT_IN_GROUP',
          `Công đoạn ${b.operationCode} không thuộc nhóm đã chọn của đơn ${order.order_type === 'may' ? 'May' : 'Wash'}.`,
        );
      }
      const { targetQty, otherUsed, remaining } = await remainingForLog(c, {
        order_id: order.id, order_op_id: null, operation_code: found.op.code, id: '',
      });
      if (b.quantity > remaining) {
        throw unprocessable(
          'QUANTITY_EXCEEDS_ORDER_TARGET',
          `Vượt số lượng đơn hàng! Công đoạn "${found.op.name}" chỉ còn tối đa ${remaining}/${targetQty} (đã ghi/chờ duyệt ${otherUsed}).`,
          { targetQty, usedQty: otherUsed, remaining, requested: b.quantity },
        );
      }
      // Đơn giá: lấy từ danh mục công đoạn nếu có cùng mã, chưa có thì 0đ (demo chưa tính tiền)
      const priceRow = (await c.query('SELECT unit_price FROM production_operations WHERE code = $1 AND category = $2', [found.op.code, order.order_type])).rows[0];
      const unitPrice = roundMoney(Number(priceRow?.unit_price ?? 0));
      const empRow = (await c.query('SELECT department FROM employees WHERE code = $1', [req.auth.employeeCode])).rows[0];
      const logId = newId('plog');
      const row = (await c.query(
        `INSERT INTO production_logs(
           id, order_id, order_op_id, order_code, order_type, operation_code, operation_name,
           operation_group_code, operation_group_name,
           employee_code, employee_name, department, work_date, quantity, unit_price, total_amount, note, status
         ) VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'pending')
         RETURNING *`,
        [
          logId, order.id, order.order_code, order.order_type, found.op.code, found.op.name,
          found.group.code, found.group.name,
          req.auth.employeeCode, req.auth.employeeName, empRow?.department ?? '',
          workDate, b.quantity, unitPrice, roundMoney(b.quantity * unitPrice), b.note,
        ],
      )).rows[0];
      await audit(c, req.auth.employeeCode, 'production_log.create', logId, {
        orderCode: order.order_code, groupCode: found.group.code, operationCode: found.op.code, quantity: b.quantity,
      });
      return mapLog(row);
    });

    reply.status(201);
    return {
      ok: true,
      log: created,
      message: `Đã ghi nhận ${created.quantity} sản phẩm – ${created.operationName} (đơn ${created.orderCode}). Đang chờ Tổ trưởng duyệt.`,
    };
  });

  app.put('/production/logs/:id', {
    onRequest: [app.requirePerm('prod:log')],
    schema: {
      tags,
      summary: 'Công nhân sửa phiếu sản lượng của mình khi còn Chờ duyệt',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        workDate: DateIso.optional(),
        quantity: z.coerce.number().int().min(1).max(1_000_000),
        note: z.string().trim().max(500).optional(),
      }),
    },
  }, async (req) => {
    const b = req.body;
    const updated = await tx(pool, async (c) => {
      const cur = (await c.query('SELECT * FROM production_logs WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!cur) throw notFound('LOG_NOT_FOUND', 'Không tìm thấy phiếu sản lượng.');
      if (cur.employee_code !== req.auth.employeeCode && !req.auth.permissions.has('prod:manage') && !req.auth.permissions.has('admin:hr')) {
        throw forbidden('FORBIDDEN', 'Bạn chỉ được sửa phiếu sản lượng của chính mình.');
      }
      if (cur.status !== 'pending') {
        throw conflict('LOG_ALREADY_REVIEWED', 'Phiếu sản lượng đã được xử lý, không thể sửa.');
      }
      const { targetQty, remaining } = await remainingForLog(c, cur);
      if (b.quantity > remaining) {
        throw unprocessable(
          'QUANTITY_EXCEEDS_ORDER_TARGET',
          `Vượt số lượng đơn hàng! Tối đa có thể nhập cho công đoạn này là ${remaining}/${targetQty}.`,
        );
      }
      const totalAmount = roundMoney(b.quantity * Number(cur.unit_price));
      const row = (
        await c.query(
          `UPDATE production_logs
              SET work_date = COALESCE($2, work_date), quantity = $3, total_amount = $4,
                  note = COALESCE($5, note), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [cur.id, b.workDate ?? null, b.quantity, totalAmount, b.note ?? null],
        )
      ).rows[0];
      return mapLog(row);
    });
    return { ok: true, log: updated, message: 'Đã cập nhật phiếu sản lượng.' };
  });

  app.delete('/production/logs/:id', {
    onRequest: [app.requirePerm('prod:log', 'prod:manage', 'admin:hr')],
    schema: { tags, summary: 'Xóa phiếu sản lượng (khi còn chờ duyệt)', security: auth, params: z.object({ id: z.string().min(1) }) },
  }, async (req) => {
    return tx(pool, async (c) => {
      const cur = (await c.query('SELECT * FROM production_logs WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!cur) throw notFound('LOG_NOT_FOUND', 'Không tìm thấy phiếu sản lượng.');
      const isMgr = req.auth.permissions.has('prod:manage') || req.auth.permissions.has('admin:hr');
      if (cur.employee_code !== req.auth.employeeCode && !isMgr) {
        throw forbidden('FORBIDDEN', 'Bạn chỉ được xóa phiếu sản lượng của chính mình.');
      }
      if (cur.status === 'approved') {
        throw conflict('LOG_ALREADY_APPROVED', 'Phiếu sản lượng đã được duyệt không thể xóa.');
      }
      await c.query('DELETE FROM production_logs WHERE id = $1', [cur.id]);
      return { ok: true, message: 'Đã xóa phiếu sản lượng.' };
    });
  });

  app.post('/production/logs/:id/review', {
    onRequest: [app.requirePerm('prod:approve', 'admin:hr')],
    schema: {
      tags,
      summary: 'Tổ trưởng / Quản lý duyệt hoặc từ chối 1 phiếu sản lượng công nhân gửi',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
      body: z.object({
        action: z.enum(['approve', 'reject']),
        adjustedQuantity: z.coerce.number().int().min(1).max(1_000_000).optional(),
        reviewNote: z.string().trim().max(500).optional().default(''),
      }),
    },
  }, async (req) => {
    const b = req.body;
    const reviewed = await tx(pool, async (c) => {
      const cur = (await c.query('SELECT * FROM production_logs WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!cur) throw notFound('LOG_NOT_FOUND', 'Không tìm thấy phiếu sản lượng.');
      if (cur.status !== 'pending') {
        throw conflict('LOG_ALREADY_REVIEWED', 'Phiếu sản lượng này đã được duyệt/từ chối trước đó.');
      }

      let nextQty = Number(cur.quantity);
      if (b.action === 'approve' && b.adjustedQuantity !== undefined) {
        const { remaining } = await remainingForLog(c, cur);
        if (b.adjustedQuantity > remaining) {
          throw unprocessable('QUANTITY_EXCEEDS_ORDER_TARGET', `Số lượng điều chỉnh vượt giới hạn còn lại của đơn hàng (${remaining}).`);
        }
        nextQty = b.adjustedQuantity;
      }

      const nextStatus = b.action === 'approve' ? 'approved' : 'rejected';
      const nextAmount = roundMoney(nextQty * Number(cur.unit_price));
      const row = (
        await c.query(
          `UPDATE production_logs
              SET status = $2, quantity = $3, total_amount = $4,
                  reviewed_by_code = $5, reviewed_by_name = $6, reviewed_at = now(),
                  review_note = $7, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [cur.id, nextStatus, nextQty, nextAmount, req.auth.employeeCode, req.auth.employeeName, b.reviewNote],
        )
      ).rows[0];

      await sendNotification({
        q: c,
        title: nextStatus === 'approved'
          ? `Đã duyệt sản lượng ${cur.order_code}`
          : `Phiếu sản lượng ${cur.order_code} bị từ chối`,
        body:
          nextStatus === 'approved'
            ? `Công đoạn "${cur.operation_name}": ${nextQty} sp (${nextAmount.toLocaleString('vi-VN')} đ) đã được ${req.auth.employeeName} duyệt.`
            : `Công đoạn "${cur.operation_name}" (${cur.quantity} sp) bị từ chối${b.reviewNote ? `: ${b.reviewNote}` : '.'}`,
        category: 'production',
        targetType: 'employees',
        targetEmployeeCodes: [cur.employee_code],
        senderCode: req.auth.employeeCode,
        senderName: req.auth.employeeName,
      });

      await audit(c, req.auth.employeeCode, `production_log.${nextStatus}`, cur.id, {
        employeeCode: cur.employee_code, quantity: nextQty,
      });
      return mapLog(row);
    });

    return {
      ok: true,
      log: reviewed,
      message: reviewed.status === 'approved' ? 'Đã duyệt phiếu sản lượng.' : 'Đã từ chối phiếu sản lượng.',
    };
  });

  app.post('/production/logs/batch-approve', {
    onRequest: [app.requirePerm('prod:approve', 'admin:hr')],
    schema: {
      tags,
      summary: 'Duyệt hàng loạt nhiều phiếu sản lượng đang chờ duyệt',
      security: auth,
      body: z.object({
        logIds: z.array(z.string().min(1)).min(1).max(500),
        reviewNote: z.string().trim().max(500).optional().default(''),
      }),
    },
  }, async (req) => {
    const ids = [...new Set(req.body.logIds)];
    const approvedLogs = await tx(pool, async (c) => {
      const { rows } = await c.query(
        `UPDATE production_logs
            SET status = 'approved', reviewed_by_code = $2, reviewed_by_name = $3,
                reviewed_at = now(), review_note = COALESCE(NULLIF($4, ''), review_note), updated_at = now()
          WHERE id = ANY($1) AND status = 'pending'
          RETURNING *`,
        [ids, req.auth.employeeCode, req.auth.employeeName, req.body.reviewNote],
      );
      const empSet = [...new Set(rows.map((r) => r.employee_code))];
      if (empSet.length > 0) {
        await sendNotification({
          q: c,
          title: 'Sản lượng công đoạn đã được duyệt',
          body: `${req.auth.employeeName} vừa duyệt hàng loạt sản lượng của bạn.`,
          category: 'production',
          targetType: 'employees',
          targetEmployeeCodes: empSet,
          senderCode: req.auth.employeeCode,
          senderName: req.auth.employeeName,
        });
      }
      await audit(c, req.auth.employeeCode, 'production_log.batch_approve', 'batch', { count: rows.length });
      return rows.map(mapLog);
    });
    return {
      ok: true,
      approvedCount: approvedLogs.length,
      logs: approvedLogs,
      message: `Đã duyệt ${approvedLogs.length} phiếu sản lượng.`,
    };
  });

  app.get('/production/report', {
    onRequest: [app.requirePerm('prod:approve', 'prod:manage', 'payroll:manage', 'admin:hr')],
    schema: {
      tags,
      summary: 'Báo cáo tổng hợp sản lượng & tiền công đoạn theo công nhân',
      security: auth,
      querystring: z.object({
        orderType: ProductionTypeSchema.optional(),
        from: DateIso.optional(),
        to: DateIso.optional(),
      }),
    },
  }, async (req) => {
    const where: string[] = [`status = 'approved'`];
    const params: unknown[] = [];
    if (req.query.orderType) {
      params.push(req.query.orderType);
      where.push(`order_type = $${params.length}`);
    }
    if (req.query.from) {
      params.push(req.query.from);
      where.push(`work_date >= $${params.length}::date`);
    }
    if (req.query.to) {
      params.push(req.query.to);
      where.push(`work_date <= $${params.length}::date`);
    }
    const { rows } = await pool.query(
      `SELECT employee_code, MAX(employee_name) AS employee_name, MAX(department) AS department,
              SUM(quantity) AS total_qty, SUM(total_amount) AS total_amount, count(*) AS log_count
         FROM production_logs
        WHERE ${where.join(' AND ')}
        GROUP BY employee_code
        ORDER BY total_amount DESC, employee_code ASC`,
      params,
    );
    return {
      ok: true,
      summaryByEmployee: rows.map((r) => ({
        employeeCode: r.employee_code,
        employeeName: r.employee_name,
        department: r.department,
        totalQty: Number(r.total_qty ?? 0),
        totalAmount: roundMoney(Number(r.total_amount ?? 0)),
        logCount: Number(r.log_count ?? 0),
      })),
    };
  });
}

