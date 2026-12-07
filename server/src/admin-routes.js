import express from 'express';
import bcrypt from 'bcryptjs';
import { ROLES, USER_STATUSES } from './constants.js';
import { auditLog, getDb } from './db.js';
import { requireRole, publicUser } from './auth.js';
import { getClientIp } from './http.js';
import { validateReleaseTime } from './validation.js';

export const adminRouter = express.Router();
adminRouter.use(...requireRole(ROLES.ADMIN));

adminRouter.get('/users/:id/skill-access', (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  const skills = db.prepare('SELECT id, slug FROM skills ORDER BY slug').all();
  const skillIds = db.prepare('SELECT skill_id FROM skill_access WHERE user_id = ?').all(user.id).map(row => row.skill_id);
  res.json({ skills, skillIds, allVisible: user.role === ROLES.ADMIN });
});

adminRouter.put('/users/:id/skill-access', (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: '用户不存在' });
  if (user.role === ROLES.ADMIN) return res.status(400).json({ error: '管理员始终全部可见' });
  const ids = req.body?.skillIds;
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) return res.status(400).json({ error: '请选择有效的 Skill' });
  const selected = [...new Set(ids)];
  const valid = new Set(db.prepare('SELECT id FROM skills').all().map(row => row.id));
  if (selected.some(id => !valid.has(id))) return res.status(400).json({ error: 'Skill 不存在，请刷新后重试' });
  db.transaction(() => {
    const previous = db.prepare('SELECT skill_id FROM skill_access WHERE user_id = ?').all(user.id).map(row => row.skill_id);
    db.prepare('DELETE FROM skill_access WHERE user_id = ?').run(user.id);
    const insert = db.prepare('INSERT INTO skill_access(user_id, skill_id) VALUES (?, ?)');
    for (const id of selected) insert.run(user.id, id);
    auditLog({ actorId: req.user.id, action: 'UPDATE_SKILL_ACCESS', targetType: 'USER', targetId: String(user.id), metadata: { previous, skillIds: selected }, ip: getClientIp(req) });
  })();
  res.json({ skillIds: selected });
});

adminRouter.get('/users', (req, res) => {
  const users = getDb().prepare('SELECT * FROM users ORDER BY created_at DESC').all().map(publicUser);
  res.json({ users });
});

adminRouter.get('/password-reset-requests', (req, res) => {
  const requests = getDb().prepare(`
    SELECT p.id, p.user_id, p.requested_at,
           u.username, u.display_name, u.role, u.status AS user_status
    FROM password_reset_requests p
    JOIN users u ON u.id = p.user_id
    WHERE p.status = 'PENDING'
    ORDER BY p.requested_at ASC
  `).all().map((row) => ({
    id: row.id,
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    userStatus: row.user_status,
    requestedAt: row.requested_at,
  }));
  res.json({ requests });
});

adminRouter.get('/release-time-change-requests', (req, res) => {
  const requests = getDb().prepare(`
    SELECT c.*, v.version_no, v.status AS version_status, v.release_time AS current_release_time,
           s.slug, requester.username AS requester_username,
           requester.display_name AS requester_name
    FROM release_time_change_requests c
    JOIN skill_versions v ON v.id = c.version_id
    JOIN skills s ON s.id = v.skill_id
    JOIN users requester ON requester.id = c.requested_by
    WHERE c.status = 'PENDING'
    ORDER BY c.created_at ASC
  `).all().map((row) => ({
    id: row.id,
    versionId: row.version_id,
    slug: row.slug,
    versionNo: row.version_no,
    versionStatus: row.version_status,
    currentReleaseTime: row.current_release_time,
    previousReleaseTime: row.previous_release_time,
    requestedReleaseTime: row.requested_release_time,
    reason: row.reason,
    requesterName: row.requester_name || row.requester_username,
    createdAt: row.created_at,
  }));
  res.json({ requests });
});

