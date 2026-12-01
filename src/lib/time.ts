/**
 * Mọi phép tính ngày/giờ nghiệp vụ đều quy về giờ Việt Nam (UTC+7, không có giờ mùa hè),
 * bất kể server đang chạy ở múi giờ nào.
 */
export const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

const pad = (n: number) => String(n).padStart(2, '0');

export function vnParts(d: Date) {
  const t = new Date(d.getTime() + VN_OFFSET_MS);
  return {
    y: t.getUTCFullYear(),
    m: t.getUTCMonth() + 1,
    d: t.getUTCDate(),
    hh: t.getUTCHours(),
    mi: t.getUTCMinutes(),
    ss: t.getUTCSeconds(),
    dow: t.getUTCDay(),
  };
}

/** 'YYYY-MM-DD' theo giờ Việt Nam */
export function vnDateIso(d: Date): string {
  const p = vnParts(d);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

/** 'HH:mm' theo giờ Việt Nam */
export function vnHHmm(d: Date): string {
  const p = vnParts(d);
  return `${pad(p.hh)}:${pad(p.mi)}`;
}

/** 'HH:mm:ss' theo giờ Việt Nam */
export function vnHHmmss(d: Date): string {
  const p = vnParts(d);
  return `${pad(p.hh)}:${pad(p.mi)}:${pad(p.ss)}`;
}

/** 'YYYY-MM-DD HH:mm' theo giờ Việt Nam */
export function vnDateTimeText(d: Date): string {
  return `${vnDateIso(d)} ${vnHHmm(d)}`;
}

function parseIso(iso: string) {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d };
}

export function addDaysIso(iso: string, days: number): string {
  const { y, m, d } = parseIso(iso);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Thời điểm tuyệt đối (UTC) của 'YYYY-MM-DD' + 'HH:mm' giờ Việt Nam */
export function vnLocalToDate(iso: string, hhmm: string): Date {
  const { y, m, d } = parseIso(iso);
  const [hh, mi] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mi) - VN_OFFSET_MS);
}

function dowOf(iso: string): number {
  const { y, m, d } = parseIso(iso);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

const EN_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const VN_DOW = ['CN', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];

/** 'DD/MM/YYYY Ddd' — VD '18/11/2026 Wed' */
export function otDisplayDate(iso: string): string {
  const { y, m, d } = parseIso(iso);
  return `${pad(d)}/${pad(m)}/${y} ${EN_DOW[dowOf(iso)]}`;
}

/** 'Thứ 4 · 18/11' */
export function weekdayLabel(iso: string): string {
  const { m, d } = parseIso(iso);
  return `${VN_DOW[dowOf(iso)]} · ${pad(d)}/${pad(m)}`;
}

/** Chuyển giá trị cột `date` của PostgreSQL (Date ở 00:00 local hoặc string) về 'YYYY-MM-DD' */
export function pgDateToIso(v: unknown): string {
  if (typeof v === 'string') return v.slice(0, 10);
  if (v instanceof Date) {
    return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  }
  return String(v);
}
