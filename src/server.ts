/**
 * Điểm khởi động server.
 *   WEB_CONCURRENCY=1 (mặc định): 1 tiến trình.
 *   WEB_CONCURRENCY=N: chạy N tiến trình (cluster) để tận dụng nhiều nhân CPU khi đông người dùng.
 */
import cluster from 'node:cluster';
import { availableParallelism } from 'node:os';
import { buildApp } from './app.js';
import { config } from './config.js';
import { createPool, isRemoteDbUrl, warmPool } from './db.js';
import { migrate } from './seed/migrate.js';

async function startWorker() {
  // DB local: giữ kết nối mãi & warmPool; DB cloud: giữ ấm 2–3 kết nối trong 5 phút tránh đơ TLS mỗi 30s
  const remoteDb = isRemoteDbUrl(config.databaseUrl);
  const pool = createPool(config.databaseUrl, config.dbPoolMax, {
    idleTimeoutMillis: remoteDb ? 300_000 : 0,
    min: remoteDb ? Math.min(2, config.dbPoolMax) : 0,
  });
  if (remoteDb) {
    void warmPool(pool, Math.min(3, config.dbPoolMax)).catch((err) =>
      console.warn('[pg] Warm pool bỏ qua:', err?.message ?? err),
    );
  } else {
    await warmPool(pool, config.dbPoolMax);
  }
  const app = await buildApp({ pool });
  app.addHook('onClose', async () => { await pool.end(); });
  const shutdown = async (signal: string) => {
    app.log.info(`Nhận ${signal}, đang tắt server...`);
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  await app.listen({ port: config.port, host: config.host });
  if (!cluster.isWorker || cluster.worker?.id === 1) {
    console.log(`✅ API chạy tại http://localhost:${config.port}/api  —  Tài liệu Swagger: http://localhost:${config.port}/docs`);
  }
}

async function main() {
  const workers = Math.min(config.webConcurrency, availableParallelism());
  if (cluster.isPrimary) {
    // Tự áp dụng migration khi khởi động (an toàn, chỉ chạy file chưa áp dụng)
    if (process.env.AUTO_MIGRATE !== 'false') {
      const pool = createPool(config.databaseUrl, 2);
      await migrate(pool, (m) => console.log(m));
      await pool.end();
    }
    if (workers > 1) {
      console.log(`Chạy ${workers} tiến trình (cluster)...`);
      for (let i = 0; i < workers; i++) cluster.fork();
      cluster.on('exit', (w, code) => {
        if (code !== 0) { console.error(`Tiến trình ${w.process.pid} dừng (code ${code}), khởi động lại...`); cluster.fork(); }
      });
      return;
    }
  }
  await startWorker();
}

main().catch((err) => {
  console.error('❌ Không khởi động được server:', err.message ?? err);
  process.exit(1);
});