adminRouter.post('/users', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const displayName = String(req.body?.displayName || '').trim();
  const role = String(req.body?.role || '');
  const temporaryPassword = String(req.body?.temporaryPassword || '');
  if (!/^[A-Za-z0-9_.-]{2,40}$/.test(username)) return res.status(400).json({ error: '用户名需为 2-40 位字母、数字、点、下划线或连字符' });
  if (!displayName || displayName.length > 60) return res.status(400).json({ error: '姓名不能为空且不能超过 60 个字符' });
  if (!Object.values(ROLES).includes(role)) return res.status(400).json({ error: '角色不合法' });
  if (temporaryPassword.length < 10 || !/[A-Za-z]/.test(temporaryPassword) || !/\d/.test(temporaryPassword)) {
    return res.status(400).json({ error: '临时密码至少 10 位，且必须同时包含字母和数字' });
  }
  const now = Date.now();
  try {
    const result = getDb().prepare(`
      INSERT INTO users(username, password_hash, display_name, role, status, must_change_password, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?)
    `).run(username, bcrypt.hashSync(temporaryPassword, 10), displayName, role, req.user.id, now, now);
    auditLog({ actorId: req.user.id, action: 'CREATE_USER', targetType: 'USER', targetId: String(result.lastInsertRowid), metadata: { username, role }, ip: getClientIp(req) });
    const created = getDb().prepare('SELECT * FROM users WHERE id = ?').get(Number(result.lastInsertRowid));
    return res.status(201).json({ user: publicUser(created) });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: '用户名已存在' });
    throw error;
  }
});

adminRouter.patch('/users/:id', (req, res) => {
  const id = Number(req.params.id);
  const target = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  const role = req.body?.role ?? target.role;
  const status = req.body?.status ?? target.status;
  if (!Object.values(ROLES).includes(role) || !Object.values(USER_STATUSES).includes(status)) return res.status(400).json({ error: '角色或状态不合法' });
  if (id === req.user.id && status === 'DISABLED') return res.status(400).json({ error: '不能停用当前登录账号' });
  if (target.role === 'ADMIN' && (role !== 'ADMIN' || status !== 'ACTIVE')) {
    const activeAdmins = getDb().prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE'").get().count;
    if (activeAdmins <= 1) return res.status(400).json({ error: '必须至少保留一个启用的管理员' });
  }
  const now = Date.now();
  getDb().prepare('UPDATE users SET role = ?, status = ?, updated_at = ? WHERE id = ?').run(role, status, now, id);
  auditLog({ actorId: req.user.id, action: 'UPDATE_USER', targetType: 'USER', targetId: String(id), metadata: { role, status }, ip: getClientIp(req) });
  const updated = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
  return res.json({ user: publicUser(updated) });
});

adminRouter.post('/users/:id/reset-password', (req, res) => {
  const id = Number(req.params.id);
  const temporaryPassword = String(req.body?.temporaryPassword || '');
  if (!getDb().prepare('SELECT id FROM users WHERE id = ?').get(id)) return res.status(404).json({ error: '用户不存在' });
  if (temporaryPassword.length < 10 || !/[A-Za-z]/.test(temporaryPassword) || !/\d/.test(temporaryPassword)) {
    return res.status(400).json({ error: '临时密码至少 10 位，且必须同时包含字母和数字' });
  }
  const now = Date.now();
  const db = getDb();
  db.transaction(() => {
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?')
      .run(bcrypt.hashSync(temporaryPassword, 10), now, id);
    db.prepare(`
      UPDATE password_reset_requests
      SET status = 'RESOLVED', resolved_by = ?, resolved_at = ?
      WHERE user_id = ? AND status = 'PENDING'
    `).run(req.user.id, now, id);
    auditLog({ actorId: req.user.id, action: 'RESET_PASSWORD', targetType: 'USER', targetId: String(id), ip: getClientIp(req) });
  })();
  return res.status(204).end();
});

