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

## Install Termboard as an app

Termboard is installable as a Progressive Web App (PWA). The manifest supplies its app name, icon, and standalone launch mode. A service worker caches the app shell so the saved local planner can reopen when offline; syllabus extraction, account sync, Google Calendar, and billing still need an internet connection.

To refresh the generated app icons, run `npm.cmd run pwa:icons`.

- **iPhone/iPad:** open the deployed HTTPS site in Safari, tap **Share**, choose **Add to Home Screen**, enable **Open as Web App**, then tap **Add**.
- **Android:** open the deployed HTTPS site in Chrome and choose **Install app** from the install prompt or browser menu.
- **Desktop:** use the browser's **Install Termboard** button or its install option in the browser menu.

The browser must be on the secure deployed site (or `localhost` during development). After deploying a new version, reopen Termboard while online so the app shell refreshes.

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
- The local pattern matcher runs without an API key. Premium accounts can use AI extraction when `OPENAI_API_KEY` and `OPENAI_MODEL` are configured; the app allows five AI-assisted uploads per account per calendar month. Only extracted page text is sent to the OpenAI API, not the PDF file.
- The review panel shows the source excerpt and page for each suggestion. Review and correct dates before adding them to your planner.
- Set the course year, Week 1 start date, and (optionally) term end date from the term button. The date resolver understands month/day dates and weekday phrases such as “Friday of Week 5” when the course context is sufficient. Unresolved dates stay unassigned for manual review.

## Accounts and saved data

You can use the planner without signing in; that workspace stays in the current browser. On account-enabled deployments, Free accounts can sign in, while Premium unlocks server-backed workspace sync, Google Calendar sync, and up to five AI-assisted syllabus extractions per calendar month. User, subscription, and workspace data are stored in SQLite under `.data/` by default. Back up that directory to preserve them.

The free Render preview sets `TERMBOARD_DEMO_MODE=true`, which disables server accounts. Use the planner without signing in; each visitor's workspace stays in that browser's local storage. Enable accounts only when deploying with persistent storage and configured email delivery.

Accounts store scrypt password hashes and opaque session-token hashes in SQLite. New accounts must verify their email before signing in. Users can request a one-hour password reset link; reset revokes all active sessions. Verification links expire after 24 hours, and only token hashes are stored. Existing accounts from earlier versions are preserved as verified during the database migration.

For local development, verification and reset links print in the server log when Resend is not configured. Production requires `APP_BASE_URL`, `RESEND_API_KEY`, and `EMAIL_FROM`; signup and recovery stay disabled until these are set. Send through Resend's email API and use a verified sender domain. Keep `.data` backed up and use HTTPS before exposing an account system publicly.

## Google Calendar

1. Enable the Google Calendar API in a Google Cloud project and create an OAuth client for a web application.
2. Register the redirect URI shown in `.env` (the local default is `http://127.0.0.1:4174/api/google/callback`). For a hosted deployment, set `GOOGLE_REDIRECT_URI` to the public HTTPS callback URL and register that exact URL with Google.
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `APP_ENCRYPTION_KEY` in `.env`. Generate the encryption key locally with:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

4. Restart Termboard, sign in to a Premium account, and choose **Connect Google Calendar**.

