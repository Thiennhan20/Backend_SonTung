/**
 * Danh mục Nhóm công đoạn → Công đoạn dùng cho bản demo ghi sản lượng.
 * Nguồn: file quy trình chuẩn May (sheet "qui trinh chuan") và file mã hóa công đoạn Wash (sheet "Quần và áo"),
 * chỉ lấy 2 cột Mã + Tên. App đọc cùng nội dung này từ Frontend_SonTung/src/core/data/operation-groups.json.
 */
import data from '../data/operation-groups.json' with { type: 'json' };

export type ProductionType = 'may' | 'wash';

export interface OperationItem {
  code: string;
  name: string;
}

export interface OperationGroup {
  code: string;
  name: string;
  operations: OperationItem[];
}

const catalog = data as unknown as { may: OperationGroup[]; wash: OperationGroup[] };

export function operationGroups(type: ProductionType): OperationGroup[] {
  return catalog[type];
}

/** Tìm công đoạn theo nhóm; trả null nếu không có trong danh mục của loại đơn (May / Wash). */
export function findGroupOperation(type: ProductionType, groupCode: string, operationCode: string) {
  const gCode = groupCode.trim().toUpperCase();
  const oCode = operationCode.trim().toUpperCase();
  const group = catalog[type].find((g) => g.code === gCode);
  if (!group) return null;
  const op = group.operations.find((o) => o.code === oCode);
  return op ? { group, op } : null;
}

/** Tìm công đoạn theo nhóm trên cả 2 danh mục May và Wash (dùng cho đơn từ API dùng chung). */
export function findGroupOperationAny(groupCode: string, operationCode: string) {
  for (const type of ['may', 'wash'] as const) {
    const found = findGroupOperation(type, groupCode, operationCode);
    if (found) return { type, ...found };
  }
  return null;
}