adminRouter.patch('/versions/:id/release-time', (req, res) => {
  const releaseTime = validateReleaseTime(req.body?.releaseTime);
  const db = getDb();
  const version = db.prepare(`
    SELECT v.id, v.status, v.release_time, v.version_no, s.slug
    FROM skill_versions v JOIN skills s ON s.id = v.skill_id
    WHERE v.id = ?
  `).get(req.params.id);
  if (!version) return res.status(404).json({ error: '版本不存在' });
  if (version.status !== 'APPROVED') return res.status(409).json({ error: '只能调整已批准版本的投产日期' });
  if (version.release_time === releaseTime) return res.json({ version: { id: version.id, releaseTime } });
  const now = Date.now();
  db.transaction(() => {
    db.prepare('UPDATE skill_versions SET release_time = ? WHERE id = ?').run(releaseTime, version.id);
    const supersededRequests = rejectPendingReleaseTimeRequests(db, [version.id], req.user.id, now, '管理员已直接调整该版本的投产日期');
    auditLog({
      actorId: req.user.id,
      action: 'UPDATE_RELEASE_TIME',
      targetType: 'SKILL_VERSION',
      targetId: version.id,
      metadata: { slug: version.slug, versionNo: version.version_no, previousReleaseTime: version.release_time, releaseTime, supersededRequests },
      ip: getClientIp(req),
    });
  })();
  return res.json({ version: { id: version.id, releaseTime } });
});

adminRouter.patch('/releases/:releaseTime', (req, res) => {
  const previousReleaseTime = validateReleaseTime(req.params.releaseTime, { fridayOnly: false });
  const releaseTime = validateReleaseTime(req.body?.releaseTime);
  const db = getDb();
  const versions = db.prepare(`
    SELECT v.id, v.version_no, s.slug
    FROM skill_versions v JOIN skills s ON s.id = v.skill_id
    WHERE v.status = 'APPROVED' AND v.release_time = ?
  `).all(previousReleaseTime);
  if (!versions.length) return res.status(404).json({ error: '原投产日期下没有已批准版本' });
  if (previousReleaseTime === releaseTime) return res.json({ updatedCount: 0, releaseTime });
  const now = Date.now();
  db.transaction(() => {
    db.prepare("UPDATE skill_versions SET release_time = ? WHERE status = 'APPROVED' AND release_time = ?")
      .run(releaseTime, previousReleaseTime);
    const supersededRequests = rejectPendingReleaseTimeRequests(db, versions.map((version) => version.id), req.user.id, now, '管理员已直接调整该投产批次');
    auditLog({
      actorId: req.user.id,
      action: 'UPDATE_RELEASE_BATCH',
      targetType: 'RELEASE',
      targetId: previousReleaseTime,
      metadata: {
        previousReleaseTime,
        releaseTime,
        updatedCount: versions.length,
        versions: versions.map((version) => `${version.slug}@v${version.version_no}`),
        supersededRequests,
      },
      ip: getClientIp(req),
    });
  })();
  return res.json({ updatedCount: versions.length, releaseTime });
});

