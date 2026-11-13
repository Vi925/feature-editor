# lesson-server

Small standalone service that stores lessons for the lesson editor (autosave, open, delete). Express + SQLite, one file, no cloud services.

## Run
Needs Node 22.13 or newer (SQLite is built in, nothing native to compile).

    npm install
    npm start                      # http://localhost:3001

The database is created automatically at `data/lessons.db`. Back up that one file and you've backed up everything.

## Settings
Copy `.env.example` to `.env`, fill it in, and `npm start` picks it up automatically (restart after editing).

| Name | What it does |
|---|---|
| `PORT` | default 3001 |
| `JWT_SECRET` | the secret your login service signs tokens with. **Set it in production**: every request then needs `Authorization: Bearer <token>` and each lesson belongs to the token's `sub`. Empty = single-user dev mode. |
| `JWT_ALG` | default `HS256` |
| `CORS_ORIGIN` | the site the editor is served from, e.g. `https://your-site.com`. Default `*`. |
| `DB_FILE` | default `./data/lessons.db` |

## Solo use (no login)
Keep `lesson-editor.html` in this folder, run `npm start`, and open http://localhost:3001 . Leave `JWT_SECRET` empty: everything is saved under one shared user.
(Double-clicking the html file also works while the server is running; it talks to http://localhost:3001 by default.)

## Multi-user later
No code changes: put your login secret in `JWT_SECRET` in `.env` and restart. From then on every request needs a valid token and each person only sees their own lessons.

## Connect a separately hosted editor (e.g. S3)
The editor looks for the server in this order: `?api=https://your-server` in its URL, then
`<meta name="lesson-api" content="https://your-server">` in its HTML, then the same site it was loaded from.
If no server answers, the editor works exactly as before, just without autosave and Open HTML.

## API (all under /api)
- `GET /lessons` - your lessons (newest first)
- `POST /lessons` - `{title, course, html}` creates one
- `GET /lessons/:id` - one lesson with its html
- `PUT /lessons/:id` - autosave `{title, course, html, baseVersion}`; replies 409 if the lesson changed elsewhere
- `DELETE /lessons/:id` - removes it from the list (kept in the database, marked deleted)
