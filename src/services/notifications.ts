import { randomInt } from 'node:crypto';
import type { Queryable } from '../db.js';
import { audit } from './org.js';

export type AnnouncementCategory = 'general' | 'urgent' | 'payslip' | 'production' | 'ot';
export type NotificationTargetType = 'all' | 'workers' | 'department' | 'factory' | 'employees';

export interface SendNotificationInput {
  q: Queryable;
  title: string;
  body: string;
  category?: AnnouncementCategory;
  targetType: NotificationTargetType;
  targetValue?: string;
  targetEmployeeCodes?: string[];
  isPinned?: boolean;
  senderCode: string;
  senderName: string;
  sendPush?: boolean;
}

export interface SendNotificationResult {
  announcementId: string;
  recipientCount: number;
  pushTokenCount: number;
  pushDispatched: boolean;
}

function newAnnId(): string {
  return `ann-${Date.now().toString(36)}${randomInt(1000, 9999)}`;
}

const EXPO_PUSH_TOKEN_RE = /^Expo(?:nent)?PushToken\[.+\]$/;

/** Gửi batch push qua Expo Push API (tối đa 100 token/lần). Không throw nếu mạng offline. */
async function dispatchExpoPush(
  tokens: string[],
  title: string,
  body: string,
  data: Record<string, unknown>,
): Promise<boolean> {
  if (tokens.length === 0 || process.env.NODE_ENV === 'test') return false;
  let dispatchedAny = false;
  for (let i = 0; i < tokens.length; i += 100) {
    const chunk = tokens.slice(i, i + 100).map((to) => ({
      to,
      sound: 'default',
      title,
      body,
      data,
    }));
    try {
      const res = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) dispatchedAny = true;
    } catch {
      // Mạng nội bộ không có internet vẫn giữ trọn vẹn thông báo In-app
    }
  }
  return dispatchedAny;
}

interface RecipientRow {
  code: string;
  name: string;
  department: string;
}

async function resolveRecipients(
  q: Queryable,
  targetType: NotificationTargetType,
  targetValue: string,
  targetEmployeeCodes: string[] | undefined,
): Promise<RecipientRow[]> {
  if (targetType === 'all') {
    const { rows } = await q.query<RecipientRow>(
      `SELECT code, name, department FROM employees WHERE status <> 'resigned' ORDER BY code`,
    );
    return rows;
  }
  if (targetType === 'workers') {
    const { rows } = await q.query<RecipientRow>(
      `SELECT e.code, e.name, e.department
         FROM employees e
        WHERE e.status <> 'resigned'
          AND e.role = 'worker'
          AND NOT EXISTS (
            SELECT 1 FROM employee_assignments a
              JOIN job_titles t ON t.id = a.title_id
             WHERE a.employee_code = e.code
               AND t.base_role IN ('cut_leader', 'approver', 'admin')
          )
        ORDER BY e.code`,
    );
    return rows;
  }
  if (targetType === 'factory') {
    // Mọi người đang có phân công (chính hoặc kiêm nhiệm) tại một vị trí thuộc nhà máy
    const { rows } = await q.query<RecipientRow>(
      `SELECT e.code, e.name, e.department
         FROM employees e
        WHERE e.status <> 'resigned'
          AND EXISTS (SELECT 1 FROM employee_assignments a JOIN work_positions p ON p.id = a.position_id
                       WHERE a.employee_code = e.code AND p.factory_id = $1)
        ORDER BY e.code`,
      [targetValue],
    );
    return rows;
  }
  if (targetType === 'department') {
    const { rows } = await q.query<RecipientRow>(
      `SELECT code, name, department
         FROM employees
        WHERE status <> 'resigned' AND lower(btrim(department)) = lower(btrim($1))
        ORDER BY code`,
      [targetValue],
    );
    return rows;
  }
  const cleanCodes = [...new Set((targetEmployeeCodes ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (cleanCodes.length === 0) return [];
  const { rows } = await q.query<RecipientRow>(
    `SELECT code, name, department FROM employees WHERE code = ANY($1) ORDER BY code`,
    [cleanCodes],
  );
  return rows;
}

/** Tạo thông báo In-app (bảo toàn theo từng người nhận) và đẩy Push Notification nếu có token hợp lệ. */
export async function sendNotification(input: SendNotificationInput): Promise<SendNotificationResult> {
  const category = input.category ?? 'general';
  const targetValue =
    input.targetValue?.trim() ||
    (input.targetType === 'all'
      ? 'Toàn công ty'
      : input.targetType === 'workers'
        ? 'Toàn bộ Công nhân'
        : input.targetType === 'employees'
          ? 'Cá nhân chọn lọc'
          : '');
  const recipients = await resolveRecipients(input.q, input.targetType, targetValue, input.targetEmployeeCodes);
  // Theo nhà máy: targetValue là id → lưu tên nhà máy để màn hình "Đã gửi" hiển thị dễ đọc
  let storedTargetValue = targetValue;
  if (input.targetType === 'factory') {
    const f = (await input.q.query('SELECT name FROM factories WHERE id = $1', [targetValue])).rows[0];
    storedTargetValue = f?.name ?? targetValue;
  }
  const annId = newAnnId();

  await input.q.query(
    `INSERT INTO announcements(id, title, body, category, target_type, target_value, is_pinned, sender_code, sender_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      annId,
      input.title.trim(),
      input.body.trim(),
      category,
      input.targetType,
      storedTargetValue,
      Boolean(input.isPinned),
      input.senderCode,
      input.senderName,
    ],
  );

  if (recipients.length > 0) {
    await input.q.query(
      `INSERT INTO announcement_recipients(announcement_id, employee_code, employee_name, department)
       SELECT $1, u.code, u.name, u.dept
         FROM unnest($2::text[], $3::text[], $4::text[]) AS u(code, name, dept)
       ON CONFLICT (announcement_id, employee_code) DO NOTHING`,
      [
        annId,
        recipients.map((r) => r.code),
        recipients.map((r) => r.name),
        recipients.map((r) => r.department),
      ],
    );
  }

  let pushTokens: string[] = [];
  if (recipients.length > 0 && input.sendPush !== false) {
    const tokenRows = (
      await input.q.query<{ expo_push_token: string }>(
        `SELECT DISTINCT expo_push_token FROM push_devices WHERE employee_code = ANY($1)`,
        [recipients.map((r) => r.code)],
      )
    ).rows;
    pushTokens = tokenRows.map((r) => r.expo_push_token).filter((t) => EXPO_PUSH_TOKEN_RE.test(t));
  }

  const shouldDispatchPush = pushTokens.length > 0 && process.env.NODE_ENV !== 'test';
  if (shouldDispatchPush) {
    const payloadTitle = input.title.trim();
    const payloadBody = input.body.trim();
    const payloadData = { announcementId: annId, category };
    // Đẩy Expo Push bất đồng bộ sau khi giao dịch CSDL hoàn tất để không làm treo nút bấm
    setImmediate(() => {
      void dispatchExpoPush(pushTokens, payloadTitle, payloadBody, payloadData).catch(() => {});
    });
  }

  await audit(input.q, input.senderCode, 'notification.send', annId, {
    category,
    targetType: input.targetType,
    targetValue,
    recipientCount: recipients.length,
    pushTokenCount: pushTokens.length,
  });

  return {
    announcementId: annId,
    recipientCount: recipients.length,
    pushTokenCount: pushTokens.length,
    pushDispatched: shouldDispatchPush,
  };
}

