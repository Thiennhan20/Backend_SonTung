-- =====================================================================
-- 006. Cấp tổ chức Nhà máy / Đơn vị
--   Đơn vị (unit_name, ghi trên nhà máy) → Nhà máy (factories) → Bộ phận (work_positions.department)
--   → Chuyền / Vị trí (work_positions)
--   Vị trí cũ chưa gắn nhà máy vẫn chạy bình thường (factory_id = NULL).
-- =====================================================================

CREATE TABLE IF NOT EXISTS factories (
  id          text PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL CHECK (length(btrim(name)) > 0),
  unit_name   text NOT NULL DEFAULT '',          -- Đơn vị / Công ty quản lý nhà máy
  address     text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT factories_code_upper CHECK (code = upper(code))
);

ALTER TABLE work_positions
  ADD COLUMN IF NOT EXISTS factory_id text REFERENCES factories(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS work_positions_factory_idx ON work_positions (factory_id);

-- Lưu tên nhà máy tại thời điểm luân chuyển (giữ lịch sử kể cả khi đổi tên / xóa nhà máy)
ALTER TABLE employee_transfers
  ADD COLUMN IF NOT EXISTS from_factory text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS to_factory   text NOT NULL DEFAULT '';

-- Thông báo theo Nhà máy (target_value lưu tên nhà máy để hiển thị)
ALTER TABLE announcements DROP CONSTRAINT IF EXISTS announcements_target_type_check;
ALTER TABLE announcements ADD CONSTRAINT announcements_target_type_check
  CHECK (target_type IN ('all', 'workers', 'department', 'factory', 'employees'));
