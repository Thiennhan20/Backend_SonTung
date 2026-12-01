/**
 * TEST TẢI — mô phỏng 1000 người dùng cùng lúc.
 *
 *   npm run loadtest                       # mặc định: 1000 user, 4 tiến trình server, 30 giây đọc
 *   npm run loadtest -- --users 2000 --workers 6 --duration 60
 *   npm run loadtest -- --url http://192.168.1.10:4000   # bắn vào server đang chạy sẵn (không tự bật)
 *
 * CẢNH BÁO: script XÓA và nạp lại dữ liệu mẫu trong DATABASE_URL (chỉ dùng CSDL dev/test, không dùng CSDL thật).
 *
 * Các kịch bản:
 *   1. Đăng nhập đồng loạt: N người bấm Đăng nhập trong cùng 1 giây.
 *   2. Dùng app: N kết nối đồng thời liên tục gọi các màn hình chính (me, thực đơn, thẻ QR, OT, bootstrap).
 *   3. Giờ ăn cao điểm: N người được quét thẻ cùng lúc ở quầy → đúng N lượt hợp lệ, số đếm bộ phận chính xác.
 *   4. Chống gian lận: 1 thẻ bị quét N lần cùng lúc → chỉ đúng 1 lượt hợp lệ.
 *   5. Đặt cơm đồng loạt: N người cùng đặt món.
 *   6. Lập phiếu OT đồng thời: số phiếu không trùng.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import autocannon from 'autocannon';
import { config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { hashSecret } from '../src/lib/password.js';
import { systemClock, vnDateIso, addDaysIso } from '../src/lib/time.js';
import { migrate } from '../src/seed/migrate.js';
import { resetDatabase } from '../src/seed/reset.js';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const USERS = Number(arg('users', '1000'));
const WORKERS = Number(arg('workers', '4'));
const DURATION = Number(arg('duration', '30'));
const PORT = Number(arg('port', '4100'));
const EXTERNAL = arg('url', '');
const BASE = EXTERNAL || `http://127.0.0.1:${PORT}`;

if (config.isProduction) { console.error('❌ Không chạy test tải khi NODE_ENV=production.'); process.exit(1); }

// ------------------------------------------------------------------ tiện ích
function pct(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function stats(ms: number[]) {
  const s = [...ms].sort((a, b) => a - b);
  return { p50: Math.round(pct(s, 50)), p95: Math.round(pct(s, 95)), p99: Math.round(pct(s, 99)), max: Math.round(s.at(-1) ?? 0) };
}
async function call(method: string, path: string, body?: unknown, token?: string) {
  const t0 = performance.now();
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  return { status: res.status, json, ms: performance.now() - t0 };
}
const log = (s: string) => console.log(s);
const codes = Array.from({ length: USERS }, (_, i) => `LT${String(i + 1).padStart(4, '0')}`);

// ------------------------------------------------------------------ chuẩn bị dữ liệu
async function prepareData() {
  const pool = createPool(config.databaseUrl, 4);
  await migrate(pool, () => undefined);
  await resetDatabase(pool, systemClock);
  const pw = await hashSecret('123456');
  const pin = await hashSecret('1234');
  const positions = ['pos-may-01', 'pos-gerber-day', 'pos-cat-vien', 'pos-ep-mold', 'pos-trai-vai', 'pos-kcs', 'pos-kho', 'pos-baotri'];
  await pool.query(
    `INSERT INTO employees(id, code, card_uid, name, department, team, role, title, pin_hash, password_hash, default_shift)
     SELECT 'emp-' || lower(c), c, '77' || lpad(g::text, 8, '0'), 'Người dùng tải ' || g, p.department, p.name, 'worker',
            'Công nhân / Nhân viên', $2, $1, 'noon'
       FROM generate_series(1, $3::int) g
       CROSS JOIN LATERAL (SELECT 'LT' || lpad(g::text, 4, '0') AS c) x
       JOIN work_positions p ON p.id = ($4::text[])[1 + (g % array_length($4::text[], 1))]`,
    [pw, pin, USERS, positions],
  );
  await pool.query(
    `INSERT INTO employee_assignments(id, employee_code, position_id, title_id, is_primary)
     SELECT 'asg-lt-' || e.code, e.code, p.id, 'title-worker', true
       FROM employees e JOIN work_positions p ON p.name = e.team WHERE e.code LIKE 'LT%'`,
  );
  const n = (await pool.query("SELECT count(*) AS n FROM employees WHERE code LIKE 'LT%'")).rows[0].n;
  await pool.end();
  return Number(n);
}

// ------------------------------------------------------------------ server
async function startServer(): Promise<ChildProcess | null> {
  if (EXTERNAL) return null;
  const child = spawn(process.execPath, ['--import', 'tsx', join(here, '..', 'src', 'server.ts')], {
    cwd: join(here, '..'),
    env: {
      ...process.env, PORT: String(PORT), WEB_CONCURRENCY: String(WORKERS), LOG_LEVEL: 'error', AUTO_MIGRATE: 'false',
      LOGIN_RATE_LIMIT_PER_MINUTE: '100000', DB_POOL_MAX: arg('pool', '20'),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return child; } catch { /* chưa lên */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error('Server không khởi động được');
}

