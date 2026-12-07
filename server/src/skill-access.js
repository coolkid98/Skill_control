import { getDb } from './db.js';
import { httpError } from './http.js';

// Only trusted SQL column expressions may be supplied by callers.
export function visibilitySql(user, column = 's.id') {
  if (user.role === 'ADMIN') return '1 = 1';
  const id = Number(user.id);
  if (!Number.isSafeInteger(id)) throw httpError(401, '请重新登录');
  return `EXISTS (SELECT 1 FROM skill_access a WHERE a.skill_id = ${column} AND a.user_id = ${id})`;
}

export function assertSkillAccess(user, skillId) {
  if (user.role === 'ADMIN') return;
  if (!getDb().prepare('SELECT 1 FROM skill_access WHERE user_id = ? AND skill_id = ?').get(user.id, skillId)) {
    throw httpError(404, 'Skill 不存在或无权访问');
  }
}
