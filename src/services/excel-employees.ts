/**
 * Xuất / Nhập danh sách nhân sự Excel (.xlsx / .csv) quy mô lớn (~1.000+ nhân sự).
 * Các cột chuẩn: Mã nhân viên, Họ và tên, Giới tính, Bộ phận, Vị trí công việc, Tình trạng, SĐT, Email, Ngày sinh, Ngày vào làm.
 */
import { randomInt } from 'node:crypto';
import ExcelJS from 'exceljs';
import type pg from 'pg';
import { requiresPasswordChangeFor, type ForcePasswordChangePolicy } from '../config.js';
import { tx, type Db, type Queryable } from '../db.js';
import { conflict, unprocessable } from '../lib/errors.js';
import { hashSecret } from '../lib/password.js';
import { normalizePhone } from '../lib/phone.js';
import { DEFAULT_PASSWORD, DEFAULT_PIN } from '../seed/data.js';
import { vnDateIso } from '../lib/time.js';
import { audit, type EmployeeStatus } from './org.js';

export const STATUS_LABELS: Record<EmployeeStatus, string> = {
  active: 'Đang làm việc',
  probation: 'Thử việc',
  on_leave: 'Tạm nghỉ',
  resigned: 'Đã nghỉ việc',
};

export interface ExportWorkbookOptions {
  pool: Db;
  templateOnly?: boolean;
  q?: string;
  status?: EmployeeStatus;
  department?: string;
}

export interface ImportOptions {
  pool: Db;
  actorCode: string;
  now: Date;
  forcePasswordChange: ForcePasswordChangePolicy;
  fileName: string;
  buffer: Buffer;
  dryRun: boolean;
  mode: 'skip_existing' | 'upsert';
  autoCreatePositions: boolean;
}

export interface ImportRowError {
  row: number;
  code: string;
  message: string;
}

export interface ImportPreviewItem {
  row: number;
  code: string;
  name: string;
  gender: string;
  department: string;
  position: string;
  status: EmployeeStatus;
  statusLabel: string;
  phone: string;
  email: string;
  dateOfBirth: string;
  joinDate: string;
  action: 'add' | 'update' | 'skip' | 'error';
  note?: string;
}

export interface ImportResult {
  ok: true;
  dryRun: boolean;
  mode: 'skip_existing' | 'upsert';
  fileName: string;
  totalRows: number;
  validCount: number;
  toAddCount: number;
  toUpdateCount: number;
  skippedCount: number;
  errorCount: number;
  newPositionsCount: number;
  newPositions: { department: string; name: string; code: string }[];
  errors: ImportRowError[];
  preview: ImportPreviewItem[];
  durationMs: number;
  message: string;
}

function normalizeTextKey(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cellToString(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    return String(val);
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join('').trim();
    }
    if ('result' in val && val.result !== undefined) return cellToString(val.result as ExcelJS.CellValue);
  }
  return String(val).trim();
}

function normalizeGender(raw: string): { value: string; error?: string } {
  const clean = raw.trim();
  if (!clean) return { value: '' };
  const key = normalizeTextKey(clean);
  if (['nam', 'male', 'm', 'trai'].includes(key)) return { value: 'Nam' };
  if (['nu', 'female', 'f', 'gai'].includes(key)) return { value: 'Nữ' };
  if (['khac', 'other', 'o'].includes(key)) return { value: 'Khác' };
  return { value: '', error: `Giới tính "${clean}" chưa hợp lệ (dùng Nam, Nữ hoặc Khác)` };
}

function normalizeStatus(raw: string): { value: EmployeeStatus; error?: string } {
  const clean = raw.trim();
  if (!clean) return { value: 'active' };
  const key = normalizeTextKey(clean);
  if (['dang lam viec', 'dang lam', 'lam viec', 'hoat dong', 'active', '1', 'con lam'].includes(key)) {
    return { value: 'active' };
  }
  if (['thu viec', 'probation', 'moi'].includes(key)) {
    return { value: 'probation' };
  }
  if (['tam nghi', 'nghi phep', 'on leave', 'leave', 'tam hoan', 'cho nghi viec', 'cho nghi', 'cho thoi viec'].includes(key)) {
    return { value: 'on_leave' };
  }
  if (['da nghi viec', 'nghi viec', 'thoi viec', 'da nghi', 'resigned', 'inactive', '0'].includes(key)) {
    return { value: 'resigned' };
  }
  return {
    value: 'active',
    error: `Tình trạng "${clean}" chưa hợp lệ (dùng: Đang làm việc, Thử việc, Tạm nghỉ, Đã nghỉ việc)`,
  };
}

function normalizeEmail(raw: string): { value: string; error?: string } {
  const clean = raw.trim().toLowerCase();
  if (!clean) return { value: '' };
  if (clean.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    return { value: clean, error: `Email "${raw.trim()}" chưa đúng định dạng` };
  }
  return { value: clean };
}

