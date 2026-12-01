# Cài đặt & chạy backend

Áp dụng cho Windows (máy dev của team). macOS/Linux làm tương tự, đổi lệnh `copy` → `cp`.

## 1. Cần cài gì

| Phần mềm | Phiên bản | Ghi chú |
|---|---|---|
| **Node.js** | **22 trở lên** (khuyên dùng **24 LTS**) | Node 20 đã hết hỗ trợ (04/2026) và **không chạy được** một số thư viện. Kiểm tra: `node -v` |
| **PostgreSQL** | 16 trở lên (khuyên dùng **18**) | Miễn phí, mã nguồn mở. Cài bằng Docker (cách A) hoặc cài thẳng (cách B) |
| Git | bất kỳ | |

> Muốn để mọi thứ ở ổ D/E cho đỡ đầy ổ C: chọn thư mục cài ở ổ đó, và chạy `npm config set cache E:\npm-cache` để cache npm cũng ở ổ E.

## 2. Bật PostgreSQL

### Cách A — Docker (dễ nhất)
```powershell
cd backend
docker compose up -d
```
Tạo sẵn 2 CSDL `son_tung_portal` (dev) và `son_tung_portal_test` (cho `npm test`) ở cổng **5433**, user `portal` / mật khẩu `portal_dev`. Giữ nguyên `DATABASE_URL` trong `.env.example` là chạy được.

### Cách B — Cài thẳng PostgreSQL (không cần Docker)
1. Tải bản zip "binaries" PostgreSQL 18 cho Windows (trang tải chính thức của PostgreSQL → EDB binaries), giải nén, VD vào `E:\dev\pgsql18`.
2. Tạo cụm dữ liệu & bật (PowerShell):
   ```powershell
   E:\dev\pgsql18\bin\initdb.exe -D E:\dev\pgdata\portal -U postgres -W -E UTF8 --locale=C
   powershell -ExecutionPolicy Bypass -File backend\scripts\db-start.ps1 -PgHome E:\dev\pgsql18 -DataDir E:\dev\pgdata\portal
   ```
3. Tạo user + 2 CSDL (thay `<mat-khau>`):
   ```powershell
   E:\dev\pgsql18\bin\psql.exe -h localhost -p 5433 -U postgres -c "CREATE ROLE portal LOGIN PASSWORD '<mat-khau>';"
   E:\dev\pgsql18\bin\psql.exe -h localhost -p 5433 -U postgres -c "CREATE DATABASE son_tung_portal OWNER portal;"
   E:\dev\pgsql18\bin\psql.exe -h localhost -p 5433 -U postgres -c "CREATE DATABASE son_tung_portal_test OWNER portal;"
   ```
4. Mỗi lần mở máy: chạy lại `scripts\db-start.ps1` (tắt: `scripts\db-stop.ps1`).

> Đã cài bằng bộ cài `.exe` của EDB (chạy như Windows Service, cổng 5432)? Vẫn dùng được, chỉ cần sửa cổng trong `DATABASE_URL` thành `5432`.

## 3. Cấu hình

```powershell
cd backend
npm install
copy .env.example .env
```
Mở `.env`, sửa:
- `DATABASE_URL`, `TEST_DATABASE_URL` cho khớp user/mật khẩu/cổng của bạn.
- `JWT_SECRET`: tạo chuỗi ngẫu nhiên:
  ```powershell
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
  ```
Ý nghĩa từng dòng có ghi chú ngay trong `.env.example`.

## 4. Tạo bảng & dữ liệu mẫu

```powershell
npm run db:reset      # tạo bảng (migration) + nạp dữ liệu mẫu của HÔM NAY
```
Chỉ tạo/cập nhật bảng mà **không xóa dữ liệu**: `npm run db:migrate`.

## 5. Chạy

```powershell
npm run dev           # chế độ dev, sửa code tự khởi động lại
```
- API: http://localhost:4000/api — kiểm tra: http://localhost:4000/api/health
- **Swagger (thử API bằng trình duyệt)**: http://localhost:4000/docs → bấm **Authorize**, dán token lấy từ `POST /api/auth/login`.

Các lệnh khác:

| Lệnh | Làm gì |
|---|---|
| `npm test` | Chạy 76 kịch bản kiểm thử E2E (dùng `TEST_DATABASE_URL`, tự xóa/nạp lại dữ liệu) |
| `npm run typecheck` | Kiểm tra lỗi kiểu TypeScript |
| `npm run build` rồi `npm start` | Biên dịch & chạy bản production (`dist/`) |
| `npm run loadtest` | Test tải 1000 người dùng (xem [LOAD_TEST.md](LOAD_TEST.md)). ⚠️ Xóa dữ liệu CSDL dev |
| `npm run docs:api` | Sinh lại [API_ENDPOINTS.md](API_ENDPOINTS.md) sau khi thêm/sửa API |

## 6. Cho điện thoại thật gọi vào backend

1. Máy tính và điện thoại **cùng một mạng Wi-Fi**.
2. `HOST=0.0.0.0` trong `.env` (mặc định đã vậy).
3. Lấy IP máy: `ipconfig` → dòng **IPv4 Address** (VD `192.168.1.25`).
4. Mở cổng 4000 trên Windows Firewall (PowerShell **Run as Administrator**, chạy 1 lần):
   ```powershell
   New-NetFirewallRule -DisplayName "Son Tung Portal API 4000" -Direction Inbound -Protocol TCP -LocalPort 4000 -Action Allow -Profile Private
   ```
5. Trên điện thoại mở `http://192.168.1.25:4000/api/health` bằng trình duyệt → thấy `ok` là app gọi được.

## 7. Chạy thật cho công ty (production) — checklist

- [ ] `NODE_ENV=production`, **`ALLOW_TEST_MODE=false`** (tắt quick-login, Test Lab, reset).
- [ ] `JWT_SECRET` dài, ngẫu nhiên, khác máy dev. Mật khẩu CSDL mạnh.
- [ ] `CORS_ORIGIN` = đúng domain web (nếu có web), không để `*`.
- [ ] `WEB_CONCURRENCY=4` (hoặc bằng số nhân CPU − 2) cho ~1000 người dùng.
- [ ] Chạy sau HTTPS (Nginx/Caddy reverse proxy) — không gửi mật khẩu qua `http` ngoài mạng nội bộ.
- [ ] Giữ `FORCE_PASSWORD_CHANGE=true` (mặc định): nhân viên do Nhân sự tạo / vừa được đặt lại mật khẩu **bắt buộc đổi mật khẩu** ở lần đăng nhập đầu. Tài khoản nạp từ dữ liệu mẫu không bị bắt — đừng dùng dữ liệu mẫu cho người thật.
- [ ] Khóa tạm khi sai mật khẩu: `LOGIN_MAX_FAILED=5`, `LOGIN_LOCK_MINUTES=5` (Nhân sự bấm "Đặt lại mật khẩu" là mở khóa ngay).
- [ ] Sao lưu CSDL hằng ngày: `pg_dump -Fc -h localhost -p 5433 -U portal son_tung_portal > backup_YYYYMMDD.dump`.
- [ ] Không chạy `npm run db:reset` / `npm run loadtest` trên CSDL thật (script tự từ chối khi `NODE_ENV=production`).
- [ ] Giữ process sống khi khởi động lại máy: dùng PM2 (`npm i -g pm2`, `pm2 start dist/server.js --name portal`) hoặc NSSM để chạy như Windows Service.

## 8. Lỗi hay gặp

| Lỗi | Cách sửa |
|---|---|
| `Thiếu DATABASE_URL` | Chưa tạo `.env` (bước 3) |
| `JWT_SECRET chưa đặt hoặc quá ngắn` | Đặt `JWT_SECRET` ≥ 16 ký tự |
| `ECONNREFUSED ...:5433` | PostgreSQL chưa chạy → `docker compose up -d` hoặc `scripts\db-start.ps1` |
| `password authentication failed` | Sai user/mật khẩu trong `DATABASE_URL` |
| `require() of ES Module ... not supported` / `Map.groupBy is not a function` | Node quá cũ → cài Node 22+/24 |
| `TEST_DATABASE_URL phải khác DATABASE_URL` | Tạo CSDL test riêng (bước 2) |
| Điện thoại không gọi được | Xem mục 6 (cùng Wi-Fi, firewall, dùng IP LAN chứ không phải `localhost`) |
| Máy ảo Android không gọi được `localhost` | Dùng `http://10.0.2.2:4000/api` |
