# Danh sách API (tự sinh từ Swagger)

> File này được sinh tự động bằng `npm run docs:api` — **đừng sửa tay**.
> Xem chi tiết từng trường (request/response) và bấm thử trực tiếp tại **http://localhost:4000/docs**.
>
> 🌐 = không cần đăng nhập · 🔒 = cần header `Authorization: Bearer <token>`

Tổng cộng **106 API**. Tất cả có tiền tố `/api`.

## Auth — Đăng nhập, phiên, cài đặt

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `POST` | `/api/auth/login` | 🌐 | Đăng nhập bằng mã nhân viên + mật khẩu |
| `POST` | `/api/auth/forgot-password` | 🌐 | Gửi yêu cầu đặt lại mật khẩu tới Quản trị / Nhân sự (khi nhân viên quên mật khẩu) |
| `POST` | `/api/auth/quick-login` | 🌐 | [TEST] Đăng nhập 1 chạm theo mã nhân viên (không cần mật khẩu) |
| `POST` | `/api/auth/logout` | 🔒 | Đăng xuất (hủy phiên hiện tại) |
| `GET` | `/api/auth/me` | 🔒 | Thông tin người đang đăng nhập + quyền (kèm nhãn tiếng Việt) |
| `PATCH` | `/api/auth/active-position` | 🔒 | Đổi vị trí đang làm việc (nhân viên có nhiều vị trí) |
| `PATCH` | `/api/auth/change-password` | 🔒 | Đổi mật khẩu đăng nhập |
| `PATCH` | `/api/auth/change-pin` | 🔒 | Đổi mã PIN ký xác nhận tăng ca |
| `GET` | `/api/positions/:id/members` | 🔒 | Danh sách thành viên của 1 vị trí (PositionDetailModal) |
| `PATCH` | `/api/settings/theme` | 🔒 | Lưu giao diện Sáng / Tối |
| `PATCH` | `/api/settings/test-mode` | 🔒 | [TEST] Bật/tắt Test Lab: bỏ qua khóa 48h & hạn 08:15 |

## Meals — Suất ăn, quầy quét, báo cơm & báo cáo

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `GET` | `/api/meals/menus` | 🔒 | Ca ăn + thực đơn (mặc định 7 ngày từ hôm nay) kèm cờ khóa 48h theo ca |
| `GET` | `/api/meals/resolved` | 🔒 | Suất ăn hiện tại của tôi (đã đăng ký hoặc tự gán Món Mặn 1) + chuỗi QR |
| `GET` | `/api/meals/selections` | 🔒 | Các món tôi đã đăng ký trong khoảng ngày |
| `PUT` | `/api/meals/selections` | 🔒 | Đặt / đổi món cho 1 ca (chặn 422 nếu còn < 48 giờ) |
| `DELETE` | `/api/meals/selections` | 🔒 | Hủy món đã chọn, quay về Món Mặn mặc định (cũng phải trước 48h) |
| `PUT` | `/api/meals/selections/bulk` | 🔒 | Đặt món hàng loạt (cả tuần / cả tháng). Ca nào bị khóa 48h sẽ báo lỗi riêng ca đó |
| `POST` | `/api/meals/scan` | 🔒 | Quét QR (ST_MEAL|...), mã NV hoặc thẻ RFID tại quầy → valid / duplicate / not_found / wrong_counter |
| `GET` | `/api/meals/scan-logs` | 🔒 | Lịch sử quét mới nhất (lọc theo ngày, ca, trạng thái, bộ phận, nhân viên) |
| `GET` | `/api/meals/scan-summary` | 🔒 | Bảng đếm lùi tại quầy: đã nhận / báo cơm / còn lại theo Mặn-Bún-Chay |
| `GET` | `/api/meals/report` | 🔒 | Báo cáo: kế hoạch báo cơm, đối soát theo bộ phận, lịch sử quét, số liệu thực theo ca |
| `GET` | `/api/meals/report/no-shows` | 🔒 | Người đã đăng ký món nhưng chưa quét nhận (vắng / không nhận) |
| `PATCH` | `/api/meals/shift-plans/:date` | 🔒 | Nhân sự điền số lượng báo cơm cho 1 ca (tự kẹp trong 0..2000) |
| `PUT` | `/api/admin/menus/:date` | 🔒 | Nhập / sửa thực đơn 1 ngày (Bếp / Nhân sự) |
| `GET` | `/api/meals/report/export.csv` | 🔒 | Tải báo cáo đối soát (CSV mở được bằng Excel) |

