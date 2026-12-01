/**
 * Dữ liệu seed — bám đúng BACKEND_TEST_SPEC.md mục 4.
 * Bổ sung (theo mục 7.2): 2 người duyệt OT cấp 2 (E0025) và cấp 3 (E0010) để có thể đăng nhập duyệt thật.
 */
import type { PermissionKey, UserRole } from '../lib/rbac.js';

export type ShiftId = 'noon' | 'afternoon' | 'night';
export type MealCategory = 'savory1' | 'savory2' | 'noodle' | 'veg';

export const MEAL_SHIFTS: { id: ShiftId; label: string; timeText: string; serviceTime: string; endTime: string }[] = [
  { id: 'noon', label: 'Ca 1 · Ca Trưa', timeText: '11:30 – 12:30', serviceTime: '11:30', endTime: '12:30' },
  { id: 'afternoon', label: 'Ca 2 · Ca Chiều', timeText: '16:30 – 17:30', serviceTime: '16:30', endTime: '17:30' },
  { id: 'night', label: 'Ca 3 · Ca Đêm', timeText: '21:30 – 22:30', serviceTime: '21:30', endTime: '22:30' },
];

export const CATEGORY_INFO: Record<MealCategory, { counter: 1 | 2 | 3; labelVi: string }> = {
  savory1: { counter: 1, labelVi: 'Món Mặn 1 (Mặc định)' },
  savory2: { counter: 1, labelVi: 'Món Mặn 2 (Tự chọn)' },
  noodle: { counter: 2, labelVi: 'Món Bún / Nước' },
  veg: { counter: 3, labelVi: 'Món Chay' },
};

export const COUNTER_LABELS: Record<1 | 2 | 3, string> = {
  1: 'Quầy 1 · Món Mặn',
  2: 'Quầy 2 · Bún / Món Nước',
  3: 'Quầy 3 · Món Chay',
};

export const CUT_GROUPS = [
  'Gerber ngày', 'Gerber đêm', 'Cắt viền', 'Cắt ren', 'Ép mold', 'Ép nhiệt', 'Trải vải', 'ITD',
] as const;
export type CutGroup = (typeof CUT_GROUPS)[number];

export const POSITIONS = [
  { id: 'pos-may-01', code: 'SX1-MAY01', name: 'Công nhân May Chuyền 01', department: 'Xưởng Sản Xuất 1', location: 'Xưởng 1 · Tầng 1', description: 'May hoàn thiện sản phẩm trên chuyền 01.' },
  { id: 'pos-gerber-day', code: 'CUT-GERBER', name: 'Vị trí Cắt Gerber ngày', department: 'Xưởng Sản Xuất 1', location: 'Khu Cắt (CUT) · Line A', description: 'Vận hành máy cắt Gerber ca ngày.' },
  { id: 'pos-cat-vien', code: 'CUT-VIEN', name: 'Vị trí Cắt viền', department: 'Xưởng Sản Xuất 1', location: 'Khu Cắt (CUT) · Line B', description: 'Cắt viền bán thành phẩm.' },
  { id: 'pos-cat-ren', code: 'CUT-REN', name: 'Vị trí Cắt ren', department: 'Xưởng Sản Xuất 1', location: 'Khu Cắt (CUT) · Line C', description: 'Cắt ren và phụ liệu.' },
  { id: 'pos-ep-mold', code: 'SX2-MOLD', name: 'Vị trí Ép mold & Ép nhiệt', department: 'Xưởng Sản Xuất 2', location: 'Xưởng 2 · Khu Ép', description: 'Vận hành máy ép mold và ép nhiệt.' },
  { id: 'pos-trai-vai', code: 'SX2-TRAIVAI', name: 'Vị trí Trải vải', department: 'Xưởng Sản Xuất 2', location: 'Xưởng 2 · Bàn trải', description: 'Trải vải chuẩn bị cho khu cắt.' },
  { id: 'pos-itd', code: 'VP-ITD', name: 'Kỹ thuật ITD & Phần mềm', department: 'Khối Văn phòng & Kỹ thuật', location: 'Văn phòng · Tầng 2', description: 'Hỗ trợ kỹ thuật, phần mềm và thiết bị.' },
  { id: 'pos-kcs', code: 'KCS-01', name: 'Kiểm phẩm KCS & Đóng gói', department: 'Bộ phận KCS & Đóng gói', location: 'Khu Kiểm phẩm', description: 'Kiểm tra chất lượng và đóng gói.' },
  { id: 'pos-kho', code: 'KHO-NL', name: 'Thủ kho Nguyên liệu & Thành phẩm', department: 'Kho Nguyên liệu & Thành phẩm', location: 'Kho Trung tâm', description: 'Quản lý xuất nhập kho.' },
  { id: 'pos-baotri', code: 'BT-CD', name: 'Kỹ thuật Bảo trì Cơ điện', department: 'Bộ phận Bảo trì & Bảo vệ', location: 'Trạm Kỹ thuật', description: 'Bảo trì máy móc, hệ thống điện.' },
  { id: 'pos-qlsx', code: 'QL-SX', name: 'Quản lý Điều hành Xưởng', department: 'Xưởng Sản Xuất 1', location: 'Phòng Điều hành', description: 'Điều hành sản xuất, duyệt tăng ca.' },
  { id: 'pos-hr-bep', code: 'HR-BEP', name: 'Nhân sự & Quản lý Quầy suất ăn', department: 'Nhân sự & Bếp Tấn Lộc', location: 'Nhà ăn Sơn Tùng (3 quầy)', description: 'Quản trị nhân sự, báo cơm và vận hành quầy.' },
];

