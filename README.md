# Backend — Sơn Tùng Portal API

Node.js 24 · TypeScript (ESM) · Fastify 5 · Zod 4 · PostgreSQL 18 (`pg`). Cài đặt chi tiết: [./docs/CAI_DAT.md](./docs/CAI_DAT.md).

## Lệnh

| Lệnh | Mô tả |
|---|---|
| `npm run dev` | Chạy dev (tự reload) — http://localhost:4000/api, Swagger `/docs` |
| `npm test` | 85 test E2E (CSDL `TEST_DATABASE_URL`, đồng hồ giả 18/11/2026 10:00 giờ VN) |
| `npm run typecheck` | Kiểm tra kiểu TypeScript |
| `npm run db:migrate` / `npm run db:reset` | Áp migration / xóa sạch + nạp dữ liệu mẫu (chỉ cho DB local/test, tự khóa với DB online) |
| `npm run build` + `npm start` | Biên dịch và chạy production từ `dist/` |
| `npm run loadtest` | Test tải ([./docs/LOAD_TEST.md](./docs/LOAD_TEST.md)) |
| `npm run docs:api` | Sinh lại `docs/API_ENDPOINTS.md` từ Swagger |

## Triển khai Cloud (Aiven PostgreSQL + Render / Railway / VPS)

Khi deploy lên server online, cấu hình các biến môi trường chính trong `.env` (tham khảo `.env.example`):

- `DATABASE_URL`: chuỗi kết nối PostgreSQL Online có `?sslmode=require` (ví dụ Aiven, Neon, Supabase, Render).
- `JWT_SECRET`: chuỗi bí mật ngẫu nhiên tối thiểu 16 ký tự.
- `ALLOW_TEST_MODE=false`: tắt toàn bộ API test nhanh (`quick-login`, `test-mode`, `reset`).
- `AUTO_MIGRATE=true`: tự áp các migration chưa chạy (`migrations/001` – `005`) khi khởi động.
- `CORS_ORIGIN`: domain Web/Frontend được phép gọi API (hoặc `*` nếu chỉ dùng app mobile / cấu hình sau).

Chạy build và khởi động bản production:

```powershell
npm run build
npm start
```

## Kiến trúc

```text
src/
├─ server.ts         Khởi động: migrate, cluster nhiều tiến trình (WEB_CONCURRENCY), warm pool CSDL
├─ app.ts            buildApp(): CORS, JWT, rate-limit, Swagger, xác thực, phân quyền, định dạng lỗi
├─ config.ts         Đọc .env (mọi tùy chọn có ghi chú trong .env.example)
├─ db.ts             Pool PostgreSQL (SSL cloud, múi giờ Asia/Ho_Chi_Minh), tx() giao dịch, warmPool()
├─ schemas.ts        Kiểu Zod dùng chung + thông báo lỗi tiếng Việt
├─ lib/
│  ├─ rbac.ts        ★ NGUỒN DUY NHẤT về 12 quyền, nhãn tiếng Việt, 4 vai trò, quyền dự phòng
│  ├─ time.ts        Tính giờ Việt Nam (không phụ thuộc múi giờ máy chủ)
│  ├─ password.ts    Băm scrypt cho mật khẩu & PIN
│  └─ errors.ts      AppError + badRequest/forbidden/notFound/conflict/unprocessable
├─ services/         org.ts · meals.ts · ot.ts · notifications.ts · excel-employees.ts
├─ routes/           auth.ts · meals.ts · ot.ts · admin.ts · notifications.ts · production.ts · payroll.ts · system.ts
├─ seed/             data.ts · reset.ts · migrate.ts (dùng cho test E2E & khởi tạo DB test)
└─ scripts/          migrate.ts · reset.ts (CLI)
```

