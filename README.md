# Termboard

Termboard turns syllabus dates into reviewable planner deadlines, can add approved deadlines to Google Calendar, and shows a week-by-week workload view.

## Run locally

Use Node.js 22.13 or later. In PowerShell:

```powershell
npm.cmd install
Copy-Item .env.example .env
npm.cmd start
```

Open <http://127.0.0.1:4174/>. Keep the server process running while using the app. The local server binds to `127.0.0.1` by default.

## Try the sample syllabi

Generate a selectable-text syllabus and a scanned-image syllabus:

```powershell
npm.cmd run samples:generate
```

The files appear in `samples/`. In Termboard, upload `sample_syllabus.pdf` to check text extraction, then upload `sample_scanned_syllabus.pdf` to exercise OCR. On its first OCR use, Tesseract downloads its English language data; it is cached under `.data/tesseract` for later runs. This first download needs outbound internet access.

Run the automated end-to-end check with `npm.cmd run samples:smoke`. It starts a temporary local server and checks extracted dates, scanned-page OCR, account creation, and workspace recovery after a server restart.

## Extraction and review

- PDFs are processed by the local server, up to 20 MB and 100 pages. The PDF itself is not saved.
- Selectable text is read page by page. Scanned pages use English OCR, up to 40 pages per upload.
- The local pattern matcher runs without an API key. To use AI extraction, set `OPENAI_API_KEY` and `OPENAI_MODEL` in `.env` to a model available to your account that supports structured outputs. Only extracted page text is sent to the OpenAI API, not the PDF file.
- The review panel shows the source excerpt and page for each suggestion. Review and correct dates before adding them to your planner.
- Set the course year, Week 1 start date, and (optionally) term end date from the term button. The date resolver understands month/day dates and weekday phrases such as “Friday of Week 5” when the course context is sufficient. Unresolved dates stay unassigned for manual review.

## Accounts and saved data

You can use the planner without signing in; that workspace stays in the current browser. Create an account or sign in to save the deadline list and course details in the server's SQLite database. The database and OCR cache live under `.data/` by default. Back up that directory to preserve accounts and workspaces.

Accounts store scrypt password hashes and opaque session-token hashes in SQLite. New accounts must verify their email before signing in. Users can request a one-hour password reset link; reset revokes all active sessions. Verification links expire after 24 hours, and only token hashes are stored. Existing accounts from earlier versions are preserved as verified during the database migration.

For local development, verification and reset links print in the server log when Resend is not configured. Production requires `APP_BASE_URL`, `RESEND_API_KEY`, and `EMAIL_FROM`; signup and recovery stay disabled until these are set. Send through Resend's email API and use a verified sender domain. Keep `.data` backed up and use HTTPS before exposing an account system publicly.

## Google Calendar

1. Enable the Google Calendar API in a Google Cloud project and create an OAuth client for a web application.
2. Register the redirect URI shown in `.env` (the local default is `http://127.0.0.1:4174/api/google/callback`). For a hosted deployment, set `GOOGLE_REDIRECT_URI` to the public HTTPS callback URL and register that exact URL with Google.
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `APP_ENCRYPTION_KEY` in `.env`. Generate the encryption key locally with:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

4. Restart Termboard, sign in, and choose **Connect Google Calendar**.

Google tokens are encrypted with AES-256-GCM in the database. Keep the same `APP_ENCRYPTION_KEY` across restarts and backups; changing it makes existing tokens unreadable. Termboard uses the primary calendar and creates or updates an all-day event only when the student chooses to sync a reviewed deadline. It stores a link key to manage only events created by Termboard. Google may require OAuth verification before a public launch. [Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth) · [Web-server OAuth flow](https://developers.google.com/identity/protocols/oauth2/web-server)

## Container deployment

Create `.env` as above, set the production `GOOGLE_REDIRECT_URI` if using Calendar, and start the container with Docker Compose:

```powershell
docker compose up --build -d
```

The container listens on port 4173 and stores SQLite and the OCR cache in the persistent `termboard-data` volume. Put it behind an HTTPS reverse proxy for public access. For backups, stop writes briefly or use SQLite's backup mechanism before copying the volume. Run one application replica with this SQLite configuration; use a shared database designed for concurrent replicas before scaling horizontally.

## Deploy to Render

The repository includes `render.yaml` for a single-instance Docker deployment with a persistent disk mounted at `/app/.data`. This is important because Render's default filesystem is temporary, while Termboard keeps account data and encrypted Calendar tokens in SQLite.

1. Push this project to a GitHub repository. Do not commit `.env`, `.data/`, API keys, or Google client secrets.
2. In Render, choose **New > Blueprint**, connect the repository, and deploy the `render.yaml` Blueprint. Enter your `RESEND_API_KEY` and `EMAIL_FROM` when prompted. The included `0.5c-512mb` web service and persistent disk are paid Render resources.
3. After the first deploy, open the service's **Environment** settings and set `APP_BASE_URL` to the service's HTTPS origin. Add `OPENAI_API_KEY` and `OPENAI_MODEL` if you want AI extraction. To enable Calendar, add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `APP_ENCRYPTION_KEY`.
4. Copy the deployed HTTPS URL, set `APP_BASE_URL` to that origin, then set `GOOGLE_REDIRECT_URI` to `https://YOUR-SERVICE-URL/api/google/callback`. Add that exact callback URL under the Google OAuth client's **Authorized redirect URIs**, then redeploy.
5. Open the deployed site, create an account, upload a sample syllabus, review the extracted deadlines, and test Calendar sync if configured.

Generate `APP_ENCRYPTION_KEY` locally (do not put it in Git):

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Keep this key and the persistent disk backed up. The SQLite setup is designed for one instance. Email verification and password recovery are included. For a broader public launch, configure a verified sender domain and monitor Resend delivery; the app currently uses process-local auth throttling and is intended to run as one instance with SQLite.

## Useful routes

- `GET /api/health` reports server health.
- `POST /api/extract` accepts a PDF and returns page text and deadline suggestions.
- `POST /api/auth/register`, `POST /api/auth/verify`, and `POST /api/auth/verification/request` manage signup verification.
- `POST /api/auth/password/forgot` and `POST /api/auth/password/reset` manage account recovery; `POST /api/auth/login`, `GET /api/auth/me`, and `POST /api/auth/logout` manage sessions.
- `GET` and `PUT /api/workspace` load or save the signed-in workspace.

Google Calendar credentials and an OpenAI API key are optional. Without them, calendar sync stays disabled and extraction uses local matching.