export const JOB_TITLES: { id: string; code: string; name: string; baseRole: UserRole; permissions: PermissionKey[]; description: string; isSystem: boolean }[] = [
  { id: 'title-worker', code: 'CN', name: 'Công nhân / Nhân viên', baseRole: 'worker', isSystem: true,
    permissions: ['meal:order', 'ot:view', 'prod:log'], description: 'Tự ghi nhận sản lượng công đoạn, xem phiếu lương, xem và ký tăng ca.' },
  { id: 'title-safety', code: 'ATV', name: 'Kiêm nhiệm An toàn & Hỗ trợ', baseRole: 'worker', isSystem: false,
    permissions: ['meal:order', 'ot:view', 'prod:log'], description: 'Kiêm nhiệm an toàn vệ sinh lao động, hỗ trợ tổ.' },
  { id: 'title-leader', code: 'TT', name: 'Tổ trưởng sản xuất', baseRole: 'cut_leader', isSystem: false,
    permissions: ['meal:order', 'ot:view', 'ot:create', 'prod:log', 'prod:approve'], description: 'Lập phiếu tăng ca cho tổ, duyệt sản lượng công đoạn của công nhân.' },
  { id: 'title-approver1', code: 'QL1', name: 'Quản lý duyệt cấp 1', baseRole: 'approver', isSystem: false,
    permissions: ['meal:order', 'ot:view', 'ot:approve', 'prod:approve', 'prod:manage'], description: 'Duyệt tăng ca cấp 1, duyệt sản lượng & theo dõi đơn hàng.' },
  { id: 'title-hr-meal', code: 'NS_BEP', name: 'Nhân sự Báo cơm & Quầy bếp', baseRole: 'admin', isSystem: false,
    permissions: ['meal:order', 'meal:scan', 'meal:report', 'ot:view', 'prod:log'], description: 'Điền số lượng báo cơm, đứng quầy quét thẻ, xem báo cáo nhà ăn.' },
  { id: 'title-admin', code: 'ADMIN', name: 'Quản trị Nhân sự & Toàn hệ thống', baseRole: 'admin', isSystem: true,
    permissions: [
      'meal:order', 'meal:scan', 'meal:report', 'ot:view', 'ot:create', 'ot:approve',
      'prod:log', 'prod:approve', 'prod:manage', 'notify:send', 'payroll:manage', 'admin:hr',
    ],
    description: 'Toàn quyền: nhân sự, luân chuyển, thông báo, phiếu lương, công đoạn May/Wash & đơn hàng.' },
  // --- Bổ sung theo mục 7.2 ---
  { id: 'title-approver2', code: 'QL2', name: 'Quản lý duyệt cấp 2', baseRole: 'approver', isSystem: false,
    permissions: ['meal:order', 'ot:view', 'ot:approve', 'prod:approve'], description: 'Duyệt phiếu tăng ca cấp 2.' },
  { id: 'title-approver3', code: 'QL3', name: 'Ban Giám đốc duyệt cấp 3', baseRole: 'approver', isSystem: false,
    permissions: ['meal:order', 'ot:view', 'ot:approve', 'prod:approve'], description: 'Duyệt phiếu tăng ca cấp 3 (cấp cuối).' },
];