### Xác thực & phân quyền
- `POST /api/auth/login` tạo 1 dòng trong `sessions` và trả JWT chứa `sid` (id phiên).
- Mỗi request có token: `app.authenticate` chạy **1 câu SQL** (`loadAuth`) lấy phiên + **quyền hiệu lực** (UNION quyền của mọi chức vụ trong các phân công; chưa có phân công → quyền dự phòng theo `employees.role`). Vì tính lại mỗi request nên đăng xuất/thu hồi/đổi quyền có hiệu lực ngay.
- Chặn quyền ở route: `onRequest: [app.requirePerm('ot:create')]` (truyền nhiều quyền = có 1 trong các quyền là được). Lỗi 403 tự kèm tên quyền tiếng Việt.
- Route admin: `adminRoutes` tự gắn `requirePerm('admin:hr')` cho toàn bộ.

### Quy ước
- Lỗi: `throw unprocessable('MA_LOI', 'Câu tiếng Việt dễ hiểu')` → `{ ok:false, code, message, details }`. Danh sách mã lỗi: [./docs/HUONG_DAN_FRONTEND.md#5-xử-lý-lỗi](./docs/HUONG_DAN_FRONTEND.md#5-xử-lý-lỗi).
- Thao tác ghi nhiều bảng → bọc trong `tx(pool, async (c) => { ... })`; cần chống tranh chấp thì `SELECT ... FOR UPDATE`.
- Thao tác quan trọng → `audit(c, actorCode, 'nhom.hanh_dong', target, detail)`.
- Ngày dạng `YYYY-MM-DD` là **ngày giờ VN**; dùng `vnDateIso(clock())`, không dùng `new Date().toISOString().slice(0,10)` (lệch 7 giờ).
- Dùng `clock()` từ `app.deps` thay vì `new Date()` để test điều khiển được thời gian.
- Mã nhân viên/vị trí/chức vụ luôn **viết hoa** (schema `Code` tự chuyển).

### Thêm 1 API mới
1. Viết route trong `src/routes/<nhóm>.ts` với `schema` Zod (`body`/`querystring`/`params`) + `tags` + `summary` tiếng Việt + `security: auth`.
2. Gắn quyền bằng `onRequest: [app.requirePerm(...)]`.
3. Thêm test vào `test/e2e.test.ts` (helpers: `api(ctx, token)`, `login`, `setNow`).
4. `npm test` → `npm run docs:api` → commit.

### Thêm / đổi cột CSDL
Tạo file mới `migrations/<số>_ten_thay_doi.sql` (**không sửa file đã chạy**). `npm run db:migrate` hoặc khởi động server sẽ tự áp dụng file chưa chạy (bảng `schema_migrations`). Hiện có các migration `001` đến `005`.

### Thêm quyền mới
1. Thêm vào `PERMISSION_KEYS` + `PERMISSION_CATALOG` (nhãn & mô tả tiếng Việt dễ hiểu) trong `src/lib/rbac.ts`.
2. Gắn cho chức vụ mẫu trong `src/seed/data.ts` (nếu cần cho test).
3. Cập nhật [./docs/PHAN_QUYEN.md](./docs/PHAN_QUYEN.md).

## Mô hình dữ liệu (tóm tắt `migrations/001` – `005`)

| Nhóm | Bảng |
|---|---|
| Phân quyền | `permissions` (12 quyền + nhãn VN), `job_titles`, `job_title_permissions` |
| Tổ chức & Nhân sự | `work_positions`, `employees`, `employee_assignments`, `employee_transfers` |
| Phiên & Thông báo | `sessions`, `user_settings`, `push_tokens`, `announcements`, `announcement_reads` |
| Suất ăn | `daily_menus`, `shift_meal_plans`, `meal_selections`, `department_meal_stats`, `scan_logs` |
| Tăng ca | `ot_shift_presets`, `ot_orders` (+ sequence số phiếu), `ot_approval_steps`, `ot_workers` |
| Sản xuất & Lương | `production_operations`, `production_orders`, `production_logs`, `payslips` |
| Nhật ký | `audit_logs` |
