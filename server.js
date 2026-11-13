// Lesson store: autosave + open/list/delete for the lesson editor. Express + SQLite, one file, no cloud services.
import express from 'express';
import cors from 'cors';
import { DatabaseSync } from 'node:sqlite';   // built into Node 22.13+, no native add-ons to install
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3001);
const DB_FILE = process.env.DB_FILE || path.join(here, 'data', 'lessons.db');
const JWT_SECRET = process.env.JWT_SECRET || '';          // set it to require logins; empty = single-user dev mode
const JWT_ALG = process.env.JWT_ALG || 'HS256';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';       // e.g. https://your-site.com (comma separated)

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS lessons (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner      TEXT    NOT NULL,
  title      TEXT    NOT NULL DEFAULT 'Untitled lesson',
  course     TEXT    NOT NULL DEFAULT '',
  html       TEXT    NOT NULL DEFAULT '',
  version    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_lessons_owner ON lessons (owner, deleted_at, updated_at);
`);

const q = {
  list:   db.prepare('SELECT id, title, course, updated_at FROM lessons WHERE owner = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 500'),
  get:    db.prepare('SELECT id, title, course, html, version, updated_at FROM lessons WHERE id = ? AND owner = ? AND deleted_at IS NULL'),
  insert: db.prepare('INSERT INTO lessons (owner, title, course, html, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
  update: db.prepare('UPDATE lessons SET title = ?, course = ?, html = ?, version = version + 1, updated_at = ? WHERE id = ? AND owner = ? AND deleted_at IS NULL AND version = ?'),
  remove: db.prepare('UPDATE lessons SET deleted_at = ? WHERE id = ? AND owner = ? AND deleted_at IS NULL'),
};

const app = express();
app.use(cors({ origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN.split(',').map((s) => s.trim()) }));
app.use(express.json({ limit: '50mb' }));   // lessons can contain embedded images

// The owner always comes from the verified token, never from the request body, so users can't see each other's lessons.
function auth(req, res, next) {
  if (!JWT_SECRET) { req.owner = 'local'; return next(); }
  const h = req.headers.authorization || '';
  try {
    const p = jwt.verify(h.startsWith('Bearer ') ? h.slice(7) : '', JWT_SECRET, { algorithms: [JWT_ALG] });
    const id = p.sub ?? p.user_id ?? p.id ?? p.email;
    if (id === undefined || id === null || id === '') throw new Error('no subject');
    req.owner = String(id);
    next();
  } catch { res.status(401).json({ error: 'unauthorized' }); }
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const now = () => new Date().toISOString();
const idOf = (req) => { const n = Number(req.params.id); return Number.isInteger(n) && n > 0 ? n : null; };

app.get('/api/health', (_req, res) => res.json({ ok: true, auth: Boolean(JWT_SECRET) }));

app.get('/api/lessons', auth, (req, res) => res.json({ lessons: q.list.all(req.owner) }));

app.post('/api/lessons', auth, (req, res) => {
  const { title, course, html } = req.body || {};
  const t = now();
  const r = q.insert.run(req.owner, str(title, 300) || 'Untitled lesson', str(course, 300), str(html, 40_000_000), t, t);
  res.status(201).json({ id: Number(r.lastInsertRowid), version: 1, updated_at: t });
});

app.get('/api/lessons/:id', auth, (req, res) => {
  const id = idOf(req); const row = id && q.get.get(id, req.owner);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(row);
});

// Autosave: succeeds only if the client saw the latest version (stops two tabs silently overwriting each other).
app.put('/api/lessons/:id', auth, (req, res) => {
  const id = idOf(req); const { title, course, html, baseVersion } = req.body || {};
  if (!id) return res.status(404).json({ error: 'not found' });
  const t = now();
  const r = q.update.run(str(title, 300) || 'Untitled lesson', str(course, 300), str(html, 40_000_000), t, id, req.owner, Number(baseVersion));
  if (r.changes === 1) return res.json({ version: Number(baseVersion) + 1, updated_at: t });
  const row = q.get.get(id, req.owner);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.status(409).json({ error: 'conflict', version: row.version });
});

app.delete('/api/lessons/:id', auth, (req, res) => {
  const id = idOf(req);
  res.json({ deleted: Boolean(id && q.remove.run(now(), id, req.owner).changes) });
});

// Serves the editor itself at http://localhost:PORT/ if lesson-editor.html sits next to this file (or in ./public/index.html)
const pub = path.join(here, 'public');
const editorFile = [path.join(here, 'lesson-editor.html'), path.join(pub, 'index.html')].find((f) => fs.existsSync(f));
if (editorFile) app.get(['/', '/lesson-editor.html'], (_req, res) => res.sendFile(editorFile));

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'lesson too large' });
  console.error(err); res.status(500).json({ error: 'server error' });
});

app.listen(PORT, () => {
  if (editorFile) console.log(`Editor:  http://localhost:${PORT}/`);
  console.log(`lesson-server on :${PORT}  db=${DB_FILE}  auth=${JWT_SECRET ? 'JWT required' : 'OFF (single-user dev mode)'}`);
});
