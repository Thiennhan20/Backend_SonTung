-- =====================================================================
-- 005 — Quản trị quyền theo user, Luân chuyển bộ phận, Thông báo (In-app + Push),
--       Phiếu lương tự tạm tính, Danh mục công đoạn (May/Wash) & Đơn hàng sản lượng
-- =====================================================================

-- 1. Mở rộng hồ sơ nhân viên: thu hồi toàn bộ quyền user + thông số lương mặc định
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS permissions_revoked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS base_salary numeric(14, 2) NOT NULL DEFAULT 0 CHECK (base_salary >= 0),
  ADD COLUMN IF NOT EXISTS allowance numeric(14, 2) NOT NULL DEFAULT 0 CHECK (allowance >= 0),
  ADD COLUMN IF NOT EXISTS ot_hourly_rate numeric(12, 2) NOT NULL DEFAULT 0 CHECK (ot_hourly_rate >= 0);

-- Bảng bật/tắt quyền riêng từng nhân viên (ghi đè lên quyền của chức vụ)
CREATE TABLE IF NOT EXISTS employee_permission_overrides (
  employee_code  text NOT NULL REFERENCES employees(code) ON DELETE CASCADE ON UPDATE CASCADE,
  permission_key text NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  mode           text NOT NULL CHECK (mode IN ('grant', 'revoke')),
  updated_by     text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_code, permission_key)
);

