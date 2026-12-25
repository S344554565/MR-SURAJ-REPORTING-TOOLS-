// FB Multi-Cookie Report Tool Server (zero dependencies, Node >=18)
// Cookies sirf memory me job ke time tak rehte hain — disk/DB me save nahi hote, log me kabhi print nahi hote.
// Report adapters: (1) GraphQL agar doc_id diya ho (UI field ya FB_REPORT_DOC_ID env), (2) legacy ajax/report/social.php
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const TOOL_PASSWORD = process.env.TOOL_PASSWORD || "";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const MAX_COOKIES = 1000;
const MAX_BODY = 5 * 1024 * 1024;

const REASONS = {
  fake_profile: "Fake account / profile",
  spam: "Spam / scam",
  harassment: "Harassment / bullying",
  hate_speech: "Hate speech",
  violence: "Violence / dangerous content",
  nudity: "Nudity / sexual content",
  misleading: "False information",
  other: "Other",
};

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function maskId(id) {
  const s = String(id || "");
  if (s.length <= 6) return s ? "***" : "";
  return s.slice(0, 4) + "***" + s.slice(-2);
}
async function fetchTO(url, opts = {}, ms = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit || 5, items.length || 1)) }, worker));
  return out;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error("Body is too large (max 5MB)")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, X-Tool-Password", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
  res.end(body);
}
function authed(req) {
  if (!TOOL_PASSWORD) return true;
  return req.headers["x-tool-password"] === TOOL_PASSWORD;
}

// ---------- cookie parsing ----------
function parseCookieLine(line) {
  let raw = String(line || "").trim();
  if (!raw || raw.startsWith("#")) return null;
  // JSON format: {"c_user":"123","xs":"..."} ya {"cookie":"..."}
  if (raw.startsWith("{")) {
    try {
      const o = JSON.parse(raw);
      if (o.cookie) raw = String(o.cookie).trim();
      else if (o.c_user && o.xs) raw = `c_user=${o.c_user}; xs=${o.xs}`;
      else return null;
    } catch { return null; }
  }
  // "c_user|xs" ya "cwsp..." pipe format
  if (!raw.includes(";") && raw.includes("|")) {
    const parts = raw.split("|").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2 && /^\d+$/.test(parts[0])) raw = `c_user=${parts[0]}; xs=${parts[1]}`;
  }
  const cm = raw.match(/(?:^|;\s*)c_user=(\d+)/);
  const xm = raw.match(/(?:^|;\s*)xs=([^;,\s|]+)/);
  return { header: raw.replace(/\s+/g, " ").trim(), cUser: cm ? cm[1] : "", hasXs: !!xm };
}
function parseCookies(input) {
  const lines = Array.isArray(input) ? input.map((x) => (typeof x === "string" ? x : JSON.stringify(x))) : String(input || "").split(/\r?\n/);
  const seen = new Set(); const out = [];
  for (const line of lines) {
    const c = parseCookieLine(line);
    if (!c) continue;
    const key = c.header;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
    if (out.length >= MAX_COOKIES) break;
  }
  return out;
}

