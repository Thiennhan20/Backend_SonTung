# Đơn hàng lấy từ API ngoài

Đơn hàng **không còn tạo / sửa / xóa trong app**. Backend gọi `https://api.thienhanga.vn/api/orders` (đổi bằng biến `EXTERNAL_ORDERS_URL`),
kiểm tra từng dòng đúng kiểu dữ liệu rồi đồng bộ vào bảng `production_orders` để phiếu sản lượng vẫn tham chiếu được.

## Dành cho người làm giao diện

| API | Mô tả |
|---|---|
| `GET /api/production/orders?q=&status=&source=&page=&pageSize=&includeExternal=&refresh=true` | Danh sách đơn (đã đồng bộ), hỗ trợ phân trang (`pagination: { page, pageSize, total, totalPages, hasMore }`) và tìm theo mã PS (`sku`, hỗ trợ gõ `PS 002176` hoặc `2176`), `po`, số phiếu (`orderCode`), khách hàng, mã hàng. Đặt `includeExternal=false` để giảm tải payload. |
| `GET /api/production/orders/:id` | Chi tiết 1 đơn (cũng có `external`). `id` có dạng `ext-<billNumber thường>`, ví dụ `ext-oa20261200001`. |
| `GET /api/production/external-orders?q=&refresh=true` | Danh sách **đúng định dạng của API** `{ isSucceeded, message, data[] }`, tìm theo số phiếu / PO / khách / mã hàng / màu. `refresh=true` bỏ qua bộ đệm; khi vừa khởi động mà API lỗi vẫn fallback sang bản đã đồng bộ trong DB. |
| `POST` · `PUT` · `DELETE /api/production/orders…` | **Đã ngừng**, luôn trả `405` với `code: "ORDERS_FROM_API"`. Ẩn các nút Tạo / Sửa / Xóa đơn trên giao diện. |

Luồng nhập sản lượng: 1 đơn từ API **dùng chung cho cả công nhân May lẫn công nhân Wash**. Chọn đơn → chọn bộ phận (`May` hoặc `Wash`) → chọn Nhóm → Công đoạn → `POST /api/production/logs/by-operation` với `orderId` và tùy chọn `operationType: 'may' | 'wash'` (nếu bỏ trống backend tự nhận diện theo `groupCode`/`operationCode`).

### Ánh xạ trường API → đơn hàng

| API | Đơn hàng (`orders[]`) |
|---|---|
| `billNumber` | `orderCode` (số phiếu duy nhất trong DB, in hoa) |
| `sku` / `skuName` | `psCode` (**Mã PS** hiển thị ngoài giao diện, giữ nguyên `sku` trong DB/cột `external`) |
| `codeProduct` | `styleCode` |
| `nameCustomer` | `customerName` |
| `nameColor` | `colorSpec` |
| `quantity` (làm tròn, tối thiểu 1) | `targetQty` |
| `dateBill` / `dateExt` | `startDate` / `dueDate` (lấy phần ngày) |
| `confirmFinal` | `status`: `true` → `in_progress`, `false` → `draft` (chỉ khi đơn mới xuất hiện; về sau không ghi đè trạng thái) |
| `po` | `note` = `PO <po>` (đầy đủ trong `external.po`) |

### Lưu ý
- Kiểu dữ liệu theo file *data type*; thực tế `codeColor`/`nameColor` có đơn trả `null` nên được chấp nhận `null`. Dòng sai kiểu hoặc trùng `billNumber` bị bỏ và đếm ở `sync.invalid`.
- API **không có May/Wash** nên mọi đơn gán loại `EXTERNAL_ORDERS_TYPE` (mặc định `may`).
- Bộ đệm 60 giây (`EXTERNAL_ORDERS_TTL_SECONDS`). API lỗi/hết giờ thì vẫn trả đơn đã đồng bộ lần trước, `sync.ok=false`, `sync.stale=true`, `sync.error` mô tả lỗi.
- Đơn biến mất khỏi API vẫn được giữ lại (vì đã có phiếu sản lượng). Đơn tạo tay cũ có `source: "manual"`, xem bằng `?source=manual` hoặc `?source=all`.
- Cần chạy migration `008_orders_from_external_api.sql` (tự chạy khi `AUTO_MIGRATE=true`).
- Kiểm tra nhanh API: `npx tsx scripts/check-external-orders.ts`.