function normalizeDateField(raw: string, label: string): { value: string; error?: string } {
  const clean = raw.trim();
  if (!clean) return { value: '' };
  let year = 0;
  let month = 0;
  let day = 0;
  const isoMatch = clean.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const vnMatch = clean.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (vnMatch) {
      day = Number(vnMatch[1]);
      month = Number(vnMatch[2]);
      year = Number(vnMatch[3]);
    }
  }
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) {
    return { value: clean, error: `${label} "${clean}" chưa đúng định dạng (YYYY-MM-DD hoặc DD/MM/YYYY)` };
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return { value: clean, error: `${label} "${clean}" không phải ngày hợp lệ` };
  }
  return {
    value: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

function makePositionCode(department: string, posName: string, usedCodes: Set<string>): string {
  const depSlug = normalizeTextKey(department)
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .toUpperCase()
    .slice(0, 4) || 'BP';
  const posSlug = normalizeTextKey(posName)
    .replace(/\s+/g, '')
    .toUpperCase()
    .slice(0, 8) || 'VT';
  let candidate = `${depSlug}-${posSlug}`.slice(0, 20);
  if (!usedCodes.has(candidate)) {
    usedCodes.add(candidate);
    return candidate;
  }
  for (let i = 1; i < 1000; i++) {
    const next = `${candidate.slice(0, 16)}-${i}`;
    if (!usedCodes.has(next)) {
      usedCodes.add(next);
      return next;
    }
  }
  const fallback = `POS-${Date.now().toString(36).toUpperCase()}`;
  usedCodes.add(fallback);
  return fallback;
}

export async function buildEmployeesWorkbookBuffer(opts: ExportWorkbookOptions): Promise<{ buffer: Buffer; filename: string }> {
  const { pool, templateOnly = false, q, status, department } = opts;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Sơn Tùng Portal';
  wb.created = new Date();

  const sheetTitle = templateOnly ? 'Mẫu nhập Nhân sự' : 'Danh sách Nhân sự';
  const ws = wb.addWorksheet(sheetTitle, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const baseCols: Partial<ExcelJS.Column>[] = [
    { header: 'Mã nhân viên', key: 'code', width: 16 },
    { header: 'Họ và tên', key: 'name', width: 26 },
    { header: 'Giới tính', key: 'gender', width: 13 },
    { header: 'Bộ phận', key: 'department', width: 28 },
    { header: 'Vị trí công việc', key: 'position', width: 30 },
    { header: 'Tình trạng', key: 'status', width: 18 },
    { header: 'SĐT', key: 'phone', width: 16 },
    { header: 'Email', key: 'email', width: 28 },
    { header: 'Ngày sinh', key: 'dateOfBirth', width: 14 },
    { header: 'Ngày vào làm', key: 'joinDate', width: 14 },
  ];
  if (!templateOnly) {
    baseCols.push(
      { header: 'Mã thẻ RFID', key: 'cardUid', width: 16 },
      { header: 'Chức vụ', key: 'title', width: 24 },
    );
  }
  ws.columns = baseCols;

  // Định dạng dòng tiêu đề
  const headerRow = ws.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11, name: 'Segoe UI' };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F3D6E' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    };
  });

  // Giữ cột Mã NV, SĐT, Ngày sinh, Ngày vào làm & RFID ở định dạng Text (@) để Excel không cắt mất số 0 đầu hoặc lệch ngày
  ws.getColumn(1).numFmt = '@';
  ws.getColumn(7).numFmt = '@';
  ws.getColumn(9).numFmt = '@';
  ws.getColumn(10).numFmt = '@';
  if (!templateOnly) ws.getColumn(11).numFmt = '@';

  if (templateOnly) {
    ws.addRows([
      {
        code: 'ST1001',
        name: 'Nguyễn Văn Mẫu',
        gender: 'Nam',
        department: 'Xưởng Sản Xuất 1',
        position: 'Công nhân May Chuyền 01',
        status: 'Đang làm việc',
        phone: '0901234567',
        email: 'mau.nv@sontungjeans.com',
        dateOfBirth: '1992-05-15',
        joinDate: '2020-03-01',
      },
      {
        code: 'ST1002',
        name: 'Trần Thị Ví Dụ',
        gender: 'Nữ',
        department: 'Xưởng Sản Xuất 2',
        position: 'Vị trí Ép mold & Ép nhiệt',
        status: 'Thử việc',
        phone: '0912345678',
        email: '',
        dateOfBirth: '1998-11-20',
        joinDate: '2026-10-01',
      },
    ]);
  } else {
    const params: unknown[] = [];
    const where: string[] = [];
    if (status) {
      params.push(status);
      where.push(`e.status = $${params.length}`);
    }
    if (department?.trim()) {
      params.push(department.trim());
      where.push(`e.department = $${params.length}`);
    }
    if (q?.trim()) {
      params.push(`%${q.trim().toLowerCase()}%`);
      where.push(`(lower(e.code) LIKE $${params.length} OR lower(e.name) LIKE $${params.length} OR e.card_uid LIKE $${params.length} OR e.phone LIKE $${params.length} OR lower(e.email) LIKE $${params.length})`);
    }
    const { rows } = await pool.query(
      `SELECT e.code, e.name, e.gender, e.department, e.team, e.status, e.phone, e.email, e.date_of_birth, e.join_date, e.card_uid, e.title
         FROM employees e
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY e.code`,
      params,
    );
    for (const r of rows) {
      ws.addRow({
        code: r.code,
        name: r.name,
        gender: r.gender || '',
        department: r.department || '',
        position: r.team || '',
        status: STATUS_LABELS[(r.status as EmployeeStatus) ?? 'active'] ?? 'Đang làm việc',
        phone: r.phone || '',
        email: r.email || '',
        dateOfBirth: r.date_of_birth || '',
        joinDate: r.join_date || '',
        cardUid: r.card_uid || '',
        title: r.title || '',
      });
    }
  }

  // Căn lề + border nhẹ cho các dòng dữ liệu
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    row.height = 22;
    row.eachCell((cell) => {
      cell.font = { size: 10.5, name: 'Segoe UI' };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
      cell.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
    });
  });

  // Dropdown chọn sẵn Giới tính (C) & Tình trạng (F) tới dòng 2500
  const maxRow = Math.max(2500, ws.rowCount + 500);
  for (let r = 2; r <= maxRow; r++) {
    ws.getCell(r, 3).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"Nam,Nữ,Khác"'],
    };
    ws.getCell(r, 6).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"Đang làm việc,Thử việc,Tạm nghỉ,Đã nghỉ việc"'],
    };
  }
  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: baseCols.length },
  };

  // Sheet 2: Danh mục Bộ phận / Vị trí hiện có & Hướng dẫn nhập 1000+ nhân sự
  const refWs = wb.addWorksheet('Danh mục & Hướng dẫn');
  refWs.columns = [
    { header: 'Mã vị trí', key: 'code', width: 16 },
    { header: 'Tên vị trí công việc', key: 'name', width: 32 },
    { header: 'Bộ phận', key: 'department', width: 30 },
    { header: 'Khu vực', key: 'location', width: 24 },
  ];
  const refHdr = refWs.getRow(1);
  refHdr.height = 26;
  refHdr.eachCell((c) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10.5, name: 'Segoe UI' };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
  });
  const positions = (await pool.query('SELECT code, name, department, location FROM work_positions ORDER BY department, code')).rows;
  for (const p of positions) {
    refWs.addRow(p);
  }
  refWs.addRow([]);
  refWs.addRow(['HƯỚNG DẪN NHẬP FILE EXCEL HÀNG LOẠT:']);
  refWs.addRow(['1. File hỗ trợ tự nhận diện dòng tiêu đề (kể cả file báo cáo công ty có dòng tên công ty phía trên) và các cột: Mã nhân viên, Họ và tên, Giới tính, Bộ phận, Vị trí công việc, Tình trạng, SĐT, Email, Ngày sinh, Ngày vào làm.']);
  refWs.addRow(['2. Tài khoản thêm mới qua Excel sẽ có mật khẩu mặc định 123456 (tự đổi trong Cài đặt khi cần; riêng tài khoản Quản trị bắt buộc đổi ở lần đăng nhập đầu), mã PIN ký OT mặc định 1234, và tự sinh mã thẻ RFID.']);
  refWs.addRow(['3. Nếu Bộ phận + Vị trí công việc chưa có trong bảng trên, hệ thống hỗ trợ tự động tạo vị trí mới khi Import.']);
  refWs.addRow(['4. Nhân viên có Tình trạng "Đã nghỉ việc" sẽ tự động bị khóa đăng nhập ứng dụng.']);

  const rawOut = await wb.xlsx.writeBuffer();
  const buffer = Buffer.from(rawOut as ArrayBuffer);
  const datePart = new Date().toISOString().slice(0, 10);
  const filename = templateOnly ? `mau-nhap-nhan-su-${datePart}.xlsx` : `danh-sach-nhan-su-${datePart}.xlsx`;
  return { buffer, filename };
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

