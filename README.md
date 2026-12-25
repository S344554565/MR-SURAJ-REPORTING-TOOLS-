# FB Multi-Cookie Report Tool

A server that takes many Facebook cookies, verifies which ones are still logged in,
and then uses every valid cookie to report one target profile. One line = one
cookie, so you can paste as many cookies as you want in a single run.

Cookies live only in memory for the duration of a job. They are never written
to disk, never stored in a database, and never printed to the logs.

## How it works

### 1. Login check

For every cookie the server opens `facebook.com` with that cookie and checks
whether a logged-in session comes back:

- **valid** — logged-in session confirmed (account name is shown in the log)
- **invalid** — cookie expired/wrong, Facebook returned the login page
- **checkpoint** — Facebook has locked the account behind a checkpoint

Only the valid cookies are used in the next step.

### 2. Report

For each valid cookie the server:

1. Opens the target profile page with that cookie.
2. Extracts fresh tokens (`fb_dtsg`, `lsd`, `jazoest`, `__rev`) from the page.
3. Submits the report for the selected reason (fake account, spam, harassment,
   hate speech, violence, nudity, false information, or other) using one of
   two adapters, in this order:

   - **GraphQL adapter** — used when a `doc_id` is provided (see below).
   - **Legacy AJAX adapter** — `ajax/report/social.php`, used when no `doc_id`
     is provided.

4. Records the result per cookie. A report is marked **OK** only when Facebook
   answers HTTP 200 with no error in the response. The actual Facebook
   response is shown in the log for every cookie, so you can always see
   exactly what Facebook said.

### 3. Jobs and live progress

A report run is a background *job*. The server checks/reports cookies in
parallel (concurrency you set, 1–20), and the page polls the job every
1.5 seconds to show live logs and counters: total, valid, reported, failed.

Duplicate cookies in the same run are automatically removed. A single run
accepts up to 1,000 cookies.

## Cookie formats

Any of these formats work, one cookie per line:

```
c_user=100012345; xs=32%3Axxxx; datr=xxxx; sb=xxxx; fr=xxxx
100012345|32%3Axxxx
{"c_user":"100012345","xs":"32%3Axxxx"}
```

A full cookie header copied from the browser is best, because it also
includes `datr`/`sb`/`fr`, which Facebook expects.

## Using the page

1. Paste your cookies (or upload a `.txt` file, one cookie per line).
2. Enter the target — a numeric ID, a profile URL, or put the numeric target
   UID into the **Target UID** box (it then becomes the target automatically).
3. Click **1. Login Check Cookies** to see which cookies are still valid.
4. Pick the report reason and concurrency.
5. Click **2. Start Report** (Start Report). Watch the live log:
   every cookie ends with `REPORT OK` or `REPORT FAIL` plus Facebook's reply.
   When the job finishes, a summary table appears showing per cookie:
   index, masked UID, login check result, report result (ok/fail/skip) and
   the message.
6. Click **Stop** to stop the job: no further cookies are reported and the
   page stops polling (in-flight requests finish on their own).

## Getting a fresh `doc_id` (recommended)

Facebook changes its internal GraphQL `doc_id` values regularly, so a
hard-coded one stops working. To get a current one:

1. Log in to Facebook in your browser and manually report any profile once
   (click the `...` menu on a profile → Report).
2. Open DevTools (F12) → **Network** tab, filter by `graphql`.
3. Click the request sent while reporting and copy the `doc_id` form value
   (and the `fb_api_req_friendly_name` if shown).
4. Paste the `doc_id` into the tool's doc_id field, or set it permanently
   as the `FB_REPORT_DOC_ID` environment variable.

With a fresh `doc_id` the GraphQL adapter is used. Without one, the legacy
adapter is attempted and its result is shown in the log either way.

## Deploy on Render (from GitHub)

1. Push this `fb-report-tool` folder to a GitHub repository.
2. On [render.com](https://render.com): **New → Web Service** → connect the
   repo. (The included `render.yaml` also allows one-click Blueprint deploy.)
3. Settings:
   - **Root Directory:** `fb-report-tool`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
4. In **Environment**, set `TOOL_PASSWORD` (see below).
5. Deploy. Your tool will be live at `https://<your-app>.onrender.com`.

## Run locally

```bash
npm start
# http://localhost:3000
```

Requires Node.js 18 or newer. There are no dependencies to install.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | No | Port to listen on (Render sets this automatically; default `3000`) |
| `TOOL_PASSWORD` | Strongly recommended | If set, every API call must send it as the `X-Tool-Password` header. The page has a password field for this. Without it, anyone who finds your public URL can use your server with their own cookies. |
| `FB_REPORT_DOC_ID` | No | Fresh GraphQL doc_id for the report adapter (overridden by the page field) |
| `FB_REPORT_FRIENDLY_NAME` | No | `fb_api_req_friendly_name` sent with GraphQL reports (default `FBReportMutation`) |

## API reference

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/health` | Health check |
| `GET` | `/` | The tool page |
| `POST` | `/api/check` | Body: `{ cookiesText, concurrency }` → per-cookie login status |
| `POST` | `/api/report` | Body: `{ cookiesText, target, reason, concurrency, checkFirst, docId }` → `{ jobId }` |
| `GET` | `/api/jobs/:id?since=N` | Poll job progress and new log lines |
| `POST` | `/api/jobs/:id/stop` | Stop a running job (no further cookies are reported) |

## Troubleshooting

- **All cookies "invalid"** — the cookies have expired, or they were copied
  incompletely. Re-copy the full cookie header from a logged-in browser.
- **"checkpoint"** — Facebook has locked that account. It cannot be used
  until the checkpoint is cleared in a browser.
- **"fb_dtsg not found"** — Facebook blocked or changed the profile page
  layout for that cookie (common from datacenter IPs like Render's free
  tier). Try again later, or use a fresh `doc_id`.
- **Report fails with a GraphQL error** — the `doc_id` is outdated. Grab a
  fresh one as described above.
- **Job disappeared** — jobs exist only in memory. A restart (including
  Render's free-plan spin-down) deletes the job and its cookies; just paste
  the cookies again and start a new job.

## Warnings

- Mass or fake reporting can get the cookie accounts checkpointed or banned
  by Facebook. Only report genuine violations.
- Always set `TOOL_PASSWORD` before putting cookies into a public
  deployment — anyone with the URL could otherwise submit cookies through
  your server.
- This tool automates Facebook's web report flow, which Facebook does not
  officially support. It may break whenever Facebook changes its pages;
  the per-cookie log shows the real response so failures are never hidden.