export interface SeedEmployee {
  code: string;
  cardUid: string;
  name: string;
  gender: '' | 'Nam' | 'Nữ' | 'Khác';
  status: 'active' | 'probation' | 'on_leave' | 'resigned';
  phone: string;
  email?: string;
  dateOfBirth?: string;
  joinDate?: string;
  defaultShift: ShiftId;
  assignments: { id: string; positionId: string; titleId: string; isPrimary: boolean }[];
}

export const EMPLOYEES: SeedEmployee[] = [
  { code: 'ST0108', cardUid: '4904591822', name: 'Nguyễn Văn An', gender: 'Nam', status: 'active', phone: '0903110108', defaultShift: 'noon',
    assignments: [{ id: 'asg-1', positionId: 'pos-may-01', titleId: 'title-worker', isPrimary: true }] },
  { code: '20071311', cardUid: '4904592011', name: 'Nguyễn Thị Thái', gender: 'Nữ', status: 'active', phone: '0903221311', defaultShift: 'noon',
    assignments: [
      { id: 'asg-2', positionId: 'pos-gerber-day', titleId: 'title-leader', isPrimary: true },
      { id: 'asg-3', positionId: 'pos-cat-ren', titleId: 'title-leader', isPrimary: false },
      { id: 'asg-4', positionId: 'pos-kcs', titleId: 'title-safety', isPrimary: false },
    ] },
  { code: '20061501', cardUid: '4904592001', name: 'Lê Xuân Hòa', gender: 'Nam', status: 'active', phone: '0903221501', defaultShift: 'noon',
    assignments: [
      { id: 'asg-5', positionId: 'pos-itd', titleId: 'title-leader', isPrimary: true },
      { id: 'asg-6', positionId: 'pos-baotri', titleId: 'title-approver1', isPrimary: false },
    ] },
  { code: '19072601', cardUid: '4904591901', name: 'Sái Quốc Phong', gender: 'Nam', status: 'active', phone: '0903192601', defaultShift: 'noon',
    assignments: [{ id: 'asg-7', positionId: 'pos-qlsx', titleId: 'title-approver1', isPrimary: true }] },
  { code: 'ADMIN', cardUid: '4904599999', name: 'Trần Minh Tâm', gender: 'Nam', status: 'active', phone: '0903999999', defaultShift: 'noon',
    assignments: [
      { id: 'asg-8', positionId: 'pos-hr-bep', titleId: 'title-admin', isPrimary: true },
      { id: 'asg-9', positionId: 'pos-itd', titleId: 'title-hr-meal', isPrimary: false },
    ] },
  { code: 'ST0042', cardUid: '4904590042', name: 'Lê Hoàng Nam', gender: 'Nam', status: 'active', phone: '0903110042', defaultShift: 'noon',
    assignments: [{ id: 'asg-10', positionId: 'pos-kho', titleId: 'title-worker', isPrimary: true }] },
  { code: 'ST0215', cardUid: '4904590215', name: 'Trần Thị Ngọc Bích', gender: 'Nữ', status: 'active', phone: '0903110215', defaultShift: 'noon',
    assignments: [{ id: 'asg-11', positionId: 'pos-kcs', titleId: 'title-worker', isPrimary: true }] },
  { code: 'ST0189', cardUid: '4904590189', name: 'Phạm Minh Tuấn', gender: 'Nam', status: 'active', phone: '0903110189', defaultShift: 'afternoon',
    assignments: [{ id: 'asg-12', positionId: 'pos-baotri', titleId: 'title-worker', isPrimary: true }] },
  { code: '20062210', cardUid: '4904592210', name: 'Nguyễn Thị Lan', gender: 'Nữ', status: 'active', phone: '0903222210', defaultShift: 'noon',
    assignments: [{ id: 'asg-13', positionId: 'pos-gerber-day', titleId: 'title-worker', isPrimary: true }] },
  { code: '21092820', cardUid: '4904592820', name: 'Trần Thị Lý', gender: 'Nữ', status: 'active', phone: '0903212820', defaultShift: 'noon',
    assignments: [{ id: 'asg-14', positionId: 'pos-cat-vien', titleId: 'title-worker', isPrimary: true }] },
  { code: '22010408', cardUid: '4904590408', name: 'Nguyễn Văn Bình', gender: 'Nam', status: 'active', phone: '0903220408', defaultShift: 'noon',
    assignments: [{ id: 'asg-15', positionId: 'pos-ep-mold', titleId: 'title-worker', isPrimary: true }] },
  { code: '24092304', cardUid: '4904592304', name: 'Chu Thị Giang', gender: 'Nữ', status: 'active', phone: '0903242304', defaultShift: 'noon',
    assignments: [
      { id: 'asg-16', positionId: 'pos-trai-vai', titleId: 'title-worker', isPrimary: true },
      { id: 'asg-17', positionId: 'pos-cat-ren', titleId: 'title-safety', isPrimary: false },
    ] },
  { code: '19010701', cardUid: '4904590701', name: 'Phùng Văn Phi', gender: 'Nam', status: 'active', phone: '0903190701', defaultShift: 'noon',
    assignments: [{ id: 'asg-18', positionId: 'pos-itd', titleId: 'title-worker', isPrimary: true }] },
  // --- Bổ sung theo mục 7.2: người duyệt cấp 2 & 3 ---
  { code: 'E0025', cardUid: '4904590025', name: 'Peng Yunjin', gender: 'Nam', status: 'active', phone: '0903000025', defaultShift: 'noon',
    assignments: [{ id: 'asg-19', positionId: 'pos-qlsx', titleId: 'title-approver2', isPrimary: true }] },
  { code: 'E0010', cardUid: '4904590010', name: 'Jiang QingYu', gender: 'Nam', status: 'active', phone: '0903000010', defaultShift: 'noon',
    assignments: [{ id: 'asg-20', positionId: 'pos-qlsx', titleId: 'title-approver3', isPrimary: true }] },
];

