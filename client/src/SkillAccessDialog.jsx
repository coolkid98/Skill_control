import React, { useState } from 'react';
import { api } from './api.js';
import { useAsyncData } from './components.jsx';

export default function SkillAccessDialog({ user, onClose }) {
  const [selected, setSelected] = useState([]);
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const { data, loading, error } = useAsyncData(async () => {
    const result = await api(`/admin/users/${user.id}/skill-access`);
    setSelected(result.skillIds);
    return result;
  }, [user.id]);
  async function save(event) {
    event.preventDefault(); setSaving(true); setSaveError('');
    try {
      await api(`/admin/users/${user.id}/skill-access`, { method: 'PUT', body: { skillIds: selected } });
      onClose();
    } catch (err) { setSaveError(err.message); }
    finally { setSaving(false); }
  }
  return <div className="modal-backdrop"><form className="dialog-card" onSubmit={save}>
    <h2>{user.displayName} 的 Skill 可见范围</h2>
    <p>未选中的 Skill 将不可访问。保存后立即生效，历史记录保留。</p>
    {(error || saveError) && <div className="form-error">{error || saveError}</div>}
    {loading ? <p>加载中…</p> : !error && <>
      <label>搜索 Skill<input value={search} onChange={event => setSearch(event.target.value)} /></label>
      <div className="dialog-actions"><button type="button" className="button ghost" disabled={saving} onClick={() => setSelected(data.skills.map(skill => skill.id))}>全选所有 Skill</button><button type="button" className="button ghost" disabled={saving} onClick={() => setSelected([])}>清空</button></div>
      <p>已选择 {selected.length} / {data.skills.length}</p>
      <div style={{ maxHeight: 300, overflowY: 'auto' }}>{data.skills.filter(skill => skill.slug.toLowerCase().includes(search.toLowerCase())).map(skill => <label key={skill.id} style={{ display: 'flex', alignItems: 'center', gap: 10 }}><input type="checkbox" style={{ width: 'auto' }} disabled={saving} checked={selected.includes(skill.id)} onChange={event => setSelected(current => event.target.checked ? [...current, skill.id] : current.filter(id => id !== skill.id))} />{skill.slug}</label>)}</div>
    </>}
    <div className="dialog-actions"><button type="button" className="button ghost" disabled={saving} onClick={onClose}>取消</button><button className="button primary" disabled={saving || loading || !!error}>{saving ? '保存中…' : '保存可见范围'}</button></div>
  </form></div>;
}
