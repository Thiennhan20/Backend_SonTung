# PHÂN QUYỀN — Ai được làm gì trên app Sơn Tùng Portal

> Tài liệu này viết cho **mọi người đọc là hiểu**, kể cả cô chú lớn tuổi không rành máy tính.
> Người làm giao diện dùng đúng các tên tiếng Việt in đậm dưới đây để hiển thị trên app.

---

## 1. Hiểu trong 30 giây

- Mỗi người có **1 hoặc nhiều Chức vụ** (ví dụ: Công nhân, Tổ trưởng, Quản lý duyệt…).
- Mỗi Chức vụ được bật sẵn **một vài "Quyền"** — giống như được phát **chìa khóa** mở từng cửa.
- Ai giữ nhiều chức vụ thì **được cộng gộp hết** chìa khóa của các chức vụ đó.
- Chỉ **Phòng Nhân sự** mới được phát thêm hoặc thu lại chìa khóa.

---

## 2. Bảy chìa khóa (7 quyền) trong hệ thống

| # | Tên hiển thị trên app | Được làm gì (nói đơn giản) | Mã kỹ thuật |
|:-:|---|---|---|
| 1 | 🍚 **Đặt cơm & thẻ QR** | Chọn món ăn cho **chính mình** (phải chọn trước giờ ăn **2 ngày = 48 tiếng**) và mở **mã QR** để đưa nhà ăn quét. | `meal:order` |
| 2 | 📷 **Đứng quầy quét thẻ** | Cầm máy quét ở nhà ăn, quét thẻ/QR của công nhân để **xác nhận đã phát cơm**. Ai quét lần 2 sẽ bị báo **"QUÉT TRÙNG"**. | `meal:scan` |
| 3 | 📊 **Báo cơm & báo cáo nhà ăn** | Nhập **số suất cơm** mỗi ca cho bếp nấu, **sửa thực đơn**, xem và **tải báo cáo Excel**, xem ai đăng ký mà chưa đến lấy cơm. | `meal:report` |
| 4 | 👀 **Xem & ký phiếu tăng ca** | Xem phiếu tăng ca **có tên mình** và **ký xác nhận** bằng mã PIN 4 số. | `ot:view` |
| 5 | 📝 **Lập phiếu tăng ca** | Tổ trưởng **lập, sửa, xóa** phiếu tăng ca cho tổ; **ký hộ** công nhân trong tổ; xem **tất cả** phiếu. | `ot:create` |
| 6 | ✅ **Duyệt phiếu tăng ca** | Quản lý **bấm duyệt** phiếu. Mỗi phiếu có **3 cấp duyệt**; đủ 3 cấp thì phiếu thành **"Đã duyệt"**. | `ot:approve` |
| 7 | 🛡️ **Quản trị nhân sự** | Thêm/sửa/xóa **nhân viên, vị trí, chức vụ** và **phát chìa khóa** (bật/tắt quyền). App hiện thêm tab **"Nhân sự"**. | `admin:hr` |

---

## 3. Bốn vai trò — để biết "tôi thuộc nhóm nào"

App tự xếp mỗi người vào **1 vai trò** dựa trên chìa khóa cao nhất họ có:

| Vai trò hiển thị | Khi nào | Nói đơn giản |
|---|---|---|
| 👷 **Công nhân / Nhân viên** | Không có quyền 5, 6, 7 | Đặt cơm cho mình, xem và ký phiếu tăng ca của mình. |
| 🧑‍🏭 **Tổ trưởng** | Có quyền 5 (Lập phiếu tăng ca) | Như công nhân, **thêm** lập phiếu tăng ca cho tổ. |
| 👔 **Quản lý duyệt** | Có quyền 6 (Duyệt phiếu tăng ca) | Duyệt phiếu tăng ca, xem toàn bộ phiếu. |
| 🛡️ **Quản trị / Nhân sự** | Có quyền 7 (Quản trị nhân sự) | Quản lý toàn bộ hệ thống. |

> Thứ tự ưu tiên: **Quản trị** > **Quản lý duyệt** > **Tổ trưởng** > **Công nhân**.

---

## 4. Bảng Chức vụ × Quyền (dữ liệu mẫu ban đầu)

✅ = có chìa khóa · ➖ = không có

| Chức vụ (mã) | 🍚 Đặt cơm | 📷 Quét thẻ | 📊 Báo cơm | 👀 Xem & ký OT | 📝 Lập OT | ✅ Duyệt OT | 🛡️ Nhân sự | Vai trò |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|---|
| Công nhân / Nhân viên (`CN`) | ✅ | ➖ | ➖ | ✅ | ➖ | ➖ | ➖ | Công nhân |
| Kiêm nhiệm An toàn & Hỗ trợ (`ATV`) | ✅ | ➖ | ➖ | ✅ | ➖ | ➖ | ➖ | Công nhân |
| Tổ trưởng sản xuất (`TT`) | ✅ | ➖ | ➖ | ✅ | ✅ | ➖ | ➖ | Tổ trưởng |
| Quản lý duyệt cấp 1 (`QL1`) | ✅ | ➖ | ➖ | ✅ | ➖ | ✅ | ➖ | Quản lý duyệt |
| Quản lý duyệt cấp 2 (`QL2`) | ✅ | ➖ | ➖ | ✅ | ➖ | ✅ | ➖ | Quản lý duyệt |
| Ban Giám đốc duyệt cấp 3 (`QL3`) | ✅ | ➖ | ➖ | ✅ | ➖ | ✅ | ➖ | Quản lý duyệt |
| Nhân sự Báo cơm & Quầy bếp (`NS_BEP`) | ✅ | ✅ | ✅ | ✅ | ➖ | ➖ | ➖ | Công nhân* |
| Quản trị Nhân sự & Toàn hệ thống (`ADMIN`) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | Quản trị |

