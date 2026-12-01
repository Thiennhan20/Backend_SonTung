# Báo cáo test tải — 1000 người dùng cùng lúc

**Kết luận ngắn:** với **1000** và cả **2000** người dùng đồng thời, backend **không có request nào lỗi, không timeout, không mất dữ liệu**. Các chốt chặn nghiệp vụ (chống quét trùng, số phiếu không trùng, số đếm bộ phận) **đúng tuyệt đối**, và server vẫn chạy bình thường sau test.

- Ngày chạy: 18/11/2026 · Script: [`backend/loadtest/run.ts`](../backend/loadtest/run.ts) · Lệnh: `npm run loadtest`
- Máy: **laptop** Intel Core i5-11400H (6 nhân / 12 luồng), RAM 8 GB, Windows 11, Node 24.22.3, PostgreSQL 18.7
- Server: 4 tiến trình (`WEB_CONCURRENCY=4`), mỗi tiến trình 20 kết nối CSDL.
- ⚠️ Máy tạo tải chạy **trên cùng laptop** với server và CSDL (tranh CPU với nhau). Trên máy chủ riêng, số liệu sẽ tốt hơn.

## Kết quả — 1000 người dùng

| # | Kịch bản (mô phỏng đời thực) | Kết quả | Thời gian phản hồi |
|:-:|---|---|---|
| 1 | **1000 người bấm "Đăng nhập" trong cùng 1 giây** | ✅ 1000/1000 thành công | xong cả 1000 người trong 14,3 s (p50 7,5 s) |
| 2 | **1000 người dùng app liên tục 30 giây** (hồ sơ, thực đơn, thẻ QR, danh sách OT, màn khởi động) | ✅ 58.548 request, **0 lỗi, 0 timeout** · **~1.950 request/giây** | p50 **0,43 s** · p90 0,94 s · p99 1,18 s |
| 3 | **Giờ cơm cao điểm**: 1000 người được quét thẻ cùng lúc | ✅ đúng 1000 lượt hợp lệ, số đếm bộ phận tăng đúng 1000 | xong cả 1000 lượt trong **0,86 s** (p95 0,79 s) |
| 4 | **Chống gian lận**: 1 thẻ bị quét 1000 lần cùng lúc | ✅ **đúng 1** lượt hợp lệ, 999 lượt báo "QUÉT TRÙNG" | p95 1,1 s |
| 5 | 1000 người cùng đặt món | ✅ 1000/1000 | p50 0,53 s · max 0,68 s |
| 6 | Lập 200 phiếu tăng ca đồng thời (5 công nhân/phiếu) | ✅ 200/200, **số phiếu không trùng** | p50 0,42 s · max 0,68 s |
| — | Server sau test | ✅ vẫn hoạt động bình thường | |

## Kiểm tra thêm — 2000 người dùng (gấp đôi)

| Kịch bản | Kết quả |
|---|---|
| 2000 người đăng nhập cùng lúc | ✅ 2000/2000 (xong trong 28,9 s) |
| 2000 người dùng app liên tục | ✅ 38.730 request, **0 lỗi** · ~1.940 req/s · p50 0,95 s · p99 3,6 s |
| 2000 lượt quét cùng lúc | ✅ đúng 2000 hợp lệ, xong trong 2,0 s |
| 1 thẻ quét 2000 lần cùng lúc | ✅ đúng 1 hợp lệ |
| 2000 người cùng đặt món | ✅ 2000/2000, max 1,0 s |

## Hiểu số liệu thế nào?

- **Kịch bản 2 nặng hơn đời thực rất nhiều**: 1000 kết nối gọi API **liên tục không nghỉ**, tương đương mỗi người bấm ~2 lần/giây suốt 30 giây. Người dùng thật bấm vài giây mới 1 lần, nên app sẽ nhanh hơn số liệu này.
- **Đăng nhập cố ý chậm** (mỗi lần kiểm tra mật khẩu tốn ~50 ms CPU, thuật toán scrypt) để kẻ gian không dò được mật khẩu. Thực tế mỗi người chỉ đăng nhập **1 lần, nhớ 30 ngày**; 1000 người cùng bấm trong 1 giây gần như không xảy ra, và kể cả vậy vẫn thành công 100%.
- **Quầy quét** là điểm nóng nhất (giờ cơm): 1000 lượt quét đồng thời xử lý xong dưới 1 giây. Thực tế 3 quầy quét chừng 1–3 lượt/giây/quầy, nên dư tải hơn 100 lần.

## Những gì đã tối ưu để đạt kết quả trên

| Vấn đề phát hiện khi test | Cách xử lý | Hiệu quả |
|---|---|---|
| Đọc chỉ ~550 req/s, p99 8,4 s | Dùng *prepared statement* cho truy vấn nóng (kiểm tra phiên, thực đơn, suất ăn); `/auth/me` bỏ truy vấn thừa | |
| Màn khởi động `/bootstrap` chạy ~12 truy vấn nối tiếp | Chạy song song; công nhân không nhận danh sách toàn bộ nhân viên (vừa nhanh vừa **không lộ mã thẻ RFID**) | |
| 8/1000 lượt đăng nhập lỗi do CSDL mở kết nối mới quá chậm khi CPU bận | Mở sẵn & giữ toàn bộ kết nối CSDL khi server khởi động (*warm pool*) | 0 lỗi |
| | **Tổng cộng** | **~1.950 req/s (gấp 3,5 lần)**, p99 từ 8,4 s → **1,2 s** |

Các chốt chặn **an toàn khi đồng thời** nằm trong CSDL, không phụ thuộc may rủi:
- Quét trùng: *unique index* `(employee_code, service_date, shift_id) WHERE status='valid'` + `INSERT ... ON CONFLICT DO NOTHING`.
- Số phiếu OT: `SEQUENCE ot_numeric_seq`.
- Số đếm bộ phận: `UPDATE ... SET scanned_count = scanned_count + 1` trong cùng giao dịch với lượt quét.
- Sửa/duyệt phiếu: khóa dòng `SELECT ... FOR UPDATE` → 2 người duyệt cùng lúc không ghi đè nhau.

## Tự chạy lại

```powershell
cd backend
npm run loadtest                                   # 1000 user, 4 tiến trình, 30 s
npm run loadtest -- --users 2000 --duration 20     # 2000 user
npm run loadtest -- --workers 6 --pool 20          # đổi số tiến trình / kết nối CSDL
npm run loadtest -- --url http://192.168.1.10:4000 # bắn vào server đang chạy sẵn (không reset dữ liệu)
```

⚠️ Khi không dùng `--url`, script **xóa và nạp lại dữ liệu mẫu** của CSDL trong `DATABASE_URL` (chỉ chạy trên CSDL dev). Kết quả chi tiết lưu ở `backend/loadtest/results/latest.json`.

## Khuyến nghị khi chạy thật

- Máy chủ 4 nhân / 8 GB RAM là đủ cho ~1000–2000 người; đặt `WEB_CONCURRENCY` = số nhân CPU − 1.
- `max_connections` của PostgreSQL ≥ `WEB_CONCURRENCY × DB_POOL_MAX + 20`.
- Đặt PostgreSQL và backend cùng máy hoặc cùng mạng LAN để độ trễ thấp.