## OT — Tăng ca OT & duyệt 3 cấp

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `GET` | `/api/ot/orders` | 🔒 | Danh sách phiếu (công nhân chỉ thấy phiếu có tên mình). Lọc: trạng thái, từ khóa, từ ngày, đến ngày, ca OT |
| `POST` | `/api/ot/orders` | 🔒 | Lập phiếu tăng ca (kiểm tra hạn 08:15 và giờ làm ≤ giờ kết thúc ca) |
| `GET` | `/api/ot/orders/:id` | 🔒 | Chi tiết 1 phiếu tăng ca |
| `PUT` | `/api/ot/orders/:id` | 🔒 | Sửa phiếu (chỉ khi CHƯA DUYỆT; giữ chữ ký của công nhân cũ) |
| `DELETE` | `/api/ot/orders/:id` | 🔒 | Xóa phiếu (phiếu đã duyệt chỉ Quản trị nhân sự mới xóa được) |
| `GET` | `/api/ot/presets` | 🔒 | Danh sách ca OT mẫu + 8 nhóm CUT |
| `GET` | `/api/ot/candidates` | 🔒 | Tìm nhân viên để đưa vào phiếu (lọc theo vị trí / từ khóa) |
| `POST` | `/api/ot/orders/:id/workers/:workerCode/confirm` | 🔒 | Công nhân ký xác nhận bằng PIN (tổ trưởng / nhân sự có thể ký hộ) |
| `POST` | `/api/ot/orders/:id/approvals/:level` | 🔒 | Duyệt 1 cấp (1 | 2 | 3). Đủ 3 cấp → phiếu chuyển "approved" |

## Admin — Quản trị nhân sự (cần quyền admin:hr)

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `GET` | `/api/admin/employees` | 🔒 | Danh sách / tìm nhân viên (mã, tên, SĐT, RFID, vị trí, trạng thái) kèm phân công |
| `POST` | `/api/admin/employees` | 🔒 | Thêm nhân viên (≥ 1 phân công; phần tử đầu là vị trí chính; mật khẩu mặc định 123456, PIN 1234) |
| `GET` | `/api/admin/employees/export.xlsx` | 🔒 | Xuất danh sách nhân sự (hoặc file mẫu nhập liệu) ra file Excel .xlsx chuẩn 7 cột |
| `POST` | `/api/admin/employees/import` | 🔒 | Nhập hàng loạt nhân sự (~1.000+ người) từ file Excel .xlsx hoặc .csv (hỗ trợ xem trước dryRun) |
| `GET` | `/api/admin/employees/:code` | 🔒 | Hồ sơ 1 nhân viên + phân công + quyền hiệu lực |
| `PUT` | `/api/admin/employees/:code` | 🔒 | Sửa thông tin nhân viên (tên, giới tính, tình trạng, SĐT, thẻ, PIN, ca cơm mặc định) |
| `DELETE` | `/api/admin/employees/:code` | 🔒 | Xóa nhân viên (không được tự xóa chính mình) |
| `POST` | `/api/admin/employees/:code/reset-password` | 🔒 | Đặt lại mật khẩu về mặc định 123456 (khi nhân viên quên) |
| `POST` | `/api/admin/employees/:code/revoke-permissions` | 🔒 | Thu hồi toàn bộ phân quyền của 1 user (vẫn giữ tài khoản & toàn bộ lịch sử) |
| `POST` | `/api/admin/employees/:code/restore-permissions` | 🔒 | Khôi phục phân quyền theo chức vụ cho 1 user |
| `PUT` | `/api/admin/employees/:code/permissions` | 🔒 | Cập nhật phân quyền riêng theo từng user (bật/tắt quyền ghi đè hoặc khóa quyền) |
| `GET` | `/api/admin/transfers` | 🔒 | Lịch sử luân chuyển nhân sự theo bộ phận / vị trí |
| `POST` | `/api/admin/transfers` | 🔒 | Luân chuyển 1 hoặc nhiều nhân sự sang bộ phận / vị trí khác (lưu lịch sử & thông báo) |
| `POST` | `/api/admin/assignments` | 🔒 | Thêm phân công (nhân viên ↔ vị trí ↔ chức vụ) |
| `PATCH` | `/api/admin/employees/:code/primary-assignment/:assignmentId` | 🔒 | Đặt 1 phân công làm vị trí chính |
| `DELETE` | `/api/admin/assignments/:id` | 🔒 | Gỡ phân công (chặn nếu nhân viên chỉ còn 1 phân công) |
| `GET` | `/api/admin/factories` | 🔒 | Danh sách nhà máy kèm số vị trí / số nhân sự |
| `POST` | `/api/admin/factories` | 🔒 | Thêm nhà máy |
| `PUT` | `/api/admin/factories/:id` | 🔒 | Sửa nhà máy (Tạm ngưng bằng isActive=false) |
| `DELETE` | `/api/admin/factories/:id` | 🔒 | Xóa nhà máy (chỉ khi không còn vị trí nào) |
| `GET` | `/api/admin/positions` | 🔒 | Danh sách vị trí kèm số lượng & danh sách thành viên |
| `POST` | `/api/admin/positions` | 🔒 | Thêm vị trí công việc |
| `PUT` | `/api/admin/positions/:id` | 🔒 | Sửa vị trí (có thể Tạm ngưng bằng isActive=false) |
| `DELETE` | `/api/admin/positions/:id` | 🔒 | Xóa vị trí (chỉ khi không còn thành viên) |
| `PUT` | `/api/admin/positions/:id/members` | 🔒 | Gán hàng loạt nhân viên vào vị trí (giữ lại người chỉ có 1 vị trí) |
| `GET` | `/api/admin/job-titles` | 🔒 | Danh sách chức vụ và bộ quyền (kèm nhãn tiếng Việt) |
| `POST` | `/api/admin/job-titles` | 🔒 | Tạo chức vụ mới (không chọn quyền → mặc định Đặt cơm + Xem OT) |
| `PUT` | `/api/admin/job-titles/:id` | 🔒 | Sửa tên / mã / vai trò nền / mô tả chức vụ (quyền sửa bằng API PATCH riêng) |
| `DELETE` | `/api/admin/job-titles/:id` | 🔒 | Xóa chức vụ (không xóa được chức vụ gốc hoặc chức vụ đang có người giữ) |
| `PATCH` | `/api/admin/job-titles/:id/permissions` | 🔒 | Bật/tắt 1 quyền trên chức vụ (gửi enabled để đặt cố định, bỏ trống = đảo trạng thái) |
| `GET` | `/api/admin/audit-logs` | 🔒 | Nhật ký thao tác (ai làm gì, lúc nào) |