export const DEFAULT_PASSWORD = '123456';
export const DEFAULT_PIN = '1234';

/** Người duyệt mặc định của mọi phiếu OT mới */
export const OT_APPROVERS = [
  { level: 1 as const, code: '19072601', name: 'Sái Quốc Phong' },
  { level: 2 as const, code: 'E0025', name: 'Peng Yunjin' },
  { level: 3 as const, code: 'E0010', name: 'Jiang QingYu' },
];

/** 7 thực đơn xoay vòng: [Mặn 1, Mặn 2, Bún/Nước, Chay] */
export const DISH_TEMPLATES: [string, string, string, string][] = [
  ['Thịt ba rọi kho tàu', 'Gà xào sả ớt', 'Hủ tiếu Nam Vang', 'Đậu hũ nhồi thịt sốt cà (Chay)'],
  ['Đùi gà chiên mắm', 'Thịt kho trứng', 'Bún bò Huế', 'Đậu hũ sốt nấm'],
  ['Sườn cốt lết nướng', 'Cá basa kho tộ', 'Bún riêu cua đồng', 'Nấm đùi gà kho tiêu'],
  ['Cá diêu hồng sốt cà', 'Vịt kho gừng', 'Bún thịt nướng', 'Mì xào thập cẩm chay'],
  ['Gà rô ti nước dừa', 'Bò xào bông cải', 'Bánh canh giò heo', 'Canh chua + Cá chay'],
  ['Sườn non ram mặn', 'Trứng đúc thịt', 'Phở bò tái nạm', 'Cơm chiên chay'],
  ['Cá thu kho tộ', 'Thịt kho tiêu', 'Bún mọc sườn non', 'Đậu hũ kỳ chiên sả ớt'],
];

