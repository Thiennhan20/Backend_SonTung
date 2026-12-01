/** Sinh docs/API_ENDPOINTS.md từ OpenAPI (Swagger) — chạy: npm run docs:api */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { config } from '../src/config.js';

const pool = createPool(config.databaseUrl || 'postgres://x@localhost/x', 1);
const app = await buildApp({ pool, logger: false, cfg: { jwtSecret: config.jwtSecret || 'x'.repeat(32) } });
await app.ready();
const spec: any = app.swagger();
const order = ['Auth', 'Meals', 'OT', 'Admin', 'System'];
const rows: Record<string, string[]> = {};
for (const [path, methods] of Object.entries<any>(spec.paths)) {
  for (const [m, op] of Object.entries<any>(methods)) {
    const tag = op.tags?.[0] ?? 'Khác';
    const authNeeded = op.security?.length ? '🔒' : '🌐';
    (rows[tag] ??= []).push(`| \`${m.toUpperCase()}\` | \`${path.replace(/\{(\w+)\}/g, ':$1')}\` | ${authNeeded} | ${(op.summary ?? '').replace(/\|/g, '\|')} |`);
  }
}
const titles: Record<string, string> = {
  Auth: 'Đăng nhập, phiên, cài đặt', Meals: 'Suất ăn, quầy quét, báo cơm & báo cáo', OT: 'Tăng ca OT & duyệt 3 cấp',
  Admin: 'Quản trị nhân sự (cần quyền admin:hr)', System: 'Hệ thống, phân quyền, dữ liệu test',
};
let md = `# Danh sách API (tự sinh từ Swagger)\n\n> File này được sinh tự động bằng \`npm run docs:api\` — **đừng sửa tay**.\n> Xem chi tiết từng trường (request/response) và bấm thử trực tiếp tại **http://localhost:4000/docs**.\n>\n> 🌐 = không cần đăng nhập · 🔒 = cần header \`Authorization: Bearer <token>\`\n\nTổng cộng **${Object.values(rows).flat().length} API**. Tất cả có tiền tố \`/api\`.\n`;
for (const tag of [...order, ...Object.keys(rows).filter((t) => !order.includes(t))]) {
  if (!rows[tag]) continue;
  md += `\n## ${tag} — ${titles[tag] ?? ''}\n\n| Method | Đường dẫn | | Chức năng |\n|---|---|---|---|\n${rows[tag].join('\n')}\n`;
}
const outPath = fileURLToPath(new URL('../docs/API_ENDPOINTS.md', import.meta.url));
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, md);
console.log(`✅ Đã ghi docs/API_ENDPOINTS.md (${Object.values(rows).flat().length} API)`);
await app.close();
await pool.end();
