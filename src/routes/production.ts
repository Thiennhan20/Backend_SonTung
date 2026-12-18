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
import { AppError, conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { vnDateIso } from '../lib/time.js';
import { auth, Code, DateIso, ProductionOrderStatusSchema, ProductionTypeSchema, ProductionWorkModeSchema } from '../schemas.js';
import { sendNotification } from '../services/notifications.js';
import { findGroupOperation, findGroupOperationAny } from '../services/operation-groups.js';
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

function extractPsCode(ext: any): string {
  const raw = ext?.sku ?? ext?.skuName ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function extractExternalPo(ext: any): string {
  const raw = ext?.po ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function extractExternalText(ext: any, key: string): string {
  const raw = ext?.[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

const LOG_ORDER_JOIN_COLS = `COALESCE(NULLIF(trim(o.external->>'sku'), ''), NULLIF(trim(o.external->>'skuName'), ''), '') AS ps_code,
  COALESCE(o.style_code, '') AS style_code,
  COALESCE(o.customer_name, '') AS customer_name,
  COALESCE(o.color_spec, '') AS color_spec,
  COALESCE(NULLIF(trim(o.external->>'po'), ''), '') AS po,
  COALESCE(NULLIF(trim(o.external->>'unitName'), ''), '') AS unit_name`;

function extractLogOrderMeta(o: {
  style_code?: string | null;
  customer_name?: string | null;
  color_spec?: string | null;
  external?: any;
}) {
  return {
    ps_code: extractPsCode(o.external),
    style_code: o.style_code ?? '',
    customer_name: o.customer_name ?? '',
    color_spec: o.color_spec ?? '',
    po: extractExternalPo(o.external),
    unit_name: extractExternalText(o.external, 'unitName'),
  };
}

function orderDisplayCode(psCode: string | null | undefined, orderCode: string): string {
  const ps = typeof psCode === 'string' ? psCode.trim() : '';
  return ps ? `PS ${ps}` : orderCode;
}

function mapLog(r: any) {
  return {
    id: r.id,
    orderId: r.order_id,
    orderOpId: r.order_op_id,
    orderCode: r.order_code,
    psCode: typeof r.ps_code === 'string' ? r.ps_code.trim() : '',
    styleCode: typeof r.style_code === 'string' ? r.style_code : '',
    customerName: typeof r.customer_name === 'string' ? r.customer_name : '',
    colorSpec: typeof r.color_spec === 'string' ? r.color_spec : '',
    po: typeof r.po === 'string' ? r.po : '',
    unitName: typeof r.unit_name === 'string' ? r.unit_name : '',
    orderType: r.order_type as 'may' | 'wash',
    workMode: (r.work_mode === 'rework' ? 'rework' : 'production') as 'production' | 'rework',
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
    if (cur.order_type) {
      otherUsed = Number((await c.query(
        `SELECT COALESCE(SUM(quantity), 0) AS n FROM production_logs
          WHERE order_id = $1 AND order_op_id IS NULL AND operation_code = $2 AND id <> $3 AND order_type = $4 AND status IN ('pending', 'approved')`,
        [cur.order_id, cur.operation_code, cur.id ?? '', cur.order_type],
      )).rows[0].n);
    } else {
      otherUsed = Number((await c.query(
        `SELECT COALESCE(SUM(quantity), 0) AS n FROM production_logs
          WHERE order_id = $1 AND order_op_id IS NULL AND operation_code = $2 AND id <> $3 AND status IN ('pending', 'approved')`,
        [cur.order_id, cur.operation_code, cur.id ?? ''],
      )).rows[0].n);
    }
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

export async function productionRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool, clock } = app.deps;

  const canSeeAllLogs = (u: AuthUser) =>
    u.permissions.has('prod:approve') || u.permissions.has('prod:manage') || u.permissions.has('admin:hr');

  async function hydrateOrders(orderRows: any[], opts: { includeExternal?: boolean } = {}) {
    if (orderRows.length === 0) return [];
    const includeExternal = opts.includeExternal !== false;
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
        psCode: extractPsCode(o.external),
        po: extractExternalPo(o.external),
        productName: extractExternalText(o.external, 'nameProduct'),
        unitName: extractExternalText(o.external, 'unitName'),
        artName: extractExternalText(o.external, 'nameART'),
        source: (o.source ?? 'manual') as 'manual' | 'external',
        /** Toàn bộ trường gốc từ API đơn hàng (khi includeExternal=true). null ở chế độ danh sách gọn hoặc đơn tạo tay cũ. */
        external: includeExternal ? (o.external ?? null) : null,
        syncedAt: o.synced_at ? new Date(o.synced_at).toISOString() : null,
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

  // =============================== ĐƠN HÀNG SẢN XUẤT (DÙNG CHUNG MAY / WASH TỪ API NGOÀI) ===============================
  app.get('/production/orders', {
    onRequest: [app.requirePerm('prod:log', 'prod:approve', 'prod:manage')],
    schema: {
      tags,
      summary: 'Danh sách đơn hàng sản xuất (đồng bộ từ API ngoài, dùng chung May & Wash, hỗ trợ phân trang)',
      security: auth,
      querystring: z.object({
        orderType: ProductionTypeSchema.optional(),
        status: ProductionOrderStatusSchema.optional(),
        /** Mặc định chỉ đơn lấy từ API; 'manual' = đơn tạo tay cũ; 'all' = cả hai. */
        source: z.enum(['external', 'manual', 'all']).optional().default('external'),
        refresh: z.coerce.boolean().optional(),
        q: z.string().max(100).optional(),
        searchMode: z.enum(['all', 'ps']).optional().default('all'),
        page: z.coerce.number().int().min(1).optional(),
        pageSize: z.coerce.number().int().min(1).max(100).optional(),
        includeExternal: z.enum(['true', 'false', '1', '0']).optional(),
      }),
    },
  }, async (req) => {
    const sync = await app.deps.externalOrders.sync(Boolean(req.query.refresh));
    const where: string[] = [];
    const params: unknown[] = [];
    if (req.query.source !== 'all') {
      params.push(req.query.source);
      where.push(`source = $${params.length}`);
    }
    if (req.query.orderType) {
      params.push(req.query.orderType);
      // Đơn đồng bộ từ API ngoài dùng chung cho cả công nhân May lẫn công nhân Wash
      where.push(`(source = 'external' OR order_type = $${params.length})`);
    }
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`status = $${params.length}`);
    }
    const rawQ = req.query.q?.trim() ?? '';
    const strippedPs = rawQ.replace(/^ps[\s\-_:]*/i, '').trim();
    const searchTerm = strippedPs || rawQ;
    const escapeLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');
    const PS_SQL_EXPR =
      "lower(COALESCE(NULLIF(trim(external->>'sku'), ''), NULLIF(trim(external->>'skuName'), ''), CASE WHEN source = 'manual' THEN order_code ELSE '' END))";

    let qLikeIdx: number | null = null;
    let qPrefixIdx: number | null = null;
    // Tiền tố PS chỉ dùng để sắp xếp: chỉ đưa vào câu lấy dữ liệu, không đưa vào câu đếm
    // (tham số không dùng trong câu đếm làm Postgres báo "could not determine data type of parameter")
    let qSortPrefixTerm: string | null = null;
    if (rawQ) {
      const termLower = searchTerm.toLowerCase();
      const escapedTerm = escapeLike(termLower);
      const prefixTerm = `${escapedTerm}%`;
      if (req.query.searchMode === 'ps') {
        params.push(prefixTerm);
        qPrefixIdx = params.length;
        where.push(`${PS_SQL_EXPR} LIKE $${qPrefixIdx} ESCAPE '\\'`);
      } else {
        const likeTerm = `%${escapedTerm}%`;
        params.push(likeTerm);
        qLikeIdx = params.length;
        qSortPrefixTerm = prefixTerm;
        if (strippedPs && strippedPs.toLowerCase() !== rawQ.toLowerCase()) {
          params.push(`%${escapeLike(rawQ.toLowerCase())}%`);
          const pRawLike = params.length;
          where.push(
            `(lower(COALESCE(external->>'sku', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'skuName', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'po', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'finishedProductCode', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'nameART', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(order_code) LIKE $${pRawLike} ESCAPE '\\'
              OR lower(style_code) LIKE $${pRawLike} ESCAPE '\\'
              OR lower(customer_name) LIKE $${pRawLike} ESCAPE '\\'
              OR lower(note) LIKE $${pRawLike} ESCAPE '\\'
              OR lower(department) LIKE $${pRawLike} ESCAPE '\\')`,
          );
        } else {
          where.push(
            `(lower(COALESCE(external->>'sku', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'skuName', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'po', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'finishedProductCode', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(COALESCE(external->>'nameART', '')) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(order_code) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(style_code) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(customer_name) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(note) LIKE $${qLikeIdx} ESCAPE '\\'
              OR lower(department) LIKE $${qLikeIdx} ESCAPE '\\')`,
          );
        }
      }
    }

    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const hasPaging = req.query.page !== undefined || req.query.pageSize !== undefined;
    const page = req.query.page ?? 1;
    const pageSize = hasPaging ? (req.query.pageSize ?? 20) : 200;
    const offset = (page - 1) * pageSize;

    const countParams = [...params];
    const dataParams = [...params];
    let orderBySql = `ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'draft' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END, created_at DESC`;
    if (req.query.searchMode === 'ps' && qPrefixIdx !== null) {
      dataParams.push(searchTerm.toLowerCase());
      const pExact = dataParams.length;
      orderBySql = `ORDER BY
        CASE WHEN ${PS_SQL_EXPR} = $${pExact} THEN 0 ELSE 1 END,
        ${PS_SQL_EXPR} ASC,
        CASE status WHEN 'in_progress' THEN 0 WHEN 'draft' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END,
        created_at DESC`;
    } else if (qLikeIdx !== null && qSortPrefixTerm !== null) {
      dataParams.push(qSortPrefixTerm);
      const pSortPrefix = dataParams.length;
      dataParams.push(searchTerm.toLowerCase());
      const pExact = dataParams.length;
      orderBySql = `ORDER BY
        CASE
          WHEN ${PS_SQL_EXPR} = $${pExact} THEN 0
          WHEN ${PS_SQL_EXPR} LIKE $${pSortPrefix} ESCAPE '\\' THEN 1
          WHEN ${PS_SQL_EXPR} LIKE $${qLikeIdx} ESCAPE '\\' THEN 2
          ELSE 3
        END,
        CASE WHEN ${PS_SQL_EXPR} LIKE $${qLikeIdx} ESCAPE '\\' THEN ${PS_SQL_EXPR} END ASC,
        CASE status WHEN 'in_progress' THEN 0 WHEN 'draft' THEN 1 WHEN 'completed' THEN 2 ELSE 3 END,
        created_at DESC`;
    }
    dataParams.push(pageSize, offset);
    const limitIdx = dataParams.length - 1;
    const offsetIdx = dataParams.length;

    const [countRes, dataRes] = await Promise.all([
      pool.query(`SELECT count(*) AS total FROM production_orders ${whereSql}`, countParams),
      pool.query(
        `SELECT * FROM production_orders ${whereSql}
          ${orderBySql}
          LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        dataParams,
      ),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const includeExternal = req.query.includeExternal !== 'false' && req.query.includeExternal !== '0';

    return {
      ok: true,
      sync,
      pagination: {
        page,
        pageSize,
        total,
        totalPages,
        hasMore: page * pageSize < total,
      },
      orders: await hydrateOrders(dataRes.rows, { includeExternal }),
    };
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

  // Danh sách đơn hàng đúng kiểu dữ liệu của API (isSucceeded / message / data[]), có tìm kiếm.
  app.get('/production/external-orders', {
    onRequest: [app.requirePerm('prod:log', 'prod:approve', 'prod:manage')],
    schema: {
      tags,
      summary: 'Đơn hàng lấy thẳng từ API đơn hàng (đã kiểm tra kiểu dữ liệu), tìm theo số phiếu / PO / khách / mã hàng / màu',
      security: auth,
      querystring: z.object({ q: z.string().max(100).optional(), refresh: z.coerce.boolean().optional() }),
    },
  }, async (req) => {
    const { status, result } = await app.deps.externalOrders.list(Boolean(req.query.refresh));
    const q = req.query.q?.trim().toLowerCase();
    const data = (result?.orders ?? []).filter((o) => !q || [o.billNumber, o.po, o.nameCustomer, o.codeProduct, o.nameProduct, o.nameColor, o.sku, o.skuName].some((v) => (v ?? '').toLowerCase().includes(q)));
    return { isSucceeded: result !== null, message: result?.message ?? status.error ?? 'Chưa lấy được đơn hàng.', data, sync: status };
  });

  // Đơn hàng lấy hoàn toàn từ API ngoài: không còn tạo / sửa / xóa trong app.
  const ordersFromApi = () => new AppError(
    405,
    'ORDERS_FROM_API',
    'Đơn hàng được lấy tự động từ hệ thống đơn hàng (API), không tạo / sửa / xóa trong ứng dụng này.',
  );
  app.post('/production/orders', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: { tags, summary: 'ĐÃ NGỪNG: đơn hàng lấy từ API ngoài, không tạo tay (luôn trả 405)', security: auth, deprecated: true },
  }, async () => { throw ordersFromApi(); });
  app.put('/production/orders/:id', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: { tags, summary: 'ĐÃ NGỪNG: đơn hàng lấy từ API ngoài, không sửa tay (luôn trả 405)', security: auth, deprecated: true, params: z.object({ id: z.string().min(1) }) },
  }, async () => { throw ordersFromApi(); });
  app.delete('/production/orders/:id', {
    onRequest: [app.requirePerm('prod:manage', 'admin:hr')],
    schema: { tags, summary: 'ĐÃ NGỪNG: đơn hàng lấy từ API ngoài, không xóa tay (luôn trả 405)', security: auth, deprecated: true, params: z.object({ id: z.string().min(1) }) },
  }, async () => { throw ordersFromApi(); });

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
      where.push(`l.employee_code = $${params.length}`);
    } else if (req.query.employeeCode) {
      params.push(req.query.employeeCode);
      where.push(`l.employee_code = $${params.length}`);
    }
    if (req.query.orderId) {
      params.push(req.query.orderId);
      where.push(`l.order_id = $${params.length}`);
    }
    if (req.query.orderType) {
      params.push(req.query.orderType);
      where.push(`l.order_type = $${params.length}`);
    }
    if (req.query.status) {
      params.push(req.query.status);
      where.push(`l.status = $${params.length}`);
    }
    if (req.query.from) {
      params.push(req.query.from);
      where.push(`l.work_date >= $${params.length}::date`);
    }
    if (req.query.to) {
      params.push(req.query.to);
      where.push(`l.work_date <= $${params.length}::date`);
    }
    params.push(req.query.limit);

    const { rows } = await pool.query(
      `SELECT l.*, ${LOG_ORDER_JOIN_COLS}
         FROM production_logs l
         LEFT JOIN production_orders o ON o.id = l.order_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY CASE l.status WHEN 'pending' THEN 0 ELSE 1 END, l.work_date DESC, l.created_at DESC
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
          `SELECT op.*, o.order_code, o.order_type, o.status AS order_status, o.style_code, o.customer_name, o.color_spec, o.external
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
      return mapLog({ ...row, ...extractLogOrderMeta(opRow) });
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
        operationType: ProductionTypeSchema.optional(),
        workMode: ProductionWorkModeSchema.optional().default('production'),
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
      let resolved: ({ type: 'may' | 'wash' } & NonNullable<ReturnType<typeof findGroupOperation>>) | null = null;
      if (order.source === 'external') {
        if (b.operationType) {
          const match = findGroupOperation(b.operationType, b.groupCode, b.operationCode);
          resolved = match ? { type: b.operationType, ...match } : null;
        } else {
          resolved = findGroupOperationAny(b.groupCode, b.operationCode);
        }
      } else if (!b.operationType || b.operationType === order.order_type) {
        const match = findGroupOperation(order.order_type, b.groupCode, b.operationCode);
        resolved = match ? { type: order.order_type as 'may' | 'wash', ...match } : null;
      }
      if (!resolved) {
        throw unprocessable(
          'OPERATION_NOT_IN_GROUP',
          order.source === 'external'
            ? `Công đoạn ${b.operationCode} không thuộc nhóm đã chọn.`
            : `Công đoạn ${b.operationCode} không thuộc nhóm đã chọn của đơn ${order.order_type === 'may' ? 'May' : 'Wash'}.`,
        );
      }
      const { targetQty, otherUsed, remaining } = await remainingForLog(c, {
        order_id: order.id, order_op_id: null, operation_code: resolved.op.code, order_type: resolved.type, id: '',
      });
      if (b.quantity > remaining) {
        throw unprocessable(
          'QUANTITY_EXCEEDS_ORDER_TARGET',
          `Vượt số lượng đơn hàng! Công đoạn "${resolved.op.name}" chỉ còn tối đa ${remaining}/${targetQty} (đã ghi/chờ duyệt ${otherUsed}).`,
          { targetQty, usedQty: otherUsed, remaining, requested: b.quantity },
        );
      }
      // Đơn giá: lấy từ danh mục công đoạn nếu có cùng mã, chưa có thì 0đ (demo chưa tính tiền)
      const priceRow = (await c.query('SELECT unit_price FROM production_operations WHERE code = $1 AND category = $2', [resolved.op.code, resolved.type])).rows[0];
      const unitPrice = roundMoney(Number(priceRow?.unit_price ?? 0));
      const empRow = (await c.query('SELECT department FROM employees WHERE code = $1', [req.auth.employeeCode])).rows[0];
      const logId = newId('plog');
      const row = (await c.query(
        `INSERT INTO production_logs(
           id, order_id, order_op_id, order_code, order_type, work_mode, operation_code, operation_name,
           operation_group_code, operation_group_name,
           employee_code, employee_name, department, work_date, quantity, unit_price, total_amount, note, status
         ) VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending')
         RETURNING *`,
        [
          logId, order.id, order.order_code, resolved.type, b.workMode, resolved.op.code, resolved.op.name,
          resolved.group.code, resolved.group.name,
          req.auth.employeeCode, req.auth.employeeName, empRow?.department ?? '',
          workDate, b.quantity, unitPrice, roundMoney(b.quantity * unitPrice), b.note,
        ],
      )).rows[0];
      await audit(c, req.auth.employeeCode, 'production_log.create', logId, {
        orderCode: order.order_code, operationType: resolved.type, workMode: b.workMode, groupCode: resolved.group.code, operationCode: resolved.op.code, quantity: b.quantity,
      });
      return mapLog({ ...row, ...extractLogOrderMeta(order) });
    });

    reply.status(201);
    return {
      ok: true,
      log: created,
      message: `Đã ghi nhận ${created.quantity} sản phẩm – ${created.operationName}${created.workMode === 'rework' ? ' · Tái chế' : ''} (${orderDisplayCode(created.psCode, created.orderCode)}). Đang chờ Tổ trưởng duyệt.`,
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
      const cur = (
        await c.query(
          `SELECT l.*, ${LOG_ORDER_JOIN_COLS}
             FROM production_logs l
             LEFT JOIN production_orders o ON o.id = l.order_id
            WHERE l.id = $1 FOR UPDATE OF l`,
          [req.params.id],
        )
      ).rows[0];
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
      return mapLog({
        ...row,
        ps_code: cur.ps_code,
        style_code: cur.style_code,
        customer_name: cur.customer_name,
        color_spec: cur.color_spec,
        po: cur.po,
        unit_name: cur.unit_name,
      });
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
      const cur = (
        await c.query(
          `SELECT l.*, ${LOG_ORDER_JOIN_COLS}
             FROM production_logs l
             LEFT JOIN production_orders o ON o.id = l.order_id
            WHERE l.id = $1 FOR UPDATE OF l`,
          [req.params.id],
        )
      ).rows[0];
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

      const displayCode = orderDisplayCode(cur.ps_code, cur.order_code);
      await sendNotification({
        q: c,
        title: nextStatus === 'approved'
          ? `Đã duyệt sản lượng ${displayCode}`
          : `Phiếu sản lượng ${displayCode} bị từ chối`,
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
      return mapLog({
        ...row,
        ps_code: cur.ps_code,
        style_code: cur.style_code,
        customer_name: cur.customer_name,
        color_spec: cur.color_spec,
        po: cur.po,
        unit_name: cur.unit_name,
      });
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
        `UPDATE production_logs l
            SET status = 'approved', reviewed_by_code = $2, reviewed_by_name = $3,
                reviewed_at = now(), review_note = COALESCE(NULLIF($4, ''), review_note), updated_at = now()
           FROM production_orders o
          WHERE l.id = ANY($1) AND l.status = 'pending' AND o.id = l.order_id
          RETURNING l.*, ${LOG_ORDER_JOIN_COLS}`,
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

  app.get('/production/summary', {
    onRequest: [app.requirePerm('prod:log', 'prod:approve', 'prod:manage')],
    schema: {
      tags,
      summary: 'Thống kê sản lượng theo từng đơn hàng (Mã hàng · PS) và từng công đoạn',
      security: auth,
      querystring: z.object({
        scope: z.enum(['mine', 'all']).optional(),
        status: z.enum(['valid', 'approved', 'pending']).optional().default('valid'),
        from: DateIso.optional(),
        to: DateIso.optional(),
      }),
    },
  }, async (req) => {
    const seesAll = canSeeAllLogs(req.auth);
    const effectiveScope: 'mine' | 'all' = seesAll && req.query.scope === 'all' ? 'all' : 'mine';
    const where: string[] = [];
    const params: unknown[] = [];

    if (effectiveScope === 'mine') {
      params.push(req.auth.employeeCode);
      where.push(`l.employee_code = $${params.length}`);
    }
    if (req.query.status === 'approved') {
      where.push(`l.status = 'approved'`);
    } else if (req.query.status === 'pending') {
      where.push(`l.status = 'pending'`);
    } else {
      where.push(`l.status IN ('pending', 'approved')`);
    }
    if (req.query.from) {
      params.push(req.query.from);
      where.push(`l.work_date >= $${params.length}::date`);
    }
    if (req.query.to) {
      params.push(req.query.to);
      where.push(`l.work_date <= $${params.length}::date`);
    }

    const { rows } = await pool.query(
      `SELECT l.order_id,
              l.order_type,
              l.operation_code,
              l.work_mode,
              MAX(l.operation_name) AS operation_name,
              MAX(l.operation_group_code) AS operation_group_code,
              MAX(l.operation_group_name) AS operation_group_name,
              MAX(l.order_code) AS log_order_code,
              MAX(COALESCE(o.order_code, l.order_code)) AS order_code,
              MAX(COALESCE(NULLIF(trim(o.external->>'sku'), ''), NULLIF(trim(o.external->>'skuName'), ''), '')) AS ps_code,
              MAX(COALESCE(o.style_code, '')) AS style_code,
              MAX(COALESCE(o.customer_name, '')) AS customer_name,
              MAX(COALESCE(NULLIF(trim(o.external->>'nameProduct'), ''), '')) AS product_name,
              MAX(COALESCE(NULLIF(trim(o.external->>'unitName'), ''), '')) AS unit_name,
              MAX(COALESCE(o.color_spec, '')) AS color_spec,
              MAX(COALESCE(NULLIF(trim(o.external->>'po'), ''), '')) AS po,
              MAX(COALESCE(NULLIF(trim(o.external->>'nameART'), ''), '')) AS art_name,
              SUM(l.quantity)::int AS total_qty,
              COUNT(*)::int AS log_count,
              MAX(l.work_date::text) AS latest_work_date
         FROM production_logs l
         LEFT JOIN production_orders o ON o.id = l.order_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        GROUP BY l.order_id, l.order_type, l.operation_code, l.work_mode`,
      params,
    );

    type SummaryOp = {
      orderType: 'may' | 'wash';
      operationCode: string;
      operationName: string;
      operationGroupCode: string;
      operationGroupName: string;
      workMode: 'production' | 'rework';
      quantity: number;
      logCount: number;
      latestWorkDate: string;
    };
    type SummaryOrderAcc = {
      orderId: string;
      orderCode: string;
      psCode: string;
      styleCode: string;
      customerName: string;
      productName: string;
      unitName: string;
      colorSpec: string;
      po: string;
      artName: string;
      totalQty: number;
      latestWorkDate: string;
      operations: SummaryOp[];
    };

    const orderMap = new Map<string, SummaryOrderAcc>();
    let grandTotalQty = 0;

    for (const r of rows) {
      const qty = Number(r.total_qty ?? 0);
      const latestDate = String(r.latest_work_date ?? '');
      grandTotalQty += qty;

      let ord = orderMap.get(r.order_id);
      if (!ord) {
        ord = {
          orderId: r.order_id,
          orderCode: r.order_code || r.log_order_code || '',
          psCode: typeof r.ps_code === 'string' ? r.ps_code.trim() : '',
          styleCode: r.style_code ?? '',
          customerName: r.customer_name ?? '',
          productName: r.product_name ?? '',
          unitName: r.unit_name ?? '',
          colorSpec: r.color_spec ?? '',
          po: r.po ?? '',
          artName: r.art_name ?? '',
          totalQty: 0,
          latestWorkDate: latestDate,
          operations: [],
        };
        orderMap.set(r.order_id, ord);
      }

      ord.totalQty += qty;
      if (latestDate > ord.latestWorkDate) {
        ord.latestWorkDate = latestDate;
      }
      ord.operations.push({
        orderType: r.order_type as 'may' | 'wash',
        operationCode: r.operation_code,
        operationName: r.operation_name,
        operationGroupCode: r.operation_group_code ?? '',
        operationGroupName: r.operation_group_name ?? '',
        workMode: (r.work_mode === 'rework' ? 'rework' : 'production') as 'production' | 'rework',
        quantity: qty,
        logCount: Number(r.log_count ?? 0),
        latestWorkDate: latestDate,
      });
    }

    const orders = [...orderMap.values()]
      .map((ord) => ({
        ...ord,
        operations: [...ord.operations].sort(
          (a, b) =>
            a.operationName.localeCompare(b.operationName, 'vi') ||
            a.operationCode.localeCompare(b.operationCode) ||
            a.workMode.localeCompare(b.workMode),
        ),
      }))
      .sort(
        (a, b) =>
          b.latestWorkDate.localeCompare(a.latestWorkDate) ||
          a.styleCode.localeCompare(b.styleCode, 'vi') ||
          a.psCode.localeCompare(b.psCode) ||
          a.orderCode.localeCompare(b.orderCode),
      );

    return {
      ok: true,
      scope: effectiveScope,
      status: req.query.status,
      from: req.query.from ?? null,
      to: req.query.to ?? null,
      grandTotalQty,
      orderCount: orders.length,
      operationLineCount: rows.length,
      orders,
    };
  });
}