async function extractRawRows(buffer: Buffer, fileName: string): Promise<string[][]> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.csv')) {
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return [];
    const sampleHead = lines.slice(0, 20).join('\n');
    const commaCount = (sampleHead.match(/,/g) ?? []).length;
    const semiCount = (sampleHead.match(/;/g) ?? []).length;
    const delim = semiCount > commaCount ? ';' : ',';
    return lines.map((l) => splitCsvLine(l, delim));
  }

  const wb = new ExcelJS.Workbook();
  // Chuyển sang ArrayBuffer tách riêng để tương thích tuyệt đối với type của ExcelJS 4.4
  const ab = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  await wb.xlsx.load(ab as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals: string[] = [];
    const colCount = Math.max(row.cellCount, 9);
    for (let c = 1; c <= colCount; c++) {
      vals.push(cellToString(row.getCell(c).value));
    }
    if (vals.some((v) => v.length > 0)) {
      rows.push(vals);
    }
  });
  return rows;
}

type MappedField = 'code' | 'name' | 'gender' | 'department' | 'position' | 'status' | 'phone' | 'email' | 'dateOfBirth' | 'joinDate' | 'cardUid' | 'title';

const HEADER_ALIASES: Record<string, MappedField> = {
  'ma nhan vien': 'code',
  'ma nv': 'code',
  'manv': 'code',
  'ma so nhan vien': 'code',
  'msnv': 'code',
  'ma can bo': 'code',
  'code': 'code',
  'employee code': 'code',
  'ho va ten nhan vien': 'name',
  'ho ten nhan vien': 'name',
  'ho va ten': 'name',
  'ho ten': 'name',
  'ten nhan vien': 'name',
  'ten nv': 'name',
  'ten day du': 'name',
  'ten': 'name',
  'name': 'name',
  'full name': 'name',
  'gioi tinh': 'gender',
  'gender': 'gender',
  'sex': 'gender',
  'bo phan': 'department',
  'bo phan cong tac': 'department',
  'phong ban': 'department',
  'don vi': 'department',
  'xuong': 'department',
  'department': 'department',
  'vi tri cong viec': 'position',
  'vi tri lam viec': 'position',
  'vi tri': 'position',
  'chuyen': 'position',
  'position': 'position',
  'team': 'position',
  'tinh trang': 'status',
  'tinh trang lam viec': 'status',
  'trang thai': 'status',
  'trang thai lam viec': 'status',
  'status': 'status',
  'sdt': 'phone',
  'so dt': 'phone',
  'so dien thoai': 'phone',
  'dien thoai': 'phone',
  'dien thoai di dong': 'phone',
  'phone': 'phone',
  'mobile': 'phone',
  'email': 'email',
  'e mail': 'email',
  'mail': 'email',
  'dia chi email': 'email',
  'thu dien tu': 'email',
  'ngay thang nam sinh': 'dateOfBirth',
  'ngay sinh': 'dateOfBirth',
  'nam sinh': 'dateOfBirth',
  'sinh nhat': 'dateOfBirth',
  'dob': 'dateOfBirth',
  'date of birth': 'dateOfBirth',
  'birth date': 'dateOfBirth',
  'birthday': 'dateOfBirth',
  'ngay vao cty': 'joinDate',
  'ngay vao cong ty': 'joinDate',
  'ngay vao lam': 'joinDate',
  'ngay vao': 'joinDate',
  'ngay nhan viec': 'joinDate',
  'join date': 'joinDate',
  'start date': 'joinDate',
  'ma the rfid': 'cardUid',
  'the rfid': 'cardUid',
  'rfid': 'cardUid',
  'card uid': 'cardUid',
  'chuc vu': 'title',
  'title': 'title',
};