## System — Hệ thống, phân quyền, dữ liệu test

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `GET` | `/api/health` | 🌐 | Kiểm tra server & CSDL còn sống |
| `POST` | `/api/test/reset` | 🌐 | [TEST] Khôi phục toàn bộ dữ liệu về seed gốc của ngày hôm nay |
| `GET` | `/api/rbac/matrix` | 🔒 | Bảng phân quyền: chức vụ nào có quyền gì (nhãn tiếng Việt) |
| `GET` | `/api/bootstrap` | 🔒 | Toàn bộ dữ liệu khởi động app (phạm vi theo quyền của người dùng) |

## Notifications — 

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `GET` | `/api/notifications/unread-count` | 🔒 | Đếm nhanh số thông báo chưa đọc của bản thân (dùng cho polling nền) |
| `GET` | `/api/notifications/my` | 🔒 | Danh sách thông báo của bản thân (In-app) kèm số chưa đọc |
| `POST` | `/api/notifications/my/:id/read` | 🔒 | Đánh dấu 1 thông báo đã đọc |
| `POST` | `/api/notifications/my/read-all` | 🔒 | Đánh dấu tất cả thông báo là đã đọc |
| `POST` | `/api/notifications/push-token` | 🔒 | Đăng ký Expo Push Token của thiết bị để nhận thông báo đẩy |
| `DELETE` | `/api/notifications/push-token` | 🔒 | Gỡ Expo Push Token khi đăng xuất |
| `GET` | `/api/notifications/sent` | 🔒 | Danh sách thông báo đã phát hành (kèm thống kê đã đọc / tổng người nhận) |
| `POST` | `/api/notifications/send` | 🔒 | Gửi thông báo In-app & Push tới toàn nhân viên, công nhân, theo bộ phận hoặc cá nhân |
| `DELETE` | `/api/notifications/:id` | 🔒 | Xóa thông báo đã phát hành |