-- 2. Lịch sử luân chuyển nhân sự theo bộ phận / vị trí (không cascade khi xóa nhân viên để giữ lịch sử)
CREATE TABLE IF NOT EXISTS employee_transfers (
  id                 text PRIMARY KEY,
  employee_code      text NOT NULL,
  employee_name      text NOT NULL,
  transfer_type      text NOT NULL CHECK (transfer_type IN ('transfer', 'secondment')),
  from_department    text NOT NULL DEFAULT '',
  from_position_id   text,
  from_position_name text NOT NULL DEFAULT '',
  from_title_id      text,
  from_title_name    text NOT NULL DEFAULT '',
  to_department      text NOT NULL,
  to_position_id     text NOT NULL,
  to_position_name   text NOT NULL,
  to_title_id        text NOT NULL,
  to_title_name      text NOT NULL,
  effective_date     date NOT NULL,
  reason             text NOT NULL DEFAULT '',
  created_by_code    text NOT NULL,
  created_by_name    text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS employee_transfers_emp_idx ON employee_transfers (employee_code, effective_date DESC, created_at DESC);

-- 3. Thông báo nội bộ (In-app + Push Notification)
CREATE TABLE IF NOT EXISTS announcements (
  id          text PRIMARY KEY,
  title       text NOT NULL CHECK (length(btrim(title)) > 0),
  body        text NOT NULL CHECK (length(btrim(body)) > 0),
  category    text NOT NULL DEFAULT 'general' CHECK (category IN ('general', 'urgent', 'payslip', 'production', 'ot')),
  target_type text NOT NULL CHECK (target_type IN ('all', 'workers', 'department', 'employees')),
  target_value text NOT NULL DEFAULT '',
  is_pinned   boolean NOT NULL DEFAULT false,
  sender_code text NOT NULL,
  sender_name text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS announcements_created_idx ON announcements (is_pinned DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS announcement_recipients (
  announcement_id text NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  employee_code   text NOT NULL,
  employee_name   text NOT NULL DEFAULT '',
  department      text NOT NULL DEFAULT '',
  is_read         boolean NOT NULL DEFAULT false,
  read_at         timestamptz,
  PRIMARY KEY (announcement_id, employee_code)
);
CREATE INDEX IF NOT EXISTS announcement_recipients_emp_idx
  ON announcement_recipients (employee_code, is_read, announcement_id DESC);

CREATE TABLE IF NOT EXISTS push_devices (
  id              text PRIMARY KEY,
  employee_code   text NOT NULL REFERENCES employees(code) ON DELETE CASCADE ON UPDATE CASCADE,
  expo_push_token text NOT NULL,
  platform        text NOT NULL DEFAULT '',
  device_name     text NOT NULL DEFAULT '',
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT push_devices_emp_token_unique UNIQUE (employee_code, expo_push_token)
);
CREATE INDEX IF NOT EXISTS push_devices_emp_idx ON push_devices (employee_code);

-- 4. Danh mục công đoạn sản xuất (May / Wash)
CREATE TABLE IF NOT EXISTS production_operations (
  id         text PRIMARY KEY,
  stt        int NOT NULL DEFAULT 1,
  code       text NOT NULL UNIQUE,
  name       text NOT NULL CHECK (length(btrim(name)) > 0),
  category   text NOT NULL CHECK (category IN ('may', 'wash')),
  unit_price numeric(12, 2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  note       text NOT NULL DEFAULT '',
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT production_operations_code_upper CHECK (code = upper(code))
);
CREATE INDEX IF NOT EXISTS production_operations_cat_idx ON production_operations (category, stt, code);

-- 5. Đơn hàng sản xuất tách riêng loại (May / Wash) kiểu Semwash (chỉ tạo đơn, không nhập xuất)
CREATE TABLE IF NOT EXISTS production_orders (
  id              text PRIMARY KEY,
  order_code      text NOT NULL UNIQUE,
  order_type      text NOT NULL CHECK (order_type IN ('may', 'wash')),
  style_code      text NOT NULL DEFAULT '',
  customer_name   text NOT NULL DEFAULT '',
  color_spec      text NOT NULL DEFAULT '',
  department      text NOT NULL DEFAULT '',
  target_qty      int NOT NULL CHECK (target_qty > 0),
  start_date      date,
  due_date        date,
  status          text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('draft', 'in_progress', 'completed', 'closed')),
  note            text NOT NULL DEFAULT '',
  created_by_code text NOT NULL,
  created_by_name text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT production_orders_code_upper CHECK (order_code = upper(order_code))
);
CREATE INDEX IF NOT EXISTS production_orders_type_status_idx ON production_orders (order_type, status, created_at DESC);

CREATE TABLE IF NOT EXISTS production_order_operations (
  id             text PRIMARY KEY,
  order_id       text NOT NULL REFERENCES production_orders(id) ON DELETE CASCADE,
  operation_id   text REFERENCES production_operations(id) ON DELETE SET NULL,
  stt            int NOT NULL DEFAULT 1,
  operation_code text NOT NULL,
  operation_name text NOT NULL,
  category       text NOT NULL CHECK (category IN ('may', 'wash')),
  unit_price     numeric(12, 2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  target_qty     int NOT NULL CHECK (target_qty > 0),
  note           text NOT NULL DEFAULT '',
  CONSTRAINT production_order_ops_unique UNIQUE (order_id, operation_code)
);
CREATE INDEX IF NOT EXISTS production_order_ops_order_idx ON production_order_operations (order_id, stt, operation_code);

-- 6. Công nhân tự ghi nhận sản lượng công đoạn (chờ duyệt + chặn vượt số lượng)
CREATE TABLE IF NOT EXISTS production_logs (
  id               text PRIMARY KEY,
  order_id         text NOT NULL REFERENCES production_orders(id) ON DELETE CASCADE,
  order_op_id      text NOT NULL REFERENCES production_order_operations(id) ON DELETE CASCADE,
  order_code       text NOT NULL,
  order_type       text NOT NULL CHECK (order_type IN ('may', 'wash')),
  operation_code   text NOT NULL,
  operation_name   text NOT NULL,
  employee_code    text NOT NULL,
  employee_name    text NOT NULL,
  department       text NOT NULL DEFAULT '',
  work_date        date NOT NULL,
  quantity         int NOT NULL CHECK (quantity > 0),
  unit_price       numeric(12, 2) NOT NULL DEFAULT 0,
  total_amount     numeric(14, 2) NOT NULL DEFAULT 0,
  note             text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by_code text,
  reviewed_by_name text,
  reviewed_at      timestamptz,
  review_note      text NOT NULL DEFAULT '',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS production_logs_emp_date_idx ON production_logs (employee_code, work_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS production_logs_op_status_idx ON production_logs (order_op_id, status);
CREATE INDEX IF NOT EXISTS production_logs_status_idx ON production_logs (status, work_date DESC);

-- 7. Phiếu lương tháng tự tạm tính từ sản lượng công đoạn + OT + lương/phụ cấp
CREATE TABLE IF NOT EXISTS payslips (
  id                text PRIMARY KEY,
  period_month      text NOT NULL CHECK (period_month ~ '^\d{4}-\d{2}$'),
  employee_code     text NOT NULL,
  employee_name     text NOT NULL,
  department        text NOT NULL DEFAULT '',
  position_name     text NOT NULL DEFAULT '',
  base_salary       numeric(14, 2) NOT NULL DEFAULT 0,
  allowance         numeric(14, 2) NOT NULL DEFAULT 0,
  production_qty    int NOT NULL DEFAULT 0,
  production_amount numeric(14, 2) NOT NULL DEFAULT 0,
  ot_count          int NOT NULL DEFAULT 0,
  ot_hours          numeric(8, 2) NOT NULL DEFAULT 0,
  ot_amount         numeric(14, 2) NOT NULL DEFAULT 0,
  bonus             numeric(14, 2) NOT NULL DEFAULT 0,
  deduction         numeric(14, 2) NOT NULL DEFAULT 0,
  net_salary        numeric(14, 2) NOT NULL DEFAULT 0,
  breakdown_json    jsonb NOT NULL DEFAULT '[]',
  note              text NOT NULL DEFAULT '',
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  worker_confirmed  boolean NOT NULL DEFAULT false,
  confirmed_at      timestamptz,
  worker_feedback   text NOT NULL DEFAULT '',
  generated_by_code text NOT NULL,
  published_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payslips_month_emp_unique UNIQUE (period_month, employee_code)
);
CREATE INDEX IF NOT EXISTS payslips_emp_status_idx ON payslips (employee_code, period_month DESC, status);

