/**
 * Nghiệp vụ Tăng ca OT (spec mục 3.4 + tài liệu "Hướng dẫn đăng kí tăng ca + duyệt tăng ca (CUT)").
 */
import type { Queryable } from '../db.js';
import { addDaysIso, vnDateIso, vnLocalToDate } from '../lib/time.js';

/**
 * Hạn nộp bù: đơn cho ngày quá khứ phải nộp trước 08:15 sáng ngày kế tiếp ngày tăng ca.
 * VD tăng ca ngày 17/11 → hạn chót 08:15 ngày 18/11.
 */
export function isPastOtDeadline(date: string, now: Date, bypass: boolean): boolean {
  if (bypass) return false;
  if (date >= vnDateIso(now)) return false;
  return now.getTime() > vnLocalToDate(addDaysIso(date, 1), '08:15').getTime();
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Giờ kết thúc cuối cùng trong chuỗi giờ làm, VD '06:30 - 07:30  17:00 - 19:15' → 19:15 */
export function lastTimeIn(text: string): string | null {
  const all = [...text.matchAll(/(\d{1,2}):(\d{2})/g)];
  if (all.length === 0) return null;
  const [, h, m] = all[all.length - 1];
  return `${h.padStart(2, '0')}:${m}`;
}

/**
 * Quy tắc trong tài liệu hướng dẫn: "Chọn Ca (OT Shift) có giờ kết thúc lớn hơn thời gian làm thực tế".
 * Trả về thông báo lỗi nếu Giờ làm (OT Time) vượt giờ kết thúc của Ca đã chọn, ngược lại trả null.
 */
export function otTimeExceedsShift(otTimeText: string, presetEndTime: string | null): string | null {
  if (!presetEndTime) return null;
  const matches = [...otTimeText.matchAll(/(\d{1,2}):(\d{2})/g)];
  if (matches.length === 0) return null;
  const first = matches[0];
  const last = matches[matches.length - 1];
  const startH = Number(first[1]);
  const startM = Number(first[2]);
  const endH = Number(last[1]);
  const endM = Number(last[2]);
  if (startH > 23 || startM > 59 || endH > 23 || endM > 59) {
    return 'Định dạng giờ làm không hợp lệ (HH:mm).';
  }
  const startMin = startH * 60 + startM;
  let endMin = endH * 60 + endM;
  if (endMin < startMin) endMin += 24 * 60; // ca qua nửa đêm
  let presetEndMin = toMinutes(presetEndTime);
  if (presetEndMin < 12 * 60 && startMin >= 18 * 60) {
    presetEndMin += 24 * 60; // ca đêm kết thúc rạng sáng nhưng bắt đầu buổi tối
  }
  if (endMin > presetEndMin) {
    const end = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}`;
    return `Giờ làm kết thúc ${end} vượt quá giờ kết thúc của ca (${presetEndTime}). Hãy chọn ca có giờ kết thúc muộn hơn.`;
  }
  return null;
}

const ORDER_SQL = `
  SELECT o.*,
    COALESCE((SELECT json_agg(json_build_object(
        'level', s.level, 'approverCode', s.approver_code, 'approverName', s.approver_name,
        'approved', s.approved, 'approvedAt', s.approved_at, 'approvedByCode', s.approved_by_code) ORDER BY s.level)
      FROM ot_approval_steps s WHERE s.order_id = o.id), '[]') AS approvals,
    COALESCE((SELECT json_agg(json_build_object(
        'employeeCode', w.employee_code, 'employeeName', w.employee_name, 'department', w.department,
        'signed', w.signed, 'signedAt', w.signed_at, 'signedByCode', w.signed_by_code) ORDER BY w.sort_order, w.employee_code)
      FROM ot_workers w WHERE w.order_id = o.id), '[]') AS workers
  FROM ot_orders o`;

function strip<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === null) delete o[k];
  return o;
}

export function mapOrder(r: any) {
  const approvals = (r.approvals as any[]).map(strip);
  const workers = (r.workers as any[]).map(strip);
  return {
    id: r.id as string,
    numericId: r.numeric_id as number,
    date: r.date as string,
    displayDate: r.display_date as string,
    otShift: r.ot_shift as string,
    otTimeText: r.ot_time_text as string,
    remark: r.remark as string,
    inputByCode: r.input_by_code as string,
    inputByName: r.input_by_name as string,
    createdAt: r.created_at_text as string,
    group: r.group_name as string,
    status: r.status as 'unapproved' | 'approved',
    approvals,
    workers,
    progress: {
      approvedLevels: approvals.filter((a) => a.approved).length,
      totalLevels: approvals.length,
      signedCount: workers.filter((w) => w.signed).length,
      workerCount: workers.length,
    },
  };
}
export type OrderView = ReturnType<typeof mapOrder>;

export interface OrderFilter {
  /** null = xem tất cả; mã NV = chỉ phiếu có NV này trong danh sách công nhân */
  onlyWorker: string | null;
  status?: 'all' | 'unapproved' | 'approved';
  q?: string;
  from?: string;
  to?: string;
  otShift?: string;
  group?: string;
  limit?: number;
}

export async function listOrders(q: Queryable, f: OrderFilter): Promise<OrderView[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.onlyWorker) add('EXISTS (SELECT 1 FROM ot_workers w WHERE w.order_id = o.id AND w.employee_code = ?)', f.onlyWorker);
  if (f.status && f.status !== 'all') add('o.status = ?', f.status);
  if (f.from) add('o.date >= ?', f.from);
  if (f.to) add('o.date <= ?', f.to);
  if (f.otShift) add('o.ot_shift = ?', f.otShift);
  if (f.group) add('o.group_name = ?', f.group);
  if (f.q && f.q.trim()) {
    params.push(`%${f.q.trim().toLowerCase()}%`);
    const i = `$${params.length}`;
    where.push(`(o.numeric_id::text LIKE ${i} OR lower(o.group_name) LIKE ${i} OR lower(o.ot_shift) LIKE ${i}
          OR lower(o.remark) LIKE ${i} OR lower(o.input_by_name) LIKE ${i}
          OR EXISTS (SELECT 1 FROM ot_workers w WHERE w.order_id = o.id
                     AND (lower(w.employee_name) LIKE ${i} OR lower(w.employee_code) LIKE ${i})))`);
  }
  params.push(Math.min(f.limit ?? 200, 500));
  const sql = `${ORDER_SQL} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY o.date DESC, o.numeric_id DESC LIMIT $${params.length}`;
  const { rows } = await q.query(sql, params);
  return rows.map(mapOrder);
}

export async function getOrder(q: Queryable, id: string, forUpdate = false): Promise<OrderView | null> {
  if (forUpdate) await q.query('SELECT id FROM ot_orders WHERE id = $1 FOR UPDATE', [id]);
  const { rows } = await q.query(`${ORDER_SQL} WHERE o.id = $1`, [id]);
  return rows[0] ? mapOrder(rows[0]) : null;
}

export async function getPresets(q: Queryable) {
  const { rows } = await q.query('SELECT * FROM ot_shift_presets ORDER BY sort_order');
  return rows.map((r) => ({ id: r.id, label: r.label, timeText: r.time_text, endTime: r.end_time, suggestedGroups: r.suggested_groups }));
}