export const DEPARTMENT_STATS = [
  { departmentName: 'Xưởng Sản Xuất 1', reportLabel: '1. Xưởng Sản Xuất 1', sortOrder: 1, planned: 280, savory: 235, noodle: 28, veg: 17, scanned: 276 },
  { departmentName: 'Xưởng Sản Xuất 2', reportLabel: '2. Xưởng Sản Xuất 2', sortOrder: 2, planned: 230, savory: 190, noodle: 24, veg: 16, scanned: 226 },
  { departmentName: 'Bộ phận KCS & Đóng gói', reportLabel: '3. Bộ phận KCS & Đóng gói', sortOrder: 3, planned: 125, savory: 100, noodle: 14, veg: 11, scanned: 123 },
  { departmentName: 'Kho Nguyên liệu & Thành phẩm', reportLabel: '4. Kho Nguyên liệu & Thành phẩm', sortOrder: 4, planned: 75, savory: 62, noodle: 8, veg: 5, scanned: 74 },
  { departmentName: 'Khối Văn phòng & Kỹ thuật', reportLabel: '5. Khối Văn phòng & Kỹ thuật', sortOrder: 5, planned: 60, savory: 45, noodle: 9, veg: 6, scanned: 59 },
  { departmentName: 'Bộ phận Bảo trì & Bảo vệ', reportLabel: '6. Bộ phận Bảo trì & Bảo vệ', sortOrder: 6, planned: 30, savory: 28, noodle: 2, veg: 0, scanned: 28 },
];

export const OT_SHIFT_PRESETS = [
  { id: 'ot-17-19', label: 'OT_17:00_19:00', timeText: '17:00 - 19:00', endTime: '19:00', suggestedGroups: ['Cắt viền', 'Ép mold', 'Trải vải'] },
  { id: 'ot-17-20', label: 'OT_17:00_20:00', timeText: '17:00 - 20:00', endTime: '20:00', suggestedGroups: ['Ép mold', 'Ép nhiệt'] },
  { id: 'ot-before-after-2', label: 'OT_0730 BEFORE & AFTER2', timeText: '06:30 - 07:30  17:00 - 19:00', endTime: '19:30', suggestedGroups: ['Gerber ngày', 'Cắt ren', 'Trải vải'] },
  { id: 'ot-night-2', label: 'OT_NIGHT2 04:45_06:45', timeText: '04:45 - 05:45', endTime: '06:45', suggestedGroups: ['Gerber đêm'] },
  { id: 'ot-17-18', label: 'OT_17:00_18:00', timeText: '17:00 - 18:00', endTime: '18:00', suggestedGroups: ['Gerber ngày', 'ITD'] },
  { id: 'ot-test-night', label: 'TEST22:00-23:00', timeText: '22:00 - 23:00', endTime: '23:59', suggestedGroups: ['ITD'] },
];

export const SEED_PRODUCTION_OPERATIONS: {
  id: string;
  stt: number;
  code: string;
  name: string;
  category: 'may' | 'wash';
  unitPrice: number;
  note: string;
}[] = [
  { id: 'op-may-01', stt: 1, code: 'MAY-01', name: 'Vắt sổ thân trước & túi quần', category: 'may', unitPrice: 1200, note: 'Định mức chuẩn hàng jeans' },
  { id: 'op-may-02', stt: 2, code: 'MAY-02', name: 'Ráp sườn trong 5 chỉ', category: 'may', unitPrice: 1800, note: 'Chú ý canh khớp gối' },
  { id: 'op-may-03', stt: 3, code: 'MAY-03', name: 'Vào lưng & đóng nút kim loại', category: 'may', unitPrice: 2200, note: 'Hoàn thiện phần lưng' },
  { id: 'op-may-04', stt: 4, code: 'MAY-04', name: 'Lên lai & bọ túi sau', category: 'may', unitPrice: 1500, note: 'Bọ đỉa 5 vị trí' },
  { id: 'op-wash-01', stt: 1, code: 'WASH-01', name: 'Cào râu mèo & mài đùi thủ công', category: 'wash', unitPrice: 2500, note: 'Wash khô tạo hiệu ứng trước khi giặt' },
  { id: 'op-wash-02', stt: 2, code: 'WASH-02', name: 'Bắn cát & xịt PP làm bạc màu', category: 'wash', unitPrice: 2800, note: 'Kiểm tra độ bạc theo mẫu chuẩn' },
  { id: 'op-wash-03', stt: 3, code: 'WASH-03', name: 'Giặt Enzyme đá bọt & làm mềm', category: 'wash', unitPrice: 3200, note: 'Mẻ wash lồng ngang 60-90 phút' },
  { id: 'op-wash-04', stt: 4, code: 'WASH-04', name: 'Sấy khô, ủi hơi & kiểm phẩm sau wash', category: 'wash', unitPrice: 1600, note: 'Đo độ co rút trước khi giao' },
];
