/**
 * Nghiệp vụ Suất ăn (spec mục 3.2, 3.3).
 */
import type { Queryable } from '../db.js';
import { addDaysIso, vnLocalToDate } from '../lib/time.js';
import { CATEGORY_INFO, MEAL_SHIFTS, type MealCategory, type ShiftId } from '../seed/data.js';

export const LOCK_HOURS = 48;
const LOCK_MS = LOCK_HOURS * 60 * 60 * 1000;

export function serviceTimeOf(date: string, shift: ShiftId): Date {
  const s = MEAL_SHIFTS.find((x) => x.id === shift)!;
  return vnLocalToDate(date, s.serviceTime);
}

/** Khóa đặt/đổi món khi còn < 48 giờ tới giờ phục vụ của ca (trừ khi bật Test Lab). */
export function isMealLocked(date: string, shift: ShiftId, now: Date, bypass: boolean): boolean {
  if (bypass) return false;
  return serviceTimeOf(date, shift).getTime() - now.getTime() < LOCK_MS;
}

export function lockDeadline(date: string, shift: ShiftId): Date {
  return new Date(serviceTimeOf(date, shift).getTime() - LOCK_MS);
}

export function mapMenu(r: any) {
  return {
    date: r.date as string,
    weekdayLabel: r.weekday_label as string,
    savory1: r.savory1 as string,
    savory2: r.savory2 as string,
    noodle: r.noodle as string,
    veg: r.veg as string,
  };
}
export type MenuView = ReturnType<typeof mapMenu>;

export function withLocks(menu: MenuView, now: Date, bypass: boolean) {
  const lockedByShift = {} as Record<ShiftId, boolean>;
  const lockDeadlineByShift = {} as Record<ShiftId, string>;
  for (const s of MEAL_SHIFTS) {
    lockedByShift[s.id] = isMealLocked(menu.date, s.id, now, bypass);
    lockDeadlineByShift[s.id] = lockDeadline(menu.date, s.id).toISOString();
  }
  return { ...menu, lockedByShift, lockDeadlineByShift };
}

export async function getMenus(q: Queryable, from: string, to: string): Promise<MenuView[]> {
  const { rows } = await q.query({ name: 'get_menus', text: 'SELECT * FROM daily_menus WHERE date BETWEEN $1 AND $2 ORDER BY date', values: [from, to] });
  return rows.map(mapMenu);
}

export async function getMenu(q: Queryable, date: string): Promise<MenuView | null> {
  const { rows } = await q.query({ name: 'get_menu', text: 'SELECT * FROM daily_menus WHERE date = $1', values: [date] });
  return rows[0] ? mapMenu(rows[0]) : null;
}

export function dishOf(menu: MenuView, category: MealCategory): string {
  return menu[category];
}

export function qrPayload(code: string, cardUid: string, date: string, shift: ShiftId): string {
  return `ST_MEAL|${code}|${cardUid}|${date}|${shift}`;
}

export function mapSelection(r: any) {
  return {
    id: r.id as string,
    employeeCode: r.employee_code as string,
    date: r.date as string,
    shiftId: r.shift_id as ShiftId,
    category: r.category as MealCategory,
    dishName: r.dish_name as string,
    counter: r.counter as 1 | 2 | 3,
    isAutoDefault: r.is_auto_default as boolean,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/** Suất ăn hiện tại: theo đăng ký, nếu không đăng ký → tự gán Món Mặn 1 tại Quầy 1.
 *  Nếu ngày đó chưa kịp nhập thực đơn, vẫn fallback về 'Món mặn mặc định' để không làm gián đoạn thẻ QR / quầy quét. */
export async function resolveMeal(q: Queryable, emp: { code: string; cardUid: string }, date: string, shift: ShiftId) {
  const menu = await getMenu(q, date);
  const { rows } = await q.query({
    name: 'get_selection',
    text: 'SELECT * FROM meal_selections WHERE employee_code = $1 AND date = $2 AND shift_id = $3',
    values: [emp.code, date, shift],
  });
  const sel = rows[0];
  const category: MealCategory = sel ? sel.category : 'savory1';
  const dishName = sel ? sel.dish_name : (menu?.savory1 ?? 'Món mặn mặc định');
  return {
    employeeCode: emp.code,
    date,
    shiftId: shift,
    category,
    categoryLabel: CATEGORY_INFO[category].labelVi,
    dishName,
    counter: CATEGORY_INFO[category].counter,
    isAutoDefault: sel ? sel.is_auto_default : true,
    source: sel ? ('selected' as const) : ('default' as const),
    qrPayload: qrPayload(emp.code, emp.cardUid, date, shift),
  };
}

export function defaultMenuRange(today: string) {
  return { from: today, to: addDaysIso(today, 6) };
}
