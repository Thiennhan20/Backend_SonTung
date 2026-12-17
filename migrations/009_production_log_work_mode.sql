-- Phân loại ghi nhận sản lượng công đoạn: 'production' (Sản xuất) hoặc 'rework' (Tái chế).
ALTER TABLE production_logs
  ADD COLUMN IF NOT EXISTS work_mode text NOT NULL DEFAULT 'production'
  CHECK (work_mode IN ('production', 'rework'));

