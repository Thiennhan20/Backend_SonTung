-- =====================================================================
-- Sơn Tùng Portal — Lược đồ CSDL PostgreSQL (bản 001)
-- Chạy bằng: npm run db:migrate
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. DANH MỤC QUYỀN (7 quyền cố định, có nhãn tiếng Việt dễ hiểu)
-- ---------------------------------------------------------------------
CREATE TABLE permissions (
  key            text PRIMARY KEY,               -- 'meal:order', 'ot:approve', ...
  module         text NOT NULL,                  -- 'meal' | 'ot' | 'admin'
  label_vi       text NOT NULL,                  -- Nhãn ngắn hiển thị trên app
  description_vi text NOT NULL,                  -- Giải thích cho người dùng
  sort_order     int  NOT NULL
);

-- ---------------------------------------------------------------------
-- 2. TỔ CHỨC: Vị trí công việc, Chức vụ, Nhân viên, Phân công (N-N)
-- ---------------------------------------------------------------------
CREATE TABLE work_positions (
  id          text PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  department  text NOT NULL,
  location    text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT work_positions_code_upper CHECK (code = upper(code))
);

CREATE TABLE job_titles (
  id          text PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  base_role   text NOT NULL CHECK (base_role IN ('worker','cut_leader','approver','admin')),
  description text NOT NULL DEFAULT '',
  is_system   boolean NOT NULL DEFAULT false,    -- Chức vụ gốc: không cho xóa
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE job_title_permissions (
  title_id       text NOT NULL REFERENCES job_titles(id) ON DELETE CASCADE,
  permission_key text NOT NULL REFERENCES permissions(key),
  PRIMARY KEY (title_id, permission_key)
);

CREATE TABLE employees (
  id            text PRIMARY KEY,
  code          text NOT NULL UNIQUE,
  card_uid      text NOT NULL UNIQUE,
  name          text NOT NULL CHECK (length(btrim(name)) > 0),
  department    text NOT NULL DEFAULT '',        -- Bộ phận theo vị trí chính (tự đồng bộ)
  team          text NOT NULL DEFAULT '',        -- Tên vị trí chính (tự đồng bộ)
  role          text NOT NULL DEFAULT 'worker' CHECK (role IN ('worker','cut_leader','approver','admin')),
  title         text NOT NULL DEFAULT '',        -- Tên chức vụ chính (tự đồng bộ)
  pin_hash      text NOT NULL,                   -- PIN ký xác nhận OT (đã băm)
  password_hash text NOT NULL,                   -- Mật khẩu đăng nhập (đã băm)
  default_shift text NOT NULL DEFAULT 'noon' CHECK (default_shift IN ('noon','afternoon','night')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employees_code_upper CHECK (code = upper(code))
);

CREATE TABLE employee_assignments (
  id            text PRIMARY KEY,
  employee_code text NOT NULL REFERENCES employees(code) ON DELETE CASCADE ON UPDATE CASCADE,
  position_id   text NOT NULL REFERENCES work_positions(id) ON DELETE RESTRICT,
  title_id      text NOT NULL REFERENCES job_titles(id) ON DELETE RESTRICT,
  is_primary    boolean NOT NULL DEFAULT false,
  assigned_at   date NOT NULL DEFAULT CURRENT_DATE,
  CONSTRAINT employee_assignments_unique UNIQUE (employee_code, position_id, title_id)
);
-- Mỗi nhân viên có tối đa 1 phân công chính
CREATE UNIQUE INDEX employee_assignments_one_primary ON employee_assignments (employee_code) WHERE is_primary;
CREATE INDEX employee_assignments_position ON employee_assignments (position_id);
CREATE INDEX employee_assignments_title ON employee_assignments (title_id);

-- ---------------------------------------------------------------------
-- 3. PHIÊN ĐĂNG NHẬP & CÀI ĐẶT NGƯỜI DÙNG
-- ---------------------------------------------------------------------
CREATE TABLE sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_code      text NOT NULL REFERENCES employees(code) ON DELETE CASCADE ON UPDATE CASCADE,
  active_position_id text REFERENCES work_positions(id) ON DELETE SET NULL,
  auth_code          text,
  ges_account        text,
  device_id          text,
  remember_me        boolean NOT NULL DEFAULT true,
  logged_in_at       timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz
);
CREATE INDEX sessions_employee ON sessions (employee_code);

CREATE TABLE user_settings (
  employee_code    text PRIMARY KEY REFERENCES employees(code) ON DELETE CASCADE ON UPDATE CASCADE,
  theme_preference text NOT NULL DEFAULT 'system' CHECK (theme_preference IN ('system','light','dark')),
  bypass_time_lock boolean NOT NULL DEFAULT false
);

-- ---------------------------------------------------------------------
-- 4. SUẤT ĂN: Thực đơn, Kế hoạch báo cơm, Đăng ký món, Đối soát, Lịch sử quét
-- ---------------------------------------------------------------------
CREATE TABLE daily_menus (
  date          date PRIMARY KEY,
  weekday_label text NOT NULL,
  savory1       text NOT NULL,
  savory2       text NOT NULL,
  noodle        text NOT NULL,
  veg           text NOT NULL
);

CREATE TABLE shift_meal_plans (
  date      date PRIMARY KEY,
  noon      int NOT NULL DEFAULT 0 CHECK (noon BETWEEN 0 AND 2000),
  afternoon int NOT NULL DEFAULT 0 CHECK (afternoon BETWEEN 0 AND 2000),
  night     int NOT NULL DEFAULT 0 CHECK (night BETWEEN 0 AND 2000)
);

CREATE TABLE meal_selections (
  id              text PRIMARY KEY,
  employee_code   text NOT NULL REFERENCES employees(code) ON DELETE CASCADE ON UPDATE CASCADE,
  date            date NOT NULL,
  shift_id        text NOT NULL CHECK (shift_id IN ('noon','afternoon','night')),
  category        text NOT NULL CHECK (category IN ('savory1','savory2','noodle','veg')),
  dish_name       text NOT NULL,
  counter         smallint NOT NULL CHECK (counter IN (1,2,3)),
  is_auto_default boolean NOT NULL DEFAULT false,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meal_selections_unique UNIQUE (employee_code, date, shift_id)
);

-- Thống kê đối soát theo bộ phận.
--   department_name: khớp với work_positions.department (VD 'Xưởng Sản Xuất 1')
--   report_label   : nhãn hiển thị báo cáo     (VD '1. Xưởng Sản Xuất 1')
CREATE TABLE department_meal_stats (
  department_name text PRIMARY KEY,
  report_label    text NOT NULL UNIQUE,
  sort_order      int NOT NULL,
  planned_count   int NOT NULL DEFAULT 0 CHECK (planned_count >= 0),
  savory_count    int NOT NULL DEFAULT 0 CHECK (savory_count >= 0),
  noodle_count    int NOT NULL DEFAULT 0 CHECK (noodle_count >= 0),
  veg_count       int NOT NULL DEFAULT 0 CHECK (veg_count >= 0),
  scanned_count   int NOT NULL DEFAULT 0 CHECK (scanned_count >= 0)
);

CREATE TABLE scan_logs (
  id            bigserial PRIMARY KEY,
  scanned_at    timestamptz NOT NULL DEFAULT now(),
  service_date  date NOT NULL,                   -- Ngày phục vụ (giờ Việt Nam)
  time_text     text NOT NULL,                   -- 'HH:mm:ss'
  employee_code text NOT NULL,                   -- Không đặt FK: giữ lịch sử kể cả khi xóa NV
  employee_name text NOT NULL,
  department    text NOT NULL,
  shift_id      text NOT NULL CHECK (shift_id IN ('noon','afternoon','night')),
  dish_name     text NOT NULL,
  category      text NOT NULL CHECK (category IN ('savory1','savory2','noodle','veg')),
  counter       smallint NOT NULL CHECK (counter IN (1,2,3)),
  source        text NOT NULL CHECK (source IN ('QR','RFID')),
  status        text NOT NULL CHECK (status IN ('valid','duplicate')),
  scanned_by    text
);
-- CHỐT CHẶN QUÉT TRÙNG: mỗi NV chỉ có đúng 1 lượt 'valid' cho mỗi ngày + ca,
-- kể cả khi nhiều quầy quét cùng lúc (an toàn với truy cập đồng thời).
CREATE UNIQUE INDEX scan_logs_valid_once ON scan_logs (employee_code, service_date, shift_id) WHERE status = 'valid';
CREATE INDEX scan_logs_recent ON scan_logs (scanned_at DESC);

-- ---------------------------------------------------------------------
-- 5. TĂNG CA (OT): Phiếu, 3 cấp duyệt, Danh sách công nhân ký
-- ---------------------------------------------------------------------
CREATE TABLE ot_shift_presets (
  id               text PRIMARY KEY,
  label            text NOT NULL,
  time_text        text NOT NULL,
  end_time         text NOT NULL,
  suggested_groups text[] NOT NULL DEFAULT '{}',
  sort_order       int NOT NULL
);

-- Số phiếu hiển thị (#338, #339...) cấp bởi sequence → không bao giờ trùng khi tạo đồng thời
CREATE SEQUENCE ot_numeric_seq START 338;

CREATE TABLE ot_orders (
  id              text PRIMARY KEY,
  numeric_id      int NOT NULL UNIQUE,
  date            date NOT NULL,
  display_date    text NOT NULL,
  ot_shift        text NOT NULL,
  ot_time_text    text NOT NULL,
  remark          text NOT NULL DEFAULT '',
  input_by_code   text NOT NULL,
  input_by_name   text NOT NULL,
  created_at_text text NOT NULL,                 -- 'YYYY-MM-DD HH:mm' (giờ VN)
  created_ts      timestamptz NOT NULL DEFAULT now(),
  group_name      text NOT NULL CHECK (group_name IN
                    ('Gerber ngày','Gerber đêm','Cắt viền','Cắt ren','Ép mold','Ép nhiệt','Trải vải','ITD')),
  status          text NOT NULL DEFAULT 'unapproved' CHECK (status IN ('unapproved','approved'))
);
CREATE INDEX ot_orders_date ON ot_orders (date DESC, numeric_id DESC);

CREATE TABLE ot_approval_steps (
  order_id         text NOT NULL REFERENCES ot_orders(id) ON DELETE CASCADE,
  level            smallint NOT NULL CHECK (level IN (1,2,3)),
  approver_code    text NOT NULL,
  approver_name    text NOT NULL,
  approved         boolean NOT NULL DEFAULT false,
  approved_at      text,                         -- 'HH:mm'
  approved_by_code text,                         -- Ai thực sự bấm duyệt
  PRIMARY KEY (order_id, level)
);

CREATE TABLE ot_workers (
  order_id       text NOT NULL REFERENCES ot_orders(id) ON DELETE CASCADE,
  employee_code  text NOT NULL,
  employee_name  text NOT NULL,
  department     text NOT NULL,
  signed         boolean NOT NULL DEFAULT false,
  signed_at      text,                           -- 'HH:mm'
  signed_by_code text,                           -- Ai bấm ký (chính chủ hay tổ trưởng ký hộ)
  sort_order     int NOT NULL DEFAULT 0,
  PRIMARY KEY (order_id, employee_code)
);
CREATE INDEX ot_workers_employee ON ot_workers (employee_code);

-- ---------------------------------------------------------------------
-- 6. NHẬT KÝ THAO TÁC (ai làm gì, lúc nào) — phục vụ minh bạch & tra soát
-- ---------------------------------------------------------------------
CREATE TABLE audit_logs (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  actor_code text,
  action     text NOT NULL,
  target     text,
  detail     jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_logs_at ON audit_logs (at DESC);
