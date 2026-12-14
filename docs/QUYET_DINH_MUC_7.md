# Quyết định cho 7 điểm chênh lệch (mục 7 của BACKEND_TEST_SPEC.md)

Mỗi điểm ghi rõ backend **đã chọn làm gì**, **vì sao**, và **cách đổi** nếu team muốn khác.

| # | Vấn đề | Backend đã làm | Đổi bằng cách |
|:-:|---|---|---|
| 1 | Mật khẩu đăng nhập vs PIN ký OT | Thêm cột `password_hash` (seed `123456`) tách riêng với `pin_hash` (seed `1234`). Cả hai đều **băm scrypt**, không lưu chữ thường. Có `PATCH /api/auth/change-password`, `PATCH /api/auth/change-pin`, và Nhân sự có `POST /api/admin/employees/:code/reset-password`. Đăng nhập bị giới hạn 10 lần/phút/mã NV; **sai mật khẩu 5 lần liên tiếp → khóa tạm 5 phút** (423 `ACCOUNT_LOCKED`, đặt lại mật khẩu là mở khóa). NV mới / vừa đặt lại mật khẩu **phải đổi mật khẩu ở lần đầu** (`mustChangePassword`, các API khác trả 403 `PASSWORD_CHANGE_REQUIRED`); mật khẩu mới không được trùng mật khẩu cũ hay `123456`. | `LOGIN_RATE_LIMIT_PER_MINUTE`, `LOGIN_MAX_FAILED`, `LOGIN_LOCK_MINUTES`, `FORCE_PASSWORD_CHANGE` |
| 2 | Người duyệt cấp 2 (`E0025`), cấp 3 (`E0010`) & thứ tự duyệt | Thêm 2 tài khoản `E0025` Peng Yunjin (chức vụ **QL2**) và `E0010` Jiang QingYu (chức vụ **QL3**) ở vị trí Quản lý Điều hành Xưởng để đăng nhập duyệt thật. Mặc định **`flexible`** giống app demo (người có `ot:approve`/`admin:hr` hoặc đúng người được chỉ định duyệt được cấp bất kỳ chưa duyệt — đơn mẫu `#329` vẫn hợp lệ). Có sẵn chế độ **`strict`**: chỉ đúng người của cấp đó (hoặc `admin:hr`) và bắt buộc **1 → 2 → 3**. Mỗi bước lưu `approvedByCode` = ai thực sự bấm. | `OT_APPROVAL_MODE=strict` |
| 3 | Đồng bộ `DepartmentMealStats` & tên bộ phận có số thứ tự | Bảng `department_meal_stats` có 2 cột: `department_name` (khớp `work_positions.department`, VD `Xưởng Sản Xuất 1`) và `report_label` (hiển thị, VD `1. Xưởng Sản Xuất 1`). API trả `department` = nhãn báo cáo (đúng format spec) + `departmentName`. Số nền 800 suất giữ như seed; `scannedCount` tăng thật khi quét hợp lệ. Thêm **số liệu thật theo ca** tính từ `meal_selections` + `scan_logs`: `GET /api/meals/scan-summary` và `liveByShift` trong `GET /api/meals/report`. | — |
| 4 | Xóa/Tạm ngưng vị trí, sửa/xóa chức vụ, đổi chức vụ khi gán hàng loạt | Đã làm: `DELETE /api/admin/positions/:id` (chỉ khi không còn thành viên), Tạm ngưng = `PUT` với `isActive:false`; `PUT/DELETE /api/admin/job-titles/:id` (không xóa chức vụ gốc `isSystem` hoặc đang có người giữ); gán hàng loạt có thêm tùy chọn `updateExistingTitle:true` để đổi chức vụ người đã ở vị trí. | — |
| 5 | Quản lý thực đơn & hạn 08:15 khi sửa phiếu | `PUT /api/admin/menus/:date` (quyền `meal:report` hoặc `admin:hr`), tự cập nhật tên món trong các đăng ký đã có. `PUT /api/ot/orders/:id` **kiểm tra lại hạn 08:15** (đổi ngày về quá khứ quá hạn → `422`). | — |
| 6 | Kiểm tra PIN khi ký OT | Mặc định **`strict`**: PIN phải khớp PIN của **công nhân được ký** (kể cả khi tổ trưởng ký hộ — công nhân nhập PIN của mình trên máy tổ trưởng). PIN < 3 ký tự luôn bị từ chối (`PIN_INVALID`) như spec. | `PIN_CHECK=length` (chỉ cần ≥ 3 ký tự như app demo) |
| 7 | `authCode` / `authPassword` / `gesAccount` | Mặc định **chỉ lưu vào phiên** (bảng `sessions`), không bắt buộc. Bật kiểm tra thì `authCode` phải đúng mã công ty. | `REQUIRE_AUTH_CODE=true`, `COMPANY_AUTH_CODE=<ma-cong-ty>` |

## Bổ sung từ tài liệu Word & PDF của công ty

| Nguồn | Yêu cầu | Backend |
|---|---|---|
| Word – Hướng dẫn tăng ca (CUT) | Tìm phiếu theo **từ ngày / đến ngày / ca OT** | `GET /api/ot/orders?from=&to=&otShift=&group=&q=` |
| Word | "Chọn Ca có giờ kết thúc lớn hơn thời gian làm thực tế" | Chặn `422 OT_TIME_EXCEEDS_SHIFT` khi giờ làm kết thúc muộn hơn `endTime` của ca mẫu |
| Word | Chỉ sửa/xóa phiếu chưa duyệt; xóa có xác nhận | `409 OT_ALREADY_APPROVED`; phiếu đã duyệt chỉ `admin:hr` mới xóa được (để sửa sai sót); frontend hiện hộp xác nhận |
| Word | Tổ trưởng chọn công nhân theo tổ | `GET /api/ot/candidates?positionId=&q=` |
| PDF – Triển khai quẹt thẻ suất ăn | Đặt món theo tuần/tháng | `PUT /api/meals/selections/bulk` (tối đa 93 ca) |
| PDF | Không chọn → mặc định Món Mặn | Tự gán `savory1` ở Quầy 1 |
| PDF | 3 quầy: Mặn / Bún / Chay, quét sai quầy | `counter` trong `POST /api/meals/scan` → `wrong_counter` |
| PDF | Bảng đếm lùi tại quầy (đã nhận / còn lại theo món) | `GET /api/meals/scan-summary` |
| PDF | Báo cáo theo bộ phận, xuất Excel | `GET /api/meals/report`, `GET /api/meals/report/export.csv` (UTF-8 BOM cho Excel) |
| PDF | Đối chiếu người đăng ký mà không nhận | `GET /api/meals/report/no-shows` |
| PDF | Quy mô ~800 suất/ngày | Đã test tải 1000–2000 người dùng đồng thời ([LOAD_TEST.md](LOAD_TEST.md)) |

## Bổ sung về bảo mật (không có trong spec)

- Token đăng nhập gắn với **phiên trong CSDL**: đăng xuất / đặt lại mật khẩu là **thu hồi ngay** (token cũ hết tác dụng).
- Quyền tính lại ở **mỗi request** → bật/tắt quyền có hiệu lực ngay, không cần đăng nhập lại.
- `/api/bootstrap` **không gửi mã thẻ RFID** của người khác cho công nhân thường (tránh làm giả QR).
- API test (`quick-login`, `test-mode`, `test/reset`) bị khóa khi `ALLOW_TEST_MODE=false`.
- Nhật ký thao tác `audit_logs` cho mọi thay đổi quan trọng: `GET /api/admin/audit-logs`.