function runCannon(opts: autocannon.Options): Promise<autocannon.Result> {
  return new Promise((resolve, reject) => {
    const inst = autocannon(opts, (err, res) => (err ? reject(err) : resolve(res)));
    autocannon.track(inst, { renderProgressBar: false, renderResultsTable: false, renderLatencyTable: false });
  });
}

// ------------------------------------------------------------------ chạy
async function main() {
  const started = new Date();
  log(`\n=== TEST TẢI SƠN TÙNG PORTAL — ${USERS} người dùng, ${WORKERS} tiến trình server ===`);
  log(`Máy: ${cpus()[0].model.trim()} · ${availableParallelism()} luồng CPU · RAM ${Math.round(totalmem() / 2 ** 30)} GB · Node ${process.version}`);
  const seeded = await prepareData();
  log(`✔ Đã tạo ${seeded} tài khoản LT0001…LT${String(USERS).padStart(4, '0')} (mật khẩu 123456)`);
  const server = await startServer();
  const result: Record<string, any> = { users: USERS, workers: WORKERS, node: process.version, cpu: cpus()[0].model.trim(), threads: availableParallelism(), startedAt: started.toISOString() };

  try {
    // 1) Đăng nhập đồng loạt
    log(`\n[1] ${USERS} người bấm Đăng nhập cùng lúc...`);
    let t0 = performance.now();
    const logins = await Promise.all(codes.map((c) => call('POST', '/api/auth/login', { identifier: c, password: '123456' })));
    const loginWall = performance.now() - t0;
    const tokens = logins.map((r) => r.json.token as string).filter(Boolean);
    result.login = { ok: tokens.length, failed: USERS - tokens.length, wallMs: Math.round(loginWall), latencyMs: stats(logins.map((r) => r.ms)), statuses: count(logins.map((r) => r.status)) };
    log(`    thành công ${tokens.length}/${USERS}, tổng ${(loginWall / 1000).toFixed(1)} s, độ trễ ${fmt(result.login.latencyMs)}`);

    // 2) Dùng app liên tục
    const today = vnDateIso(new Date());
    const paths = [
      '/api/auth/me', '/api/meals/menus', `/api/meals/resolved?date=${today}&shiftId=noon`, '/api/ot/orders?limit=20',
      '/api/auth/me', '/api/meals/menus', `/api/meals/resolved?date=${today}&shiftId=noon`, '/api/bootstrap',
    ];
    log(`\n[2] ${USERS} kết nối đồng thời dùng app liên tục trong ${DURATION} giây (me / thực đơn / thẻ QR / OT / bootstrap)...`);
    let k = 0;
    const read = await runCannon({
      url: BASE, connections: USERS, duration: DURATION, timeout: 30,
      requests: [{
        method: 'GET',
        setupRequest: (req: any) => {
          const i = k++;
          return { ...req, path: paths[i % paths.length], headers: { authorization: `Bearer ${tokens[i % tokens.length]}` } };
        },
      }],
    });
    result.read = {
      requests: read.requests.total, rps: Math.round(read.requests.average),
      latencyMs: { p50: read.latency.p50, p90: read.latency.p90, p99: read.latency.p99, max: read.latency.max },
      non2xx: read.non2xx, errors: read.errors, timeouts: read.timeouts,
      status: { '2xx': read['2xx'], '4xx': read['4xx'], '5xx': read['5xx'] },
    };
    log(`    ${read.requests.total} request, ~${result.read.rps} req/s, p50 ${read.latency.p50} ms, p99 ${read.latency.p99} ms, lỗi ${read.errors}, non-2xx ${read.non2xx}, timeout ${read.timeouts}`);

    // 3) Giờ ăn cao điểm
    const admin = (await call('POST', '/api/auth/login', { identifier: 'ADMIN', password: '123456' })).json.token;
    const deptBefore = await deptScanned(admin);
    log(`\n[3] ${USERS} người được quét thẻ ca chiều cùng lúc...`);
    t0 = performance.now();
    const scans = await Promise.all(codes.map((c) => call('POST', '/api/meals/scan', { rawInput: c, shiftId: 'afternoon', source: 'RFID' }, admin)));
    const scanWall = performance.now() - t0;
    const deptAfter = await deptScanned(admin);
    const scanStatus = count(scans.map((r) => r.json.status ?? r.status));
    result.scanRush = {
      wallMs: Math.round(scanWall), latencyMs: stats(scans.map((r) => r.ms)), results: scanStatus,
      departmentCounterIncrease: deptAfter - deptBefore,
      correct: scanStatus.valid === USERS && deptAfter - deptBefore === USERS,
    };
    log(`    ${JSON.stringify(scanStatus)} · số đếm bộ phận tăng ${deptAfter - deptBefore} · ${(scanWall / 1000).toFixed(1)} s · ${fmt(result.scanRush.latencyMs)} → ${result.scanRush.correct ? 'ĐÚNG ✅' : 'SAI ❌'}`);

    // 4) 1 thẻ quét N lần cùng lúc
    log(`\n[4] Một thẻ (LT0001) bị quét ${USERS} lần cùng lúc ở ca đêm...`);
    const dup = await Promise.all(codes.map(() => call('POST', '/api/meals/scan', { rawInput: 'LT0001', shiftId: 'night', source: 'QR' }, admin)));
    const dupStatus = count(dup.map((r) => r.json.status ?? r.status));
    result.duplicateRace = { results: dupStatus, correct: dupStatus.valid === 1 && dupStatus.duplicate === USERS - 1, latencyMs: stats(dup.map((r) => r.ms)) };
    log(`    ${JSON.stringify(dupStatus)} → ${result.duplicateRace.correct ? 'chỉ 1 lượt hợp lệ ✅' : 'SAI ❌'}`);

    // 5) Đặt cơm đồng loạt
    const future = addDaysIso(today, 5);
    log(`\n[5] ${USERS} người cùng đặt món cho ngày ${future}...`);
    const cats = ['savory1', 'savory2', 'noodle', 'veg'];
    t0 = performance.now();
    const sels = await Promise.all(tokens.map((t, i) => call('PUT', '/api/meals/selections', { date: future, shiftId: 'noon', category: cats[i % 4] }, t)));
    result.mealOrder = { wallMs: Math.round(performance.now() - t0), ok: sels.filter((r) => r.status === 200).length, statuses: count(sels.map((r) => r.status)), latencyMs: stats(sels.map((r) => r.ms)) };
    log(`    thành công ${result.mealOrder.ok}/${tokens.length} · ${fmt(result.mealOrder.latencyMs)}`);

    // 6) Lập phiếu OT đồng thời
    const leader = (await call('POST', '/api/auth/login', { identifier: '20071311', password: '123456' })).json.token;
    const N_OT = 200;
    log(`\n[6] Lập ${N_OT} phiếu tăng ca đồng thời (mỗi phiếu 5 công nhân)...`);
    const ots = await Promise.all(Array.from({ length: N_OT }, (_, i) => call('POST', '/api/ot/orders', {
      date: today, otShift: 'OT_17:00_19:00', otTimeText: '17:00 - 19:00', group: 'Cắt viền',
      workerCodes: codes.slice((i * 5) % USERS, ((i * 5) % USERS) + 5),
    }, leader)));
    const ids = ots.filter((r) => r.status === 201).map((r) => r.json.order.numericId);
    result.otCreate = { ok: ids.length, uniqueIds: new Set(ids).size, correct: ids.length === N_OT && new Set(ids).size === N_OT, latencyMs: stats(ots.map((r) => r.ms)) };
    log(`    tạo ${ids.length}/${N_OT}, số phiếu không trùng: ${new Set(ids).size} → ${result.otCreate.correct ? 'ĐÚNG ✅' : 'SAI ❌'}`);

    const health = await call('GET', '/api/health');
    result.serverAliveAfter = health.json.status === 'ok';
    log(`\nServer sau test: ${result.serverAliveAfter ? 'vẫn hoạt động bình thường ✅' : 'GẶP SỰ CỐ ❌'}`);
  } finally {
    server?.kill('SIGTERM');
  }

  result.finishedAt = new Date().toISOString();
  const out = join(here, 'results');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'latest.json'), JSON.stringify(result, null, 2));
  log(`\nĐã lưu kết quả: loadtest/results/latest.json`);
  if (!EXTERNAL) {
    const pool = createPool(config.databaseUrl, 2);
    await resetDatabase(pool, systemClock);
    await pool.end();
    log('Đã dọn dữ liệu test tải, CSDL dev trở về dữ liệu mẫu.');
  }
}

function count(xs: (string | number)[]) {
  const m: Record<string, number> = {};
  for (const x of xs) m[String(x)] = (m[String(x)] ?? 0) + 1;
  return m;
}
function fmt(s: { p50: number; p95: number; max: number }) {
  return `p50 ${s.p50} ms · p95 ${s.p95} ms · max ${s.max} ms`;
}
async function deptScanned(token: string) {
  const r = await call('GET', '/api/meals/report', undefined, token);
  return (r.json.departmentStats as any[]).reduce((a, d) => a + d.scannedCount, 0);
}

main().then(() => process.exit(0)).catch((e) => { console.error('❌', e); process.exit(1); });
