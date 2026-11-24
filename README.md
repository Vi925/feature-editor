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

## Editing uploaded materials
- `POST /api/materials/open` `{url, title, course}` - opens your saved edit of that uploaded file, or downloads a fresh copy from S3 the first time.
- `POST /api/materials/original` `{url}` - the untouched original (used by "Reset to original").
The server downloads the file itself, so the S3 bucket needs **no CORS setting**. It only needs the file links to be readable
(the same links students already use). Downloads are limited to `ALLOWED_FILE_HOSTS` (default `amazonaws.com,cloudfront.net`;
add your own domain if files are served from one). Material edits are kept in their own list (`?space=materials`), separate from
lessons made in Create Course Content.

## Publishing edited materials back to S3 (the 7-minute rule)
When a teacher edits an uploaded material, every change is saved in this server's database. Once they have **stopped editing for
7 minutes** (closed the tab, walked away, or just stopped), the server writes the final edited page over the original file in S3,
so students see the update. Undo / redo are included: whatever the last saved state is, that is what gets published.

- Opening a material and not changing anything publishes nothing. Your original stays untouched.
- The first time a file is replaced, a copy of the untouched original is stored next to it as `<name>.original-backup`
  (turn off with `S3_BACKUP_ORIGINAL=0`). The server also keeps the original, so **Reset to original** works, and resetting
  puts the exact original file back on S3 after the same 7 minutes.
- If S3 is unreachable the edit is never lost: the server retries with growing pauses (up to 30 minutes) until it succeeds.

**It is off until you turn it on**, because it needs permission to write to your bucket. In `.env`:

| Name | What it does |
|---|---|
| `S3_PUSH=1` | switch publishing on |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | credentials of an IAM user that may write to the bucket (not needed if the server runs on EC2 with a role attached) |
| `AWS_REGION` | the bucket's region, default `ap-south-1` (only used when the file link does not contain it) |
| `S3_BUCKET` | only if files are served through CloudFront or your own domain (so the bucket can't be read off the link) |
| `PUSH_IDLE_MS` | quiet time before publishing, default `420000` (7 minutes) |

Smallest permission the IAM user needs:

```json
{ "Version": "2012-10-17",
  "Statement": [{ "Effect": "Allow", "Action": "s3:PutObject", "Resource": "arn:aws:s3:::YOUR-BUCKET/*" }] }
```

Notes: enable **S3 versioning** on the bucket if you want to be able to roll files back. If students open the files through CloudFront,
cached copies may stay stale until the cache expires or is invalidated (the server uploads with `Cache-Control: no-cache`).
`published-shell.html` is the page frame (styles and scripts) the server fills with each lesson; it was generated from this
version of the editor, so regenerate it if you ever change the editor's look.
