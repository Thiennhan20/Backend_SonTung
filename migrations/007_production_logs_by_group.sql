-- =====================================================================
-- 007. Ghi sản lượng theo Nhóm công đoạn → Công đoạn (bản demo)
--   Công nhân chọn đơn hàng (tìm theo PS / mã đơn), chọn Nhóm rồi chọn Công đoạn từ danh mục
--   (src/data/operation-groups.json, lấy từ file quy trình May & mã hóa công đoạn Wash) rồi nhập số lượng.
--   Công đoạn này không cần gắn sẵn vào đơn nên order_op_id được phép để trống.
-- =====================================================================

ALTER TABLE production_logs ALTER COLUMN order_op_id DROP NOT NULL;
ALTER TABLE production_logs
  ADD COLUMN IF NOT EXISTS operation_group_code text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS operation_group_name text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS production_logs_order_opcode_idx ON production_logs (order_id, operation_code);
