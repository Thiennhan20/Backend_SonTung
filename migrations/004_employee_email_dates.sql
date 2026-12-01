-- =====================================================================
-- Sơn Tùng Portal — Migration 004: Bổ sung Email, Ngày sinh & Ngày vào công ty
-- =====================================================================

ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS email         text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS date_of_birth date,
  ADD COLUMN IF NOT EXISTS join_date     date;

CREATE INDEX IF NOT EXISTS employees_email_idx ON employees (lower(email)) WHERE email <> '';

