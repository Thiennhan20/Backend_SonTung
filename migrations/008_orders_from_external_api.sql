-- Đơn hàng lấy từ API ngoài (https://api.thienhanga.vn/api/orders), không tạo/sửa/xóa tay trong app.
-- production_orders trở thành bảng đồng bộ: mỗi dòng ứng với 1 billNumber của API. Giữ bảng để phiếu sản lượng (production_logs) vẫn tham chiếu được.
ALTER TABLE production_orders
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'external')),
  ADD COLUMN IF NOT EXISTS external jsonb,
  ADD COLUMN IF NOT EXISTS synced_at timestamptz;
CREATE INDEX IF NOT EXISTS production_orders_source_idx ON production_orders (source, created_at DESC);