Google tokens are encrypted with AES-256-GCM in the database. Keep the same `APP_ENCRYPTION_KEY` across restarts and backups; changing it makes existing tokens unreadable. Termboard uses the primary calendar and creates or updates an all-day event only when the student chooses to sync a reviewed deadline. It stores a link key to manage only events created by Termboard. Google may require OAuth verification before a public launch. [Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth) · [Web-server OAuth flow](https://developers.google.com/identity/protocols/oauth2/web-server)

Google Calendar sync is a Premium feature. A Premium subscription and the Google OAuth settings above are both required.

## Premium billing

Premium currently includes cross-device workspace sync, Google Calendar sync, and up to five AI-assisted syllabus extractions per calendar month when AI is configured. The pricing panel suggests `$4.99/month`; the displayed and charged amount comes from the recurring Stripe Price you configure.

Billing uses Stripe-hosted Checkout and the Stripe customer portal. To activate it on a production deployment:

1. In Stripe, create a **Termboard Premium** product and a recurring monthly price. Start with Stripe test-mode keys.
2. Set `STRIPE_SECRET_KEY`, `STRIPE_PREMIUM_PRICE_ID`, and `STRIPE_WEBHOOK_SECRET` in the service environment. Set `APP_BASE_URL` to the public HTTPS origin.
3. Add a Stripe webhook endpoint at `https://YOUR-SITE/api/stripe/webhook` for `checkout.session.completed` and `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, and `customer.subscription.resumed`.
4. Enable the Stripe customer portal in Stripe’s Billing settings. Set `TERMBOARD_DEMO_MODE=false` only after the app has durable server-side database storage and production email delivery configured. Then set `TERMBOARD_BILLING_ENABLED=true` to explicitly open checkout.

The app verifies Stripe webhook signatures and uses those subscription events to grant or remove Premium access. Checkout stays disabled in the free Render preview because it has no durable database; never take paid subscriptions while customer accounts and entitlements can disappear on a service restart. Billing also has a separate opt-in flag so adding Stripe keys alone cannot turn checkout on.

## Container deployment

Create `.env` as above, set the production `GOOGLE_REDIRECT_URI` if using Calendar, and start the container with Docker Compose:

```powershell
docker compose up --build -d
```

The container listens on port 4173 and stores SQLite and the OCR cache in the persistent `termboard-data` volume. Put it behind an HTTPS reverse proxy for public access. For backups, stop writes briefly or use SQLite's backup mechanism before copying the volume. Run one application replica with this SQLite configuration; use a shared database designed for concurrent replicas before scaling horizontally.

## Deploy to Render

The repository includes `render.yaml` for a free Docker web service. It has no persistent disk and runs in demo mode, so it does not store accounts or workspaces on the server. Render may spin the service down after inactivity and may restart it; server-side files, including the OCR cache, can be lost. Each visitor's workspace remains in that visitor's browser.

1. Push this project to a GitHub repository. Do not commit `.env`, `.data/`, API keys, or Google client secrets.
2. In Render, choose **New > Blueprint**, connect the repository, and deploy the `render.yaml` Blueprint. The free service may take about a minute to wake after being idle.
3. Open the deployed site, upload a syllabus, review the extracted deadlines, and check the workload view. No API keys are needed for this free browser-only preview.

For a paid account-based launch later, turn off `TERMBOARD_DEMO_MODE`, configure email delivery (`APP_BASE_URL`, `RESEND_API_KEY`, and `EMAIL_FROM`), add persistent storage, and configure Stripe before enabling checkout. Google Calendar also requires the OAuth credentials and encryption key described above.

Generate `APP_ENCRYPTION_KEY` locally (do not put it in Git):

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Keep encryption keys and persistent storage backed up when using the paid account mode. The SQLite setup is designed for one instance; the free preview deliberately does not retain server-side account data.

## Useful routes

- `GET /api/health` reports server health.
- `POST /api/extract` accepts a PDF and returns page text and deadline suggestions.
- `POST /api/auth/register`, `POST /api/auth/verify`, and `POST /api/auth/verification/request` manage signup verification.
- `POST /api/auth/password/forgot` and `POST /api/auth/password/reset` manage account recovery; `POST /api/auth/login`, `GET /api/auth/me`, and `POST /api/auth/logout` manage sessions.
- `GET` and `PUT /api/workspace` load or save the signed-in workspace.
- `GET /api/billing/status`, `POST /api/billing/checkout`, and `POST /api/billing/portal` manage the Premium subscription flow; `POST /api/stripe/webhook` handles Stripe subscription events.

Google Calendar credentials and an OpenAI API key are optional. Without them, calendar sync stays disabled and extraction uses local matching.