// ---------- facebook ----------
function fbTokens(html) {
  const pick = (...res) => { for (const r of res) { const m = html.match(r); if (m) return m[1]; } return ""; };
  const dtsg = pick(/name="fb_dtsg"[^>]*value="([^"]+)"/, /"fb_dtsg":"([^"]+)"/, /DTSGInitData[^"]*?"token":"([^"]+)"/);
  const lsd = pick(/name="lsd"[^>]*value="([^"]+)"/, /"lsd":"([^"]+)"/);
  const rev = pick(/"__rev":(\d+)/, /name="__rev"[^>]*value="(\d+)"/);
  return { dtsg, lsd, rev };
}
function fbJazoest(dtsg) {
  let sum = 0;
  for (let i = 0; i < dtsg.length; i++) sum += dtsg.charCodeAt(i);
  return "2" + sum;
}
function cleanSnippet(text, secrets = []) {
  let s = String(text || "").replace(/\s+/g, " ").trim();
  for (const sec of secrets) if (sec) s = s.split(sec).join("[redacted]");
  return s.slice(0, 200);
}

async function checkCookie(cookie, index) {
  const base = { index: index + 1, cUserMasked: maskId(cookie.cUser) };
  try {
    const res = await fetchTO("https://www.facebook.com/", {
      headers: { Cookie: cookie.header, "User-Agent": UA, Accept: "text/html,*/*" },
      redirect: "follow",
    });
    const html = await res.text();
    const url = res.url || "";
    if (/checkpoint/.test(url)) return { ...base, status: "checkpoint", valid: false, name: "", message: "Account is under a Facebook checkpoint" };
    if (/\/login/.test(url) || /id="login_form"/.test(html) || /Log into Facebook/.test(html.slice(0, 3000))) {
      return { ...base, status: "invalid", valid: false, name: "", message: "Cookie invalid/expired — login page was returned" };
    }
    const loggedIn = /CurrentUserInitialData/.test(html)
      || (cookie.cUser && (html.includes(`"USER_ID":"${cookie.cUser}"`) || html.includes(`"actorID":"${cookie.cUser}"`) || html.includes(`"userID":"${cookie.cUser}"`)))
      || /"isLoggedIn":true/.test(html);
    if (!loggedIn) return { ...base, status: "invalid", valid: false, name: "", message: "Logged-in session could not be confirmed" };
    const nameM = html.match(/property="og:title" content="([^"]+)"/) || html.match(/<title>([^<]+)<\/title>/i);
    const name = nameM ? nameM[1].replace(/\s*\|\s*Facebook.*$/i, "").trim().slice(0, 80) : "";
    return { ...base, status: "valid", valid: true, name, message: "Login OK" };
  } catch (e) {
    return { ...base, status: "error", valid: false, name: "", message: "Could not connect to Facebook: " + (e.name === "AbortError" ? "timeout" : e.message) };
  }
}

function parseTarget(input) {
  const s = String(input || "").trim();
  if (!s) return null;
  if (/^\d{5,}$/.test(s)) return s;
  const idM = s.match(/[?&]id=(\d{5,})/);
  if (idM) return idM[1];
  const pathM = s.match(/facebook\.com\/(?:profile\.php\?.*?id=)?([A-Za-z0-9.\-_]{3,})/i);
  if (pathM && !/^(login|help|groups|watch|marketplace|events|pages)\b/i.test(pathM[1])) return pathM[1];
  return null;
}

async function reportOne(cookie, targetId, reasonKey, opts) {
  const reasonLabel = REASONS[reasonKey] || reasonKey;
  try {
    // 1) Target profile page se fresh tokens lo (isi cookie se)
    const profUrl = `https://www.facebook.com/profile.php?id=${encodeURIComponent(targetId)}&sk=about`;
    const res = await fetchTO(profUrl, { headers: { Cookie: cookie.header, "User-Agent": UA, Accept: "text/html,*/*" } }, 20000);
    const html = await res.text();
    const url = res.url || "";
    if (/\/login/.test(url) || /id="login_form"/.test(html)) return { ok: false, adapter: "-", message: "Cookie invalid (login page was returned)" };
    const { dtsg, lsd, rev } = fbTokens(html);
    if (!dtsg) return { ok: false, adapter: "-", message: `fb_dtsg not found (HTTP ${res.status}) — FB blocked or changed the profile page layout` };

    const docId = String(opts.docId || process.env.FB_REPORT_DOC_ID || "").trim();
    if (docId) {
      // Modern GraphQL adapter — doc_id/friendly name browser DevTools se fresh lena padta hai
      const body = new URLSearchParams({
        av: cookie.cUser, __user: cookie.cUser, __a: "1",
        fb_dtsg: dtsg, lsd: lsd || "", jazoest: fbJazoest(dtsg),
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: String(opts.friendlyName || process.env.FB_REPORT_FRIENDLY_NAME || "FBReportMutation"),
        variables: JSON.stringify({ id: targetId, reportable_id: targetId, entity_id: targetId, report_reason: reasonKey, report_type: reasonKey }),
        server_timestamps: "true", doc_id: docId,
      });
      const r = await fetchTO("https://www.facebook.com/api/graphql/", {
        method: "POST",
        headers: { Cookie: cookie.header, "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Origin: "https://www.facebook.com", Referer: profUrl },
        body,
      }, 20000);
      const text = await r.text();
      const accepted = r.status === 200 && !/"errors"\s*:/.test(text) && !/invalid.*doc/i.test(text);
      return { ok: accepted, adapter: "graphql", message: `GraphQL HTTP ${r.status} | ${reasonLabel} | ${cleanSnippet(text, [dtsg])}` };
    }

    // Legacy adapter — purana ajax/report/social.php flow (report_type 145 = profile file_report)
    const pp = { actions_to_take: [], are_friends: false, cid: targetId, content_type: 0, expand_report: 1, first_choice: "file_report", from_gear: "timeline", is_following: false, is_tagged: false, on_profile: false, phase: 3, ref: profUrl, report_type: 145, rid: targetId, sub_report_type: 3, time_flow_started: Date.now(), user: cookie.cUser };
    const body = new URLSearchParams({
      fb_dtsg: dtsg, lsd: lsd || "", jazoest: fbJazoest(dtsg), block: "1",
      pp: JSON.stringify(pp), file_report: "1",
      __user: cookie.cUser, __a: "1", ...(rev ? { __rev: rev } : {}),
    });
    const r = await fetchTO("https://www.facebook.com/ajax/report/social.php", {
      method: "POST",
      headers: { Cookie: cookie.header, "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Origin: "https://www.facebook.com", Referer: profUrl },
      body,
    }, 20000);
    const text = await r.text();
    const accepted = r.status === 200 && !/"error"/i.test(text.slice(0, 500));
    return { ok: accepted, adapter: "legacy-ajax", message: `AJAX HTTP ${r.status} | ${reasonLabel} | ${cleanSnippet(text, [dtsg])}` };
  } catch (e) {
    return { ok: false, adapter: "-", message: "Error: " + (e.name === "AbortError" ? "timeout" : e.message) };
  }
}

// ---------- jobs ----------
const jobs = new Map();
function newJob(data) {
  const id = crypto.randomBytes(6).toString("hex");
  const job = { id, status: "running", target: data.target, reason: data.reason, total: data.cookies.length, checked: 0, valid: 0, reported: 0, failed: 0, done: 0, logs: [], results: [], createdAt: Date.now(), finishedAt: null, stopRequested: false };
  jobs.set(id, job);
  // puraani jobs memory se hatao (cookies job object me kabhi store hote hi nahi)
  setTimeout(() => jobs.delete(id), 30 * 60 * 1000).unref?.();
  return job;
}
function log(job, msg) {
  job.logs.push({ ts: Date.now(), msg: String(msg).slice(0, 400) });
  if (job.logs.length > 500) job.logs.splice(0, job.logs.length - 500);
}
async function runJob(job, cookies, opts) {
  const conc = Math.min(20, Math.max(1, parseInt(opts.concurrency, 10) || 5));
  try {
    let toReport = cookies;
    if (opts.checkFirst !== false) {
      log(job, `Login check shuru: ${cookies.length} cookies (concurrency ${conc})...`);
      const checks = await mapLimit(cookies, conc, async (c, i) => {
        const r = await checkCookie(c, i);
        job.checked++;
        log(job, `#${r.index} [${r.cUserMasked || "?"}] ${r.status.toUpperCase()} — ${r.name ? r.name + " | " : ""}${r.message}`);
        return { cookie: c, ...r };
      });
      toReport = checks.filter((r) => r.valid).map((r) => r.cookie);
      job.valid = toReport.length;
      job.results = checks.map(({ index, cUserMasked, status, valid, name, message }) => ({ index, cUserMasked, check: status, name, report: valid ? "pending" : "skip (login fail)", message }));
      log(job, `Login check finished: ${job.valid}/${cookies.length} valid. ${job.valid} will be reported.`);
      if (!toReport.length) { job.status = "done"; job.finishedAt = Date.now(); log(job, "Koi valid cookie nahi mili — report nahi hua."); return; }
    }
    log(job, `Reports shuru -> target ${job.target} (${REASONS[job.reason] || job.reason}), ${toReport.length} cookies...`);
    await mapLimit(toReport, conc, async (c) => {
      if (job.stopRequested) return;
      const idx = cookies.indexOf(c) + 1;
      const r = await reportOne(c, job.target, job.reason, opts);
      job.done++;
      if (r.ok) job.reported++; else job.failed++;
      log(job, `#${idx} [${maskId(c.cUser)}] ${r.ok ? "REPORT OK" : "REPORT FAIL"} (${r.adapter}) — ${r.message}`);
      const rec = job.results.find((x) => x.index === idx);
      if (rec) { rec.report = r.ok ? "ok" : "fail"; rec.adapter = r.adapter; rec.reportMessage = r.message; }
      else job.results.push({ index: idx, cUserMasked: maskId(c.cUser), check: "skip-check", report: r.ok ? "ok" : "fail", adapter: r.adapter, reportMessage: r.message });
      await sleep(600);
    });
    log(job, `Ho gaya. Report OK: ${job.reported}, Fail: ${job.failed}, Total done: ${job.done}`);
  } catch (e) {
    log(job, "Job error: " + e.message);
    job.status = "failed";
  } finally {
    if (job.status === "running") job.status = "done";
    job.finishedAt = Date.now();
  }
}

// ---------- http server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "OPTIONS") { sendJson(res, 204, {}); return; }

  if (req.method === "GET" && url.pathname === "/health") { sendJson(res, 200, { ok: true, service: "fb-report-tool", time: new Date().toISOString() }); return; }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } catch { sendJson(res, 500, { ok: false, error: "index.html nahi mila" }); }
    return;
  }

  if (!url.pathname.startsWith("/api/")) { sendJson(res, 404, { ok: false, error: "Not found" }); return; }
  if (!authed(req)) { sendJson(res, 401, { ok: false, error: "Wrong tool password (set TOOL_PASSWORD in the server env; send it as the X-Tool-Password header)" }); return; }

  try {
    if (req.method === "POST" && url.pathname === "/api/check") {
      const body = JSON.parse(await readBody(req) || "{}");
      const cookies = parseCookies(body.cookiesText ?? body.cookies ?? "");
      if (!cookies.length) return sendJson(res, 400, { ok: false, error: "No cookie found. Paste at least one cookie (one per line)." });
      const conc = Math.min(20, Math.max(1, parseInt(body.concurrency, 10) || 5));
      const results = await mapLimit(cookies, conc, (c, i) => checkCookie(c, i));
      return sendJson(res, 200, { ok: true, total: results.length, valid: results.filter((r) => r.valid).length, results });
    }

    if (req.method === "POST" && url.pathname === "/api/report") {
      const body = JSON.parse(await readBody(req) || "{}");
      const cookies = parseCookies(body.cookiesText ?? body.cookies ?? "");
      const target = parseTarget(body.target);
      if (!cookies.length) return sendJson(res, 400, { ok: false, error: "No cookie found. Paste at least one cookie (one per line)." });
      if (!target) return sendJson(res, 400, { ok: false, error: "Target not understood. Pass a numeric ID or a facebook.com profile URL." });
      const reason = REASONS[body.reason] ? body.reason : "other";
      const job = newJob({ target, reason, cookies });
      log(job, `Job bana: target=${target}, reason=${REASONS[reason]}, cookies=${cookies.length}`);
      runJob(job, cookies, { concurrency: body.concurrency, checkFirst: body.checkFirst !== false, docId: body.docId, friendlyName: body.friendlyName });
      return sendJson(res, 202, { ok: true, jobId: job.id, total: cookies.length, target, reason });
    }

    const jobM = url.pathname.match(/^\/api\/jobs\/([a-f0-9]+)$/);
    if (req.method === "GET" && jobM) {
      const job = jobs.get(jobM[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: "Job not found (server restarted or the job is gone)" });
      const { logs, ...rest } = job;
      const since = Number(url.searchParams.get("since") || 0);
      return sendJson(res, 200, { ok: true, job: rest, logs: logs.slice(since), logCount: logs.length });
    }

    const jobStopM = url.pathname.match(/^\/api\/jobs\/([a-f0-9]+)\/stop$/);
    if (req.method === "POST" && jobStopM) {
      const job = jobs.get(jobStopM[1]);
      if (!job) return sendJson(res, 404, { ok: false, error: "Job not found" });
      if (job.status === "running") {
        job.status = "stopped";
        job.stoppedAt = Date.now();
        job.stopRequested = true;
        log(job, "Job stopped by user.");
        jobs.delete(job.id);
      }
      return sendJson(res, 200, { ok: true, id: job.id, status: job.status });
    }
    return sendJson(res, 404, { ok: false, error: "Not found: " + url.pathname });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log(`fb-report-tool running: http://localhost:${PORT}`));
