/**
 * PHÂN QUYỀN (RBAC) — nguồn sự thật duy nhất cho tên quyền, nhãn tiếng Việt và vai trò.
 * Tài liệu dễ hiểu cho người dùng: docs/PHAN_QUYEN.md
 */

export const PERMISSION_KEYS = [
  'meal:order',
  'meal:scan',
  'meal:report',
  'ot:view',
  'ot:create',
  'ot:approve',
  'prod:log',
  'prod:approve',
  'prod:manage',
  'notify:send',
  'payroll:manage',
  'admin:hr',
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];

export const ROLES = ['worker', 'cut_leader', 'approver', 'admin'] as const;
export type UserRole = (typeof ROLES)[number];

export interface PermissionInfo {
  key: PermissionKey;
  module: 'meal' | 'ot' | 'prod' | 'admin';
  labelVi: string;
  descriptionVi: string;
  sortOrder: number;
}

/** Nhãn viết cho người lớn tuổi đọc là hiểu ngay. */
export const PERMISSION_CATALOG: PermissionInfo[] = [
  { key: 'meal:order', module: 'meal', sortOrder: 1, labelVi: 'Đặt cơm & thẻ QR',
    descriptionVi: 'Chọn món ăn cho mình (trước 48 giờ) và mở thẻ QR để nhận cơm.' },
  { key: 'meal:scan', module: 'meal', sortOrder: 2, labelVi: 'Đứng quầy quét thẻ',
    descriptionVi: 'Dùng máy quét QR/thẻ từ ở nhà ăn để xác nhận phát cơm cho công nhân.' },
  { key: 'meal:report', module: 'meal', sortOrder: 3, labelVi: 'Báo cơm & báo cáo nhà ăn',
    descriptionVi: 'Nhập số lượng suất ăn từng ca, sửa thực đơn, xem và tải báo cáo đối soát.' },
  { key: 'ot:view', module: 'ot', sortOrder: 4, labelVi: 'Xem & ký phiếu tăng ca',
    descriptionVi: 'Xem phiếu tăng ca có tên mình và ký xác nhận bằng mã PIN.' },
  { key: 'ot:create', module: 'ot', sortOrder: 5, labelVi: 'Lập phiếu tăng ca',
    descriptionVi: 'Lập, sửa, xóa phiếu tăng ca cho tổ; ký hộ công nhân trong tổ.' },
  { key: 'ot:approve', module: 'ot', sortOrder: 6, labelVi: 'Duyệt phiếu tăng ca',
    descriptionVi: 'Duyệt phiếu tăng ca (3 cấp). Đủ 3 cấp thì phiếu chuyển "Đã duyệt".' },
  { key: 'prod:log', module: 'prod', sortOrder: 7, labelVi: 'Tự báo sản lượng công đoạn',
    descriptionVi: 'Chọn đơn hàng (lấy từ hệ thống đơn hàng) & công đoạn để công nhân tự ghi nhận sản lượng.' },
  { key: 'prod:approve', module: 'prod', sortOrder: 8, labelVi: 'Duyệt sản lượng công đoạn',
    descriptionVi: 'Kiểm tra, điều chỉnh và duyệt phiếu sản lượng do công nhân gửi.' },
  { key: 'prod:manage', module: 'prod', sortOrder: 9, labelVi: 'Quản lý công đoạn & báo cáo sản lượng',
    descriptionVi: 'Tạo/sửa danh mục công đoạn (May/Wash) & xem báo cáo sản lượng. Đơn hàng lấy tự động từ API, không tạo tay.' },
  { key: 'notify:send', module: 'admin', sortOrder: 10, labelVi: 'Gửi thông báo nội bộ',
    descriptionVi: 'Gửi thông báo trên app & Push tới toàn nhân viên, công nhân hoặc theo bộ phận.' },
  { key: 'payroll:manage', module: 'admin', sortOrder: 11, labelVi: 'Quản lý phiếu lương',
    descriptionVi: 'Tự tạm tính, điều chỉnh và phát hành phiếu lương tháng cho nhân viên.' },
  { key: 'admin:hr', module: 'admin', sortOrder: 12, labelVi: 'Quản trị nhân sự',
    descriptionVi: 'Thêm/sửa/xóa nhân viên, luân chuyển, chức vụ và phân quyền.' },
];

export const ROLE_LABELS: Record<UserRole, { labelVi: string; descriptionVi: string }> = {
  worker: { labelVi: 'Công nhân / Nhân viên', descriptionVi: 'Đặt cơm, xem và ký phiếu tăng ca của mình.' },
  cut_leader: { labelVi: 'Tổ trưởng', descriptionVi: 'Như công nhân, thêm quyền lập phiếu tăng ca cho tổ.' },
  approver: { labelVi: 'Quản lý duyệt', descriptionVi: 'Duyệt phiếu tăng ca, xem toàn bộ phiếu.' },
  admin: { labelVi: 'Quản trị / Nhân sự', descriptionVi: 'Quản lý nhân viên, nhà ăn và toàn hệ thống (tùy chức vụ).' },
};

export function permissionLabel(key: string): string {
  return PERMISSION_CATALOG.find((p) => p.key === key)?.labelVi ?? key;
}

/** Quyền dự phòng khi nhân viên chưa có phân công nào (theo spec mục 3.1). */
export function fallbackPermissions(role: UserRole): PermissionKey[] {
  if (role === 'admin') return [...PERMISSION_KEYS];
  const base: PermissionKey[] = ['meal:order', 'ot:view', 'prod:log'];
  if (role === 'cut_leader') base.push('ot:create', 'prod:approve');
  if (role === 'approver') base.push('ot:approve', 'prod:approve');
  return base;
}

export function effectiveRoleOf(perms: Iterable<string>): UserRole {
  const s = new Set(perms);
  if (s.has('admin:hr')) return 'admin';
  if (s.has('ot:approve')) return 'approver';
  if (s.has('ot:create')) return 'cut_leader';
  return 'worker';
}

export function sortPermissions(perms: Iterable<string>): PermissionKey[] {
  const s = new Set(perms);
  return PERMISSION_KEYS.filter((k) => s.has(k));
}

/** Người được xem toàn bộ phiếu tăng ca */
export function canViewAllOt(perms: Set<string>): boolean {
  return perms.has('admin:hr') || perms.has('ot:create') || perms.has('ot:approve');
}