function detectColumnMap(headerRow: string[]): Partial<Record<MappedField, number>> {
  const map: Partial<Record<MappedField, number>> = {};
  headerRow.forEach((raw, idx) => {
    const key = normalizeTextKey(raw);
    const matched = HEADER_ALIASES[key];
    if (matched && map[matched] === undefined) {
      map[matched] = idx;
    }
  });
  return map;
}

function findHeaderRow(rows: string[][]): { headerIndex: number; colMap: Partial<Record<MappedField, number>> } | null {
  const limit = Math.min(rows.length, 30);
  for (let i = 0; i < limit; i++) {
    const colMap = detectColumnMap(rows[i]);
    if (colMap.code !== undefined && colMap.name !== undefined) {
      return { headerIndex: i, colMap };
    }
  }
  return null;
}

const FOOTER_LINE_RE =
  /(ky ho ten|ky va ghi ro ho ten|ky ten|truong phong nhan su|nguoi lap|ngay\s+thang\s+nam|tong cong|tong so nhan vien)/;
const MERGED_SIGNATURE_ROLE_RE = /^(giam doc|tong giam doc|chu tich|ke toan truong)$/;

function isIgnoredFooterRow(
  row: string[],
  rawCode: string,
  name: string,
  hasAnyMappedEmployeeField: boolean,
): boolean {
  if (rawCode || name) {
    // Ô gộp chữ ký/tổng kết cuối file (VD: "TRƯỞNG PHÒNG NHÂN SỰ", "(Ký, họ tên)") lặp nội dung sang cả cột Mã NV / Họ tên.
    const codeKey = normalizeTextKey(rawCode);
    const nameKey = normalizeTextKey(name);
    return (
      FOOTER_LINE_RE.test(codeKey) ||
      FOOTER_LINE_RE.test(nameKey) ||
      MERGED_SIGNATURE_ROLE_RE.test(codeKey) ||
      (codeKey !== '' && codeKey === nameKey && MERGED_SIGNATURE_ROLE_RE.test(nameKey))
    );
  }
  const normalizedLine = normalizeTextKey(row.filter(Boolean).join(' '));
  if (!normalizedLine) return true;
  if (FOOTER_LINE_RE.test(normalizedLine)) return true;
  return !hasAnyMappedEmployeeField;
}

async function batchSyncPrimary(c: pg.PoolClient, codes: string[]): Promise<void> {
  if (codes.length === 0) return;
  await c.query(
    `UPDATE employees e
        SET department = p.department,
            team = p.name,
            role = t.base_role,
            title = t.name,
            updated_at = now()
       FROM employee_assignments a
       JOIN work_positions p ON p.id = a.position_id
       JOIN job_titles t ON t.id = a.title_id
      WHERE a.employee_code = e.code
        AND a.is_primary = true
        AND e.code = ANY($1)`,
    [codes],
  );
}