\* Chức vụ `NS_BEP` có vai trò nền là "admin" trong dữ liệu gốc, nhưng vì **không có chìa khóa "Quản trị nhân sự"** nên app xếp vào nhóm thấp hơn và **không vào được tab Nhân sự**. Đây là chủ ý: nhân viên bếp chỉ lo việc nhà ăn.

> Bảng này có thể thay đổi khi Nhân sự bật/tắt quyền. Bảng **đang áp dụng thật** luôn xem được trên app qua API `GET /api/rbac/matrix`.

---

## 5. Ví dụ người thật trong dữ liệu mẫu

| Mã NV | Họ tên | Chức vụ đang giữ | Được làm |
|---|---|---|---|
| `ST0108` | Nguyễn Văn An | Công nhân (May chuyền 01) | Đặt cơm, xem & ký phiếu OT có tên mình |
| `20071311` | Nguyễn Thị Thái | Tổ trưởng ở **2 vị trí** (Gerber ngày, Cắt ren) + An toàn viên ở KCS | Thêm: **lập phiếu tăng ca**. **Không** vào được tab Nhân sự |
| `20061501` (hoặc gõ `GES`) | Lê Xuân Hòa | Tổ trưởng ITD + Quản lý duyệt cấp 1 ở Bảo trì | **Cộng gộp**: vừa lập phiếu, vừa duyệt phiếu |
| `19072601` | Sái Quốc Phong | Quản lý duyệt cấp 1 | Duyệt phiếu (người duyệt cấp 1 mặc định) |
| `E0025` | Peng Yunjin | Quản lý duyệt cấp 2 | Duyệt phiếu (người duyệt cấp 2 mặc định) |
| `E0010` | Jiang QingYu | Ban Giám đốc duyệt cấp 3 | Duyệt phiếu (người duyệt cấp 3 mặc định) |
| `ADMIN` | Trần Minh Tâm | Quản trị toàn hệ thống | Làm được **tất cả** |

Mật khẩu mẫu của mọi người: **`123456`** · Mã PIN ký tăng ca: **`1234`**.

---

## 6. Những "luật cứng" để bảo vệ hệ thống (không ai phá được)

1. **Không ai tự xóa được chính mình.**
2. **Mỗi nhân viên luôn phải có ít nhất 1 vị trí.** Muốn gỡ vị trí cuối cùng, phải thêm vị trí khác trước.
3. **Không được tắt quyền "Quản trị nhân sự" trên chức vụ Quản trị gốc** — nếu tắt sẽ không còn ai quản lý hệ thống.
4. **Chức vụ gốc** (Công nhân, Quản trị) **không xóa được**. Chức vụ đang có người giữ cũng không xóa được.
5. **Vị trí còn người** không xóa được (có thể bấm "Tạm ngưng").
6. Phiếu tăng ca **đã duyệt xong** thì **không sửa được**; chỉ Quản trị nhân sự mới xóa được.
7. Mọi thao tác quan trọng (thêm/xóa người, bật/tắt quyền, duyệt phiếu…) đều được **ghi nhật ký**: ai làm, lúc nào.

---

## 7. Khi bị báo "Bạn chưa được cấp quyền…"

App sẽ hiện câu tiếng Việt, ví dụ:

> *Bạn chưa được cấp quyền "Đứng quầy quét thẻ" (meal:scan). Vui lòng liên hệ bộ phận Nhân sự.*

Nghĩa là chức vụ của bạn chưa có chìa khóa đó. **Liên hệ Phòng Nhân sự** để được bật thêm — có hiệu lực **ngay lập tức**, không cần đăng nhập lại.

---

## 8. Dành cho người làm giao diện (frontend)

- Lấy danh sách quyền của người đang đăng nhập từ `permissions` (mảng mã) hoặc `permissionDetails` (có sẵn `labelVi`, `descriptionVi`, `granted`) trong `POST /api/auth/login`, `GET /api/auth/me`, `GET /api/bootstrap`.
- **Ẩn/hiện tab theo quyền**, không theo vai trò:
  - Tab **Suất ăn**: `meal:order` · Màn **Quầy quét**: `meal:scan` · Màn **Báo cơm/Báo cáo**: `meal:report`
  - Tab **Tăng ca**: `ot:view` · Nút **Lập phiếu / Sửa / Xóa**: `ot:create` · Nút **Duyệt**: `ot:approve`
  - Tab **Nhân sự** (tab thứ 5): `admin:hr`
- Hiển thị vai trò bằng `roleLabel` (ví dụ "Tổ trưởng"), không hiển thị mã kỹ thuật cho người dùng.
- Ẩn nút chỉ để giao diện gọn; **backend luôn kiểm tra lại quyền** ở mọi API, nên không lo bị lách.
