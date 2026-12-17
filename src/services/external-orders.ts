/**
 * Đơn hàng lấy trực tiếp từ API ngoài (mặc định https://api.thienhanga.vn/api/orders).
 * Ứng dụng KHÔNG tạo/sửa/xóa đơn hàng nữa: chỉ đọc API, kiểm tra đúng kiểu dữ liệu rồi đồng bộ vào bảng production_orders
 * (để phiếu sản lượng vẫn tham chiếu được). Kiểu dữ liệu theo file "data type.txt", dữ liệu mẫu theo "data sample.txt".
 */
import { z } from 'zod';
import type { Db } from '../db.js';

const str = z.string();
const strN = z.string().nullable();

/** Một dòng đơn hàng đúng kiểu API (decimal → number, DateTime → chuỗi ISO không múi giờ). */
export const ExternalOrderSchema = z.object({
  warehouse: str,
  billNumber: str.min(1),
  finishedProductCode: strN,
  codeCustomer: str,
  nameCustomer: str,
  codeProduct: str,
  nameProduct: str,
  unitName: str,
  codeColor: strN, // thực tế API có đơn trả null dù kiểu khai báo là string
  nameColor: strN,
  po: str.nullable().optional().transform((v) => v ?? null), // mẫu có đơn không có PO
  codeART: strN,
  nameART: strN,
  quantity: z.number(),
  conversionQuantity: z.number(),
  dateBill: str,
  dateExt: str,
  dateCreate: str,
  confirmFinal: z.boolean(),
  productTypeName: str,
  productSubTypeName: strN.optional().transform((v) => v ?? null),
  skuName: str,
  productType: str,
  productSubType: strN.optional().transform((v) => v ?? null),
  sku: str,
  customer: str,
});
export type ExternalOrder = z.infer<typeof ExternalOrderSchema>;

const PaginatedDataSchema = z.object({
  items: z.array(z.unknown()),
  totalPages: z.number().optional(),
  page: z.number().optional(),
  hasNextPage: z.boolean().optional(),
});

const EnvelopeSchema = z.object({
  isSucceeded: z.boolean(),
  message: z.string(),
  data: z.union([z.array(z.unknown()), PaginatedDataSchema]).nullable(),
  totalPages: z.number().optional(),
  page: z.number().optional(),
  hasNextPage: z.boolean().optional(),
});

export interface ExternalOrdersResult {
  orders: ExternalOrder[];
  /** Số dòng API trả về nhưng sai kiểu dữ liệu nên bị bỏ qua. */
  invalid: number;
  message: string;
  fetchedAt: string;
}

export interface ExternalOrdersConfig {
  url: string;
  timeoutMs: number;
  ttlSeconds: number;
  /** Loại đơn gán cho đơn từ API (API không có thông tin May/Wash). */
  defaultOrderType: 'may' | 'wash';
}

function appendPageParam(rawUrl: string, page: number): string {
  const u = new URL(rawUrl);
  u.searchParams.set('page', String(page));
  return u.toString();
}

function extractPagePayload(env: z.infer<typeof EnvelopeSchema>, currentPage: number) {
  if (Array.isArray(env.data)) {
    return {
      items: env.data,
      hasNext: env.hasNextPage === true || (typeof env.totalPages === 'number' && currentPage < env.totalPages),
      totalPages: env.totalPages,
    };
  }
  if (env.data && typeof env.data === 'object') {
    const tp = env.data.totalPages ?? env.totalPages;
    const hn = env.data.hasNextPage ?? env.hasNextPage;
    return {
      items: env.data.items,
      hasNext: hn === true || (typeof tp === 'number' && currentPage < tp),
      totalPages: tp,
    };
  }
  return { items: [], hasNext: false, totalPages: undefined };
}