## Production — 

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `GET` | `/api/production/operations` | 🔒 | Danh mục công đoạn sản xuất (May / Wash) |
| `POST` | `/api/production/operations` | 🔒 | Thêm công đoạn sản xuất mới (May / Wash) |
| `PUT` | `/api/production/operations/:id` | 🔒 | Cập nhật công đoạn sản xuất (không ảnh hưởng đơn giá đã snapshot ở đơn cũ) |
| `DELETE` | `/api/production/operations/:id` | 🔒 | Xóa công đoạn sản xuất |
| `GET` | `/api/production/operations/export.xlsx` | 🔒 | Xuất danh mục công đoạn May/Wash (hoặc file mẫu nhập liệu) ra Excel .xlsx |
| `POST` | `/api/production/operations/import` | 🔒 | Nhập hàng loạt danh mục công đoạn từ Excel .xlsx |
| `GET` | `/api/production/orders` | 🔒 | Danh sách đơn hàng sản xuất (đồng bộ từ API ngoài, dùng chung May & Wash, hỗ trợ phân trang) |
| `POST` | `/api/production/orders` | 🔒 | ĐÃ NGỪNG: đơn hàng lấy từ API ngoài, không tạo tay (luôn trả 405) |
| `GET` | `/api/production/orders/:id` | 🔒 | Chi tiết 1 đơn hàng & tiến độ các công đoạn |
| `PUT` | `/api/production/orders/:id` | 🔒 | ĐÃ NGỪNG: đơn hàng lấy từ API ngoài, không sửa tay (luôn trả 405) |
| `DELETE` | `/api/production/orders/:id` | 🔒 | ĐÃ NGỪNG: đơn hàng lấy từ API ngoài, không xóa tay (luôn trả 405) |
| `GET` | `/api/production/external-orders` | 🔒 | Đơn hàng lấy thẳng từ API đơn hàng (đã kiểm tra kiểu dữ liệu), tìm theo số phiếu / PO / khách / mã hàng / màu |
| `GET` | `/api/production/logs` | 🔒 | Danh sách phiếu sản lượng (công nhân xem của mình; Tổ trưởng/Quản lý xem tất cả) |
| `POST` | `/api/production/logs` | 🔒 | Công nhân tự ghi nhận sản lượng công đoạn (trạng thái chờ duyệt + chặn vượt số lượng đơn hàng) |
| `POST` | `/api/production/logs/by-operation` | 🔒 | Công nhân chọn đơn hàng → Nhóm công đoạn → Công đoạn rồi nhập số lượng (bản demo, chờ duyệt) |
| `PUT` | `/api/production/logs/:id` | 🔒 | Công nhân sửa phiếu sản lượng của mình khi còn Chờ duyệt |
| `DELETE` | `/api/production/logs/:id` | 🔒 | Xóa phiếu sản lượng (khi còn chờ duyệt) |
| `POST` | `/api/production/logs/:id/review` | 🔒 | Tổ trưởng / Quản lý duyệt hoặc từ chối 1 phiếu sản lượng công nhân gửi |
| `POST` | `/api/production/logs/batch-approve` | 🔒 | Duyệt hàng loạt nhiều phiếu sản lượng đang chờ duyệt |
| `GET` | `/api/production/report` | 🔒 | Báo cáo tổng hợp sản lượng & tiền công đoạn theo công nhân |

## Payroll — 

| Method | Đường dẫn | | Chức năng |
|---|---|---|---|
| `GET` | `/api/payroll` | 🔒 | Danh sách phiếu lương tạm tính / đã phát hành theo tháng |
| `POST` | `/api/payroll/calculate` | 🔒 | Tự tạm tính phiếu lương tháng từ sản lượng công đoạn + OT + lương/phụ cấp nhân viên |
| `PUT` | `/api/payroll/:id` | 🔒 | Chỉnh sửa khoản lương / thưởng / khấu trừ trên phiếu lương |
| `POST` | `/api/payroll/publish` | 🔒 | Phát hành & gửi thông báo phiếu lương tháng (In-app + Push) tới nhân viên |
| `GET` | `/api/payroll/export.xlsx` | 🔒 | Xuất bảng lương tháng ra file Excel .xlsx |
| `GET` | `/api/payroll/my` | 🔒 | Danh sách các kỳ phiếu lương đã phát hành của bản thân (ẩn số tiền cho tới khi nhập PIN) |
| `POST` | `/api/payroll/my/:id/unlock` | 🔒 | Nhập mã PIN 4 số để mở xem chi tiết số tiền & bảng kê sản lượng của phiếu lương |
| `POST` | `/api/payroll/my/:id/confirm` | 🔒 | Nhân viên xác nhận phiếu lương hoặc gửi thắc mắc cho Nhân sự/Kế toán |