export async function importEmployeesFromFile(opts: ImportOptions): Promise<ImportResult> {
  const startedAt = Date.now();
  const { pool, actorCode, now, forcePasswordChange, fileName, buffer, dryRun, mode, autoCreatePositions } = opts;

  let rawRows: string[][];
  try {
    rawRows = await extractRawRows(buffer, fileName);
  } catch (err) {
    throw unprocessable('EXCEL_PARSE_FAILED', `Không đọc được file "${fileName}". Hãy dùng file .xlsx hoặc .csv đúng định dạng (${(err as Error).message}).`);
  }
  const headerMatch = findHeaderRow(rawRows);
  if (!headerMatch) {
    throw unprocessable(
      'EXCEL_MISSING_COLUMNS',
      'File thiếu cột bắt buộc "Mã nhân viên" hoặc "Họ và tên". Hãy tải file mẫu Excel chuẩn để xem đúng tên cột.',
    );
  }
  const { headerIndex, colMap } = headerMatch;
  if (rawRows.length - (headerIndex + 1) < 1) {
    throw unprocessable('EXCEL_EMPTY', 'File Excel không có dòng dữ liệu nhân sự nào bên dưới dòng tiêu đề.');
  }
  if (rawRows.length - (headerIndex + 1) > 5000) {
    throw unprocessable('EXCEL_TOO_LARGE', 'Mỗi lần chỉ nhập tối đa 5.000 nhân sự để đảm bảo ổn định.');
  }

  // Nạp dữ liệu tham chiếu một lần duy nhất (O(1) lookup cho 1000+ dòng)
  const [existingEmpsRows, positionsRows, titlesRows, adminTitlesRows] = await Promise.all([
    pool.query<{ code: string; card_uid: string; status: EmployeeStatus }>('SELECT code, card_uid, status FROM employees'),
    pool.query<{ id: string; code: string; name: string; department: string }>('SELECT id, code, name, department FROM work_positions'),
    pool.query<{ id: string; code: string; name: string }>('SELECT id, code, name FROM job_titles'),
    pool.query<{ id: string }>(
      `SELECT t.id FROM job_titles t
        WHERE t.base_role = 'admin'
           OR EXISTS (SELECT 1 FROM job_title_permissions jtp WHERE jtp.title_id = t.id AND jtp.permission_key = 'admin:hr')`,
    ),
  ]);
  const adminTitleIds = new Set(adminTitlesRows.rows.map((t) => t.id));

  const existingEmpByCode = new Map(existingEmpsRows.rows.map((e) => [e.code, e]));
  const usedCardUids = new Set(existingEmpsRows.rows.map((e) => e.card_uid));
  const usedPosCodes = new Set(positionsRows.rows.map((p) => p.code));
  const usedPosIds = new Set(positionsRows.rows.map((p) => p.id));

  const posByCode = new Map(positionsRows.rows.map((p) => [p.code.toUpperCase(), p]));
  const posByDeptAndName = new Map(
    positionsRows.rows.map((p) => [`${normalizeTextKey(p.department)}|${normalizeTextKey(p.name)}`, p]),
  );
  const posByNameOnly = new Map(positionsRows.rows.map((p) => [normalizeTextKey(p.name), p]));

  const defaultPos = positionsRows.rows[0];
  const titleByKey = new Map<string, { id: string; code: string; name: string }>();
  for (const t of titlesRows.rows) {
    titleByKey.set(t.code.toUpperCase(), t);
    titleByKey.set(normalizeTextKey(t.name), t);
  }
  const defaultTitle = titlesRows.rows.find((t) => t.id === 'title-worker') ?? titlesRows.rows[0];

  const getField = (row: string[], field: MappedField): string => {
    const idx = colMap[field];
    return idx === undefined ? '' : (row[idx] ?? '').trim();
  };

  interface ValidRow {
    rowNumber: number;
    code: string;
    name: string;
    gender: string;
    department: string;
    positionName: string;
    positionId: string;
    titleId: string;
    status: EmployeeStatus;
    phone: string;
    email: string;
    dateOfBirth: string;
    joinDate: string;
    cardUid: string;
    existsInDb: boolean;
  }

  const seenCodes = new Set<string>();
  const errors: ImportRowError[] = [];
  const preview: ImportPreviewItem[] = [];
  const validRows: ValidRow[] = [];
  const pendingNewPositions = new Map<string, { id: string; code: string; name: string; department: string }>();

  let toAddCount = 0;
  let toUpdateCount = 0;
  let skippedCount = 0;
  let totalRows = 0;

  const allocPendingPosition = (departmentName: string, positionLabel: string): string => {
    const key = `${normalizeTextKey(departmentName)}|${normalizeTextKey(positionLabel)}`;
    const existing = pendingNewPositions.get(key);
    if (existing) return existing.id;
    const newPosCode = makePositionCode(departmentName, positionLabel, usedPosCodes);
    let newPosId = `pos-${normalizeTextKey(newPosCode).replace(/\s+/g, '-')}`;
    while (usedPosIds.has(newPosId)) {
      newPosId = `${newPosId}-${randomInt(10, 99)}`;
    }
    usedPosIds.add(newPosId);
    pendingNewPositions.set(key, {
      id: newPosId,
      code: newPosCode,
      name: positionLabel,
      department: departmentName,
    });
    return newPosId;
  };

  for (let i = headerIndex + 1; i < rawRows.length; i++) {
    const row = rawRows[i];
    const rowNumber = i + 1;
    const rawCode = getField(row, 'code');
    const code = rawCode.toUpperCase().replace(/\s+/g, '');
    const name = getField(row, 'name');
    const rawGender = getField(row, 'gender');
    const department = getField(row, 'department');
    const posInput = getField(row, 'position');
    const rawStatus = getField(row, 'status');
    const rawPhone = getField(row, 'phone');
    const rawEmail = getField(row, 'email');
    const rawDob = getField(row, 'dateOfBirth');
    const rawJoinDate = getField(row, 'joinDate');
    const rawCardUid = getField(row, 'cardUid');
    const rawTitle = getField(row, 'title');

    const hasAnyMappedField = Boolean(
      rawGender || department || posInput || rawStatus || rawPhone || rawEmail || rawDob || rawJoinDate || rawCardUid || rawTitle,
    );
    if (isIgnoredFooterRow(row, rawCode, name, hasAnyMappedField)) {
      continue;
    }
    totalRows++;

    const rowErrs: string[] = [];
    if (!code) rowErrs.push('Thiếu Mã nhân viên');
    else if (code.length > 32) rowErrs.push('Mã nhân viên tối đa 32 ký tự');
    else if (code === 'GES' && existingEmpByCode.has('20061501')) rowErrs.push('Mã GES là bí danh hệ thống, không được dùng');
    else if (seenCodes.has(code)) rowErrs.push(`Trùng Mã nhân viên ${code} trong file`);

    if (!name) rowErrs.push('Thiếu Họ và tên');

    const genderNorm = normalizeGender(rawGender);
    if (genderNorm.error) rowErrs.push(genderNorm.error);

    const statusNorm = normalizeStatus(rawStatus);
    if (statusNorm.error) rowErrs.push(statusNorm.error);

    const phoneNorm = normalizePhone(rawPhone);
    if (phoneNorm.error) rowErrs.push(phoneNorm.error);

    const emailNorm = normalizeEmail(rawEmail);
    if (emailNorm.error) rowErrs.push(emailNorm.error);

    const dobNorm = normalizeDateField(rawDob, 'Ngày sinh');
    if (dobNorm.error) rowErrs.push(dobNorm.error);

    const joinNorm = normalizeDateField(rawJoinDate, 'Ngày vào làm');
    if (joinNorm.error) rowErrs.push(joinNorm.error);

    if (rawCardUid && usedCardUids.has(rawCardUid) && existingEmpByCode.get(code)?.card_uid !== rawCardUid) {
      rowErrs.push(`Mã thẻ RFID ${rawCardUid} đã tồn tại`);
    }

    // Phân giải vị trí công việc từ (Bộ phận, Vị trí công việc)
    // Nếu file có cột Bộ phận, luôn khớp đúng cặp (Bộ phận, Vị trí) thay vì gộp nhầm tên vị trí sang bộ phận khác
    let resolvedPosId = '';
    let resolvedPosName = posInput || (department ? `Nhân sự ${department}` : defaultPos?.name ?? '');
    let resolvedDept = department || defaultPos?.department || '';

    if (posInput) {
      const byCode = posByCode.get(posInput.toUpperCase());
      const byDeptName = department
        ? posByDeptAndName.get(`${normalizeTextKey(department)}|${normalizeTextKey(posInput)}`)
        : undefined;
      const byName = department ? undefined : posByNameOnly.get(normalizeTextKey(posInput));
      const matchedPos =
        byDeptName ??
        (byCode && (!department || normalizeTextKey(byCode.department) === normalizeTextKey(department))
          ? byCode
          : undefined) ??
        byName;
      if (matchedPos) {
        resolvedPosId = matchedPos.id;
        resolvedPosName = matchedPos.name;
        resolvedDept = department || matchedPos.department;
      } else if (autoCreatePositions) {
        if (resolvedDept) {
          resolvedPosId = allocPendingPosition(resolvedDept, posInput);
        } else {
          rowErrs.push(`Thiếu Bộ phận để tạo vị trí "${posInput}"`);
        }
      } else {
        rowErrs.push(
          resolvedDept
            ? `Không tìm thấy vị trí "${posInput}" (${resolvedDept})`
            : `Không tìm thấy vị trí "${posInput}"`
        );
      }
    } else if (department) {
      const sameDeptPos = positionsRows.rows.find((p) => normalizeTextKey(p.department) === normalizeTextKey(department));
      if (sameDeptPos) {
        resolvedPosId = sameDeptPos.id;
        resolvedPosName = sameDeptPos.name;
      } else if (autoCreatePositions) {
        resolvedPosId = allocPendingPosition(department, resolvedPosName);
      } else if (defaultPos) {
        resolvedPosId = defaultPos.id;
      }
    } else if (defaultPos) {
      resolvedPosId = defaultPos.id;
    } else {
      rowErrs.push('Thiếu Bộ phận và Vị trí công việc');
    }

    // Chức vụ (mặc định Công nhân)
    let resolvedTitleId = defaultTitle.id;
    if (rawTitle) {
      const foundTitle = titleByKey.get(rawTitle.toUpperCase()) ?? titleByKey.get(normalizeTextKey(rawTitle));
      if (foundTitle) resolvedTitleId = foundTitle.id;
    }

    if (rowErrs.length > 0) {
      const errMsg = rowErrs.join('; ');
      errors.push({ row: rowNumber, code: code || `(Dòng ${rowNumber})`, message: errMsg });
      if (preview.length < 30) {
        preview.push({
          row: rowNumber,
          code: code || '?',
          name,
          gender: genderNorm.value,
          department: resolvedDept,
          position: resolvedPosName,
          status: statusNorm.value,
          statusLabel: STATUS_LABELS[statusNorm.value],
          phone: phoneNorm.value,
          email: emailNorm.value,
          dateOfBirth: dobNorm.value,
          joinDate: joinNorm.value,
          action: 'error',
          note: errMsg,
        });
      }
      continue;
    }

    seenCodes.add(code);

    const existsInDb = existingEmpByCode.has(code);
    let action: 'add' | 'update' | 'skip' = 'add';
    if (existsInDb) {
      if (mode === 'upsert') {
        action = 'update';
        toUpdateCount++;
      } else {
        action = 'skip';
        skippedCount++;
      }
    } else {
      toAddCount++;
    }

    let cardUid = rawCardUid || existingEmpByCode.get(code)?.card_uid || '';
    if (!cardUid) {
      do {
        cardUid = `49${randomInt(10_000_000, 99_999_999)}`;
      } while (usedCardUids.has(cardUid));
    }
    usedCardUids.add(cardUid);

    if (action !== 'skip') {
      validRows.push({
        rowNumber,
        code,
        name,
        gender: genderNorm.value,
        department: resolvedDept,
        positionName: resolvedPosName,
        positionId: resolvedPosId,
        titleId: resolvedTitleId,
        status: statusNorm.value,
        phone: phoneNorm.value,
        email: emailNorm.value,
        dateOfBirth: dobNorm.value,
        joinDate: joinNorm.value,
        cardUid,
        existsInDb,
      });
    }

    if (preview.length < 30) {
      preview.push({
        row: rowNumber,
        code,
        name,
        gender: genderNorm.value,
        department: resolvedDept,
        position: resolvedPosName,
        status: statusNorm.value,
        statusLabel: STATUS_LABELS[statusNorm.value],
        phone: phoneNorm.value,
        email: emailNorm.value,
        dateOfBirth: dobNorm.value,
        joinDate: joinNorm.value,
        action,
        note: action === 'skip' ? 'Đã tồn tại (bỏ qua)' : undefined,
      });
    }
  }

  const validCount = toAddCount + toUpdateCount + skippedCount;
  const newPositionsList = [...pendingNewPositions.values()].map((p) => ({
    department: p.department,
    name: p.name,
    code: p.code,
  }));

  if (dryRun || (toAddCount === 0 && toUpdateCount === 0)) {
    const durationMs = Date.now() - startedAt;
    return {
      ok: true,
      dryRun,
      mode,
      fileName,
      totalRows,
      validCount,
      toAddCount,
      toUpdateCount,
      skippedCount,
      errorCount: errors.length,
      newPositionsCount: newPositionsList.length,
      newPositions: newPositionsList,
      errors: errors.slice(0, 200),
      preview,
      durationMs,
      message: dryRun
        ? `Kiểm tra xong ${totalRows} dòng: thêm mới ${toAddCount}, cập nhật ${toUpdateCount}, bỏ qua ${skippedCount}, lỗi ${errors.length}.`
        : 'Không có dòng hợp lệ nào cần ghi mới/cập nhật.',
    };
  }

  // Băm mật khẩu & PIN mặc định 1 lần cho lô import để xử lý 1.000+ người trong < 1 giây
  const [defaultPinHash, defaultPasswordHash] = await Promise.all([
    hashSecret(DEFAULT_PIN),
    hashSecret(DEFAULT_PASSWORD),
  ]);
  const today = vnDateIso(now);

  await tx(pool, async (c) => {
    // 1. Tạo các vị trí công việc mới phát sinh trong file Excel (nếu bật autoCreatePositions)
    if (pendingNewPositions.size > 0) {
      const posArr = [...pendingNewPositions.values()];
      await c.query(
        `INSERT INTO work_positions(id, code, name, department, location, description, is_active)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[])
         ON CONFLICT (code) DO NOTHING`,
        [
          posArr.map((p) => p.id),
          posArr.map((p) => p.code),
          posArr.map((p) => p.name),
          posArr.map((p) => p.department),
          posArr.map((p) => p.department),
          posArr.map(() => 'Tự động tạo khi nhập danh sách Excel'),
          posArr.map(() => true),
        ],
      );
    }

    const toInsert = validRows.filter((r) => !r.existsInDb);
    const toUpdate = validRows.filter((r) => r.existsInDb);

    // 2. Bulk Insert nhân sự mới + phân công chính bằng unnest (1 SQL roundtrip cho cả 1000+ người)
    if (toInsert.length > 0) {
      await c.query(
        `INSERT INTO employees(id, code, card_uid, name, gender, status, phone, email, date_of_birth, join_date, department, team, role, title, pin_hash, password_hash, default_shift, must_change_password)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::date[], $10::date[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[], $18::boolean[])`,
        [
          toInsert.map((r) => `emp-${r.code.toLowerCase()}`),
          toInsert.map((r) => r.code),
          toInsert.map((r) => r.cardUid),
          toInsert.map((r) => r.name),
          toInsert.map((r) => r.gender),
          toInsert.map((r) => r.status),
          toInsert.map((r) => r.phone),
          toInsert.map((r) => r.email),
          toInsert.map((r) => r.dateOfBirth || null),
          toInsert.map((r) => r.joinDate || null),
          toInsert.map((r) => r.department),
          toInsert.map((r) => r.positionName),
          toInsert.map(() => 'worker'),
          toInsert.map(() => defaultTitle.name),
          toInsert.map(() => defaultPinHash),
          toInsert.map(() => defaultPasswordHash),
          toInsert.map(() => 'noon'),
          toInsert.map((r) => requiresPasswordChangeFor(forcePasswordChange, adminTitleIds.has(r.titleId))),
        ],
      );

      await c.query(
        `INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary, assigned_at)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[], $6::date[])
         ON CONFLICT (employee_code, position_id, title_id) DO NOTHING`,
        [
          toInsert.map((r, idx) => `asg-${Date.now().toString(36)}-${idx}-${randomInt(100, 999)}`),
          toInsert.map((r) => r.code),
          toInsert.map((r) => r.positionId),
          toInsert.map((r) => r.titleId),
          toInsert.map(() => true),
          toInsert.map(() => today),
        ],
      );
    }

    // 3. Bulk Update nhân sự đã tồn tại (nếu mode = upsert)
    if (toUpdate.length > 0) {
      await c.query(
        `UPDATE employees e
            SET name = u.name,
                gender = CASE WHEN u.gender <> '' THEN u.gender ELSE e.gender END,
                status = u.status,
                phone = CASE WHEN u.phone <> '' THEN u.phone ELSE e.phone END,
                email = CASE WHEN u.email <> '' THEN u.email ELSE e.email END,
                date_of_birth = COALESCE(u.date_of_birth, e.date_of_birth),
                join_date = COALESCE(u.join_date, e.join_date),
                updated_at = now()
           FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::date[], $8::date[])
                AS u(code, name, gender, status, phone, email, date_of_birth, join_date)
          WHERE e.code = u.code`,
        [
          toUpdate.map((r) => r.code),
          toUpdate.map((r) => r.name),
          toUpdate.map((r) => r.gender),
          toUpdate.map((r) => r.status),
          toUpdate.map((r) => r.phone),
          toUpdate.map((r) => r.email),
          toUpdate.map((r) => r.dateOfBirth || null),
          toUpdate.map((r) => r.joinDate || null),
        ],
      );

      // Cập nhật vị trí chính cho người được update (nếu có thông tin vị trí trong file)
      const resignedCodes = toUpdate.filter((r) => r.status === 'resigned').map((r) => r.code);
      if (resignedCodes.length > 0) {
        await c.query(
          'UPDATE sessions SET revoked_at = now() WHERE employee_code = ANY($1) AND revoked_at IS NULL',
          [resignedCodes],
        );
      }

      for (const r of toUpdate) {
        if (!r.positionId) continue;
        const existingHere = (
          await c.query('SELECT id, is_primary FROM employee_assignments WHERE employee_code = $1 AND position_id = $2', [
            r.code,
            r.positionId,
          ])
        ).rows[0];
        if (existingHere) {
          if (!existingHere.is_primary) {
            await c.query('UPDATE employee_assignments SET is_primary = false WHERE employee_code = $1', [r.code]);
            await c.query('UPDATE employee_assignments SET is_primary = true WHERE id = $1', [existingHere.id]);
          }
        } else {
          await c.query('UPDATE employee_assignments SET is_primary = false WHERE employee_code = $1', [r.code]);
          await c.query(
            `INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary, assigned_at)
             VALUES ($1,$2,$3,$4,true,$5) ON CONFLICT DO NOTHING`,
            [`asg-${Date.now().toString(36)}-${randomInt(1000, 9999)}`, r.code, r.positionId, r.titleId, today],
          );
        }
      }
    }

    await batchSyncPrimary(
      c,
      validRows.map((r) => r.code),
    );
    await audit(c, actorCode, 'employee.bulk_import', fileName, {
      mode,
      added: toInsert.length,
      updated: toUpdate.length,
      skipped: skippedCount,
      errors: errors.length,
      newPositions: newPositionsList.length,
    });
  });

  const durationMs = Date.now() - startedAt;
  return {
    ok: true,
    dryRun: false,
    mode,
    fileName,
    totalRows,
    validCount,
    toAddCount,
    toUpdateCount,
    skippedCount,
    errorCount: errors.length,
    newPositionsCount: newPositionsList.length,
    newPositions: newPositionsList,
    errors: errors.slice(0, 200),
    preview,
    durationMs,
    message: `Đã nhập xong từ Excel (${durationMs}ms): thêm mới ${toAddCount}, cập nhật ${toUpdateCount}, bỏ qua ${skippedCount}${errors.length ? `, lỗi ${errors.length} dòng` : ''}.`,
  };
}

