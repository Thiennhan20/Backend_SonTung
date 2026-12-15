/**
 * Kiểm tra API đơn hàng ngoài: gọi API, kiểm tra từng dòng đúng kiểu dữ liệu và in thống kê.
 *   npx tsx scripts/check-external-orders.ts [url]
 */
import { config } from '../src/config.js';
import { fetchExternalOrders } from '../src/services/external-orders.js';

const url = process.argv[2] ?? config.externalOrdersUrl;
const r = await fetchExternalOrders({ url, timeoutMs: config.externalOrdersTimeoutMs });
console.log(`API: ${url}\n"${r.message}" · hợp lệ ${r.orders.length} dòng · sai kiểu/trùng bị bỏ ${r.invalid}`);
const by = <K extends keyof (typeof r.orders)[number]>(k: K) => {
  const m: Record<string, number> = {};
  for (const o of r.orders) m[String(o[k])] = (m[String(o[k])] ?? 0) + 1;
  return JSON.stringify(m);
};
console.log('productSubType:', by('productSubType'), '| unitName:', by('unitName'), '| confirmFinal:', by('confirmFinal'));
