// Lesson store: autosave + open/list/delete for the lesson editor, plus "edit an uploaded material".
// Express + SQLite, one file, no cloud services.
import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// Minimal .env loader, so `npm start` needs no special Node flags (real environment variables win over the file)
try {
  for (const line of fs.readFileSync(path.join(here, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const v = /^(['"]).*\1$/.test(m[2]) ? m[2].slice(1, -1) : m[2];
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
} catch { /* no .env file: that's fine */ }

// SQLite is built into Node 22.13+ (nothing native to compile)
let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch {
  console.error(`\nThis server needs Node.js 22.13 or newer. You are running ${process.versions.node}.\nInstall a current Node, for example:\n  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash\n  (open a new terminal)  nvm install 22\n`);
  process.exit(1);
}
const PORT = Number(process.env.PORT || 3001);
const DB_FILE = process.env.DB_FILE || path.join(here, 'data', 'lessons.db');
const JWT_SECRET = process.env.JWT_SECRET || '';          // set it to require logins; empty = single-user dev mode
const JWT_ALG = process.env.JWT_ALG || 'HS256';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';       // e.g. https://your-site.com (comma separated)
// Where uploaded material files may be downloaded from (S3 by default). Comma separated domain list.
const FILE_HOSTS = (process.env.ALLOWED_FILE_HOSTS || 'amazonaws.com,cloudfront.net').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// Publishing edited materials back to S3 (off until you set S3_PUSH=1 and give the server permission to write to the bucket)
const yes = (v) => ['1', 'true', 'on', 'yes'].includes(String(v || '').toLowerCase());
const S3_PUSH = yes(process.env.S3_PUSH);
const PUSH_IDLE_MS = Number(process.env.PUSH_IDLE_MS || 7 * 60 * 1000);    // quiet time before an edit goes live
const PUSH_CHECK_MS = Number(process.env.PUSH_CHECK_MS || 30 * 1000);      // how often the server looks for edits that are due
const AWS_REGION = process.env.AWS_REGION || 'ap-south-1';
const S3_BUCKET = process.env.S3_BUCKET || '';       // only needed if files are served through CloudFront / your own domain
const S3_ENDPOINT = process.env.S3_ENDPOINT || '';   // MinIO or a test server
const S3_BACKUP = process.env.S3_BACKUP_ORIGINAL !== '0';   // keep a copy of the untouched file next to it the first time it's replaced
const PUSH_MINUTES = S3_PUSH ? Math.max(1, Math.round(PUSH_IDLE_MS / 60000)) : null;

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
// additive upgrades for existing databases (nothing is removed or rewritten)
const cols = db.prepare('PRAGMA table_info(lessons)').all().map((c) => c.name);
if (!cols.includes('space')) db.exec("ALTER TABLE lessons ADD COLUMN space TEXT NOT NULL DEFAULT 'content'");
if (!cols.includes('source_url')) db.exec('ALTER TABLE lessons ADD COLUMN source_url TEXT');
if (!cols.includes('raw')) db.exec('ALTER TABLE lessons ADD COLUMN raw INTEGER NOT NULL DEFAULT 0');   // 1 = still the untouched original file
for (const [name, def] of [
  ['original_html', 'TEXT'], ['edited', 'INTEGER NOT NULL DEFAULT 0'], ['pub_json', 'TEXT'], ['activity_at', 'TEXT'],
  ['pushed_state', "TEXT NOT NULL DEFAULT 'original'"], ['pushed_version', 'INTEGER NOT NULL DEFAULT 0'], ['pushed_at', 'TEXT'],
  ['push_error', 'TEXT'], ['push_tries', 'INTEGER NOT NULL DEFAULT 0'], ['next_try_at', 'TEXT'], ['backup_done', 'INTEGER NOT NULL DEFAULT 0'],
  ['opened_at', 'TEXT'],
]) if (!cols.includes(name)) db.exec(`ALTER TABLE lessons ADD COLUMN ${name} ${def}`);
db.exec('CREATE INDEX IF NOT EXISTS idx_lessons_source ON lessons (owner, source_url)');

const FIELDS = 'id, title, course, html, version, updated_at, source_url, space, raw';
const q = {
  list:     db.prepare('SELECT id, title, course, updated_at, source_url FROM lessons WHERE owner = ? AND space = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 500'),
  get:      db.prepare(`SELECT ${FIELDS} FROM lessons WHERE id = ? AND owner = ? AND deleted_at IS NULL`),
  bySource: db.prepare(`SELECT ${FIELDS}, original_html FROM lessons WHERE owner = ? AND source_url = ? AND deleted_at IS NULL ORDER BY id LIMIT 1`),
  insert:   db.prepare('INSERT INTO lessons (owner, title, course, html, space, source_url, raw, original_html, activity_at, pushed_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  update:   db.prepare(`UPDATE lessons SET title = ?, course = ?, html = ?, raw = 0,
                          edited = CASE ? WHEN 'edit' THEN 1 WHEN 'reset' THEN 0 ELSE edited END,
                          pub_json = CASE ? WHEN 1 THEN ? ELSE pub_json END,
                          activity_at = ?, version = version + 1, updated_at = ?
                        WHERE id = ? AND owner = ? AND deleted_at IS NULL AND version = ?`),
  touch:    db.prepare('UPDATE lessons SET activity_at = ? WHERE id = ?'),
  opened:   db.prepare('UPDATE lessons SET opened_at = ? WHERE id = ?'),
  last:     db.prepare(`SELECT ${FIELDS} FROM lessons WHERE owner = ? AND deleted_at IS NULL ORDER BY MAX(COALESCE(opened_at, ''), updated_at) DESC, id DESC LIMIT 1`),
  remove:   db.prepare('UPDATE lessons SET deleted_at = ? WHERE id = ? AND owner = ? AND deleted_at IS NULL'),
  due:      db.prepare(`SELECT id, source_url, version, edited, pub_json, original_html, backup_done, push_tries FROM lessons
                        WHERE space = 'materials' AND source_url IS NOT NULL AND deleted_at IS NULL AND activity_at IS NOT NULL AND activity_at <= ?
                          AND (next_try_at IS NULL OR next_try_at <= ?)
                          AND ((edited = 1 AND version > pushed_version) OR (edited = 0 AND pushed_state = 'edited')) LIMIT 20`),
  pushed:   db.prepare('UPDATE lessons SET pushed_state = ?, pushed_version = ?, pushed_at = ?, push_error = NULL, push_tries = 0, next_try_at = NULL WHERE id = ?'),
  pushFail: db.prepare('UPDATE lessons SET push_error = ?, push_tries = ?, next_try_at = ? WHERE id = ?'),
  backedUp: db.prepare('UPDATE lessons SET backup_done = 1 WHERE id = ?'),
  status:   db.prepare('SELECT edited, version, pushed_state, pushed_version, pushed_at, push_error, next_try_at, activity_at, source_url FROM lessons WHERE id = ? AND owner = ? AND deleted_at IS NULL'),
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
const spaceOf = (v) => (typeof v === 'string' && /^[a-z0-9_-]{1,20}$/.test(v) ? v : 'content');
const fail = (status, message) => Object.assign(new Error(message), { status });

// Downloads an uploaded material from S3 on the server, so the bucket needs no CORS setting.
async function fetchOriginal(url) {
  let u;
  try { u = new URL(str(url, 2000)); } catch { throw fail(400, 'bad file link'); }
  const host = u.hostname.toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || !FILE_HOSTS.some((d) => host === d || host.endsWith('.' + d))) {
    throw fail(400, 'that file location is not allowed');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(u, { redirect: 'error', signal: ctrl.signal });
    if (!r.ok) throw fail(502, `could not download the original file (HTTP ${r.status})`);
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (ct && !/(html|text|xml|octet-stream)/.test(ct)) throw fail(415, "this file type can't be edited here");
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 25_000_000) throw fail(413, 'file too large');
    return buf.toString('utf8');
  } catch (e) {
    if (e.status) throw e;
    throw fail(502, 'could not download the original file');
  } finally { clearTimeout(timer); }
}

app.get('/api/health', (_req, res) => res.json({ ok: true, auth: Boolean(JWT_SECRET) }));

app.get('/api/lessons', auth, (req, res) => res.json({ lessons: q.list.all(req.owner, spaceOf(req.query.space)) }));

app.post('/api/lessons', auth, (req, res) => {
  const { title, course, html, space } = req.body || {};
  const t = now();
  const r = q.insert.run(req.owner, str(title, 300) || 'Untitled lesson', str(course, 300), str(html, 40_000_000), spaceOf(space), null, 0, null, t, 0, t, t);
  res.status(201).json({ id: Number(r.lastInsertRowid), version: 1, updated_at: t });
});

// The lesson (or edited material) you opened or edited most recently, on any device: this is what the editor reopens.
app.get('/api/lessons/last', auth, (req, res) => {
  const row = q.last.get(req.owner);
  res.json({ lesson: row ? { ...row, push_minutes: row.source_url ? PUSH_MINUTES : null } : null });
});

app.get('/api/lessons/:id', auth, (req, res) => {
  const id = idOf(req); const row = id && q.get.get(id, req.owner);
  if (!row) return res.status(404).json({ error: 'not found' });
  q.opened.run(now(), row.id);
  res.json({ ...row, push_minutes: row.source_url ? PUSH_MINUTES : null });
});

// Autosave: succeeds only if the client saw the latest version (stops two tabs silently overwriting each other).
app.put('/api/lessons/:id', auth, (req, res) => {
  const id = idOf(req); const { title, course, html, baseVersion, kind: k, pub } = req.body || {};
  // kind: 'edit' (default) | 'conversion' (the automatic first save of a freshly opened material - not a real edit) | 'reset' (back to the original)
  const kind = ['edit', 'conversion', 'reset'].includes(k) ? k : 'edit';
  let setPub = 0, pubJson = null;
  if (kind === 'reset') setPub = 1;
  else if (kind === 'edit' && pub && typeof pub === 'object') {
    setPub = 1;
    pubJson = JSON.stringify({ title: str(pub.title, 600), course: str(pub.course, 600), side: str(pub.side, 5_000_000), body: str(pub.body, 40_000_000) });
  }
  if (!id) return res.status(404).json({ error: 'not found' });
  const t = now();
  const r = q.update.run(str(title, 300) || 'Untitled lesson', str(course, 300), str(html, 40_000_000), kind, setPub, pubJson, t, t, id, req.owner, Number(baseVersion));
  if (r.changes === 1) return res.json({ version: Number(baseVersion) + 1, updated_at: t });
  const row = q.get.get(id, req.owner);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.status(409).json({ error: 'conflict', version: row.version });
});

// Is the student-facing file in S3 up to date with this edit?  off | original | pending | live | error
function pushStatus(r) {
  if (!r || !r.source_url) return null;
  if (!S3_PUSH) return { state: 'off' };
  const dueAt = new Date(Math.max(Date.parse(r.activity_at || 0) + PUSH_IDLE_MS, r.next_try_at ? Date.parse(r.next_try_at) : 0)).toISOString();
  if ((r.edited === 1 && r.version > r.pushed_version) || (r.edited === 0 && r.pushed_state === 'edited')) {
    return r.push_error ? { state: 'error', error: r.push_error, dueAt } : { state: 'pending', dueAt };
  }
  return r.pushed_state === 'edited' ? { state: 'live', at: r.pushed_at } : { state: 'original' };
}
app.get('/api/lessons/:id/status', auth, (req, res) => {
  const id = idOf(req); const row = id && q.status.get(id, req.owner);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json({ push: pushStatus(row) });
});

app.delete('/api/lessons/:id', auth, (req, res) => {
  const id = idOf(req);
  res.json({ deleted: Boolean(id && q.remove.run(now(), id, req.owner).changes) });
});

// Open an uploaded material for editing: your saved edit if there is one, otherwise a fresh copy pulled from S3.
app.post('/api/materials/open', auth, async (req, res) => {
  try {
    const { url, title, course } = req.body || {};
    let row = q.bySource.get(req.owner, str(url, 2000));
    if (!row) {
      const html = await fetchOriginal(url);
      const t = now();
      const r = q.insert.run(req.owner, str(title, 300) || 'Untitled material', str(course, 300), html, 'materials', str(url, 2000), 1, html, t, 1, t, t);
      row = q.get.get(Number(r.lastInsertRowid), req.owner);
    } else { q.touch.run(now(), row.id); q.opened.run(now(), row.id); }   // opening counts as activity, so nothing is published while you're working
    res.json({ id: row.id, version: row.version, title: row.title, course: row.course, html: row.html, source_url: row.source_url, raw: Boolean(row.raw), push_minutes: PUSH_MINUTES });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// The untouched original (for "Reset to original"). Uses the copy kept when the material was first opened, because once an edit
// has been published, S3 itself no longer holds the original.
app.post('/api/materials/original', auth, async (req, res) => {
  try {
    const url = str(req.body?.url, 2000), row = q.bySource.get(req.owner, url);
    res.json({ html: row?.original_html || (await fetchOriginal(url)) });
  }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---------- publish edited materials back to S3 once the teacher has been quiet for PUSH_IDLE_MS ----------
function locateS3(url) {
  const u = new URL(url), host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let m;
  if ((m = host.match(/^(.+)\.s3[.-]([a-z0-9-]+)\.amazonaws\.com$/))) return { bucket: m[1], region: m[2], key: parts.join('/') };
  if ((m = host.match(/^(.+)\.s3\.amazonaws\.com$/))) return { bucket: m[1], region: AWS_REGION, key: parts.join('/') };
  if ((m = host.match(/^s3[.-]([a-z0-9-]+)\.amazonaws\.com$/))) return { bucket: parts[0], region: m[1], key: parts.slice(1).join('/') };
  if (host === 's3.amazonaws.com') return { bucket: parts[0], region: AWS_REGION, key: parts.slice(1).join('/') };
  if (S3_ENDPOINT) return { bucket: parts[0], region: AWS_REGION, key: parts.slice(1).join('/') };
  if (S3_BUCKET) return { bucket: S3_BUCKET, region: AWS_REGION, key: parts.join('/') };
  throw new Error(`cannot tell which S3 bucket ${host} belongs to (set S3_BUCKET)`);
}
const s3Clients = new Map();
async function putHtml(url, html, keySuffix = '') {
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const { bucket, region, key } = locateS3(url);
  if (!bucket || !key) throw new Error('could not work out the S3 location of this file');
  let c = s3Clients.get(region);
  if (!c) { c = new S3Client({ region, ...(S3_ENDPOINT ? { endpoint: S3_ENDPOINT, forcePathStyle: true } : {}) }); s3Clients.set(region, c); }
  await c.send(new PutObjectCommand({ Bucket: bucket, Key: key + keySuffix, Body: Buffer.from(html, 'utf8'), ContentType: 'text/html; charset=utf-8', CacheControl: 'no-cache' }));
}
let shellCache = null;
const shell = () => (shellCache ??= fs.readFileSync(path.join(here, 'published-shell.html'), 'utf8'));
async function pushOne(row) {
  let html;
  if (row.edited === 1) {   // the finished page = the editor's page frame + the lesson the editor sent with the last save
    const pub = JSON.parse(row.pub_json || 'null');
    if (!pub) throw new Error('no finished page stored for this edit');
    html = shell().replace(/@@(TITLE|COURSE|SIDE|BODY)@@/g, (_m, key) => pub[key.toLowerCase()] ?? '');
  } else html = row.original_html;   // edits were reset: put the untouched file back
  if (!html) throw new Error('nothing to publish');
  if (row.edited === 1 && S3_BACKUP && !row.backup_done && row.original_html) {
    await putHtml(row.source_url, row.original_html, '.original-backup');
    q.backedUp.run(row.id);
  }
  await putHtml(row.source_url, html);
}
let pushing = false;
async function runPushes() {
  if (!S3_PUSH || pushing) return;
  pushing = true;
  try {
    for (const row of q.due.all(new Date(Date.now() - PUSH_IDLE_MS).toISOString(), now())) {
      try {
        await pushOne(row);
        q.pushed.run(row.edited === 1 ? 'edited' : 'original', row.version, now(), row.id);
        console.log(`published material #${row.id} to S3 (${row.edited === 1 ? 'edited version' : 'original restored'})`);
      } catch (e) {
        const tries = row.push_tries + 1;
        q.pushFail.run(String(e.message || e).slice(0, 500), tries, new Date(Date.now() + Math.min(30 * 60_000, PUSH_CHECK_MS * 2 ** tries)).toISOString(), row.id);
        console.error(`could not publish material #${row.id} (attempt ${tries}): ${e.message || e}`);
      }
    }
  } finally { pushing = false; }
}
if (S3_PUSH) { setInterval(runPushes, PUSH_CHECK_MS); setTimeout(runPushes, 5000); }

// Serves the editor itself at http://localhost:PORT/ if lesson-editor.html sits next to this file (or in ./public/index.html)
const pub = path.join(here, 'public');
const editorFile = [path.join(here, 'lesson-editor.html'), path.join(pub, 'index.html')].find((f) => fs.existsSync(f));
if (editorFile) app.get(['/', '/lesson-editor.html'], (_req, res) => res.sendFile(editorFile));
const assetsDir = path.join(here, 'lesson-editor-assets');
if (fs.existsSync(assetsDir)) app.use('/lesson-editor-assets', express.static(assetsDir, { maxAge: '1y', immutable: true }));

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'lesson too large' });
  console.error(err); res.status(500).json({ error: 'server error' });
});

app.listen(PORT, () => {
  if (editorFile) console.log(`Editor:  http://localhost:${PORT}/`);
  console.log(S3_PUSH ? `S3 publishing: ON (edits go live after ${Math.round(PUSH_IDLE_MS / 1000)}s of quiet)` : 'S3 publishing: off (set S3_PUSH=1 to enable)');
  console.log(`lesson-server on :${PORT}  db=${DB_FILE}  auth=${JWT_SECRET ? 'JWT required' : 'OFF (single-user dev mode)'}`);
});