adminRouter.post('/release-time-change-requests/:id/review', (req, res) => {
  const decision = String(req.body?.decision || '');
  const comment = String(req.body?.comment || '').trim();
  if (!['APPROVE', 'REJECT'].includes(decision)) return res.status(400).json({ error: '审批决定不合法' });
  if (decision === 'REJECT' && comment.length < 2) return res.status(400).json({ error: '驳回时必须填写原因' });
  if (comment.length > 1000) return res.status(400).json({ error: '审批意见不能超过 1000 个字符' });
  const db = getDb();
  const outcome = db.transaction(() => {
    const request = db.prepare(`
      SELECT c.*, v.status AS version_status, v.release_time AS current_release_time,
             v.version_no, s.slug
      FROM release_time_change_requests c
      JOIN skill_versions v ON v.id = c.version_id
      JOIN skills s ON s.id = v.skill_id
      WHERE c.id = ?
    `).get(Number(req.params.id));
    if (!request) return { notFound: true };
    if (request.status !== 'PENDING') return { conflict: true };
    const now = Date.now();
    if (decision === 'APPROVE' && (request.version_status !== 'APPROVED' || request.current_release_time !== request.previous_release_time)) {
      db.prepare(`
        UPDATE release_time_change_requests
        SET status = 'REJECTED', reviewed_by = ?, review_comment = ?, reviewed_at = ?
        WHERE id = ? AND status = 'PENDING'
      `).run(req.user.id, '版本状态或投产日期已变化，原申请自动失效', now, request.id);
      auditLog({ actorId: req.user.id, action: 'REJECT_STALE_RELEASE_TIME_CHANGE', targetType: 'RELEASE_TIME_CHANGE_REQUEST', targetId: String(request.id), metadata: { versionId: request.version_id, slug: request.slug }, ip: getClientIp(req) });
      return { stale: true };
    }
    if (decision === 'APPROVE') {
      const releaseTime = validateReleaseTime(request.requested_release_time);
      db.prepare('UPDATE skill_versions SET release_time = ? WHERE id = ?').run(releaseTime, request.version_id);
    }
    const nowStatus = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    db.prepare(`
      UPDATE release_time_change_requests
      SET status = ?, reviewed_by = ?, review_comment = ?, reviewed_at = ?
      WHERE id = ? AND status = 'PENDING'
    `).run(nowStatus, req.user.id, comment || null, now, request.id);
    auditLog({
      actorId: req.user.id,
      action: decision === 'APPROVE' ? 'APPROVE_RELEASE_TIME_CHANGE' : 'REJECT_RELEASE_TIME_CHANGE',
      targetType: 'RELEASE_TIME_CHANGE_REQUEST',
      targetId: String(request.id),
      metadata: {
        versionId: request.version_id,
        slug: request.slug,
        versionNo: request.version_no,
        previousReleaseTime: request.previous_release_time,
        requestedReleaseTime: request.requested_release_time,
        comment,
      },
      ip: getClientIp(req),
    });
    return { status: nowStatus, releaseTime: decision === 'APPROVE' ? request.requested_release_time : request.current_release_time };
  })();
  if (outcome.notFound) return res.status(404).json({ error: '改期申请不存在' });
  if (outcome.conflict) return res.status(409).json({ error: '该改期申请已经处理' });
  if (outcome.stale) return res.status(409).json({ error: '版本状态或投产日期已变化，原申请已自动驳回', code: 'STALE_RELEASE_TIME_CHANGE' });
  return res.json({ request: { id: Number(req.params.id), status: outcome.status, releaseTime: outcome.releaseTime } });
});

function rejectPendingReleaseTimeRequests(db, versionIds, reviewerId, reviewedAt, comment) {
  if (!versionIds.length) return 0;
  const reject = db.prepare(`
    UPDATE release_time_change_requests
    SET status = 'REJECTED', reviewed_by = ?, review_comment = ?, reviewed_at = ?
    WHERE version_id = ? AND status = 'PENDING'
  `);
  let count = 0;
  for (const versionId of versionIds) count += reject.run(reviewerId, comment, reviewedAt, versionId).changes;
  return count;
}

adminRouter.get('/audit-logs', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const logs = getDb().prepare(`
    SELECT a.*, u.username, u.display_name
    FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
    ORDER BY a.created_at DESC LIMIT ?
  `).all(limit).map((row) => ({
    id: row.id,
    actorId: row.actor_id,
    actorName: row.display_name || row.username || '系统',
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    metadata: row.metadata ? JSON.parse(row.metadata) : null,
    ip: row.ip,
    createdAt: row.created_at,
  }));
  res.json({ logs });
});
