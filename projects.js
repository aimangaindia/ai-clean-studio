/* My Projects: saved on THIS device only (IndexedDB). Nothing is uploaded. Images only: video files are too large to keep reliably. */
(function () {
  'use strict';
  const DB = 'aics-projects', ST = 'projects';
  function open() { return new Promise((res, rej) => { if (!window.indexedDB) return rej(new Error('This browser does not allow saving projects (IndexedDB is unavailable, for example in a private window).')); let r; try { r = indexedDB.open(DB, 1); } catch (e) { return rej(new Error('Saving projects is blocked in this browser.')); }
    r.onupgradeneeded = () => r.result.createObjectStore(ST, { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(new Error('Could not open local storage: ' + (r.error && r.error.message))); }); }
  const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction(ST, mode), st = t.objectStore(ST); let out; try { out = fn(st); } catch (e) { rej(e); return; } t.oncomplete = () => { db.close(); res(out && out.result !== undefined ? out.result : out); }; t.onerror = t.onabort = () => { db.close(); rej(new Error(t.error && t.error.name === 'QuotaExceededError' ? 'Not enough free storage on this device to save the project.' : 'Saving failed: ' + (t.error && t.error.message))); }; }); };
  const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  async function save(p) { const rec = { id: p.id || uid(), name: p.name || 'Untitled', created: p.created || Date.now(), updated: Date.now(), original: p.original, originalName: p.originalName, width: p.width, height: p.height, mask: p.mask || null, params: p.params || {}, result: p.result || null, resultFmt: p.resultFmt || null, verified: p.verified == null ? null : p.verified };
    await tx('readwrite', st => { st.put(rec); }); return rec.id; }
  async function list() { const db = await open(); return new Promise((res, rej) => { const out = []; const r = db.transaction(ST).objectStore(ST).openCursor(); r.onsuccess = () => { const c = r.result; if (c) { const v = c.value; out.push({ id: v.id, name: v.name, updated: v.updated, width: v.width, height: v.height, hasResult: !!v.result, verified: v.verified, size: (v.original ? v.original.size : 0) + (v.result ? v.result.size : 0), thumb: v.result || v.original }); c.continue(); } else { db.close(); res(out.sort((a, b) => b.updated - a.updated)); } }; r.onerror = () => { db.close(); rej(r.error); }; }); }
  async function get(id) { const db = await open(); return new Promise((res, rej) => { const r = db.transaction(ST).objectStore(ST).get(id); r.onsuccess = () => { db.close(); res(r.result || null); }; r.onerror = () => { db.close(); rej(r.error); }; }); }
  async function remove(id) { await tx('readwrite', st => { st.delete(id); }); }
  async function rename(id, name) { const v = await get(id); if (!v) throw new Error('Project not found.'); v.name = name; v.updated = Date.now(); await tx('readwrite', st => { st.put(v); }); }
  window.Projects = { save, list, get, remove, rename };
})();
