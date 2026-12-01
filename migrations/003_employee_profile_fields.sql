-- =====================================================================
-- 003 — Bổ sung thông tin hồ sơ nhân sự: Giới tính, Tình trạng, SĐT
--   * gender: '' | 'Nam' | 'Nữ' | 'Khác'
--   * status: 'active' | 'probation' | 'on_leave' | 'resigned'
--   * phone: số điện thoại (dạng text để giữ nguyên số 0 đầu)
-- =====================================================================
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS gender text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'probation', 'on_leave', 'resigned')),
  ADD COLUMN IF NOT EXISTS phone  text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS employees_status_idx ON employees (status);