/** Gọi API (tự hỗ trợ nếu sau này API ngoài phân trang theo page) và kiểm tra kiểu dữ liệu. */
export async function fetchExternalOrders(cfg: Pick<ExternalOrdersConfig, 'url' | 'timeoutMs'>): Promise<ExternalOrdersResult> {
  const orders: ExternalOrder[] = [];
  const seen = new Set<string>();
  let invalid = 0;
  let lastMessage = 'Orders retrieved successfully.';

  const fetchOnePage = async (url: string) => {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(cfg.timeoutMs) });
    if (!res.ok) throw new Error(`API đơn hàng trả mã ${res.status}`);
    const env = EnvelopeSchema.safeParse(await res.json());
    if (!env.success) throw new Error('API đơn hàng trả dữ liệu sai định dạng (thiếu isSucceeded/message/data).');
    if (!env.data.isSucceeded) throw new Error(`API đơn hàng báo lỗi: ${env.data.message}`);
    lastMessage = env.data.message;
    return env.data;
  };

  const collectRows = (rows: unknown[]) => {
    for (const row of rows) {
      const p = ExternalOrderSchema.safeParse(row);
      if (!p.success) { invalid++; continue; }
      const trimmedBill = p.data.billNumber.trim();
      const key = trimmedBill.toUpperCase();
      if (!key || seen.has(key)) { invalid++; continue; }
      seen.add(key);
      orders.push({ ...p.data, billNumber: trimmedBill });
    }
  };

  const firstEnv = await fetchOnePage(cfg.url);
  const firstPage = extractPagePayload(firstEnv, 1);
  collectRows(firstPage.items);

  if (firstPage.hasNext) {
    const maxPage = Math.min(50, Math.max(2, firstPage.totalPages ?? 50));
    for (let page = 2; page <= maxPage; page++) {
      const pageEnv = await fetchOnePage(appendPageParam(cfg.url, page));
      const parsed = extractPagePayload(pageEnv, page);
      if (parsed.items.length === 0) break;
      collectRows(parsed.items);
      if (!parsed.hasNext) break;
    }
  }

  return { orders, invalid, message: lastMessage, fetchedAt: new Date().toISOString() };
}

export interface SyncStatus {
  ok: boolean;
  fetchedAt: string | null;
  count: number;
  invalid: number;
  /** true = đang dùng bản đã lưu vì lần gọi API này thất bại. */
  stale: boolean;
  error?: string;
}

export type ExternalOrdersFetcher = () => Promise<ExternalOrdersResult>;

