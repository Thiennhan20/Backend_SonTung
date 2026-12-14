/**
 * Thông báo nội bộ (In-app + Push Notification).
 * Mọi nhân viên đăng nhập đều xem được hộp thư thông báo của mình và đăng ký token Push,
 * kể cả khi bị thu hồi quyền thao tác nghiệp vụ.
 */
import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { tx } from '../db.js';
import { notFound, unprocessable } from '../lib/errors.js';
import { auth, Code } from '../schemas.js';
import { audit } from '../services/org.js';
import { sendNotification } from '../services/notifications.js';

const tags = ['Notifications'];

const AnnouncementCategorySchema = z.enum(['general', 'urgent', 'payslip', 'production', 'ot']);
const TargetTypeSchema = z.enum(['all', 'workers', 'department', 'factory', 'employees']);

export async function notificationRoutes(fastify: FastifyInstance) {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const { pool } = app.deps;

  // ---------------- Hộp thư thông báo cá nhân & Push Token ----------------
  app.get('/notifications/unread-count', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Đếm nhanh số thông báo chưa đọc của bản thân (dùng cho polling nền)',
      security: auth,
    },
  }, async (req) => {
    const { rows } = await pool.query(
      'SELECT count(*) AS n FROM announcement_recipients WHERE employee_code = $1 AND NOT is_read',
      [req.auth.employeeCode],
    );
    return { ok: true, unreadCount: Number(rows[0]?.n ?? 0) };
  });

  app.get('/notifications/my', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Danh sách thông báo của bản thân (In-app) kèm số chưa đọc',
      security: auth,
      querystring: z.object({
        unreadOnly: z.enum(['true', 'false', '1', '0']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional().default(60),
      }),
    },
  }, async (req) => {
    const unreadOnly = req.query.unreadOnly === 'true' || req.query.unreadOnly === '1';
    const whereExtra = unreadOnly ? 'AND NOT r.is_read' : '';
    const [itemsRes, unreadRes] = await Promise.all([
      pool.query(
        `SELECT a.id, a.title, a.body, a.category, a.target_type, a.target_value, a.is_pinned,
                a.sender_code, a.sender_name, a.created_at, r.is_read, r.read_at
           FROM announcement_recipients r
           JOIN announcements a ON a.id = r.announcement_id
          WHERE r.employee_code = $1 ${whereExtra}
          ORDER BY a.is_pinned DESC, a.created_at DESC
          LIMIT $2`,
        [req.auth.employeeCode, req.query.limit],
      ),
      pool.query(
        'SELECT count(*) AS n FROM announcement_recipients WHERE employee_code = $1 AND NOT is_read',
        [req.auth.employeeCode],
      ),
    ]);

    return {
      ok: true,
      unreadCount: Number(unreadRes.rows[0]?.n ?? 0),
      notifications: itemsRes.rows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        category: r.category,
        targetType: r.target_type,
        targetValue: r.target_value,
        isPinned: Boolean(r.is_pinned),
        senderCode: r.sender_code,
        senderName: r.sender_name,
        createdAt: new Date(r.created_at).toISOString(),
        isRead: Boolean(r.is_read),
        readAt: r.read_at ? new Date(r.read_at).toISOString() : null,
      })),
    };
  });

  app.post('/notifications/my/:id/read', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Đánh dấu 1 thông báo đã đọc',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
    },
  }, async (req) => {
    const { rowCount } = await pool.query(
      `UPDATE announcement_recipients
          SET is_read = true, read_at = COALESCE(read_at, now())
        WHERE announcement_id = $1 AND employee_code = $2`,
      [req.params.id, req.auth.employeeCode],
    );
    if (!rowCount) throw notFound('NOTIFICATION_NOT_FOUND', 'Không tìm thấy thông báo này.');
    const unread = Number(
      (await pool.query('SELECT count(*) AS n FROM announcement_recipients WHERE employee_code = $1 AND NOT is_read', [req.auth.employeeCode])).rows[0].n,
    );
    return { ok: true, unreadCount: unread };
  });

  app.post('/notifications/my/read-all', {
    onRequest: [app.authenticate],
    schema: { tags, summary: 'Đánh dấu tất cả thông báo là đã đọc', security: auth },
  }, async (req) => {
    await pool.query(
      `UPDATE announcement_recipients SET is_read = true, read_at = COALESCE(read_at, now())
        WHERE employee_code = $1 AND NOT is_read`,
      [req.auth.employeeCode],
    );
    return { ok: true, unreadCount: 0, message: 'Đã đánh dấu đã đọc tất cả thông báo.' };
  });

  app.post('/notifications/push-token', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Đăng ký Expo Push Token của thiết bị để nhận thông báo đẩy',
      security: auth,
      body: z.object({
        token: z.string().trim().min(10).max(255),
        platform: z.string().trim().max(32).optional().default(''),
        deviceName: z.string().trim().max(120).optional().default(''),
      }),
    },
  }, async (req) => {
    const b = req.body;
    const id = `pdev-${Date.now().toString(36)}${randomInt(1000, 9999)}`;
    await pool.query(
      `INSERT INTO push_devices(id, employee_code, expo_push_token, platform, device_name, updated_at)
       VALUES ($1,$2,$3,$4,$5,now())
       ON CONFLICT (employee_code, expo_push_token)
       DO UPDATE SET platform = EXCLUDED.platform, device_name = EXCLUDED.device_name, updated_at = now()`,
      [id, req.auth.employeeCode, b.token, b.platform, b.deviceName],
    );
    return { ok: true, message: 'Đã đăng ký nhận thông báo đẩy.' };
  });

  app.delete('/notifications/push-token', {
    onRequest: [app.authenticate],
    schema: {
      tags,
      summary: 'Gỡ Expo Push Token khi đăng xuất',
      security: auth,
      querystring: z.object({ token: z.string().trim().min(1).max(255).optional() }),
    },
  }, async (req) => {
    if (req.query.token) {
      await pool.query('DELETE FROM push_devices WHERE employee_code = $1 AND expo_push_token = $2', [
        req.auth.employeeCode,
        req.query.token,
      ]);
    } else {
      await pool.query('DELETE FROM push_devices WHERE employee_code = $1', [req.auth.employeeCode]);
    }
    return { ok: true };
  });

  // ---------------- Quản trị gửi & theo dõi thông báo ----------------
  app.get('/notifications/sent', {
    onRequest: [app.requirePerm('notify:send', 'admin:hr')],
    schema: {
      tags,
      summary: 'Danh sách thông báo đã phát hành (kèm thống kê đã đọc / tổng người nhận)',
      security: auth,
      querystring: z.object({
        limit: z.coerce.number().int().min(1).max(200).optional().default(50),
      }),
    },
  }, async (req) => {
    const { rows } = await pool.query(
      `SELECT a.*,
              (SELECT count(*) FROM announcement_recipients r WHERE r.announcement_id = a.id) AS recipient_count,
              (SELECT count(*) FROM announcement_recipients r WHERE r.announcement_id = a.id AND r.is_read) AS read_count
         FROM announcements a
        ORDER BY a.is_pinned DESC, a.created_at DESC
        LIMIT $1`,
      [req.query.limit],
    );
    return {
      ok: true,
      announcements: rows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        category: r.category,
        targetType: r.target_type,
        targetValue: r.target_value,
        isPinned: Boolean(r.is_pinned),
        senderCode: r.sender_code,
        senderName: r.sender_name,
        createdAt: new Date(r.created_at).toISOString(),
        recipientCount: Number(r.recipient_count ?? 0),
        readCount: Number(r.read_count ?? 0),
      })),
    };
  });

  app.post('/notifications/send', {
    onRequest: [app.requirePerm('notify:send', 'admin:hr')],
    schema: {
      tags,
      summary: 'Gửi thông báo In-app & Push tới toàn nhân viên, công nhân, theo bộ phận hoặc cá nhân',
      security: auth,
      body: z.object({
        title: z.string().trim().min(1, 'Tiêu đề thông báo không được trống').max(200),
        body: z.string().trim().min(1, 'Nội dung thông báo không được trống').max(4000),
        category: AnnouncementCategorySchema.optional().default('general'),
        targetType: TargetTypeSchema,
        targetValue: z.string().trim().max(200).optional().default(''),
        targetEmployeeCodes: z.array(Code).max(5000).optional(),
        isPinned: z.boolean().optional().default(false),
        sendPush: z.boolean().optional().default(true),
      }),
    },
  }, async (req, reply) => {
    const b = req.body;
    if (b.targetType === 'department' && !b.targetValue.trim()) {
      throw unprocessable('DEPARTMENT_REQUIRED', 'Vui lòng chọn Bộ phận nhận thông báo.');
    }
    if (b.targetType === 'factory') {
      if (!b.targetValue.trim()) throw unprocessable('FACTORY_REQUIRED', 'Vui lòng chọn Nhà máy nhận thông báo.');
      if (!(await pool.query('SELECT 1 FROM factories WHERE id = $1', [b.targetValue.trim()])).rowCount) {
        throw unprocessable('FACTORY_NOT_FOUND', 'Không tìm thấy nhà máy nhận thông báo.');
      }
    }
    if (b.targetType === 'employees' && (!b.targetEmployeeCodes || b.targetEmployeeCodes.length === 0)) {
      throw unprocessable('EMPLOYEES_REQUIRED', 'Vui lòng chọn ít nhất 1 nhân viên nhận thông báo.');
    }
    const res = await tx(pool, (c) =>
      sendNotification({
        q: c,
        title: b.title,
        body: b.body,
        category: b.category,
        targetType: b.targetType,
        targetValue: b.targetValue,
        targetEmployeeCodes: b.targetEmployeeCodes,
        isPinned: b.isPinned,
        senderCode: req.auth.employeeCode,
        senderName: req.auth.employeeName,
        sendPush: b.sendPush,
      }),
    );
    if (res.recipientCount === 0) {
      throw unprocessable('NO_RECIPIENTS', 'Không tìm thấy nhân sự phù hợp với nhóm nhận đã chọn.');
    }
    reply.status(201);
    return {
      ok: true,
      ...res,
      message: `Đã gửi thông báo tới ${res.recipientCount} nhân sự (${res.pushTokenCount} thiết bị nhận Push).`,
    };
  });

  app.delete('/notifications/:id', {
    onRequest: [app.requirePerm('notify:send', 'admin:hr')],
    schema: {
      tags,
      summary: 'Xóa thông báo đã phát hành',
      security: auth,
      params: z.object({ id: z.string().min(1) }),
    },
  }, async (req) => {
    const r = (await pool.query('DELETE FROM announcements WHERE id = $1 RETURNING title', [req.params.id])).rows[0];
    if (!r) throw notFound('NOTIFICATION_NOT_FOUND', 'Không tìm thấy thông báo.');
    await audit(pool, req.auth.employeeCode, 'notification.delete', req.params.id, { title: r.title });
    return { ok: true, message: `Đã xóa thông báo "${r.title}".` };
  });
}

