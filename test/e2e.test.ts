/**
 * Kiểm thử E2E — bám đúng bảng "6. Bộ Kịch bản Kiểm thử" trong BACKEND_TEST_SPEC.md
 * + các luồng bổ sung từ tài liệu Word (OT/CUT) và PDF (báo cơm, quầy).
 * Đồng hồ cố định: 18/11/2026 10:00 giờ Việt Nam.
 */
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { api, login, reset, setNow, setup, teardown, TODAY, YESTERDAY, type Ctx } from './helpers.js';

let ctx: Ctx;
beforeAll(async () => { ctx = await setup(); });
afterAll(async () => { await teardown(ctx); });
beforeEach(async () => { await reset(ctx); });

const as = async (code: string) => api(ctx, await login(ctx, code));
const IN_5_DAYS = '2026-11-23';

// ======================================================================
describe('Auth & Session (5.1)', () => {
  it('Đăng nhập sai mã → 401 EMPLOYEE_NOT_FOUND', async () => {
    const r = await api(ctx)('POST', '/auth/login', { identifier: 'NOPE', password: '123' });
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ ok: false, code: 'EMPLOYEE_NOT_FOUND' });
  });

  it('Sai mật khẩu → 401 WRONG_PASSWORD', async () => {
    const r = await api(ctx)('POST', '/auth/login', { identifier: 'ST0108', password: 'sai' });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('WRONG_PASSWORD');
  });

  it('Alias GES → đăng nhập vào 20061501 (2 vị trí)', async () => {
    const r = await api(ctx)('POST', '/auth/login', { identifier: ' ges ', password: '123456' });
    expect(r.status).toBe(200);
    expect(r.body.employee.code).toBe('20061501');
    expect(r.body.assignments).toHaveLength(2);
    expect(r.body.token).toBeTruthy();
  });

  it('Không có token → 401; token rác → 401', async () => {
    expect((await api(ctx)('GET', '/auth/me')).status).toBe(401);
    expect((await api(ctx, 'abc.def.ghi')('GET', '/auth/me')).status).toBe(401);
  });

  it('Đăng xuất → token cũ hết hiệu lực', async () => {
    const call = await as('ST0108');
    expect((await call('POST', '/auth/logout')).status).toBe(200);
    expect((await call('GET', '/auth/me')).status).toBe(401);
  });

  it('Quick-login (test) và đổi mật khẩu / PIN', async () => {
    const q = await api(ctx)('POST', '/auth/quick-login', { employeeCode: 'st0042' });
    expect(q.status).toBe(200);
    const call = api(ctx, q.body.token);
    expect((await call('PATCH', '/auth/change-password', { currentPassword: 'sai', newPassword: 'abcdef' })).status).toBe(400);
    expect((await call('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: 'abcdef' })).status).toBe(200);
    expect((await api(ctx)('POST', '/auth/login', { identifier: 'ST0042', password: 'abcdef' })).status).toBe(200);
    expect((await call('PATCH', '/auth/change-pin', { currentPin: '1234', newPin: '12' })).status).toBe(400);
    expect((await call('PATCH', '/auth/change-pin', { currentPin: '1234', newPin: '5678' })).status).toBe(200);
  });

  it('Lưu giao diện Sáng/Tối', async () => {
    const call = await as('ST0108');
    expect((await call('PATCH', '/settings/theme', { themePreference: 'dark' })).body.themePreference).toBe('dark');
    expect((await call('GET', '/auth/me')).body.settings.themePreference).toBe('dark');
  });
});

// ======================================================================
describe('RBAC — phân quyền', () => {
  it('20071311: hợp nhất quyền 3 vị trí, có ot:create + prod:approve, KHÔNG có admin:hr', async () => {
    const r = await api(ctx)('POST', '/auth/login', { identifier: '20071311', password: '123456' });
    expect(r.body.assignments).toHaveLength(3);
    expect(r.body.permissions).toEqual(['meal:order', 'ot:view', 'ot:create', 'prod:log', 'prod:approve']);
    expect(r.body.effectiveRole).toBe('cut_leader');
    expect(r.body.roleLabel).toBe('Tổ trưởng');
    expect(r.body.session.activePositionId).toBe('pos-gerber-day');
  });

  it('Chuyển ngữ cảnh vị trí sang pos-cat-ren; vị trí không thuộc mình → 400', async () => {
    const call = await as('20071311');
    const r = await call('PATCH', '/auth/active-position', { positionId: 'pos-cat-ren' });
    expect(r.status).toBe(200);
    expect(r.body.activePositionId).toBe('pos-cat-ren');
    expect((await call('GET', '/auth/me')).body.activePositionId).toBe('pos-cat-ren');
    expect((await call('PATCH', '/auth/active-position', { positionId: 'pos-kho' })).status).toBe(400);
  });

  it('Vai trò hiệu lực của từng tài khoản mẫu', async () => {
    const roles: Record<string, string> = {
      ST0108: 'worker', '20071311': 'cut_leader', '19072601': 'approver', ADMIN: 'admin', E0025: 'approver', E0010: 'approver',
    };
    for (const [code, role] of Object.entries(roles)) {
      const r = await api(ctx)('POST', '/auth/login', { identifier: code, password: '123456' });
      expect(r.body.effectiveRole, code).toBe(role);
    }
  });

  it('Công nhân bị chặn 403 kèm tên quyền tiếng Việt', async () => {
    const call = await as('ST0108');
    const r = await call('POST', '/meals/scan', { rawInput: 'ST0042', shiftId: 'noon', source: 'RFID' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PERMISSION_DENIED');
    expect(r.body.message).toContain('Đứng quầy quét thẻ');
    expect((await call('GET', '/admin/employees')).status).toBe(403);
    expect((await call('POST', '/ot/orders', {})).status).toBe(403);
    expect((await call('GET', '/meals/report')).status).toBe(403);
  });

  it('Ma trận phân quyền có nhãn tiếng Việt', async () => {
    const call = await as('ST0108');
    const r = await call('GET', '/rbac/matrix');
    expect(r.status).toBe(200);
    expect(r.body.permissions).toHaveLength(12);
    const admin = r.body.titles.find((t: any) => t.id === 'title-admin');
    expect(admin.matrix.every((m: any) => m.granted)).toBe(true);
    const worker = r.body.titles.find((t: any) => t.id === 'title-worker');
    expect(worker.matrix.filter((m: any) => m.granted).map((m: any) => m.labelVi)).toEqual([
      'Đặt cơm & thẻ QR',
      'Xem & ký phiếu tăng ca',
      'Tự báo sản lượng công đoạn',
    ]);
  });

  it('Bật quyền cho chức vụ có hiệu lực ngay ở request kế tiếp', async () => {
    const worker = await as('ST0108');
    expect((await worker('GET', '/meals/scan-logs')).status).toBe(403);
    const admin = await as('ADMIN');
    expect((await admin('PATCH', '/admin/job-titles/title-worker/permissions', { permission: 'meal:scan' })).body.enabled).toBe(true);
    expect((await worker('GET', '/meals/scan-logs')).status).toBe(200);
  });
});

// ======================================================================
describe('Suất ăn (5.2) — 48 giờ, mặc định, đặt hàng loạt', () => {
  it('Khóa 48h: đặt cơm hôm nay → 422', async () => {
    const call = await as('ST0108');
    const r = await call('PUT', '/meals/selections', { date: TODAY, shiftId: 'noon', category: 'veg' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('MEAL_LOCKED_48H');
  });

  it('Test Lab mở khóa: bypass=true → đặt Món Chay hôm nay OK, counter=3', async () => {
    const call = await as('ST0108');
    await call('PATCH', '/settings/test-mode', { bypassTimeLock: true });
    const r = await call('PUT', '/meals/selections', { date: TODAY, shiftId: 'noon', category: 'veg' });
    expect(r.status).toBe(200);
    expect(r.body.selection.counter).toBe(3);
  });

  it('Đặt món cho ngày sau 5 ngày (>48h) OK; đổi món ghi đè', async () => {
    const call = await as('20062210');
    expect((await call('PUT', '/meals/selections', { date: IN_5_DAYS, shiftId: 'noon', category: 'noodle' })).body.selection.counter).toBe(2);
    expect((await call('PUT', '/meals/selections', { date: IN_5_DAYS, shiftId: 'noon', category: 'savory2' })).body.selection.counter).toBe(1);
    const list = await call('GET', `/meals/selections?from=${IN_5_DAYS}&to=${IN_5_DAYS}`);
    expect(list.body.selections).toHaveLength(1);
    expect(list.body.selections[0].category).toBe('savory2');
  });

  it('Ranh giới 48 giờ: ca trưa 20/11 (11:30) — 11:29 ngày 18/11 đặt được, 11:31 bị khóa', async () => {
    const body = { date: '2026-11-20', shiftId: 'noon', category: 'veg' };
    setNow('2026-11-18T04:29:00.000Z'); // 11:29 giờ VN
    expect((await (await as('ST0042'))('PUT', '/meals/selections', body)).status).toBe(200);
    setNow('2026-11-18T04:31:00.000Z'); // 11:31 giờ VN
    const r = await (await as('ST0042'))('PUT', '/meals/selections', body);
    expect(r.status).toBe(422);
    expect(r.body.message).toContain('hạn chót: 2026-11-18 11:30');
  });

  it('Tự động gán mặc định: 20062210 chưa ĐK → savory1, quầy 1, isAutoDefault', async () => {
    const call = await as('20062210');
    const r = await call('GET', `/meals/resolved?date=${TODAY}&shiftId=noon`);
    expect(r.body).toMatchObject({ category: 'savory1', counter: 1, isAutoDefault: true });
    expect(r.body.qrPayload).toBe(`ST_MEAL|20062210|4904592210|${TODAY}|noon`);
  });

  it('Thực đơn 7 ngày kèm cờ khóa theo ca', async () => {
    const call = await as('ST0108');
    const r = await call('GET', '/meals/menus');
    expect(r.body.menus).toHaveLength(7);
    expect(r.body.menus[0].lockedByShift).toEqual({ noon: true, afternoon: true, night: true });
    expect(r.body.menus[6].lockedByShift.noon).toBe(false);
    expect(r.body.shifts).toHaveLength(3);
  });

  it('Đặt hàng loạt: ca bị khóa báo lỗi riêng, ca còn hạn lưu được', async () => {
    const call = await as('ST0042');
    const r = await call('PUT', '/meals/selections/bulk', {
      items: [
        { date: TODAY, shiftId: 'noon', category: 'veg' },
        { date: IN_5_DAYS, shiftId: 'noon', category: 'veg' },
        { date: IN_5_DAYS, shiftId: 'afternoon', category: 'noodle' },
      ],
    });
    expect(r.body.saved).toBe(2);
    expect(r.body.failed).toBe(1);
    expect(r.body.results[0].code).toBe('MEAL_LOCKED_48H');
  });
});

// ======================================================================
describe('Quầy quét QR/RFID', () => {
  it('Quét ST0108 ca trưa 2 lần: valid (+1) rồi duplicate (không cộng)', async () => {
    const admin = await as('ADMIN');
    const before = (await admin('GET', '/meals/report')).body.departmentStats.find((d: any) => d.departmentName === 'Xưởng Sản Xuất 1').scannedCount;
    const r1 = await admin('POST', '/meals/scan', { rawInput: 'ST0108', shiftId: 'noon', source: 'RFID' });
    expect(r1.body.status).toBe('valid');
    expect(r1.body.counter).toBe(3); // ST0108 đã đăng ký Món Chay hôm nay
    const r2 = await admin('POST', '/meals/scan', { rawInput: 'ST0108', shiftId: 'noon', source: 'RFID' });
    expect(r2.body.status).toBe('duplicate');
    expect(r2.body.firstScanAt).toBe(r1.body.timeText);
    const after = (await admin('GET', '/meals/report')).body.departmentStats.find((d: any) => d.departmentName === 'Xưởng Sản Xuất 1').scannedCount;
    expect(after).toBe(before + 1);
    const logs = await admin('GET', '/meals/scan-logs?limit=5&employeeCode=ST0108');
    expect(logs.body.logs.map((l: any) => l.status)).toEqual(['duplicate', 'valid']);
  });

  it('Mã không tồn tại → not_found, không ghi log', async () => {
    const admin = await as('ADMIN');
    const r = await admin('POST', '/meals/scan', { rawInput: 'UNKNOWN999', shiftId: 'noon', source: 'QR' });
    expect(r.body.status).toBe('not_found');
    expect((await admin('GET', '/meals/scan-logs?limit=100')).body.logs).toHaveLength(3);
  });

  it('Quét bằng chuỗi QR và bằng mã thẻ RFID', async () => {
    const admin = await as('ADMIN');
    expect((await admin('POST', '/meals/scan', { rawInput: `ST_MEAL|20062210|4904592210|${TODAY}|noon`, shiftId: 'noon', source: 'QR' })).body.status).toBe('valid');
    expect((await admin('POST', '/meals/scan', { rawInput: '4904592820', shiftId: 'noon', source: 'RFID' })).body.employee.code).toBe('21092820');
    expect((await admin('POST', '/meals/scan', { rawInput: 'ST_MEAL|20062210|0000000000|x|noon', shiftId: 'noon', source: 'QR' })).body.status).toBe('not_found');
  });

  it('Sai quầy: ST0108 (Món Chay) quét ở Quầy 1 → wrong_counter', async () => {
    const admin = await as('ADMIN');
    const r = await admin('POST', '/meals/scan', { rawInput: 'ST0108', shiftId: 'noon', source: 'RFID', counter: 1 });
    expect(r.body.status).toBe('wrong_counter');
    expect(r.body.message).toContain('QUẦY 3');
  });

  it('Đã nhận cơm rồi sang quầy khác quét → báo QUÉT TRÙNG (không báo sai quầy)', async () => {
    const admin = await as('ADMIN');
    expect((await admin('POST', '/meals/scan', { rawInput: 'ST0108', shiftId: 'noon', source: 'RFID', counter: 3 })).body.status).toBe('valid');
    const r = await admin('POST', '/meals/scan', { rawInput: 'ST0108', shiftId: 'noon', source: 'RFID', counter: 1 });
    expect(r.body.status).toBe('duplicate');
  });

  it('Bảng đếm lùi tại quầy: 3/520 đã nhận', async () => {
    const admin = await as('ADMIN');
    const r = await admin('GET', '/meals/scan-summary?shiftId=noon');
    expect(r.body.planned).toBe(520);
    expect(r.body.scanned.total).toBe(3);
    expect(r.body.remaining.total).toBe(517);
  });
});

// ======================================================================
describe('Báo cơm & Báo cáo (PDF quy trình 4 bước)', () => {
  it('Báo cáo: shiftPlans, departmentStats, totals, scanLogs', async () => {
    const admin = await as('ADMIN');
    const r = await admin('GET', '/meals/report');
    expect(r.body.shiftPlans).toHaveLength(7);
    expect(r.body.departmentStats).toHaveLength(6);
    expect(r.body.departmentStats[0].department).toBe('1. Xưởng Sản Xuất 1');
    expect(r.body.totals.plannedCount).toBe(800);
    expect(r.body.scanLogs).toHaveLength(3);
  });

  it('Điền báo cơm: kẹp 0..2000', async () => {
    const admin = await as('ADMIN');
    const r = await admin('PATCH', `/meals/shift-plans/${TODAY}`, { shiftId: 'night', count: 5000 });
    expect(r.body.plan.night).toBe(2000);
    expect(r.body.clamped).toBe(true);
    expect((await admin('PATCH', `/meals/shift-plans/${TODAY}`, { shiftId: 'night', count: -3 })).body.plan.night).toBe(0);
  });

  it('Xuất CSV đúng header + dòng tổng', async () => {
    const admin = await as('ADMIN');
    const r = await admin('GET', '/meals/report/export.csv');
    expect(r.status).toBe(200);
    expect(String(r.headers['content-type'])).toContain('text/csv');
    const lines = String(r.body).replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe('BoPhan,SLBaoCom,MonMan,BunNuoc,MonChay,DaQuetThe');
    expect(lines.at(-1)).toContain('TỔNG CỘNG');
    expect(lines).toHaveLength(8);
  });

  it('Danh sách người đã đăng ký nhưng chưa nhận cơm', async () => {
    const admin = await as('ADMIN');
    const r = await admin('GET', '/meals/report/no-shows?shiftId=noon');
    expect(r.body.employees.map((e: any) => e.employeeCode)).toEqual(['ST0108']); // ST0215 đã quét
  });

  it('Sửa thực đơn → đăng ký đã có cập nhật tên món', async () => {
    const admin = await as('ADMIN');
    const r = await admin('PUT', `/admin/menus/${TODAY}`, { savory1: 'A', savory2: 'B', noodle: 'C', veg: 'Chay mới' });
    expect(r.status).toBe(200);
    const worker = await as('ST0108');
    expect((await worker('GET', `/meals/resolved?date=${TODAY}&shiftId=noon`)).body.dishName).toBe('Chay mới');
  });

  it('Nhân sự báo cơm (NS_BEP) không vào được trang quản trị nhân viên', async () => {
    const admin = await as('ADMIN');
    // Tạo 1 nhân viên chỉ có chức vụ NS_BEP
    await admin('POST', '/admin/employees', { code: 'BEP01', name: 'Nhân viên Bếp', initialAssignments: [{ positionId: 'pos-hr-bep', titleId: 'title-hr-meal' }] });
    const bep = await as('BEP01');
    expect((await bep('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: 'bep-moi-1' })).status).toBe(200);
    expect((await bep('GET', '/meals/report')).status).toBe(200);
    expect((await bep('POST', '/meals/scan', { rawInput: 'ST0042', shiftId: 'afternoon', source: 'RFID' })).status).toBe(200);
    expect((await bep('GET', '/admin/employees')).status).toBe(403);
  });
});

// ======================================================================
describe('Tăng ca OT (5.3 + tài liệu CUT)', () => {
  const newOrder = (over: Record<string, unknown> = {}) => ({
    date: TODAY, otShift: 'OT_17:00_19:00', otTimeText: '17:00 - 19:00', remark: '', group: 'Cắt viền',
    workerCodes: ['21092820', 'ST0108'], ...over,
  });

  it('Hạn nộp bù 08:15: tạo đơn ngày hôm qua lúc 10:00 → 422', async () => {
    const leader = await as('20071311');
    const r = await leader('POST', '/ot/orders', newOrder({ date: YESTERDAY }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('OT_DEADLINE_PASSED');
  });

  it('Trước 08:15 vẫn nộp bù được cho hôm qua', async () => {
    setNow('2026-11-18T01:00:00.000Z'); // 08:00 giờ VN
    const leader = await as('20071311');
    expect((await leader('POST', '/ot/orders', newOrder({ date: YESTERDAY }))).status).toBe(201);
  });

  it('Ranh giới 08:15: 08:14 nộp bù được, 08:16 bị chặn; ngày cách 2 hôm luôn bị chặn', async () => {
    setNow('2026-11-18T01:14:00.000Z'); // 08:14 giờ VN
    expect((await (await as('20071311'))('POST', '/ot/orders', newOrder({ date: YESTERDAY }))).status).toBe(201);
    expect((await (await as('20071311'))('POST', '/ot/orders', newOrder({ date: '2026-11-16' }))).status).toBe(422);
    setNow('2026-11-18T01:16:00.000Z'); // 08:16 giờ VN
    expect((await (await as('20071311'))('POST', '/ot/orders', newOrder({ date: YESTERDAY }))).status).toBe(422);
  });

  it('Bật Test Lab → vượt hạn 08:15 được', async () => {
    const leader = await as('20071311');
    await leader('PATCH', '/settings/test-mode', { bypassTimeLock: true });
    expect((await leader('POST', '/ot/orders', newOrder({ date: YESTERDAY }))).status).toBe(201);
  });

  it('Tạo đơn: #338, 3 cấp duyệt mặc định, unapproved, đủ thông tin', async () => {
    const leader = await as('20071311');
    const r = await leader('POST', '/ot/orders', newOrder());
    expect(r.status).toBe(201);
    const o = r.body.order;
    expect(o.numericId).toBe(338);
    expect(o.id).toBe('ot-338');
    expect(o.status).toBe('unapproved');
    expect(o.approvals.map((a: any) => a.approverCode)).toEqual(['19072601', 'E0025', 'E0010']);
    expect(o.workers.map((w: any) => w.employeeCode)).toEqual(['21092820', 'ST0108']);
    expect(o.remark).toBe('Đăng ký tăng ca nhóm Cắt viền');
    expect(o.displayDate).toBe('18/11/2026 Wed');
  });

  it('Thiếu công nhân / mã không tồn tại / giờ làm vượt giờ kết thúc ca', async () => {
    const leader = await as('20071311');
    expect((await leader('POST', '/ot/orders', newOrder({ workerCodes: [] }))).status).toBe(400);
    expect((await leader('POST', '/ot/orders', newOrder({ workerCodes: ['KHONGCO'] }))).body.code).toBe('WORKER_NOT_FOUND');
    const r = await leader('POST', '/ot/orders', newOrder({ otTimeText: '17:00 - 19:15' }));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('OT_TIME_EXCEEDS_SHIFT');
  });

  it('Phạm vi xem: công nhân chỉ thấy đơn có tên mình', async () => {
    const worker = await as('ST0108');
    const r = await worker('GET', '/ot/orders');
    expect(r.body.orders.map((o: any) => o.id)).toEqual(['ot-337']);
    expect(r.body.summary.canApprove).toBe(false);
    expect((await worker('GET', '/ot/orders/ot-329')).status).toBe(404);
    const leader = await as('20071311');
    expect((await leader('GET', '/ot/orders')).body.orders).toHaveLength(3);
  });

  it('Lọc theo từ ngày / đến ngày / ca OT / từ khóa', async () => {
    const admin = await as('ADMIN');
    expect((await admin('GET', `/ot/orders?from=${YESTERDAY}&to=${YESTERDAY}`)).body.orders.map((o: any) => o.id)).toEqual(['ot-331']);
    expect((await admin('GET', `/ot/orders?otShift=${encodeURIComponent('OT_17:00_18:00')}`)).body.orders.map((o: any) => o.id)).toEqual(['ot-337']);
    expect((await admin('GET', '/ot/orders?q=phùng')).body.orders.map((o: any) => o.id)).toEqual(['ot-329']);
    expect((await admin('GET', '/ot/orders?status=approved')).body.orders.map((o: any) => o.id)).toEqual(['ot-331']);
  });

  it('Ký PIN: #337 cho ST0108 với "12" → 422, "1234" → signed', async () => {
    const worker = await as('ST0108');
    const bad = await worker('POST', '/ot/orders/ot-337/workers/ST0108/confirm', { pin: '12' });
    expect(bad.status).toBe(422);
    const ok = await worker('POST', '/ot/orders/ot-337/workers/ST0108/confirm', { pin: '1234' });
    expect(ok.status).toBe(200);
    const w = ok.body.order.workers.find((x: any) => x.employeeCode === 'ST0108');
    expect(w.signed).toBe(true);
    expect(w.signedAt).toBe('10:00');
  });

  it('PIN sai (đủ dài) → 422; công nhân không ký hộ người khác → 403; tổ trưởng ký hộ được', async () => {
    const worker = await as('ST0108');
    expect((await worker('POST', '/ot/orders/ot-337/workers/ST0108/confirm', { pin: '9999' })).body.code).toBe('PIN_WRONG');
    expect((await worker('POST', '/ot/orders/ot-337/workers/20062210/confirm', { pin: '1234' })).status).toBe(403);
    const leader = await as('20071311');
    const r = await leader('POST', '/ot/orders/ot-337/workers/20062210/confirm', { pin: '1234' });
    expect(r.status).toBe(200);
    expect(r.body.order.workers.find((x: any) => x.employeeCode === '20062210').signedByCode).toBe('20071311');
    expect((await leader('POST', '/ot/orders/ot-337/workers/ADMIN/confirm', { pin: '1234' })).status).toBe(404);
  });

  it('Duyệt 3 cấp: #329 (đã có cấp 2 & 3), 19072601 duyệt cấp 1 → approved', async () => {
    const approver = await as('19072601');
    const r = await approver('POST', '/ot/orders/ot-329/approvals/1', {});
    expect(r.status).toBe(200);
    expect(r.body.order.approvals.every((a: any) => a.approved)).toBe(true);
    expect(r.body.order.status).toBe('approved');
    expect((await approver('POST', '/ot/orders/ot-329/approvals/1', {})).status).toBe(409);
  });

  it('Không có quyền duyệt → 403; cấp không hợp lệ → 400', async () => {
    const leader = await as('20071311');
    expect((await leader('POST', '/ot/orders/ot-337/approvals/1', {})).status).toBe(403);
    const approver = await as('19072601');
    expect((await approver('POST', '/ot/orders/ot-337/approvals/4', {})).status).toBe(400);
  });

  it('Chặn sửa đơn đã duyệt: PUT ot-331 → 409', async () => {
    const leader = await as('20071311');
    const r = await leader('PUT', '/ot/orders/ot-331', newOrder({ date: YESTERDAY }));
    expect(r.status).toBe(409);
  });

  it('Sửa đơn chưa duyệt: giữ chữ ký của công nhân cũ', async () => {
    const leader = await as('20071311');
    const r = await leader('PUT', '/ot/orders/ot-337', {
      date: TODAY, otShift: 'OT_17:00_18:00', otTimeText: '17:00 - 18:00', remark: 'Sửa', group: 'Gerber ngày',
      workerCodes: ['20071311', 'ST0042'],
    });
    expect(r.status).toBe(200);
    const ws = r.body.order.workers;
    expect(ws.map((w: any) => w.employeeCode)).toEqual(['20071311', 'ST0042']);
    expect(ws[0].signed).toBe(true);
    expect(ws[1].signed).toBe(false);
  });

  it('Sửa đơn đổi ngày về hôm qua (quá 08:15) → 422 (mục 7.5)', async () => {
    const leader = await as('20071311');
    const r = await leader('PUT', '/ot/orders/ot-337', newOrder({ date: YESTERDAY }));
    expect(r.status).toBe(422);
  });

  it('Xóa: đơn chưa duyệt OK; đơn đã duyệt chỉ admin', async () => {
    const leader = await as('20071311');
    expect((await leader('DELETE', '/ot/orders/ot-331')).status).toBe(409);
    expect((await leader('DELETE', '/ot/orders/ot-337')).status).toBe(200);
    expect((await leader('GET', '/ot/orders/ot-337')).status).toBe(404);
    const admin = await as('ADMIN');
    expect((await admin('DELETE', '/ot/orders/ot-331')).status).toBe(200);
  });

  it('Luồng đầy đủ: tạo → ký → E0025, E0010, 19072601 lần lượt đăng nhập duyệt', async () => {
    const leader = await as('20071311');
    const id = (await leader('POST', '/ot/orders', newOrder())).body.order.id;
    await leader('POST', `/ot/orders/${id}/workers/21092820/confirm`, { pin: '1234' });
    for (const [code, level] of [['19072601', 1], ['E0025', 2], ['E0010', 3]] as const) {
      const r = await (await as(code))('POST', `/ot/orders/${id}/approvals/${level}`, {});
      expect(r.status, code).toBe(200);
    }
    const o = (await leader('GET', `/ot/orders/${id}`)).body.order;
    expect(o.status).toBe('approved');
    expect(o.progress).toMatchObject({ approvedLevels: 3, totalLevels: 3, signedCount: 1, workerCount: 2 });
  });

  it('Tạo phiếu đồng thời → số phiếu không bao giờ trùng', async () => {
    const leader = await as('20071311');
    const rs = await Promise.all(Array.from({ length: 20 }, () => leader('POST', '/ot/orders', newOrder())));
    const ids = rs.map((r) => r.body.order.numericId);
    expect(new Set(ids).size).toBe(20);
  });
});

describe('Duyệt OT chế độ strict (OT_APPROVAL_MODE=strict)', () => {
  let strict: Ctx;
  beforeAll(async () => { strict = await setup({ otApprovalMode: 'strict' }); });
  afterAll(async () => { await teardown(strict); });

  it('Phải đúng người và đúng thứ tự 1 → 2 → 3', async () => {
    const asS = async (code: string) => api(strict, await login(strict, code));
    const e0025 = await asS('E0025');
    expect((await e0025('POST', '/ot/orders/ot-337/approvals/1', {})).status).toBe(403); // không phải người cấp 1
    expect((await e0025('POST', '/ot/orders/ot-337/approvals/2', {})).status).toBe(403); // cấp 1 chưa duyệt
    expect((await (await asS('19072601'))('POST', '/ot/orders/ot-337/approvals/1', {})).status).toBe(200);
    expect((await e0025('POST', '/ot/orders/ot-337/approvals/2', {})).status).toBe(200);
  });
});

// ======================================================================
describe('Quản trị nhân sự (5.4)', () => {
  it('Bảo vệ 1 vị trí tối thiểu: gỡ asg-1 của ST0108 → 422', async () => {
    const admin = await as('ADMIN');
    const r = await admin('DELETE', '/admin/assignments/asg-1');
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('LAST_ASSIGNMENT');
  });

  it('Chống tự xóa: ADMIN xóa ADMIN → 409', async () => {
    const admin = await as('ADMIN');
    expect((await admin('DELETE', '/admin/employees/ADMIN')).status).toBe(409);
  });

  it('Bảo vệ quyền gốc: tắt admin:hr trên title-admin → 422', async () => {
    const admin = await as('ADMIN');
    const r = await admin('PATCH', '/admin/job-titles/title-admin/permissions', { permission: 'admin:hr' });
    expect(r.status).toBe(422);
  });

  it('Gán hàng loạt pos-may-01: thêm 2 NV, bỏ tick ST0108 → ST0108 vẫn được giữ', async () => {
    const admin = await as('ADMIN');
    const r = await admin('PUT', '/admin/positions/pos-may-01/members', { selectedCodes: ['ST0042', 'ST0215'], titleIdForNew: 'title-worker' });
    expect(r.status).toBe(200);
    expect(r.body.added.sort()).toEqual(['ST0042', 'ST0215']);
    expect(r.body.kept.map((k: any) => k.code)).toEqual(['ST0108']);
    expect(r.body.members.map((m: any) => m.employeeCode).sort()).toEqual(['ST0042', 'ST0108', 'ST0215']);
  });

  it('Tìm kiếm nhân viên theo mã, tên, RFID, vị trí, chức vụ', async () => {
    const admin = await as('ADMIN');
    expect((await admin('GET', '/admin/employees')).body.total).toBe(15);
    expect((await admin('GET', '/admin/employees?q=4904591822')).body.employees[0].code).toBe('ST0108');
    expect((await admin('GET', '/admin/employees?q=tổ trưởng')).body.employees.map((e: any) => e.code).sort()).toEqual(['20061501', '20071311']);
    expect((await admin('GET', '/admin/employees?q=kcs')).body.employees.length).toBeGreaterThanOrEqual(2);
  });

  it('Thêm NV: chặn trùng mã, tự sinh thẻ, vị trí đầu là chính; đăng nhập 123456', async () => {
    const admin = await as('ADMIN');
    const body = { code: 'st9001', name: 'Nhân viên Mới', defaultShift: 'night', initialAssignments: [{ positionId: 'pos-kho', titleId: 'title-worker' }, { positionId: 'pos-kcs', titleId: 'title-safety' }] };
    const r = await admin('POST', '/admin/employees', body);
    expect(r.status).toBe(201);
    expect(r.body.employee.code).toBe('ST9001');
    expect(r.body.employee.cardUid).toMatch(/^490459\d{4}$/);
    expect(r.body.employee.department).toBe('Kho Nguyên liệu & Thành phẩm');
    expect(r.body.assignments.find((a: any) => a.isPrimary).positionId).toBe('pos-kho');
    expect((await admin('POST', '/admin/employees', body)).status).toBe(409);
    expect((await admin('POST', '/admin/employees', { ...body, code: 'X1', initialAssignments: [] })).status).toBe(400);
    const first = await api(ctx)('POST', '/auth/login', { identifier: 'ST9001', password: '123456' });
    expect(first.status).toBe(200);
    expect(first.body.mustChangePassword).toBe(true);
  });

  it('Sửa NV (tên rỗng → 400), đổi PIN có hiệu lực khi ký OT', async () => {
    const admin = await as('ADMIN');
    expect((await admin('PUT', '/admin/employees/ST0108', { name: '  ' })).status).toBe(400);
    expect((await admin('PUT', '/admin/employees/ST0108', { name: 'Nguyễn Văn An 2', pin: '4321' })).status).toBe(200);
    const worker = await as('ST0108');
    expect((await worker('POST', '/ot/orders/ot-337/workers/ST0108/confirm', { pin: '1234' })).status).toBe(422);
    expect((await worker('POST', '/ot/orders/ot-337/workers/ST0108/confirm', { pin: '4321' })).status).toBe(200);
  });

  it('Thêm phân công (trùng → 409), đặt làm chính, gỡ vị trí chính → đôn cái khác', async () => {
    const admin = await as('ADMIN');
    const add = await admin('POST', '/admin/assignments', { employeeCode: 'ST0108', positionId: 'pos-kcs', titleId: 'title-leader', makePrimary: true });
    expect(add.status).toBe(201);
    expect(add.body.employee.department).toBe('Bộ phận KCS & Đóng gói');
    expect(add.body.effectiveRole).toBe('cut_leader');
    expect((await admin('POST', '/admin/assignments', { employeeCode: 'ST0108', positionId: 'pos-kcs', titleId: 'title-leader' })).status).toBe(409);
    const del = await admin('DELETE', `/admin/assignments/${add.body.assignmentId}`);
    expect(del.status).toBe(200);
    expect(del.body.assignments).toHaveLength(1);
    expect(del.body.assignments[0].isPrimary).toBe(true);
    expect(del.body.employee.department).toBe('Xưởng Sản Xuất 1');
    const sw = await admin('PATCH', '/admin/employees/20071311/primary-assignment/asg-3');
    expect(sw.body.assignments.find((a: any) => a.isPrimary).id).toBe('asg-3');
  });

  it('Xóa NV khác OK; NV đã xóa không đăng nhập được', async () => {
    const admin = await as('ADMIN');
    expect((await admin('DELETE', '/admin/employees/ST0042')).status).toBe(200);
    expect((await api(ctx)('POST', '/auth/login', { identifier: 'ST0042', password: '123456' })).status).toBe(401);
  });

  it('Vị trí: thêm (trùng → 409), sửa, xóa khi còn người → 409, xóa khi trống OK', async () => {
    const admin = await as('ADMIN');
    const p = await admin('POST', '/admin/positions', { code: 'sx3-new', name: 'Vị trí mới', department: 'Xưởng 3' });
    expect(p.status).toBe(201);
    expect(p.body.position.code).toBe('SX3-NEW');
    expect((await admin('POST', '/admin/positions', { code: 'SX3-NEW', name: 'x', department: 'y' })).status).toBe(409);
    expect((await admin('PUT', `/admin/positions/${p.body.position.id}`, { code: 'SX3-NEW', name: 'Đổi tên', department: 'Xưởng 3', isActive: false })).body.position.isActive).toBe(false);
    expect((await admin('DELETE', '/admin/positions/pos-may-01')).status).toBe(409);
    expect((await admin('DELETE', `/admin/positions/${p.body.position.id}`)).status).toBe(200);
    const list = await admin('GET', '/admin/positions');
    expect(list.body.positions.find((x: any) => x.id === 'pos-itd').memberCount).toBe(3);
  });

  it('Chức vụ: tạo (rỗng quyền → mặc định), bật/tắt quyền, xóa chức vụ gốc → 422, đang dùng → 409', async () => {
    const admin = await as('ADMIN');
    const t = await admin('POST', '/admin/job-titles', { code: 'kho', name: 'Thủ kho', baseRole: 'worker', permissions: [] });
    expect(t.status).toBe(201);
    expect(t.body.jobTitle.permissions).toEqual(['meal:order', 'ot:view']);
    const on = await admin('PATCH', `/admin/job-titles/${t.body.jobTitle.id}/permissions`, { permission: 'meal:scan' });
    expect(on.body.jobTitle.permissions).toContain('meal:scan');
    const off = await admin('PATCH', `/admin/job-titles/${t.body.jobTitle.id}/permissions`, { permission: 'meal:scan' });
    expect(off.body.jobTitle.permissions).not.toContain('meal:scan');
    expect((await admin('DELETE', '/admin/job-titles/title-worker')).status).toBe(422);
    expect((await admin('DELETE', '/admin/job-titles/title-leader')).status).toBe(409);
    expect((await admin('DELETE', `/admin/job-titles/${t.body.jobTitle.id}`)).status).toBe(200);
    expect((await admin('PATCH', '/admin/job-titles/title-admin/permissions', { permission: 'meal:scan' })).status).toBe(200);
  });

  it('Nhật ký thao tác ghi lại ai làm gì', async () => {
    const admin = await as('ADMIN');
    await admin('DELETE', '/admin/employees/ST0042');
    const r = await admin('GET', '/admin/audit-logs?action=employee');
    expect(r.body.logs[0]).toMatchObject({ actorCode: 'ADMIN', action: 'employee.delete', target: 'ST0042' });
  });

  it('Đặt lại mật khẩu → phiên cũ bị đăng xuất', async () => {
    const worker = await as('ST0108');
    await worker('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: 'matkhau1' });
    const admin = await as('ADMIN');
    expect((await admin('POST', '/admin/employees/ST0108/reset-password')).status).toBe(200);
    expect((await worker('GET', '/auth/me')).status).toBe(401);
    expect((await api(ctx)('POST', '/auth/login', { identifier: 'ST0108', password: '123456' })).status).toBe(200);
  });
});

// ======================================================================
describe('Hệ thống (5.5)', () => {
  it('Health', async () => {
    const r = await api(ctx)('GET', '/health');
    expect(r.body.status).toBe('ok');
    expect(r.body.vnDate).toBe(TODAY);
  });

  it('Bootstrap theo phạm vi quyền', async () => {
    const worker = await as('ST0108');
    const w = (await worker('GET', '/bootstrap')).body;
    expect(w.employee.code).toBe('ST0108');
    expect(w.menus).toHaveLength(7);
    expect(w.otOrders.map((o: any) => o.id)).toEqual(['ot-337']);
    expect(w.departmentStats).toEqual([]);
    expect(w.scanLogs).toEqual([]);
    expect(w.employees).toEqual([]); // công nhân không nhận danh sách thẻ RFID của người khác
    const leader = await as('20071311');
    const l = (await leader('GET', '/bootstrap')).body;
    expect(l.employees).toHaveLength(15);
    expect(l.employees[0]).not.toHaveProperty('cardUid');
    const admin = await as('ADMIN');
    const a = (await admin('GET', '/bootstrap')).body;
    expect(a.otOrders).toHaveLength(3);
    expect(a.departmentStats).toHaveLength(6);
    expect(a.assignments.length).toBe(20);
    expect(a.employees[0]).toHaveProperty('cardUid');
    expect(JSON.stringify(a)).not.toContain('scrypt$'); // không bao giờ lộ mật khẩu/PIN đã băm
  });

  it('Reset đưa dữ liệu về seed gốc', async () => {
    const admin = await as('ADMIN');
    await admin('DELETE', '/admin/employees/ST0042');
    expect((await api(ctx)('POST', '/test/reset')).status).toBe(200);
    expect((await (await as('ADMIN'))('GET', '/admin/employees')).body.total).toBe(15);
  });

  it('Lỗi validation trả thông điệp tiếng Việt + 404 route lạ', async () => {
    const r = await api(ctx)('POST', '/auth/login', { identifier: '' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect((await api(ctx)('GET', '/khong-co')).status).toBe(404);
  });
});

describe('Tắt chế độ test (ALLOW_TEST_MODE=false)', () => {
  let prod: Ctx;
  beforeAll(async () => { prod = await setup({ allowTestMode: false }); });
  afterAll(async () => { await teardown(prod); });

  it('quick-login / reset / test-mode bị khóa 403', async () => {
    expect((await api(prod)('POST', '/auth/quick-login', { employeeCode: 'ADMIN' })).status).toBe(403);
    expect((await api(prod)('POST', '/test/reset')).status).toBe(403);
    const t = await login(prod, 'ST0108');
    expect((await api(prod, t)('PATCH', '/settings/test-mode', { bypassTimeLock: true })).status).toBe(403);
  });
});

// ======================================================================
describe('Chính sách mật khẩu: bắt đổi lần đầu + khóa tạm khi sai nhiều lần', () => {
  const loginRaw = (identifier: string, password: string) => api(ctx)('POST', '/auth/login', { identifier, password });

  it('Tài khoản dữ liệu mẫu không bị bắt đổi mật khẩu', async () => {
    const r = await loginRaw('ST0108', '123456');
    expect(r.body.mustChangePassword).toBe(false);
    expect((await api(ctx, r.body.token)('GET', '/auth/me')).body.mustChangePassword).toBe(false);
  });

  it('NV mới: chưa đổi mật khẩu thì chỉ xem /auth/me, đổi mật khẩu, đăng xuất', async () => {
    const admin = await as('ADMIN');
    await admin('POST', '/admin/employees', { code: 'NV001', name: 'Công nhân Mới', initialAssignments: [{ positionId: 'pos-kho', titleId: 'title-worker' }] });
    const r = await loginRaw('NV001', '123456');
    expect(r.status).toBe(200);
    expect(r.body.mustChangePassword).toBe(true);
    const nv = api(ctx, r.body.token);
    const blocked = await nv('GET', '/bootstrap');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await nv('GET', `/meals/resolved?date=${TODAY}&shiftId=noon`)).status).toBe(403);
    const me = await nv('GET', '/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.mustChangePassword).toBe(true);
    // Mật khẩu mới không được trùng mật khẩu cũ
    expect((await nv('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: '123456' })).body.code).toBe('NEW_PASSWORD_SAME');
    expect((await nv('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: 'matkhau-moi' })).status).toBe(200);
    // Cùng token dùng tiếp được ngay, không cần đăng nhập lại
    expect((await nv('GET', '/bootstrap')).status).toBe(200);
    expect((await nv('GET', '/auth/me')).body.mustChangePassword).toBe(false);
    expect((await loginRaw('NV001', 'matkhau-moi')).body.mustChangePassword).toBe(false);
  });

  it('Không được đổi về mật khẩu mặc định 123456', async () => {
    const st = await as('ST0108');
    await st('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: 'tam-thoi-1' });
    const r = await st('PATCH', '/auth/change-password', { currentPassword: 'tam-thoi-1', newPassword: '123456' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('NEW_PASSWORD_DEFAULT');
  });

  it('Sai 5 lần liên tiếp → khóa 5 phút (kể cả nhập đúng); hết 5 phút đăng nhập lại được', async () => {
    for (let i = 1; i <= 4; i++) {
      const r = await loginRaw('ST0108', 'sai');
      expect(r.status).toBe(401);
      expect(r.body.message).toContain(`Còn ${5 - i} lần thử`);
    }
    const fifth = await loginRaw('ST0108', 'sai');
    expect(fifth.status).toBe(423);
    expect(fifth.body.code).toBe('ACCOUNT_LOCKED');
    expect(fifth.body.details.minutes).toBe(5);
    expect((await loginRaw('ST0108', '123456')).status).toBe(423); // đang khóa thì mật khẩu đúng cũng không vào
    setNow('2026-11-18T03:04:30.000Z');
    const still = await loginRaw('ST0108', '123456');
    expect(still.status).toBe(423);
    expect(still.body.details.minutes).toBe(1);
    setNow('2026-11-18T03:05:01.000Z');
    expect((await loginRaw('ST0108', '123456')).status).toBe(200);
    // Sau khi mở khóa, đếm lại từ đầu
    expect((await loginRaw('ST0108', 'sai')).body.message).toContain('Còn 4 lần thử');
    // Có ghi nhật ký
    const logs = (await (await as('ADMIN'))('GET', '/admin/audit-logs?action=auth.locked')).body.logs;
    expect(logs[0]).toMatchObject({ action: 'auth.locked', target: 'ST0108' });
  });

  it('Đăng nhập đúng thì xóa số lần sai trước đó', async () => {
    for (let i = 0; i < 4; i++) await loginRaw('ST0108', 'sai');
    expect((await loginRaw('ST0108', '123456')).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await loginRaw('ST0108', 'sai')).status).toBe(401);
  });

  it('Nhân sự đặt lại mật khẩu → mở khóa ngay, lần đăng nhập sau phải đổi mật khẩu', async () => {
    for (let i = 0; i < 5; i++) await loginRaw('ST0108', 'sai');
    expect((await loginRaw('ST0108', '123456')).status).toBe(423);
    const admin = await as('ADMIN');
    const rs = await admin('POST', '/admin/employees/ST0108/reset-password');
    expect(rs.body.message).toContain('đổi mật khẩu mới');
    const r = await loginRaw('ST0108', '123456');
    expect(r.status).toBe(200);
    expect(r.body.mustChangePassword).toBe(true);
  });
});

describe('Tắt bắt đổi mật khẩu (FORCE_PASSWORD_CHANGE=false)', () => {
  let off: Ctx;
  beforeAll(async () => { off = await setup({ forcePasswordChange: false }); });
  afterAll(async () => { await teardown(off); });

  it('NV mới đăng nhập dùng được ngay', async () => {
    const admin = api(off, await login(off, 'ADMIN'));
    await admin('POST', '/admin/employees', { code: 'NV002', name: 'Công nhân B', initialAssignments: [{ positionId: 'pos-kho', titleId: 'title-worker' }] });
    const r = await api(off)('POST', '/auth/login', { identifier: 'NV002', password: '123456' });
    expect(r.body.mustChangePassword).toBe(false);
    expect((await api(off, r.body.token)('GET', '/bootstrap')).status).toBe(200);
  });
});

describe('Chỉ bắt đổi mật khẩu với Admin (FORCE_PASSWORD_CHANGE=admin_only)', () => {
  let admOnly: Ctx;
  beforeAll(async () => { admOnly = await setup({ forcePasswordChange: 'admin_only' }); });
  afterAll(async () => { await teardown(admOnly); });

  it('NV thường dùng 123456 vào thẳng app (kể cả khi reset); tự đổi ở Cài đặt khi muốn', async () => {
    const admin = api(admOnly, await login(admOnly, 'ADMIN'));
    await admin('POST', '/admin/employees', {
      code: 'NV003',
      name: 'Công nhân Tự Do',
      initialAssignments: [{ positionId: 'pos-kho', titleId: 'title-worker' }],
    });
    const r1 = await api(admOnly)('POST', '/auth/login', { identifier: 'NV003', password: '123456' });
    expect(r1.status).toBe(200);
    expect(r1.body.mustChangePassword).toBe(false);
    const nv = api(admOnly, r1.body.token);
    expect((await nv('GET', '/bootstrap')).status).toBe(200);

    // Tự đổi mật khẩu ở Cài đặt vẫn hoạt động bình thường
    expect((await nv('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: 'nv-moi-1' })).status).toBe(200);

    // Admin đặt lại mật khẩu về 123456 cho NV thường → cũng không ép đổi
    const rs = await admin('POST', '/admin/employees/NV003/reset-password');
    expect(rs.status).toBe(200);
    expect(rs.body.message).not.toContain('và đổi mật khẩu mới');
    const r2 = await api(admOnly)('POST', '/auth/login', { identifier: 'NV003', password: '123456' });
    expect(r2.body.mustChangePassword).toBe(false);
  });

  it('Admin mới hoặc Admin bị reset vẫn bắt buộc đổi mật khẩu ở lần đăng nhập đầu', async () => {
    const admin = api(admOnly, await login(admOnly, 'ADMIN'));
    await admin('POST', '/admin/employees', {
      code: 'ADM02',
      name: 'Quản trị Mới',
      initialAssignments: [{ positionId: 'pos-itd', titleId: 'title-admin' }],
    });
    const r1 = await api(admOnly)('POST', '/auth/login', { identifier: 'ADM02', password: '123456' });
    expect(r1.status).toBe(200);
    expect(r1.body.mustChangePassword).toBe(true);
    const a2 = api(admOnly, r1.body.token);
    expect((await a2('GET', '/bootstrap')).body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await a2('PATCH', '/auth/change-password', { currentPassword: '123456', newPassword: 'adm-moi-1' })).status).toBe(200);
    expect((await a2('GET', '/bootstrap')).status).toBe(200);

    // Đặt lại mật khẩu cho Admin → bắt đổi lại
    const rs = await admin('POST', '/admin/employees/ADM02/reset-password');
    expect(rs.status).toBe(200);
    expect(rs.body.message).toContain('đổi mật khẩu mới');
    const r2 = await api(admOnly)('POST', '/auth/login', { identifier: 'ADM02', password: '123456' });
    expect(r2.body.mustChangePassword).toBe(true);
  });
});

describe('Quên mật khẩu (POST /auth/forgot-password)', () => {
  it('Gửi yêu cầu bằng phần số mã NV → báo khẩn tới Admin + ghi audit; chặn NV không tồn tại / đã nghỉ việc', async () => {
    const r = await api(ctx)('POST', '/auth/forgot-password', {
      identifier: '0108',
      note: 'Chuyền May 01, nhờ reset giúp',
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, employeeCode: 'ST0108' });
    expect(r.body.notifiedAdmins).toBeGreaterThanOrEqual(1);

    const admin = await as('ADMIN');
    const inbox = await admin('GET', '/notifications/my?unreadOnly=true');
    expect(inbox.status).toBe(200);
    const hit = inbox.body.notifications.find(
      (n: any) => n.category === 'urgent' && String(n.title).includes('ST0108'),
    );
    expect(hit).toBeTruthy();
    expect(hit.body).toContain('Chuyền May 01');

    const logs = (await admin('GET', '/admin/audit-logs?action=auth.forgot_password')).body.logs;
    expect(logs[0]).toMatchObject({ action: 'auth.forgot_password', target: 'ST0108' });

    expect((await api(ctx)('POST', '/auth/forgot-password', { identifier: 'KHONG_TON_TAI' })).status).toBe(404);

    await admin('PUT', '/admin/employees/ST0215', { name: 'Trần Thị Ngọc Bích', status: 'resigned' });
    const resigned = await api(ctx)('POST', '/auth/forgot-password', { identifier: 'ST0215' });
    expect(resigned.status).toBe(403);
    expect(resigned.body.code).toBe('EMPLOYEE_RESIGNED');
  });
});

// ======================================================================
describe('Hồ sơ nhân sự (giới tính, tình trạng, SĐT) & Xuất/Nhập Excel ~1.000 nhân sự', () => {
  function buildMultipart(fieldName: string, filename: string, mimeType: string, content: Buffer) {
    const boundary = '----SonTungExcelBoundary987654';
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    return {
      contentType: `multipart/form-data; boundary=${boundary}`,
      payload: Buffer.concat([head, content, tail]),
    };
  }

  async function importUpload(token: string, query: string, filename: string, mimeType: string, buf: Buffer) {
    const mp = buildMultipart('file', filename, mimeType, buf);
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/admin/employees/import${query}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': mp.contentType },
      payload: mp.payload,
    });
    return { status: res.statusCode, body: res.json() };
  }

  it('SĐT: chặn sai định dạng khi Thêm/Sửa, tự chuẩn hóa dấu cách / +84 / mất số 0, cho để trống', async () => {
    const admin = api(ctx, await login(ctx, 'ADMIN'));
    const base = { name: 'NV Test SĐT', initialAssignments: [{ positionId: 'pos-kho', titleId: 'title-worker' }] };
    for (const bad of ['abc-xyz', '0901', '09012345678901', '090-ABC-4567']) {
      const r = await admin('POST', '/admin/employees', { ...base, code: 'PH001', phone: bad });
      expect(r.status, `SĐT "${bad}" phải bị chặn`).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
      expect(r.body.message).toContain('9–12 chữ số');
    }
    const ok = await admin('POST', '/admin/employees', { ...base, code: 'PH001', phone: '+84 90 123.45-67' });
    expect(ok.status).toBe(201);
    expect(ok.body.employee.phone).toBe('0901234567');
    const noZero = await admin('PUT', '/admin/employees/PH001', { name: 'NV Test SĐT', phone: '912345678' });
    expect(noZero.body.employee.phone).toBe('0912345678');
    expect((await admin('PUT', '/admin/employees/PH001', { name: 'NV Test SĐT', phone: 'abc-xyz' })).status).toBe(400);
    const cleared = await admin('PUT', '/admin/employees/PH001', { name: 'NV Test SĐT', phone: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.employee.phone).toBe('');
    const empty = await admin('POST', '/admin/employees', { ...base, code: 'PH002' });
    expect(empty.status).toBe(201);
    expect(empty.body.employee.phone).toBe('');
  });

  it('Quản lý giới tính, SĐT, trạng thái nghỉ việc (khóa login, thu hồi session, loại khỏi OT)', async () => {
    const adminToken = await login(ctx, 'ADMIN');
    const admin = api(ctx, adminToken);
    const stToken = await login(ctx, 'ST0108');
    expect((await api(ctx, stToken)('GET', '/auth/me')).status).toBe(200);

    // Cập nhật giới tính, SĐT và chuyển sang Đã nghỉ việc -> session hiện tại bị thu hồi & không login được
    const upd = await admin('PUT', '/admin/employees/ST0108', {
      name: 'Nguyễn Văn Sơn',
      gender: 'Nam',
      phone: '0901234567',
      status: 'resigned',
    });
    expect(upd.status).toBe(200);
    expect(upd.body.employee).toMatchObject({ gender: 'Nam', phone: '0901234567', status: 'resigned' });

    expect((await api(ctx, stToken)('GET', '/auth/me')).status).toBe(401);
    const relogin = await api(ctx)('POST', '/auth/login', { identifier: 'ST0108', password: '123456' });
    expect(relogin.status).toBe(403);
    expect(relogin.body.code).toBe('EMPLOYEE_RESIGNED');
    const qlogin = await api(ctx)('POST', '/auth/quick-login', { employeeCode: 'ST0108' });
    expect(qlogin.status).toBe(403);

    // Không xuất hiện trong danh sách ứng viên OT
    const cands = await admin('GET', '/ot/candidates');
    expect(cands.body.employees.some((e: any) => e.code === 'ST0108')).toBe(false);

    // Không phải HR thì bị chặn xuất/nhập Excel
    const workerToken = await login(ctx, 'ST0042');
    const unauthExp = await ctx.app.inject({
      method: 'GET',
      url: '/api/admin/employees/export.xlsx',
      headers: { authorization: `Bearer ${workerToken}` },
    });
    expect(unauthExp.statusCode).toBe(403);
  });

  it('Xuất Excel mẫu & danh sách nhân sự (.xlsx chuẩn 7 cột)', async () => {
    const adminToken = await login(ctx, 'ADMIN');
    const tplRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/admin/employees/export.xlsx?template=true',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(tplRes.statusCode).toBe(200);
    expect(String(tplRes.headers['content-disposition'])).toContain('mau-nhap-nhan-su-');

    const tplWb = new ExcelJS.Workbook();
    const tplBuf = tplRes.rawPayload;
    await tplWb.xlsx.load(tplBuf.buffer.slice(tplBuf.byteOffset, tplBuf.byteOffset + tplBuf.byteLength) as unknown as ArrayBuffer);
    expect(tplWb.worksheets.length).toBeGreaterThanOrEqual(2);
    const headers = tplWb.worksheets[0].getRow(1).values as unknown[];
    expect(headers.slice(1, 8)).toEqual([
      'Mã nhân viên',
      'Họ và tên',
      'Giới tính',
      'Bộ phận',
      'Vị trí công việc',
      'Tình trạng',
      'SĐT',
    ]);

    const expRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/admin/employees/export.xlsx',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(expRes.statusCode).toBe(200);
    const expWb = new ExcelJS.Workbook();
    const expBuf = expRes.rawPayload;
    await expWb.xlsx.load(expBuf.buffer.slice(expBuf.byteOffset, expBuf.byteOffset + expBuf.byteLength) as unknown as ArrayBuffer);
    // 1 dòng header + 15 nhân sự mẫu
    expect(expWb.worksheets[0].actualRowCount).toBe(16);
  });

  it('Xem trước (dryRun), nhập hàng loạt 1.000 nhân sự từ Excel, xuất lại đủ 1.015 người & upsert', async () => {
    const adminToken = await login(ctx, 'ADMIN');
    const admin = api(ctx, adminToken);

    // Tạo workbook .xlsx có 1.000 nhân sự mới (có số 0 đầu SĐT, xen kẽ trạng thái + 1 vị trí mới)
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('NhanSu');
    ws.addRow(['Mã nhân viên', 'Họ và tên', 'Giới tính', 'Bộ phận', 'Vị trí công việc', 'Tình trạng', 'SĐT']);
    for (let i = 1; i <= 1000; i++) {
      const code = `B${String(i).padStart(4, '0')}`;
      const gender = i % 2 === 0 ? 'Nữ' : 'Nam';
      const dept = i <= 500 ? 'Xưởng Sản Xuất 1' : 'Xưởng Đóng Gói Mới';
      const pos = i <= 500 ? 'Công nhân May Chuyền 01' : 'Chuyền Đóng Gói Tự Động';
      const status = i === 1000 ? 'Đã nghỉ việc' : i % 10 === 0 ? 'Thử việc' : 'Đang làm việc';
      const phone = `09${String(10000000 + i).slice(-8)}`;
      ws.addRow([code, `Nhân sự Hàng Loạt ${i}`, gender, dept, pos, status, phone]);
    }
    const xlsxRaw = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);

    // 1. Dry-run không ghi DB
    const dry = await importUpload(
      adminToken,
      '?dryRun=true&mode=skip_existing&autoCreatePositions=true',
      'nhan-su-1000.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      xlsxRaw,
    );
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({
      ok: true,
      dryRun: true,
      totalRows: 1000,
      validCount: 1000,
      toAddCount: 1000,
      errorCount: 0,
      newPositionsCount: 1,
    });
    expect((await admin('GET', '/admin/employees')).body.total).toBe(15);

    // 2. Import thật 1.000 nhân sự
    const imp = await importUpload(
      adminToken,
      '?dryRun=false&mode=skip_existing&autoCreatePositions=true',
      'nhan-su-1000.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      xlsxRaw,
    );
    expect(imp.status).toBe(200);
    expect(imp.body).toMatchObject({
      ok: true,
      dryRun: false,
      totalRows: 1000,
      toAddCount: 1000,
      errorCount: 0,
      newPositionsCount: 1,
    });

    // Kiểm tra DB đã đủ 1.015 nhân sự, giữ nguyên SĐT số 0 đầu, nhân sự B1000 nghỉ việc không đăng nhập được
    const listRes = await admin('GET', '/admin/employees?limit=1500');
    expect(listRes.status).toBe(200);
    expect(listRes.body.total).toBe(1015);
    expect(listRes.body.employees).toHaveLength(1015);
    const b0001 = listRes.body.employees.find((e: any) => e.code === 'B0001');
    expect(b0001).toMatchObject({ gender: 'Nam', status: 'active', phone: '0910000001' });

    expect((await api(ctx)('POST', '/auth/login', { identifier: 'B0001', password: '123456' })).status).toBe(200);
    const resignedLogin = await api(ctx)('POST', '/auth/login', { identifier: 'B1000', password: '123456' });
    expect(resignedLogin.status).toBe(403);
    expect(resignedLogin.body.code).toBe('EMPLOYEE_RESIGNED');

    // 3. Export lại toàn bộ danh sách -> đúng 1.015 dòng dữ liệu (+1 header = 1.016)
    const expAll = await ctx.app.inject({
      method: 'GET',
      url: '/api/admin/employees/export.xlsx',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(expAll.statusCode).toBe(200);
    const expAllWb = new ExcelJS.Workbook();
    const expAllBuf = expAll.rawPayload;
    await expAllWb.xlsx.load(expAllBuf.buffer.slice(expAllBuf.byteOffset, expAllBuf.byteOffset + expAllBuf.byteLength) as unknown as ArrayBuffer);
    expect(expAllWb.worksheets[0].actualRowCount).toBe(1016);

    // 4. Import CSV chế độ upsert để cập nhật SĐT & cho nhân sự B0001 tạm nghỉ
    const csv = Buffer.from(
      '\uFEFFMã nhân viên,Họ và tên,Giới tính,Bộ phận,Vị trí công việc,Tình trạng,SĐT\n' +
        'B0001,Nhân sự 1 Đã Sửa,Nam,Xưởng Sản Xuất 1,Công nhân May Chuyền 01,Tạm nghỉ,0988777666\n',
      'utf8',
    );
    const upsert = await importUpload(adminToken, '?dryRun=false&mode=upsert&autoCreatePositions=true', 'cap-nhat.csv', 'text/csv', csv);
    expect(upsert.status).toBe(200);
    expect(upsert.body).toMatchObject({ toUpdateCount: 1, errorCount: 0 });
    const afterUpd = await admin('GET', '/admin/employees/B0001');
    expect(afterUpd.body.employee).toMatchObject({ name: 'Nhân sự 1 Đã Sửa', status: 'on_leave', phone: '0988777666' });
  }, 30_000);

  it('Nhập đúng mẫu báo cáo thực tế công ty (banner công ty phía trên, Họ và tên nhân viên, email, ngày sinh, ngày vào cty, Chờ nghỉ việc, trùng SĐT người thân, trùng vị trí khác bộ phận, chữ ký cuối file)', async () => {
    const adminToken = await login(ctx, 'ADMIN');
    const admin = api(ctx, adminToken);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('NhanSuCongTy');
    ws.addRow(['CÔNG TY TNHH SƠN TÙNG']);
    ws.addRow(['940 Quốc lộ 1A, Phường Linh Trung, Thành phố Thủ Đức, Thành phố Hồ Chí Minh']);
    ws.addRow(['sontungjeans.com']);
    ws.addRow([]);
    ws.addRow(['DANH SÁCH NHÂN VIÊN']);
    ws.addRow([]);
    ws.addRow([
      'Stt',
      'Mã nhân viên',
      'Họ và tên nhân viên',
      'Giới tính',
      'Bộ phận',
      'Vị trí công việc',
      'Người quản lý',
      'Ngày vào cty',
      'Tình trạng',
      'Ngày tháng năm sinh',
      'email',
      'sđt',
    ]);
    ws.addRow([1, 'SN10002', 'Đỗ Văn Ban', 'Nam', 'Bộ phận Tài xế', 'Nhân viên lái xe', '', '2010-08-13', 'Đang làm việc', '1971-09-06', '', '0903962101']);
    ws.addRow([2, 'SN11030', 'Nguyễn Văn Vũ', 'Nam', 'Phòng thu mua', 'Nhân viên thu mua', '', '2011-12-05', 'Đang làm việc', '1987-02-03', 'VuNguyen030287@gmail.com', '0355573294']);
    ws.addRow([3, 'ST00014', 'Trần Thị Hồng', 'Nữ', 'Chuyền 05', 'Công nhân vận hành may công nghiệp', '', '2009-11-02', 'Đang làm việc', '1985-04-12', '', '0901112233']);
    ws.addRow([4, 'ST00062', 'Cao Thị Ánh Tuyết', 'Nữ', 'Chuyền 02', 'Công nhân vận hành may công nghiệp', '', '2009-11-02', 'Đang làm việc', '1986-07-19', '', '0901112244']);
    ws.addRow([5, 'ST24117', 'Đặng Minh Hoàng', 'Nam', 'Phòng Kinh doanh', 'Nhân viên Xuất nhập khẩu', '', '2024-07-05', 'Chờ nghỉ việc', '1999-01-20', 'HoangDM@sontungjeans.com', '0902223344']);
    // Người thân dùng chung 1 SĐT vẫn nhập bình thường (không bị chặn lỗi trùng SĐT)
    ws.addRow([6, 'ST08519', 'Trần Thị Hà', 'Nữ', 'Chuyền 03', 'Công nhân vận hành may công nghiệp', '', '16/02/2022', 'Đang làm việc', '29/06/1979', '', '0787970279']);
    ws.addRow([7, 'ST08520', 'Trần Phước Vy', 'Nam', 'Hoàn thành', 'Công nhân ủi TP', '', '16/02/2022', 'Đang làm việc', '01/01/2004', '', '0787970279']);
    ws.addRow([]);
    const rDate = ws.addRow(['', '', '', '', '', '', 'Ngày........tháng........năm................']);
    ws.mergeCells(rDate.number, 7, rDate.number, 9);
    const rTitle = ws.addRow(['TRƯỞNG PHÒNG NHÂN SỰ', '', '', '', '', '', 'NGƯỜI LẬP']);
    ws.mergeCells(rTitle.number, 1, rTitle.number, 3);
    ws.mergeCells(rTitle.number, 7, rTitle.number, 9);
    const rSign = ws.addRow(['(Ký, họ tên)', '', '', '', '', '', '(Ký, họ tên)']);
    ws.mergeCells(rSign.number, 1, rSign.number, 3);
    ws.mergeCells(rSign.number, 7, rSign.number, 9);

    const xlsxRaw = Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    const res = await importUpload(
      adminToken,
      '?dryRun=false&mode=skip_existing&autoCreatePositions=true',
      'Danh sách nhân viên - congty.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      xlsxRaw,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      totalRows: 7,
      validCount: 7,
      toAddCount: 7,
      errorCount: 0,
      newPositionsCount: 7,
    });

    // Kiểm tra email, ngày sinh, ngày vào làm & tách đúng (Bộ phận, Vị trí)
    const vu = await admin('GET', '/admin/employees/SN11030');
    expect(vu.body.employee).toMatchObject({
      email: 'vunguyen030287@gmail.com',
      dateOfBirth: '1987-02-03',
      joinDate: '2011-12-05',
      phone: '0355573294',
    });
    const st8520 = await admin('GET', '/admin/employees/ST08520');
    expect(st8520.body.employee).toMatchObject({
      phone: '0787970279',
      dateOfBirth: '2004-01-01',
      joinDate: '2022-02-16',
    });

    const e5 = await admin('GET', '/admin/employees/ST00014');
    const e2 = await admin('GET', '/admin/employees/ST00062');
    expect(e5.body.employee.department).toBe('Chuyền 05');
    expect(e2.body.employee.department).toBe('Chuyền 02');
    expect(e5.body.employee.team).toBe('Công nhân vận hành may công nghiệp');

    // Chờ nghỉ việc -> on_leave + tìm kiếm được theo email
    const pendingResign = await admin('GET', '/admin/employees/ST24117');
    expect(pendingResign.body.employee.status).toBe('on_leave');
    const byEmail = await admin('GET', '/admin/employees?q=hoangdm@sontungjeans');
    expect(byEmail.body.employees.some((e: any) => e.code === 'ST24117')).toBe(true);

    // Chỉnh sửa trực tiếp email + ngày sinh qua PUT /admin/employees/:code
    const updRes = await admin('PUT', '/admin/employees/SN10002', {
      name: 'Đỗ Văn Ban',
      email: 'ban.dv@sontungjeans.com',
      dateOfBirth: '1971-09-07',
      joinDate: '',
    });
    expect(updRes.status).toBe(200);
    expect(updRes.body.employee).toMatchObject({
      email: 'ban.dv@sontungjeans.com',
      dateOfBirth: '1971-09-07',
      joinDate: '',
    });
  });
});

// ======================================================================
describe('Phân quyền theo user, Luân chuyển bộ phận, Thông báo, Sản xuất May/Wash & Phiếu lương tự tạm tính', () => {
  it('Thu hồi toàn bộ quyền của user (giữ nguyên tài khoản/lịch sử), ghi đè quyền riêng & khôi phục', async () => {
    const admin = await as('ADMIN');
    const worker = await as('ST0108');
    expect((await worker('GET', '/production/orders')).status).toBe(200);

    // Không được tự thu hồi quyền chính mình
    expect((await admin('POST', '/admin/employees/ADMIN/revoke-permissions')).status).toBe(409);

    // Thu hồi toàn bộ quyền của ST0108
    const rev = await admin('POST', '/admin/employees/ST0108/revoke-permissions');
    expect(rev.status).toBe(200);
    expect(rev.body.permissionsRevoked).toBe(true);
    expect(rev.body.permissions).toEqual([]);
    expect(rev.body.assignments.length).toBeGreaterThan(0);

    // ST0108 vẫn đăng nhập xem hồ sơ & thông báo được, nhưng mọi quyền nghiệp vụ bị chặn 403
    const me = await worker('GET', '/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.permissionsRevoked).toBe(true);
    expect(me.body.permissions).toEqual([]);
    expect((await worker('GET', '/notifications/my')).status).toBe(200);
    expect((await worker('GET', '/payroll/my')).status).toBe(200);
    expect((await worker('GET', '/production/orders')).status).toBe(403);
    expect((await worker('GET', '/ot/orders')).status).toBe(403);

    // Khôi phục lại quyền theo chức vụ + cấp thêm quyền riêng prod:manage
    const res = await admin('POST', '/admin/employees/ST0108/restore-permissions');
    expect(res.status).toBe(200);
    expect(res.body.permissions).toContain('prod:log');

    const grant = await admin('PUT', '/admin/employees/ST0108/permissions', {
      grants: ['prod:manage'],
      revokes: ['meal:order'],
    });
    expect(grant.status).toBe(200);
    expect(grant.body.permissions).toContain('prod:manage');
    expect(grant.body.permissions).not.toContain('meal:order');
  });

  it('Luân chuyển nhân sự theo bộ phận (chuyển hẳn + kiêm nhiệm), lưu lịch sử & gửi thông báo', async () => {
    const admin = await as('ADMIN');
    const tr = await admin('POST', '/admin/transfers', {
      employeeCodes: ['ST0108', 'ST0215'],
      transferType: 'transfer',
      toDepartment: 'Xưởng Wash 01',
      toPositionName: 'Tổ hoàn tất Wash',
      reason: 'Bổ sung nhân lực đơn hàng Wash',
    });
    expect(tr.status).toBe(201);
    expect(tr.body.transferredCount).toBe(2);

    const st0108 = await admin('GET', '/admin/employees/ST0108');
    expect(st0108.body.employee.department).toBe('Xưởng Wash 01');
    expect(st0108.body.employee.team).toBe('Tổ hoàn tất Wash');

    const hist = await admin('GET', '/admin/transfers?employeeCode=ST0108');
    expect(hist.status).toBe(200);
    expect(hist.body.transfers[0]).toMatchObject({
      employeeCode: 'ST0108',
      transferType: 'transfer',
      toDepartment: 'Xưởng Wash 01',
      reason: 'Bổ sung nhân lực đơn hàng Wash',
    });

    // ST0108 nhận được thông báo In-app về quyết định luân chuyển
    const inbox = await (await as('ST0108'))('GET', '/notifications/my');
    expect(inbox.status).toBe(200);
    expect(inbox.body.notifications.some((n: any) => n.title.includes('Xưởng Wash 01'))).toBe(true);
  });

  it('Nhà máy / Đơn vị: thêm-sửa-xóa, gắn vị trí, luân chuyển theo nhà máy & chặn chuyển về đúng chỗ đang làm', async () => {
    const admin = await as('ADMIN');

    // Thêm 2 nhà máy thuộc 2 đơn vị
    const f1 = await admin('POST', '/admin/factories', { code: 'nm-a', name: 'Nhà máy A', unitName: 'Công ty Sơn Tùng', address: 'KCN 1' });
    expect(f1.status).toBe(201);
    expect(f1.body.factory).toMatchObject({ code: 'NM-A', name: 'Nhà máy A', unitName: 'Công ty Sơn Tùng', isActive: true });
    const f2 = await admin('POST', '/admin/factories', { code: 'NM-B', name: 'Nhà máy B', unitName: 'Đơn vị Wash' });
    expect(f2.status).toBe(201);
    expect((await admin('POST', '/admin/factories', { code: 'NM-A', name: 'Trùng mã' })).status).toBe(409);
    expect((await (await as('ST0108'))('GET', '/admin/factories')).status).toBe(403);

    // Vị trí gắn nhà máy; nhà máy không tồn tại → 404
    expect((await admin('POST', '/admin/positions', { code: 'X-1', name: 'X', department: 'Y', factoryId: 'fac-khong-co' })).status).toBe(404);
    const pos = await admin('POST', '/admin/positions', {
      code: 'CHUYEN-B1', name: 'Chuyền 1', department: 'Xưởng May B', factoryId: f2.body.factory.id,
    });
    expect(pos.status).toBe(201);
    expect(pos.body.position).toMatchObject({ factoryId: f2.body.factory.id, factoryName: 'Nhà máy B', unitName: 'Đơn vị Wash' });

    // Sửa vị trí không gửi factoryId → giữ nguyên nhà máy
    const posEdit = await admin('PUT', `/admin/positions/${pos.body.position.id}`, { code: 'CHUYEN-B1', name: 'Chuyền 1 (mới)', department: 'Xưởng May B' });
    expect(posEdit.status).toBe(200);
    expect(posEdit.body.position.factoryId).toBe(f2.body.factory.id);

    // Luân chuyển theo Nhà máy + Bộ phận: tự tạo vị trí trong đúng nhà máy, lưu tên nhà máy vào lịch sử
    const tr = await admin('POST', '/admin/transfers', {
      employeeCodes: ['ST0108'], toFactoryId: f1.body.factory.id, toDepartment: 'Xưởng Cắt A',
    });
    expect(tr.status).toBe(201);
    expect(tr.body.transfers[0]).toMatchObject({ toFactory: 'Nhà máy A', toDepartment: 'Xưởng Cắt A' });
    const prof = await admin('GET', '/admin/employees/ST0108');
    const primary = prof.body.assignments.find((a: any) => a.isPrimary);
    expect(primary.position).toMatchObject({ factoryName: 'Nhà máy A', unitName: 'Công ty Sơn Tùng' });

    // Chuyển sang vị trí có sẵn ở nhà máy B → lịch sử ghi từ Nhà máy A sang Nhà máy B
    const tr2 = await admin('POST', '/admin/transfers', { employeeCodes: ['ST0108'], toPositionId: pos.body.position.id });
    expect(tr2.status).toBe(201);
    expect(tr2.body.transfers[0]).toMatchObject({ fromFactory: 'Nhà máy A', toFactory: 'Nhà máy B' });

    // Chuyển lại đúng chỗ đang làm → 422, không ghi thêm lịch sử
    const before = (await admin('GET', '/admin/transfers?employeeCode=ST0108')).body.transfers.length;
    const same = await admin('POST', '/admin/transfers', { employeeCodes: ['ST0108'], toPositionId: pos.body.position.id });
    expect(same.status).toBe(422);
    expect(same.body.code).toBe('ALREADY_AT_TARGET');
    expect((await admin('GET', '/admin/transfers?employeeCode=ST0108')).body.transfers.length).toBe(before);

    // Vị trí không thuộc nhà máy đã chọn → 422
    const mismatch = await admin('POST', '/admin/transfers', {
      employeeCodes: ['ST0215'], toFactoryId: f1.body.factory.id, toPositionId: pos.body.position.id,
    });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.code).toBe('POSITION_FACTORY_MISMATCH');

    // Nhà máy tạm ngưng không nhận luân chuyển
    expect((await admin('PUT', `/admin/factories/${f1.body.factory.id}`, { code: 'NM-A', name: 'Nhà máy A', isActive: false })).status).toBe(200);
    const inactive = await admin('POST', '/admin/transfers', { employeeCodes: ['ST0215'], toFactoryId: f1.body.factory.id, toDepartment: 'Xưởng Cắt A' });
    expect(inactive.body.code).toBe('FACTORY_INACTIVE');

    // Danh sách có số vị trí / nhân sự; bootstrap trả về nhà máy
    const list = await admin('GET', '/admin/factories');
    const b = list.body.factories.find((x: any) => x.code === 'NM-B');
    expect(b).toMatchObject({ positionCount: 1, memberCount: 1 });
    const boot = await admin('GET', '/bootstrap');
    expect(boot.body.factories.map((x: any) => x.code)).toEqual(expect.arrayContaining(['NM-A', 'NM-B']));
    expect(boot.body.positions.find((p: any) => p.code === 'CHUYEN-B1').factoryName).toBe('Nhà máy B');

    // Gửi thông báo cho cả Nhà máy B: chỉ người làm ở nhà máy B nhận
    const sendF = await admin('POST', '/notifications/send', {
      title: 'Họp toàn nhà máy B', body: 'Sáng mai 7h họp đầu ca.', targetType: 'factory', targetValue: f2.body.factory.id, sendPush: false,
    });
    expect(sendF.status).toBe(201);
    expect(sendF.body.recipientCount).toBe(1);
    const st0108Inbox = await (await as('ST0108'))('GET', '/notifications/my');
    expect(st0108Inbox.body.notifications.some((n: any) => n.title === 'Họp toàn nhà máy B')).toBe(true);
    const st0215Inbox = await (await as('ST0215'))('GET', '/notifications/my');
    expect(st0215Inbox.body.notifications.some((n: any) => n.title === 'Họp toàn nhà máy B')).toBe(false);
    const sentF = (await admin('GET', '/notifications/sent')).body.announcements.find((a: any) => a.title === 'Họp toàn nhà máy B');
    expect(sentF.targetValue).toBe('Nhà máy B');
    expect((await admin('POST', '/notifications/send', { title: 'x', body: 'x', targetType: 'factory' })).body.code).toBe('FACTORY_REQUIRED');

    // Không xóa được nhà máy còn vị trí; xóa vị trí xong thì xóa được
    expect((await admin('DELETE', `/admin/factories/${f2.body.factory.id}`)).body.code).toBe('FACTORY_IN_USE');
    const f3 = await admin('POST', '/admin/factories', { code: 'NM-C', name: 'Nhà máy C' });
    expect((await admin('DELETE', `/admin/factories/${f3.body.factory.id}`)).status).toBe(200);
  });

  it('Gửi thông báo (In-app + Push token) theo nhóm công nhân & đánh dấu đã đọc', async () => {
    const admin = await as('ADMIN');
    const worker = await as('ST0108');

    const tokRes = await worker('POST', '/notifications/push-token', {
      token: 'ExponentPushToken[test-token-st0108]',
      platform: 'ios',
      deviceName: 'iPhone test',
    });
    expect(tokRes.status).toBe(200);

    const sendRes = await admin('POST', '/notifications/send', {
      title: 'Thông báo nghỉ bảo trì chuyền',
      body: 'Chiều thứ 7 nghỉ bảo trì hệ thống hơi.',
      category: 'urgent',
      targetType: 'workers',
      isPinned: true,
    });
    expect(sendRes.status).toBe(201);
    expect(sendRes.body.recipientCount).toBeGreaterThan(0);

    const inbox = await worker('GET', '/notifications/my');
    const ann = inbox.body.notifications.find((n: any) => n.title === 'Thông báo nghỉ bảo trì chuyền');
    expect(ann).toBeTruthy();
    expect(ann.isRead).toBe(false);

    const readRes = await worker('POST', `/notifications/my/${ann.id}/read`);
    expect(readRes.status).toBe(200);

    const sentRes = await admin('GET', '/notifications/sent');
    const sentAnn = sentRes.body.announcements.find((a: any) => a.id === ann.id);
    expect(sentAnn.readCount).toBeGreaterThanOrEqual(1);
  });

  it('Danh mục công đoạn May/Wash (STT, Mã, Tên, Đơn giá, Ghi chú), tách loại Đơn hàng May/Wash, tự ghi sản lượng chờ duyệt & chặn vượt SL', async () => {
    const admin = await as('ADMIN');
    const worker = await as('ST0108');
    const leader = await as('20071311');

    // Tạo công đoạn mới & kiểm tra xuất mẫu Excel
    const opRes = await admin('POST', '/production/operations', {
      stt: 9,
      code: 'MAY-TEST99',
      name: 'Tra dây kéo quần jeans',
      category: 'may',
      unitPrice: 2500,
      note: 'Công đoạn kiểm thử',
    });
    expect(opRes.status).toBe(201);

    const tplRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/production/operations/export.xlsx?template=true',
      headers: { authorization: `Bearer ${await login(ctx, 'ADMIN')}` },
    });
    expect(tplRes.statusCode).toBe(200);

    // Đơn hàng lấy từ API ngoài: không còn tạo / sửa / xóa tay
    const created = await admin('POST', '/production/orders', { orderCode: 'PO-BAD-01', orderType: 'may', targetQty: 100, operations: [{ operationCode: 'MAY-TEST99', operationName: 'x' }] });
    expect(created.status).toBe(405);
    expect(created.body.code).toBe('ORDERS_FROM_API');
    expect((await admin('PUT', '/production/orders/ord-may-01', {})).status).toBe(405);
    expect((await admin('DELETE', '/production/orders/ord-may-01')).status).toBe(405);

    // Dữ liệu thử cho luồng phiếu sản lượng gắn công đoạn của đơn: chèn thẳng vào DB (đơn tạo tay cũ), vì API không còn cho tạo đơn
    const ordId = 'ord-test-01';
    const orderOpId = 'oop-test-01';
    await ctx.pool.query(
      `INSERT INTO production_orders(id, order_code, order_type, style_code, customer_name, target_qty, status, created_by_code, created_by_name, source)
       VALUES ($1, 'PO-MAY-TEST-01', 'may', 'ST-999', 'Partner X', 100, 'in_progress', 'ADMIN', 'Admin', 'manual')`, [ordId]);
    await ctx.pool.query(
      `INSERT INTO production_order_operations(id, order_id, operation_id, stt, operation_code, operation_name, category, unit_price, target_qty)
       VALUES ($1, $2, $3, 1, 'MAY-TEST99', 'Tra dây kéo quần jeans', 'may', 2500, 100)`, [orderOpId, ordId, opRes.body.operation.id]);

    // Công nhân ST0108 tự ghi nhận 70 sp -> trạng thái pending
    const log1 = await worker('POST', '/production/logs', {
      orderId: ordId,
      orderOpId,
      workDate: TODAY,
      quantity: 70,
      note: 'Ca sáng',
    });
    expect(log1.status).toBe(201);
    expect(log1.body.log.status).toBe('pending');
    expect(log1.body.log.totalAmount).toBe(70 * 2500);

    // Ghi tiếp 40 sp (70 + 40 = 110 > 100) -> CHẶN 422 QUANTITY_EXCEEDS_ORDER_TARGET
    const overLog = await worker('POST', '/production/logs', {
      orderId: ordId,
      orderOpId,
      workDate: TODAY,
      quantity: 40,
    });
    expect(overLog.status).toBe(422);
    expect(overLog.body.code).toBe('QUANTITY_EXCEEDS_ORDER_TARGET');

    // Ghi đúng 30 sp còn lại -> OK
    const log2 = await worker('POST', '/production/logs', {
      orderId: ordId,
      orderOpId,
      workDate: TODAY,
      quantity: 30,
    });
    expect(log2.status).toBe(201);

    // Tổ trưởng từ chối log2 (nhả lại 30) & duyệt log1
    const rej = await leader('POST', `/production/logs/${log2.body.log.id}/review`, {
      action: 'reject',
      reviewNote: 'Nhập dư',
    });
    expect(rej.status).toBe(200);
    expect(rej.body.log.status).toBe('rejected');

    const app1 = await leader('POST', `/production/logs/${log1.body.log.id}/review`, { action: 'approve' });
    expect(app1.status).toBe(200);
    expect(app1.body.log.status).toBe('approved');

    // Sau khi reject 30 sp, đơn hàng còn trống đúng 30 sp -> ghi 20 sp được
    const log3 = await worker('POST', '/production/logs', {
      orderId: ordId,
      orderOpId,
      workDate: TODAY,
      quantity: 20,
    });
    expect(log3.status).toBe(201);
    await leader('POST', '/production/logs/batch-approve', { logIds: [log3.body.log.id] });
  });

  it('Tự tạm tính phiếu lương tháng (sản lượng đã duyệt + OT), phát hành gửi thông báo & mở khóa PIN', async () => {
    const admin = await as('ADMIN');
    const worker = await as('ST0108');
    const leader = await as('20071311');
    const month = TODAY.slice(0, 7);

    // Công nhân tự ghi nhận thêm 1 lô Wash đã duyệt (30 sp * 2500 = 75.000) bên cạnh seed 60 sp * 1200 = 72.000
    const logRes = await worker('POST', '/production/logs', {
      orderId: 'ord-wash-01',
      orderOpId: 'ord-wash-01-wash-01',
      workDate: TODAY,
      quantity: 30,
    });
    expect(logRes.status).toBe(201);
    await leader('POST', `/production/logs/${logRes.body.log.id}/review`, { action: 'approve' });

    // Cập nhật lương cơ bản + phụ cấp mẫu cho ST0108
    await admin('PUT', '/admin/employees/ST0108', {
      name: 'Nguyễn Văn An',
      baseSalary: 5_000_000,
      allowance: 500_000,
      otHourlyRate: 40_000,
    });

    // Tự tạm tính tháng hiện tại
    const calc = await admin('POST', '/payroll/calculate', { month, defaultOtHourlyRate: 35_000 });
    expect(calc.status).toBe(200);
    expect(calc.body.createdOrUpdated).toBeGreaterThan(0);

    const anSlip = calc.body.payslips.find((p: any) => p.employeeCode === 'ST0108');
    expect(anSlip).toBeTruthy();
    // Seed 60 * 1200 = 72.000 + mới duyệt 30 * 2500 = 75.000 => 147.000
    expect(anSlip.productionAmount).toBe(147_000);
    expect(anSlip.netSalary).toBe(5_000_000 + 500_000 + 147_000);

    // Phát hành & gửi thông báo
    const pub = await admin('POST', '/payroll/publish', { month, sendNotification: true });
    expect(pub.status).toBe(200);

    // ST0108 xem danh sách phiếu lương (bị che số tiền trước khi nhập PIN)
    const myList = await worker('GET', '/payroll/my');
    expect(myList.status).toBe(200);
    const slipSummary = myList.body.payslips.find((p: any) => p.periodMonth === month);
    expect(slipSummary.locked).toBe(true);
    expect(slipSummary.netSalary).toBeUndefined();

    // Sai PIN -> 401; đúng PIN 1234 -> mở xem đầy đủ & xác nhận
    expect((await worker('POST', `/payroll/my/${slipSummary.id}/unlock`, { pin: '9999' })).status).toBe(401);
    const unlocked = await worker('POST', `/payroll/my/${slipSummary.id}/unlock`, { pin: '1234' });
    expect(unlocked.status).toBe(200);
    expect(unlocked.body.payslip.netSalary).toBe(5_647_000);
    expect(unlocked.body.payslip.breakdown.length).toBeGreaterThanOrEqual(2);

    const confirm = await worker('POST', `/payroll/my/${slipSummary.id}/confirm`, {
      confirmed: true,
      feedback: 'Đã kiểm tra đủ sản lượng',
    });
    expect(confirm.status).toBe(200);
    expect(confirm.body.payslip.workerConfirmed).toBe(true);
  });
});

// ======================================================================
describe('Bản demo: đăng nhập bằng phần số của mã NV + ghi sản lượng theo Nhóm → Công đoạn', () => {
  const loginRaw = (identifier: string) =>
    ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier, password: '123456' } });

  it('Đăng nhập bằng số phía sau mã NV (bỏ chữ, có/không số 0 đầu); trùng số → báo nhập mã đầy đủ', async () => {
    for (const id of ['0108', '108', 'st0108', 'ST0108']) {
      const r = await loginRaw(id);
      expect(r.statusCode, id).toBe(200);
      expect(r.json().employee.code).toBe('ST0108');
    }
    // Mã toàn số vẫn đăng nhập như cũ
    expect((await loginRaw('20071311')).statusCode).toBe(200);
    expect((await loginRaw('99999')).json().code).toBe('EMPLOYEE_NOT_FOUND');

    // Tạo thêm NV mã XY0108 → số 0108 trùng 2 người
    const admin = await as('ADMIN');
    const created = await admin('POST', '/admin/employees', {
      code: 'XY0108', name: 'Trùng số', initialAssignments: [{ positionId: 'pos-hr-bep', titleId: 'title-worker' }],
    });
    expect(created.status).toBe(201);
    const amb = await loginRaw('0108');
    expect(amb.statusCode).toBe(401);
    expect(amb.json().code).toBe('AMBIGUOUS_EMPLOYEE_CODE');
    expect((await loginRaw('XY0108')).statusCode).toBe(200);
  });

  it('Chọn đơn → Nhóm → Công đoạn → nhập số lượng (chờ duyệt), chặn sai nhóm / sai loại đơn / vượt số lượng đơn', async () => {
    const worker = await as('ST0108');
    const leader = await as('20071311');
    // Bỏ 2 phiếu mẫu có sẵn của ST0108 (60 + 40) để số thống kê bên dưới chỉ tính phiếu tạo trong test này
    await ctx.pool.query(`DELETE FROM production_logs WHERE id IN ('plog-seed-1', 'plog-seed-2')`);

    // Tìm đơn theo PS / mã đơn
    const found = await worker('GET', '/production/orders?q=PO-MAY-2611&source=all');
    expect(found.status).toBe(200);
    expect(found.body.orders.map((o: any) => o.id)).toContain('ord-may-01');

    const log = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ord-may-01', groupCode: 'MAY01', operationCode: 'NLD001', quantity: 120,
    });
    expect(log.status).toBe(201);
    expect(log.body.log).toMatchObject({
      orderCode: 'PO-MAY-2611-01', operationGroupCode: 'MAY01', operationCode: 'NLD001',
      quantity: 120, status: 'pending', employeeCode: 'ST0108', orderOpId: null,
    });
    expect(log.body.message).toContain('Đã ghi nhận 120 sản phẩm');

    // Công đoạn không thuộc nhóm / công đoạn Wash gắn vào đơn May → 422
    const wrongGroup = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ord-may-01', groupCode: 'MAY02', operationCode: 'NLD001', quantity: 1,
    });
    expect(wrongGroup.body.code).toBe('OPERATION_NOT_IN_GROUP');
    const washOnMay = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ord-may-01', groupCode: 'WASH01', operationCode: 'DCB10001', quantity: 1,
    });
    expect(washOnMay.body.code).toBe('OPERATION_NOT_IN_GROUP');
    // Đơn Wash nhận công đoạn Wash (mặc định Sản xuất), cộng thêm phiếu Tái chế cùng cộng dồn vào chỉ tiêu đơn (Cách B)
    const wash = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ord-wash-01', groupCode: 'WASH01', operationCode: 'DCB10001', quantity: 5,
    });
    expect(wash.status).toBe(201);
    expect(wash.body.log.workMode).toBe('production');

    const reworkWash = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ord-may-01', groupCode: 'MAY01', operationCode: 'NLD001', workMode: 'rework', quantity: 30,
    });
    expect(reworkWash.status).toBe(201);
    expect(reworkWash.body.log.workMode).toBe('rework');
    expect(reworkWash.body.message).toContain('Tái chế');

    // Đơn May 500 cái: đã ghi 120 + 30 tái chế = 150 → ghi thêm 351 bị chặn (Cách B cộng dồn)
    const over = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ord-may-01', groupCode: 'MAY01', operationCode: 'NLD001', quantity: 351,
    });
    expect(over.status).toBe(422);
    expect(over.body.code).toBe('QUANTITY_EXCEEDS_ORDER_TARGET');

    // Sửa phiếu (vẫn chặn vượt) rồi Tổ trưởng duyệt
    const logId = log.body.log.id;
    expect((await worker('PUT', `/production/logs/${logId}`, { quantity: 501 })).body.code).toBe('QUANTITY_EXCEEDS_ORDER_TARGET');
    expect((await worker('PUT', `/production/logs/${logId}`, { quantity: 150 })).status).toBe(200);
    const rv = await leader('POST', `/production/logs/${logId}/review`, { action: 'approve', adjustedQuantity: 140 });
    expect(rv.status).toBe(200);
    expect(rv.body.log).toMatchObject({ status: 'approved', quantity: 140 });

    // Công nhân xem lại phiếu của mình
    const mine = await worker('GET', '/production/logs?scope=mine');
    expect(mine.status).toBe(200);
    expect(mine.body.logs.find((l: any) => l.id === logId)).toMatchObject({ operationGroupName: 'NHÓM PHỤ, LẤY DẤU', quantity: 140 });

    // Thống kê sản lượng theo từng đơn hàng → từng công đoạn (tách riêng Sản xuất / Tái chế)
    const workerSummary = await worker('GET', '/production/summary');
    expect(workerSummary.status).toBe(200);
    expect(workerSummary.body.scope).toBe('mine');
    expect(workerSummary.body.orderCount).toBe(2);
    expect(workerSummary.body.grandTotalQty).toBe(175); // 140 (SX) + 30 (Tái chế) + 5 (Wash)
    const mayOrderSummary = workerSummary.body.orders.find((o: any) => o.orderId === 'ord-may-01');
    expect(mayOrderSummary.totalQty).toBe(170);
    expect(mayOrderSummary.operations).toHaveLength(2);
    expect(mayOrderSummary.operations.map((op: any) => `${op.workMode}:${op.quantity}`).sort()).toEqual([
      'production:140',
      'rework:30',
    ]);

    // Lọc theo trạng thái đã duyệt & công nhân không vượt phạm vi mine
    const workerApprovedOnly = await worker('GET', '/production/summary?scope=all&status=approved');
    expect(workerApprovedOnly.status).toBe(200);
    expect(workerApprovedOnly.body.scope).toBe('mine');
    expect(workerApprovedOnly.body.grandTotalQty).toBe(140);

    // Lọc theo khoảng ngày & tổ trưởng xem phạm vi toàn xưởng
    const emptyDateRange = await worker('GET', '/production/summary?from=2099-01-01&to=2099-01-31');
    expect(emptyDateRange.body.orders).toEqual([]);
    expect(emptyDateRange.body.grandTotalQty).toBe(0);

    const leaderAll = await leader('GET', '/production/summary?scope=all');
    expect(leaderAll.status).toBe(200);
    expect(leaderAll.body.scope).toBe('all');
    expect(leaderAll.body.grandTotalQty).toBeGreaterThanOrEqual(175);
  });
});

// ======================================================================
describe('Hiệu năng & Batch SQL / Bootstrap tối ưu', () => {
  it('GET /notifications/unread-count trả chính xác số chưa đọc trước/sau khi đọc', async () => {
    const admin = await as('ADMIN');
    const worker = await as('ST0108');
    const c0 = await worker('GET', '/notifications/unread-count');
    expect(c0.status).toBe(200);
    const sent = await admin('POST', '/notifications/send', {
      title: 'Kiểm tra đếm nhanh',
      body: 'Thông báo test unread-count',
      targetType: 'employees',
      targetEmployeeCodes: ['ST0108'],
      sendPush: false,
    });
    expect(sent.status).toBe(201);
    const c1 = await worker('GET', '/notifications/unread-count');
    expect(c1.body.unreadCount).toBe(c0.body.unreadCount + 1);

    await worker('POST', `/notifications/my/${sent.body.announcementId}/read`, {});
    const c2 = await worker('GET', '/notifications/unread-count');
    expect(c2.body.unreadCount).toBe(c0.body.unreadCount);
  });

  it('GET /bootstrap?includeMeals=false bỏ qua dữ liệu suất ăn QR và giữ nguyên dữ liệu tổ chức', async () => {
    const admin = await as('ADMIN');
    const res = await admin('GET', '/bootstrap?includeMeals=false');
    expect(res.status).toBe(200);
    expect(res.body.menus).toEqual([]);
    expect(res.body.mealSelections).toEqual([]);
    expect(res.body.shiftPlans).toEqual([]);
    expect(res.body.departmentStats).toEqual([]);
    expect(res.body.scanLogs).toEqual([]);
    expect(res.body.employees.length).toBe(15);
    expect(res.body.positions.length).toBeGreaterThan(0);
    expect(res.body.jobTitles.length).toBeGreaterThan(0);
    expect(res.body.assignments.length).toBe(20);
  });

  it('POST /auth/login với includeBootstrap=true nhúng luôn bootstrap, không cần gọi vòng 2', async () => {
    const loginRes = await api(ctx)('POST', '/auth/login', {
      identifier: 'ADMIN',
      password: '123',
      includeBootstrap: true,
      includeMeals: false,
    });
    // ADMIN seed có mật khẩu 123456
    expect(loginRes.status).toBe(401);

    const okRes = await api(ctx)('POST', '/auth/login', {
      identifier: 'ADMIN',
      password: '123456',
      includeBootstrap: true,
      includeMeals: false,
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.bootstrap).toBeTruthy();
    expect(okRes.body.bootstrap.employees).toHaveLength(15);
    expect(okRes.body.bootstrap.assignments).toHaveLength(20);
    expect(okRes.body.bootstrap.menus).toEqual([]);
  });

  it('Batch luân chuyển nhiều nhân sự & batch tính lương tháng đồng nhất kết quả', async () => {
    const admin = await as('ADMIN');
    const tr = await admin('POST', '/admin/transfers', {
      employeeCodes: ['ST0108', 'ST0042'],
      transferType: 'transfer',
      toPositionId: 'pos-kcs',
      reason: 'Điều chuyển batch test',
      notifyEmployees: false,
    });
    expect(tr.status).toBe(201);
    expect(tr.body.transferredCount).toBe(2);
    expect(tr.body.transfers).toHaveLength(2);

    const calc = await admin('POST', '/payroll/calculate', {
      month: '2026-11',
      defaultOtHourlyRate: 40000,
      overwriteDrafts: true,
    });
    expect(calc.status).toBe(200);
    expect(calc.body.createdOrUpdated).toBeGreaterThanOrEqual(10);
  });
});


// ======================================================================
describe('Đơn hàng lấy từ API ngoài (không tạo tay)', () => {
  it('đồng bộ từ API, giữ nguyên dữ liệu gốc, chặn tạo/sửa/xóa, API lỗi thì dùng bản đã đồng bộ', async () => {
    const sample = (bill: string, extra: Record<string, unknown> = {}) => ({
      warehouse: 'Kho Cty', billNumber: bill, finishedProductCode: null, codeCustomer: '43', nameCustomer: 'SIMONE',
      codeProduct: 'CHH69', nameProduct: 'Bag', unitName: 'Tấm', codeColor: 'LHBLK', nameColor: 'LHBLK', po: '4002',
      codeART: null, nameART: null, quantity: 267, conversionQuantity: 0, dateBill: '2026-12-01T09:37:10.573',
      dateExt: '2026-12-17T09:37:10.573', dateCreate: '2026-12-01T09:46:46.517', confirmFinal: true,
      productTypeName: 'Sản xuất', productSubTypeName: 'CM', skuName: '003022', productType: 'Sản xuất', productSubType: 'CM', sku: '003022', customer: 'SIMONE', ...extra,
    });
    let fail = false;
    const ext = await setup({ externalOrdersTtlSeconds: 1 });
    // dùng bộ lấy đơn giả (không gọi mạng thật)
    const { buildApp } = await import('../src/app.js');
    const { ExternalOrderSchema } = await import('../src/services/external-orders.js');
    const app2 = await buildApp({
      pool: ext.pool, logger: false,
      cfg: { allowTestMode: true, loginRateLimit: 10_000, forcePasswordChange: false, externalOrdersTtlSeconds: 0 },
      fetchExternalOrders: async () => {
        if (fail) throw new Error('mất mạng');
        const orders = [sample('OA20261200001'), sample('OA20261200016', { po: null, quantity: 99.6, sku: '002650', skuName: '002650' })].map((o) => ExternalOrderSchema.parse(o));
        return { orders, invalid: 0, message: 'Orders retrieved successfully.', fetchedAt: new Date().toISOString() };
      },
    });
    await app2.ready();
    const ctx2 = { app: app2, pool: ext.pool } as Ctx;
    await reset(ctx2);
    const admin = api(ctx2, await login(ctx2, 'ADMIN'));

    const list = await admin('GET', '/production/orders');
    expect(list.status).toBe(200);
    expect(list.body.sync.ok).toBe(true);
    const ids = list.body.orders.map((o: any) => o.orderCode).sort();
    expect(ids).toEqual(['OA20261200001', 'OA20261200016']);
    const first = list.body.orders.find((o: any) => o.orderCode === 'OA20261200001');
    expect(first.source).toBe('external');
    expect(first.psCode).toBe('003022');
    expect(first.po).toBe('4002');
    expect(first.targetQty).toBe(267);
    expect(first.customerName).toBe('SIMONE');
    expect(first.external.po).toBe('4002');
    expect(list.body.orders.find((o: any) => o.orderCode === 'OA20261200016').targetQty).toBe(100); // làm tròn 99.6

    // Kiểm tra phân trang & tìm theo Mã PS (sku)
    const p1 = await admin('GET', '/production/orders?page=1&pageSize=1&includeExternal=false');
    expect(p1.status).toBe(200);
    expect(p1.body.orders).toHaveLength(1);
    expect(p1.body.orders[0].external).toBeNull();
    expect(typeof p1.body.orders[0].productName).toBe('string');
    expect(typeof p1.body.orders[0].unitName).toBe('string');
    expect(typeof p1.body.orders[0].artName).toBe('string');
    expect(p1.body.pagination).toEqual({ page: 1, pageSize: 1, total: 2, totalPages: 2, hasMore: true });

    const p2 = await admin('GET', '/production/orders?page=2&pageSize=1&includeExternal=false');
    expect(p2.status).toBe(200);
    expect(p2.body.orders).toHaveLength(1);
    expect(p2.body.pagination).toEqual({ page: 2, pageSize: 1, total: 2, totalPages: 2, hasMore: false });
    expect(p2.body.orders[0].orderCode).not.toBe(p1.body.orders[0].orderCode);

    const byPsPrefix = await admin('GET', '/production/orders?q=PS%203022');
    expect(byPsPrefix.status).toBe(200);
    expect(byPsPrefix.body.orders.map((o: any) => o.orderCode)).toEqual(['OA20261200001']);
    const byPsDigits = await admin('GET', '/production/orders?q=003022');
    expect(byPsDigits.body.orders.map((o: any) => o.orderCode)).toEqual(['OA20261200001']);

    // searchMode=ps: tìm theo trình tự từ trái sang phải trên mã PS (giữ số 0 đầu, không dính order_code)
    const psNoOrderCodeLeak = await admin('GET', '/production/orders?q=001&searchMode=ps');
    expect(psNoOrderCodeLeak.status).toBe(200);
    expect(psNoOrderCodeLeak.body.orders).toEqual([]);

    const psAscOrder = await admin('GET', '/production/orders?q=00&searchMode=ps');
    expect(psAscOrder.status).toBe(200);
    expect(psAscOrder.body.orders.map((o: any) => o.orderCode)).toEqual(['OA20261200016', 'OA20261200001']);

    const psPrefix002 = await admin('GET', '/production/orders?q=002&searchMode=ps');
    expect(psPrefix002.body.orders.map((o: any) => o.orderCode)).toEqual(['OA20261200016']);

    const psRequiresLeadingZero = await admin('GET', '/production/orders?q=3022&searchMode=ps');
    expect(psRequiresLeadingZero.body.orders).toEqual([]);

    const psWithLabelPrefix = await admin('GET', '/production/orders?q=PS%20003022&searchMode=ps');
    expect(psWithLabelPrefix.body.orders.map((o: any) => o.orderCode)).toEqual(['OA20261200001']);

    const raw = await admin('GET', '/production/external-orders?q=chh69');
    expect(raw.body.isSucceeded).toBe(true);
    expect(raw.body.data).toHaveLength(2);

    expect((await admin('POST', '/production/orders', {})).status).toBe(405);

    // Dùng fetchExternalOrders thật với fetch giả để kiểm tra loại trùng billNumber không phân biệt hoa/thường
    const { fetchExternalOrders } = await import('../src/services/external-orders.js');
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          isSucceeded: true,
          message: 'Orders retrieved successfully.',
          data: [sample('OA20261200001'), sample('oa20261200001'), sample('OA20261200016', { po: null, quantity: 99.6 })],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    let parsedRes: Awaited<ReturnType<typeof fetchExternalOrders>>;
    try {
      parsedRes = await fetchExternalOrders({ url: 'https://example.invalid/orders', timeoutMs: 5000 });
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(parsedRes.invalid).toBe(1);
    expect(parsedRes.orders.map((o) => o.billNumber)).toEqual(['OA20261200001', 'OA20261200016']);

    // Bộ lọc Wash vẫn thấy đơn từ API ngoài, và cùng 1 đơn ghi được cả công đoạn May lẫn Wash
    const washOrders = await admin('GET', '/production/orders?orderType=wash');
    expect(washOrders.status).toBe(200);
    expect(washOrders.body.orders.map((o: any) => o.orderCode).sort()).toEqual(['OA20261200001', 'OA20261200016']);

    const worker = api(ctx2, await login(ctx2, 'ST0108'));
    const mayLog = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ext-oa20261200001',
      operationType: 'may',
      groupCode: 'MAY01',
      operationCode: 'NLD001',
      quantity: 10,
    });
    expect(mayLog.status).toBe(201);
    expect(mayLog.body.log).toMatchObject({ orderCode: 'OA20261200001', psCode: '003022', orderType: 'may', operationCode: 'NLD001', quantity: 10 });
    expect(mayLog.body.message).toContain('PS 003022');

    const washLog = await worker('POST', '/production/logs/by-operation', {
      orderId: 'ext-oa20261200001',
      groupCode: 'WASH01',
      operationCode: 'DCB10001',
      quantity: 12,
    });
    expect(washLog.status).toBe(201);
    expect(washLog.body.log).toMatchObject({ orderCode: 'OA20261200001', psCode: '003022', orderType: 'wash', operationCode: 'DCB10001', quantity: 12 });

    const extLogs = await admin('GET', '/production/logs?orderId=ext-oa20261200001');
    expect(extLogs.status).toBe(200);
    expect(extLogs.body.logs[0].psCode).toBe('003022');

    // API lỗi: vẫn trả đơn đã đồng bộ và báo rõ
    fail = true;
    const stale = await admin('GET', '/production/orders');
    expect(stale.body.sync.ok).toBe(false);
    expect(stale.body.sync.stale).toBe(true);
    expect(stale.body.orders).toHaveLength(2);

    // Khởi tạo app mới (cache RAM trống) khi API lỗi: GET /production/external-orders vẫn fallback bản đã lưu trong DB
    const app3 = await buildApp({
      pool: ext.pool, logger: false,
      cfg: { allowTestMode: true, loginRateLimit: 10_000, forcePasswordChange: false, externalOrdersTtlSeconds: 60 },
      fetchExternalOrders: async () => { throw new Error('API ngoài tạm mất kết nối'); },
    });
    await app3.ready();
    const admin3 = api({ app: app3, pool: ext.pool } as Ctx, await login({ app: app3, pool: ext.pool } as Ctx, 'ADMIN'));
    const fallbackRaw = await admin3('GET', '/production/external-orders');
    expect(fallbackRaw.status).toBe(200);
    expect(fallbackRaw.body.isSucceeded).toBe(true);
    expect(fallbackRaw.body.sync.stale).toBe(true);
    expect(fallbackRaw.body.data).toHaveLength(2);
    await app3.close();

    await app2.close();
    await teardown(ext);
  });
});
