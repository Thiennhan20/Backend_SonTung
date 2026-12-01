-- =====================================================================
-- 002 — Chính sách mật khẩu
--   * must_change_password: nhân viên mới / vừa được đặt lại mật khẩu phải đổi
--     mật khẩu ở lần đăng nhập đầu (trước đó chỉ gọi được /auth/me, đổi mật khẩu, đăng xuất).
--   * failed_login_count + locked_until: sai mật khẩu nhiều lần liên tiếp → khóa tạm.
-- Dữ liệu mẫu & tài khoản đã có giữ nguyên (không bị bắt đổi).
-- =====================================================================
ALTER TABLE employees
  ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
  ADD COLUMN failed_login_count   integer NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
  ADD COLUMN locked_until         timestamptz;
