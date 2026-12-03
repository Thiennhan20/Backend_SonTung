/**
 * Chuẩn hóa số điện thoại Việt Nam — dùng chung cho form Thêm/Sửa nhân viên và nhập Excel.
 *  - Bỏ dấu cách, chấm, gạch, ngoặc, dấu +  (VD "090 123.4567" → "0901234567")
 *  - "+84 90…" / "8490…" → "090…"
 *  - Excel hay làm mất số 0 đầu (901234567) → tự thêm lại "0"
 *  - Kết quả phải gồm 9–12 chữ số; để trống là hợp lệ (SĐT không bắt buộc)
 */
export function normalizePhone(raw: string): { value: string; error?: string } {
  const clean = raw.trim();
  if (!clean) return { value: '' };
  let digits = clean.replace(/[\s.\-()+]/g, '');
  if (digits.startsWith('84') && digits.length >= 11) {
    digits = '0' + digits.slice(2);
  }
  // Excel thường tự bỏ số 0 đầu khi lưu SĐT dạng số (VD 901234567 -> 0901234567)
  if (/^[35789]\d{8}$/.test(digits)) {
    digits = '0' + digits;
  }
  if (!/^\d{9,12}$/.test(digits)) {
    return { value: clean, error: `SĐT "${clean}" phải gồm 9–12 chữ số` };
  }
  return { value: digits };
}
