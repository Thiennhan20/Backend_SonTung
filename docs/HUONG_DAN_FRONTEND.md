# Hướng dẫn dựng giao diện theo API

Tài liệu cho người làm app (Expo/React Native theo spec, hoặc Flutter). Đọc xong là gọi được toàn bộ API.

**Mục lục**
1. [Chạy backend trên máy mình](#1-chạy-backend-trên-máy-mình)
2. [Địa chỉ API theo từng cách chạy app](#2-địa-chỉ-api-theo-từng-cách-chạy-app)
3. [Đăng nhập & giữ phiên](#3-đăng-nhập--giữ-phiên)
4. [Mẫu code gọi API (Expo / Flutter)](#4-mẫu-code-gọi-api)
5. [Xử lý lỗi — bảng mã lỗi](#5-xử-lý-lỗi)
6. [Ẩn/hiện màn hình theo quyền](#6-ẩnhiện-màn-hình-theo-quyền)
7. [Từng màn hình gọi API nào](#7-từng-màn-hình-gọi-api-nào)
8. [Quy tắc nghiệp vụ frontend cần biết](#8-quy-tắc-nghiệp-vụ-frontend-cần-biết)
9. [Tài khoản test & Test Lab](#9-tài-khoản-test--test-lab)
10. [Checklist trước khi gộp code](#10-checklist)

Danh sách đầy đủ 57 API: [API_ENDPOINTS.md](API_ENDPOINTS.md) · Bấm thử trực tiếp: **http://localhost:4000/docs** (Swagger).

---

## 1. Chạy backend trên máy mình

Làm theo [CAI_DAT.md](CAI_DAT.md) (khoảng 10 phút). Tóm tắt:

```powershell
cd backend
npm install
copy .env.example .env      # rồi sửa DATABASE_URL, JWT_SECRET
npm run db:reset            # tạo bảng + nạp dữ liệu mẫu
npm run dev                 # chạy tại http://localhost:4000
```

Kiểm tra: mở http://localhost:4000/api/health → thấy `"status":"ok"` là được.

---

## 2. Địa chỉ API theo từng cách chạy app

| App chạy ở đâu | `API_BASE_URL` |
|---|---|
| Web preview (Expo web, Flutter web) trên cùng máy | `http://localhost:4000/api` |
| **Máy ảo Android** (Android Emulator) | `http://10.0.2.2:4000/api` |
| Máy ảo iOS (Simulator trên Mac) | `http://localhost:4000/api` |
| **Điện thoại thật** (Expo Go / app cài thật) cùng Wi-Fi | `http://<IP-LAN-của-máy-chạy-backend>:4000/api` |

Lấy IP LAN trên Windows: chạy `ipconfig`, xem dòng **IPv4 Address** của card Wi-Fi (VD `192.168.1.25`).
Điện thoại không gọi được? → Windows Firewall đang chặn cổng 4000, xem [CAI_DAT.md § Mở cổng cho điện thoại](CAI_DAT.md#6-cho-điện-thoại-thật-gọi-vào-backend).

> Đặt `API_BASE_URL` trong biến môi trường của app (Expo: `EXPO_PUBLIC_API_URL` trong `.env`; Flutter: `--dart-define=API_URL=...`), **đừng viết cứng** trong code.

---

## 3. Đăng nhập & giữ phiên

```
POST /api/auth/login   { "identifier": "20071311", "password": "123456" }
```

- `identifier` không phân biệt hoa/thường, tự bỏ khoảng trắng. Gõ `GES` = tài khoản `20061501`.
- Các trường tùy chọn của màn Login mở rộng: `authCode`, `authPassword`, `gesAccount`, `deviceId`, `rememberMe` (mặc định `true` = nhớ 30 ngày; `false` = 12 giờ).

Phản hồi (rút gọn):

```json
{
  "ok": true,
  "token": "eyJhbGciOi...",
  "mustChangePassword": false,
  "session": { "employeeCode": "20071311", "activePositionId": "pos-gerber-day", "themePreference": "system", "bypassTimeLock": false, "...": "..." },
  "employee": { "code": "20071311", "name": "Nguyễn Thị Thái", "department": "Xưởng Sản Xuất 1", "team": "Vị trí Cắt Gerber ngày", "title": "Tổ trưởng sản xuất", "cardUid": "4904592011", "defaultShift": "noon" },
  "assignments": [ { "id": "asg-2", "isPrimary": true, "position": { "...": "..." }, "title": { "...": "..." } } ],
  "permissions": ["meal:order", "ot:view", "ot:create"],
  "effectiveRole": "cut_leader",
  "roleLabel": "Tổ trưởng",
  "permissionDetails": [ { "key": "meal:order", "labelVi": "Đặt cơm & thẻ QR", "descriptionVi": "..." } ]
}
```

**Quy trình chuẩn:**

1. Đăng nhập → lưu `token` vào **bộ nhớ an toàn** (Expo: `expo-secure-store`; Flutter: `flutter_secure_storage`). **Không** lưu vào AsyncStorage/SharedPreferences thường.
   - Nếu `mustChangePassword: true` (nhân viên mới hoặc vừa được Nhân sự đặt lại mật khẩu) → **chuyển ngay sang màn "Đổi mật khẩu"**, không cho thoát ra. Lúc này mọi API khác trả `403 PASSWORD_CHANGE_REQUIRED`; chỉ gọi được `GET /api/auth/me`, `PATCH /api/auth/change-password`, `POST /api/auth/logout`. Đổi xong dùng tiếp **cùng token**, không cần đăng nhập lại.
   - Nhận `423 ACCOUNT_LOCKED` → hiện `message` (đã ghi số phút phải chờ, `details.minutes`), khóa nút Đăng nhập trong thời gian đó.
2. Mọi request sau gửi header `Authorization: Bearer <token>`.
3. Mở app → nếu có token thì gọi `GET /api/bootstrap` để lấy toàn bộ dữ liệu màn hình đầu. Nhận `401` → xóa token, về màn Login. Nhận `403 PASSWORD_CHANGE_REQUIRED` → mở màn Đổi mật khẩu.
4. Đăng xuất: `POST /api/auth/logout` rồi xóa token.
5. Sau khi người dùng đổi vị trí / được cấp thêm quyền: gọi lại `GET /api/auth/me` (quyền có hiệu lực ngay, **không cần đăng nhập lại**).

---

## 4. Mẫu code gọi API

### 4.1. Expo / React Native (TypeScript)

```ts
// src/core/api/client.ts
import * as SecureStore from 'expo-secure-store';

const BASE = process.env.EXPO_PUBLIC_API_URL ?? 'http://10.0.2.2:4000/api';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const token = await SecureStore.getItemAsync('token');
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Không kết nối được máy chủ. Kiểm tra Wi-Fi hoặc địa chỉ server.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) await SecureStore.deleteItemAsync('token'); // → điều hướng về Login
    throw new ApiError(res.status, data.code ?? 'ERROR', data.message ?? 'Có lỗi xảy ra', data.details);
  }
  return data as T;
}

// Ví dụ dùng
export const login = async (identifier: string, password: string) => {
  const r = await api('POST', '/auth/login', { identifier, password });
  await SecureStore.setItemAsync('token', r.token);
  return r;
};
export const bootstrap = () => api('GET', '/bootstrap');
export const chooseMeal = (date: string, shiftId: 'noon' | 'afternoon' | 'night', category: string) =>
  api('PUT', '/meals/selections', { date, shiftId, category });
```

Hiển thị lỗi: luôn dùng `error.message` (đã là tiếng Việt, câu dễ hiểu) — **không** tự viết lại câu lỗi.

### 4.2. Flutter (Dart, gói `http` + `flutter_secure_storage`)

```dart
// lib/core/api_client.dart
import 'dart:convert';
import 'package:http/http.dart' as http;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

const base = String.fromEnvironment('API_URL', defaultValue: 'http://10.0.2.2:4000/api');
const _storage = FlutterSecureStorage();

class ApiError implements Exception {
  final int status; final String code; final String message;
  ApiError(this.status, this.code, this.message);
  @override String toString() => message;
}

Future<dynamic> api(String method, String path, [Object? body]) async {
  final token = await _storage.read(key: 'token');
  final req = http.Request(method, Uri.parse('$base$path'))
    ..headers['Content-Type'] = 'application/json';
  if (token != null) req.headers['Authorization'] = 'Bearer $token';
  if (body != null) req.body = jsonEncode(body);
  final http.Response res;
  try {
    res = await http.Response.fromStream(await req.send());
  } catch (_) {
    throw ApiError(0, 'NETWORK', 'Không kết nối được máy chủ. Kiểm tra Wi-Fi hoặc địa chỉ server.');
  }
  final data = res.body.isEmpty ? {} : jsonDecode(utf8.decode(res.bodyBytes));
  if (res.statusCode >= 400) {
    if (res.statusCode == 401) await _storage.delete(key: 'token');
    throw ApiError(res.statusCode, data['code'] ?? 'ERROR', data['message'] ?? 'Có lỗi xảy ra');
  }
  return data;
}
```

Chạy Flutter trỏ vào backend: `flutter run --dart-define=API_URL=http://192.168.1.25:4000/api`.
Android chặn `http://` mặc định → thêm `android:usesCleartextTraffic="true"` vào `AndroidManifest.xml` (chỉ cho bản dev).

---

## 5. Xử lý lỗi

Mọi lỗi có cùng 1 dạng:

```json
{ "ok": false, "code": "MEAL_LOCKED_48H", "message": "Đã quá hạn đặt món cho Ca 1 · Ca Trưa ngày 2026-11-18. Phải đặt trước giờ ăn ít nhất 48 giờ (hạn chót: 2026-11-16 11:30).", "details": null }
```

- **`message`**: hiển thị thẳng cho người dùng (tiếng Việt).
- **`code`**: dùng trong code để rẽ nhánh (VD hiện nút "Mở Test Lab", tô đỏ ô PIN…).
- **`details`**: với lỗi `VALIDATION_ERROR` là danh sách `{ field, message }` để tô đỏ đúng ô nhập.

| HTTP | Ý nghĩa | Frontend nên làm |
|---|---|---|
| 400 | Dữ liệu gửi lên sai (thiếu ô, sai định dạng) | Tô đỏ ô theo `details[].field` |
| 401 | Chưa đăng nhập / phiên hết hạn / sai mật khẩu | Ở màn Login: báo lỗi. Ở màn khác: xóa token → về Login |
| 403 | Không có quyền · hoặc `PASSWORD_CHANGE_REQUIRED` | Hiện `message` (đã nêu tên quyền tiếng Việt); riêng `PASSWORD_CHANGE_REQUIRED` → mở màn Đổi mật khẩu |
| 404 | Không tìm thấy | Hiện `message`, quay lại danh sách |
| 409 | Trùng / xung đột (đã duyệt, đã tồn tại…) | Hiện `message`, tải lại dữ liệu |
| 422 | Vi phạm quy tắc nghiệp vụ (quá hạn 48h, quá 08:15, PIN sai…) | Hiện `message` |
| 423 | Tài khoản tạm khóa vì sai mật khẩu nhiều lần | Hiện `message`, chờ `details.minutes` phút |
| 429 | Thao tác quá nhanh (đăng nhập quá 10 lần/phút) | Báo chờ 1 phút |
| 500 | Lỗi máy chủ | Báo "thử lại", gửi ảnh chụp cho IT |

**Các `code` thường gặp:**

| code | HTTP | Khi nào |
|---|---|---|
| `EMPLOYEE_NOT_FOUND` | 401/404/422 | Sai mã nhân viên |
| `WRONG_PASSWORD` | 401 | Sai mật khẩu (đăng nhập; `message` báo còn mấy lần thử) · 400 khi đổi mật khẩu |
| `ACCOUNT_LOCKED` | 423 | Sai mật khẩu 5 lần liên tiếp → khóa tạm 5 phút (`details.lockedUntil`, `details.minutes`). Nhân sự đặt lại mật khẩu là mở khóa ngay |
| `PASSWORD_CHANGE_REQUIRED` | 403 | Chưa đổi mật khẩu lần đầu → mở màn Đổi mật khẩu |
| `NEW_PASSWORD_SAME` / `NEW_PASSWORD_DEFAULT` | 400 | Mật khẩu mới trùng mật khẩu cũ / trùng `123456` |
| `AUTH_REQUIRED` / `TOKEN_INVALID` / `SESSION_EXPIRED` | 401 | Thiếu / hỏng / hết hạn token → về Login |
| `PERMISSION_DENIED` | 403 | Chức vụ chưa có quyền |
| `VALIDATION_ERROR` | 400 | Thiếu/sai trường |
| `MEAL_LOCKED_48H` | 422 | Đặt/đổi/hủy món khi còn < 48 giờ |
| `MENU_NOT_FOUND` | 404 | Ngày chưa có thực đơn |
| `OT_DEADLINE_PASSED` | 422 | Phiếu OT ngày cũ, đã quá 08:15 sáng hôm sau |
| `OT_TIME_EXCEEDS_SHIFT` | 422 | Giờ làm kết thúc muộn hơn giờ kết thúc ca OT |
| `WORKER_NOT_FOUND` | 422 | Mã công nhân trong phiếu không tồn tại |
| `OT_ALREADY_APPROVED` | 409 | Sửa/xóa/ký phiếu đã duyệt |
| `LEVEL_ALREADY_APPROVED` | 409 | Cấp đó đã duyệt rồi |
| `CANNOT_APPROVE` | 403 | Không được duyệt cấp này (hoặc chưa tới lượt ở chế độ strict) |
| `PIN_INVALID` / `PIN_WRONG` | 422 | PIN < 3 ký tự / PIN không khớp |
| `CANNOT_SIGN_FOR_OTHERS` | 403 | Công nhân ký hộ người khác |
| `WORKER_NOT_IN_ORDER` | 404 | Ký cho người không có trong phiếu |
| `EMPLOYEE_CODE_EXISTS` / `CARD_UID_EXISTS` | 409 | Trùng mã NV / mã thẻ |
| `LAST_ASSIGNMENT` | 422 | Gỡ vị trí cuối cùng của nhân viên |
| `CANNOT_DELETE_SELF` | 409 | Tự xóa tài khoản đang đăng nhập |
| `PROTECTED_PERMISSION` / `PROTECTED_TITLE` | 422 | Tắt quyền gốc / xóa chức vụ gốc |
| `TITLE_IN_USE` / `POSITION_IN_USE` | 409 | Xóa chức vụ/vị trí còn người dùng |
| `ASSIGNMENT_EXISTS` / `POSITION_CODE_EXISTS` / `TITLE_CODE_EXISTS` | 409 | Trùng |
| `TEST_MODE_DISABLED` | 403 | Gọi API test khi server tắt chế độ test |
| `TOO_MANY_REQUESTS` | 429 | Đăng nhập quá 10 lần/phút |

---

## 6. Ẩn/hiện màn hình theo quyền

Dựa vào mảng `permissions` (đừng dựa vào `effectiveRole`). Bảng dễ hiểu cho người dùng: [PHAN_QUYEN.md](PHAN_QUYEN.md).

| Phần giao diện | Hiện khi có quyền |
|---|---|
| Tab **Suất ăn** (đặt món, thẻ QR) | `meal:order` |
| Màn **Quầy quét** | `meal:scan` |
| Màn **Báo cơm / Báo cáo / Sửa thực đơn** | `meal:report` (sửa thực đơn: `meal:report` hoặc `admin:hr`) |
| Tab **Tăng ca** (xem, ký PIN) | `ot:view` |
| Nút **Lập phiếu / Sửa / Xóa / Ký hộ** | `ot:create` |
| Nút **Duyệt cấp N** | `ot:approve`, hoặc mình là `approverCode` của cấp đó; xem thêm `summary.canApprove` |
| Tab **Nhân sự** (tab thứ 5) | `admin:hr` |
| Công tắc **Test Lab** | `settings.testModeAvailable === true` (trong `/bootstrap`) |

---

## 7. Từng màn hình gọi API nào

### 7.1. Khởi động / Trang chủ
- `GET /api/bootstrap` → trả 1 lần: `employee`, `myAssignments`, `permissions`, `roleLabel`, `positions`, `jobTitles`, `shifts`, `categories`, `menus` (7 ngày, có `lockedByShift`), `mealSelections` (của mình), `otOrders` (theo phạm vi quyền), `otPresets`, `cutGroups`, `settings`… Phần báo cáo/quét chỉ có dữ liệu khi có quyền tương ứng (nếu không là mảng rỗng).
- `employees` trong bootstrap: đầy đủ (kèm mã thẻ) với `admin:hr`; rút gọn (mã, tên, bộ phận, tổ) với `ot:create`/`ot:approve`; **rỗng** với công nhân (bảo mật mã thẻ RFID).
- Chọn vị trí đang làm (người nhiều vị trí): `PATCH /api/auth/active-position { positionId }`.
- Xem thành viên 1 vị trí (PositionDetailModal): `GET /api/positions/:id/members`.

### 7.2. Suất ăn — đặt món (quy trình trong file PDF)
1. `GET /api/meals/menus?from=YYYY-MM-DD&to=YYYY-MM-DD` (mặc định 7 ngày, tối đa 62 ngày) → mỗi ngày có 4 món + `lockedByShift.{noon,afternoon,night}` (**true = đã khóa, làm mờ nút**) + `lockDeadlineByShift` (giờ hết hạn, dạng ISO).
2. Chọn món 1 ca: `PUT /api/meals/selections { date, shiftId, category }` — `category`: `savory1` (Mặn 1, mặc định) · `savory2` (Mặn 2) · `noodle` (Bún/Nước) · `veg` (Chay).
3. **Đặt cả tuần/tháng**: `PUT /api/meals/selections/bulk { items: [{date, shiftId, category}, ...] }` (tối đa 93 mục). Trả `results[]` riêng từng ca, ca bị khóa có `ok:false` + `message`.
4. Hủy chọn (quay về Món Mặn mặc định): `DELETE /api/meals/selections?date=...&shiftId=...`.
5. Xem món đã đặt: `GET /api/meals/selections?from=&to=`.
6. **Thẻ QR**: `GET /api/meals/resolved?date=&shiftId=` → `qrPayload` (vẽ mã QR từ chuỗi này), `dishName`, `counter` (quầy nào), `isAutoDefault` (true = chưa chọn, tự gán Mặn 1).

### 7.3. Quầy quét (quyền `meal:scan`)
- Quét: `POST /api/meals/scan { rawInput, shiftId, source: "QR" | "RFID", counter?: 1|2|3 }`
  - `rawInput`: chuỗi QR `ST_MEAL|...`, hoặc mã NV, hoặc mã thẻ RFID.
  - Gửi `counter` = số quầy của máy đang đứng → backend báo `wrong_counter` nếu người đó đăng ký món ở quầy khác.
  - Kết quả `status`: **`valid`** (xanh, phát cơm) · **`duplicate`** (đỏ, "đã nhận lúc `firstScanAt`") · **`not_found`** (vàng, không tìm thấy) · **`wrong_counter`** (cam, mời sang quầy khác). Hiển thị `message` cỡ chữ lớn.
- Lịch sử dưới màn quét: `GET /api/meals/scan-logs?limit=12&shiftId=noon`.
- **Bảng đếm lùi** (như bảng "372/520, còn 148" trong PDF): `GET /api/meals/scan-summary?shiftId=noon` → `planned`, `scanned.{total,savory,noodle,veg}`, `remaining.{...}`, `percentScanned`. Gọi lại mỗi 5–10 giây.

### 7.4. Báo cơm & Báo cáo (quyền `meal:report`)
- Báo cáo tổng: `GET /api/meals/report?date=&shiftId=` → `shiftPlans` (7 ngày), `departmentStats` (theo bộ phận), `totals`, `liveByShift` (số liệu thật theo ca), `scanLogs`.
- Nhập số suất: `PATCH /api/meals/shift-plans/:date { shiftId, count }` (tự kẹp 0..2000, trả `clamped: true` nếu bị kẹp).
- Ai đăng ký mà chưa lấy cơm: `GET /api/meals/report/no-shows?date=&shiftId=`.
- Tải Excel: `GET /api/meals/report/export.csv` (file CSV UTF-8 có BOM, mở bằng Excel không lỗi font). Trên app: tải bằng `expo-file-system` + `expo-sharing`, nhớ gửi header Authorization.
- Sửa thực đơn 1 ngày: `PUT /api/admin/menus/:date { savory1, savory2, noodle, veg }`.

### 7.5. Tăng ca OT (theo file Word "Hướng dẫn đăng kí tăng ca + duyệt tăng ca")
- **Danh sách**: `GET /api/ot/orders?status=all|unapproved|approved&q=&from=&to=&otShift=&group=` → `orders`, `summary { approved, unapproved, total, canApprove, pendingMyApproval }`, `presets`, `cutGroups`. Công nhân chỉ thấy phiếu có tên mình.
- **Chi tiết**: `GET /api/ot/orders/:id`. Mỗi phiếu có `approvals[3]`, `workers[]`, `progress { approvedLevels, totalLevels, signedCount, workerCount }`.
- **Lập phiếu** (`ot:create`):
  1. Chọn ngày → chọn **Ca OT** từ `GET /api/ot/presets` (gợi ý nhóm theo `suggestedGroups`).
  2. Sửa **Giờ làm** (`otTimeText`, VD `17:00 - 19:15`) — **phải kết thúc trước giờ kết thúc của Ca** (`endTime`), nếu không backend trả `OT_TIME_EXCEEDS_SHIFT`.
  3. Chọn công nhân: `GET /api/ot/candidates?q=&positionId=`.
  4. Gửi `POST /api/ot/orders { date, otShift, otTimeText, remark?, group, workerCodes[] }` → `201`, phiếu số `#338`, `#339`…
- **Sửa**: `PUT /api/ot/orders/:id` (cùng body; chỉ khi chưa duyệt; chữ ký của người cũ được giữ).
- **Xóa**: `DELETE /api/ot/orders/:id` — **hỏi xác nhận trước khi gọi** ("Bạn có chắc muốn xóa phiếu #338?").
- **Ký xác nhận** (Confirm): `POST /api/ot/orders/:id/workers/:workerCode/confirm { pin }` → `signedAt` = giờ ký. Tổ trưởng ký hộ được.
- **Duyệt**: `POST /api/ot/orders/:id/approvals/:level` (body `{}`), level = 1, 2, 3. Đủ 3 cấp → `status: "approved"`, `message` báo "ĐÃ DUYỆT".

### 7.6. Nhân sự (quyền `admin:hr`)
| Việc | API |
|---|---|
| Danh sách / tìm nhân viên | `GET /api/admin/employees?q=` (tìm theo mã, tên, thẻ, vị trí, chức vụ) |
| Hồ sơ 1 người | `GET /api/admin/employees/:code` |
| Thêm nhân viên | `POST /api/admin/employees { code, name, cardUid?, pin?, password?, defaultShift?, initialAssignments: [{positionId, titleId}] }` — để trống `cardUid` thì tự sinh |
| Sửa | `PUT /api/admin/employees/:code { name, cardUid?, pin?, defaultShift? }` |
| Đặt lại mật khẩu về 123456 (đồng thời mở khóa tạm; nhân viên phải đổi mật khẩu ở lần đăng nhập sau) | `POST /api/admin/employees/:code/reset-password` |
| Xóa | `DELETE /api/admin/employees/:code` |
| Thêm vị trí cho người | `POST /api/admin/assignments { employeeCode, positionId, titleId, makePrimary? }` |
| Đặt vị trí chính | `PATCH /api/admin/employees/:code/primary-assignment/:assignmentId` |
| Gỡ vị trí | `DELETE /api/admin/assignments/:id` |
| Vị trí: xem / thêm / sửa / xóa | `GET`/`POST /api/admin/positions`, `PUT`/`DELETE /api/admin/positions/:id` |
| Gán hàng loạt người vào vị trí | `PUT /api/admin/positions/:id/members { selectedCodes[], titleIdForNew, updateExistingTitle? }` → trả `added`, `removed`, `kept` (người được giữ lại vì chỉ có 1 vị trí, kèm lý do) |
| Chức vụ: xem / thêm / sửa / xóa | `GET`/`POST /api/admin/job-titles`, `PUT`/`DELETE /api/admin/job-titles/:id` |
| Bật/tắt quyền của chức vụ | `PATCH /api/admin/job-titles/:id/permissions { permission, enabled? }` (bỏ `enabled` = đảo trạng thái) |
| Bảng phân quyền (mọi người xem được) | `GET /api/rbac/matrix` |
| Nhật ký thao tác | `GET /api/admin/audit-logs?limit=&actor=&action=` |

### 7.7. Cài đặt
- Giao diện: `PATCH /api/settings/theme { themePreference: "system" | "light" | "dark" }`
- Đổi mật khẩu: `PATCH /api/auth/change-password { currentPassword, newPassword }` (≥ 6 ký tự, khác mật khẩu cũ và khác `123456`)
- Đổi PIN: `PATCH /api/auth/change-pin { currentPin, newPin }` (4–6 chữ số)
- Test Lab: `PATCH /api/settings/test-mode { bypassTimeLock }`

---

## 8. Quy tắc nghiệp vụ frontend cần biết

- **Giờ Việt Nam (UTC+7)**: backend tự tính theo giờ VN. Ngày gửi lên luôn dạng `YYYY-MM-DD`. Trường thời gian dạng ISO (`...Z`) là giờ UTC → đổi sang giờ máy khi hiển thị.
- **Khóa 48 giờ**: giờ ăn chuẩn 11:30 (trưa) · 16:30 (chiều) · 21:30 (đêm). Dùng `lockedByShift` từ server, **đừng tự tính bằng đồng hồ điện thoại** (giờ điện thoại có thể sai).
- **Chưa chọn món** = tự nhận Món Mặn 1 ở Quầy 1.
- **Quầy**: Mặn 1 & Mặn 2 → Quầy 1 · Bún/Nước → Quầy 2 · Chay → Quầy 3.
- **Hạn OT 08:15**: phiếu cho ngày đã qua chỉ nộp/sửa được trước 08:15 sáng hôm sau.
- **Chống quét trùng**: mỗi người chỉ 1 lượt hợp lệ mỗi ca mỗi ngày, kể cả khi 3 quầy quét cùng lúc (đã kiểm chứng: 1000 lần quét đồng thời cùng 1 thẻ → đúng 1 lượt hợp lệ).
- **Chế độ duyệt OT** (`settings.otApprovalMode` trong bootstrap): `flexible` = người có quyền duyệt bấm được mọi cấp chưa duyệt · `strict` = chỉ đúng người, đúng thứ tự 1 → 2 → 3. Giao diện nên làm mờ nút không bấm được.

---

## 9. Tài khoản test & Test Lab

| Mã NV | Vai trò | Dùng để test |
|---|---|---|
| `ST0108` | Công nhân | Đặt cơm, thẻ QR, ký PIN phiếu #337 |
| `20062210` | Công nhân | Chưa đặt món → tự gán Mặn 1 |
| `20071311` | Tổ trưởng (3 vị trí) | Lập/sửa/xóa phiếu, đổi vị trí |
| `GES` / `20061501` | Tổ trưởng + Duyệt cấp 1 | Gộp quyền |
| `19072601` | Duyệt cấp 1 | Duyệt phiếu #329 → đủ 3 cấp |
| `E0025`, `E0010` | Duyệt cấp 2, cấp 3 | Duyệt theo từng cấp |
| `ADMIN` | Quản trị | Mọi thứ, tab Nhân sự, quầy quét, báo cáo |

Mật khẩu tất cả: `123456` · PIN: `1234`.

- **Đăng nhập 1 chạm** (màn demo switcher): `POST /api/auth/quick-login { employeeCode }`.
- **Test Lab** (bỏ khóa 48h và 08:15): `PATCH /api/settings/test-mode { bypassTimeLock: true }`.
- **Khôi phục dữ liệu mẫu**: `POST /api/test/reset` (hoặc `npm run db:reset`).
- Ba API trên chỉ chạy khi server bật `ALLOW_TEST_MODE=true`. Server thật sẽ tắt → trả `403 TEST_MODE_DISABLED`, giao diện nên ẩn các nút này dựa vào `settings.testModeAvailable`.

---

## 10. Checklist

- [ ] Không viết cứng địa chỉ API; dùng biến môi trường.
- [ ] Token lưu trong secure storage; nhận 401 thì về Login.
- [ ] Ẩn/hiện theo `permissions`, hiển thị `roleLabel` + `permissionDetails[].labelVi`.
- [ ] Hiển thị `message` của lỗi; ô nhập tô đỏ theo `details`.
- [ ] Nút đặt món dựa vào `lockedByShift` của server.
- [ ] Hỏi xác nhận trước khi xóa phiếu/nhân viên/vị trí/chức vụ.
- [ ] Chữ to, nút to, màu rõ (người dùng lớn tuổi): màn quầy quét hiện kết quả to, có màu xanh/đỏ/vàng.
- [ ] Thử trên cả máy ảo Android (`10.0.2.2`) và điện thoại thật (IP LAN).