/** Dịch vụ có bộ nhớ đệm (TTL) và chống gọi trùng đồng thời; API lỗi thì vẫn trả bản gần nhất. */
export function createExternalOrdersService(pool: Db, cfg: ExternalOrdersConfig, fetcher?: ExternalOrdersFetcher) {
  const doFetch: ExternalOrdersFetcher = fetcher ?? (() => fetchExternalOrders(cfg));
  let cache: { at: number; result: ExternalOrdersResult } | null = null;
  let inflight: Promise<SyncStatus> | null = null;
  let last: SyncStatus = { ok: false, fetchedAt: null, count: 0, invalid: 0, stale: false };

  async function upsert(orders: ExternalOrder[]) {
    if (!orders.length) return;
    const day = (s: string) => (/^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null);
    const BATCH_SIZE = 200;
    for (let offset = 0; offset < orders.length; offset += BATCH_SIZE) {
      const chunk = orders.slice(offset, offset + BATCH_SIZE);
      const col = <T,>(f: (o: ExternalOrder) => T) => chunk.map(f);
      await pool.query(
        `INSERT INTO production_orders (
           id, order_code, order_type, style_code, customer_name, color_spec, department, target_qty,
           start_date, due_date, status, note, created_by_code, created_by_name, source, external, synced_at
         )
         SELECT 'ext-' || lower(u.bill), upper(u.bill), $1::text, u.style, u.customer, u.color, '', GREATEST(1, round(u.qty))::int,
                u.start_date::date, u.due_date::date, CASE WHEN u.confirmed THEN 'in_progress' ELSE 'draft' END,
                u.note, 'API', 'Hệ thống đơn hàng (API)', 'external', u.raw::jsonb, now()
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::text[], $8::text[], $9::boolean[], $10::text[], $11::text[])
                AS u(bill, style, customer, color, qty, start_date, due_date, confirmed, note, raw)
         ON CONFLICT (order_code) DO UPDATE SET
           style_code = EXCLUDED.style_code, customer_name = EXCLUDED.customer_name, color_spec = EXCLUDED.color_spec,
           target_qty = EXCLUDED.target_qty, start_date = EXCLUDED.start_date, due_date = EXCLUDED.due_date,
           external = EXCLUDED.external, synced_at = now(), updated_at = now()
         WHERE production_orders.source = 'external'`, // không đè lên đơn tạo tay cũ trùng mã; giữ nguyên status đã đổi trong app
        [
          cfg.defaultOrderType,
          col((o) => o.billNumber),
          col((o) => o.codeProduct),
          col((o) => o.nameCustomer),
          col((o) => o.nameColor ?? ""),
          col((o) => o.quantity),
          col((o) => day(o.dateBill)),
          col((o) => day(o.dateExt)),
          col((o) => o.confirmFinal),
          col((o) => (o.po ? `PO ${o.po}` : '')),
          col((o) => JSON.stringify(o)),
        ],
      );
    }
  }

  async function loadStoredExternalOrders(): Promise<ExternalOrder[]> {
    const { rows } = await pool.query(
      `SELECT external
         FROM production_orders
        WHERE source = 'external' AND external IS NOT NULL
        ORDER BY synced_at DESC NULLS LAST, created_at DESC
        LIMIT 500`,
    );
    const out: ExternalOrder[] = [];
    for (const r of rows) {
      const p = ExternalOrderSchema.safeParse(r.external);
      if (p.success) out.push(p.data);
    }
    return out;
  }

  async function run(force: boolean): Promise<SyncStatus> {
    const fresh = cache && Date.now() - cache.at < cfg.ttlSeconds * 1000;
    if (fresh && !force) return last;
    try {
      const result = await doFetch();
      await upsert(result.orders);
      cache = { at: Date.now(), result };
      last = { ok: true, fetchedAt: result.fetchedAt, count: result.orders.length, invalid: result.invalid, stale: false };
    } catch (e) {
      // API lỗi: dùng dữ liệu đã đồng bộ lần trước trong DB, báo rõ cho app.
      last = { ...last, ok: false, stale: true, error: (e as Error).message };
    }
    return last;
  }

  return {
    /** Đồng bộ (có đệm SWR khi ttlSeconds > 0). Không bao giờ ném lỗi. */
    sync(force = false): Promise<SyncStatus> {
      if (cache !== null && !force && cfg.ttlSeconds > 0) {
        const fresh = Date.now() - cache.at < cfg.ttlSeconds * 1000;
        if (!fresh && !inflight) {
          inflight = run(true).finally(() => { inflight = null; });
        }
        return Promise.resolve(last);
      }
      inflight ??= run(force).finally(() => { inflight = null; });
      return inflight;
    },
    /** Danh sách chuẩn lấy từ API (lấy từ đệm nếu còn hạn, fallback bản đã đồng bộ trong DB nếu API lỗi lúc mới khởi động). */
    async list(force = false): Promise<{ status: SyncStatus; result: ExternalOrdersResult | null }> {
      const status = await this.sync(force);
      if (cache?.result) {
        return { status, result: cache.result };
      }
      const stored = await loadStoredExternalOrders();
      if (stored.length > 0) {
        return {
          status,
          result: {
            orders: stored,
            invalid: 0,
            message: status.error ? 'Đang dùng danh sách đơn đã đồng bộ trước đó.' : 'Orders retrieved from cache.',
            fetchedAt: status.fetchedAt ?? new Date().toISOString(),
          },
        };
      }
      return { status, result: null };
    },
  };
}
export type ExternalOrdersService = ReturnType<typeof createExternalOrdersService>;
