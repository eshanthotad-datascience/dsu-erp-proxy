/**
 * dsu-erp-proxy/server.js
 * Standalone Express proxy server for DSU ERP (ums.mydsi.org).
 * 
 * Deploy this ANYWHERE that can reach ums.mydsi.org:
 *   - Local machine (node server.js)
 *   - Railway.app (free tier, connects from non-blocked IPs)
 *   - Any VPS/server
 * 
 * The DSU Hub Vercel frontend will route ERP requests through this server
 * via the DSU_ERP_PROXY_URL environment variable.
 * 
 * Usage:
 *   npm install
 *   PORT=3001 ALLOWED_ORIGIN=https://dsu-paper-hub-l31l.vercel.app node server.js
 */

import express from 'express';
import cors from 'cors';
import { Buffer } from 'node:buffer';

const PORT = process.env.PORT || 3001;
const ERP_BASE = process.env.DSU_ERP_BASE_URL || 'https://ums.mydsi.org';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || '*').split(',').map(s => s.trim());

const LOGIN_PATH = '/Login.aspx/DSU';
const ATTENDANCE_PATH = '/StudentPanel/TTM_Attendance/TTM_Attendance_StudentAttendance.aspx';
const TIMETABLE_PATH = '/StudentPanel/TTM_TimeTable/TTM_TimeTable_StudentTimeTable.aspx';
const REQUEST_TIMEOUT_MS = 15000;

const COMMON_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

// ─── Helpers ────────────────────────────────────────────────────────────────

function decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function extractAspToken(html, tokenName) {
  if (!html || typeof html !== 'string') return '';
  const p1 = new RegExp(`(?:name|id)=["']${tokenName}["'][^>]*?\\bvalue=["']([^"']*)["']`, 'i');
  const m1 = html.match(p1);
  if (m1) return m1[1];
  const p2 = new RegExp(`\\bvalue=["']([^"']*)["'][^>]*?(?:name|id)=["']${tokenName}["']`, 'i');
  const m2 = html.match(p2);
  if (m2) return m2[1];
  return '';
}

function parseCookies(response) {
  let rawCookies = [];
  if (typeof response?.headers?.getSetCookie === 'function') {
    rawCookies = response.headers.getSetCookie();
  } else {
    const single = response?.headers?.get?.('set-cookie');
    if (single) rawCookies = single.split(/,(?=[^;]+=[^;]+)/g);
  }
  const cookieMap = new Map();
  for (const cookieStr of rawCookies) {
    const [nameVal] = cookieStr.split(';');
    if (nameVal) {
      const eqIdx = nameVal.indexOf('=');
      if (eqIdx !== -1) {
        cookieMap.set(nameVal.substring(0, eqIdx).trim(), nameVal.substring(eqIdx + 1).trim());
      }
    }
  }
  const cookieHeader = Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  return { cookieHeader, sessionId: cookieMap.get('ASP.NET_SessionId') || null, cookies: Object.fromEntries(cookieMap) };
}

function mergeCookies(a, b) {
  const map = new Map();
  for (const src of [a, b]) {
    if (!src?.cookies) continue;
    for (const [k, v] of Object.entries(src.cookies)) map.set(k, v);
  }
  return { cookieHeader: Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; '), sessionId: map.get('ASP.NET_SessionId') || null, cookies: Object.fromEntries(map) };
}

function extractErrorMessage(html) {
  if (!html) return null;
  const m = html.match(/<span[^>]*id=["']ucMessage_lblError["'][^>]*>([\s\S]*?)<\/span>/i);
  if (m?.[1]?.trim()) return m[1].replace(/<[^>]+>/g, '').trim();
  return null;
}

function parseAttendanceHtml(html, usn) {
  const nameMatch = html.match(/id=["']ctl00_lblCurrentUsername["'][^>]*>([^<]+)<\/span>/i);
  const studentName = nameMatch ? decodeHtmlEntities(nameMatch[1].trim()) : 'Student';
  const subjects = [];
  let overall = { conducted: 0, attended: 0, absent: 0, percentage: 0 };

  const tableIdx = html.indexOf('id="tblAttendance"');
  if (tableIdx !== -1) {
    const tableEnd = html.indexOf('</table>', tableIdx);
    const tableHtml = tableEnd !== -1 ? html.substring(tableIdx, tableEnd + 8) : html.substring(tableIdx);
    const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    while ((rowMatch = rowRegex.exec(tableHtml)) !== null) {
      const cells = [];
      const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cellMatch;
      while ((cellMatch = cellRegex.exec(rowMatch[1])) !== null) {
        cells.push(decodeHtmlEntities(cellMatch[1].replace(/<[^>]+>/g, '').trim()));
      }
      if (cells.length < 5) continue;
      if (cells[0].toLowerCase().includes('total')) {
        const conducted = parseInt(cells[cells.length - 4], 10) || 0;
        const attended = parseInt(cells[cells.length - 3], 10) || 0;
        const absent = parseInt(cells[cells.length - 2], 10) || 0;
        const pct = parseFloat(cells[cells.length - 1]?.replace('%', '')) || (conducted > 0 ? (attended / conducted) * 100 : 0);
        overall = { conducted, attended, absent, percentage: Math.round(pct * 100) / 100 };
        continue;
      }
      if (cells[0].toLowerCase() === 'sr.' || cells[1]?.toLowerCase().includes('slot type')) continue;
      const slotType = cells[1] || 'Theory';
      const courseRaw = cells[2] || '';
      const conducted = parseInt(cells[3], 10) || 0;
      const attended = parseInt(cells[4], 10) || 0;
      const absent = parseInt(cells[5], 10) || 0;
      const pct = parseFloat(cells[6]?.replace('%', '')) || (conducted > 0 ? (attended / conducted) * 100 : 100);
      const delimIdx = courseRaw.indexOf(' - ');
      const code = delimIdx !== -1 ? courseRaw.substring(0, delimIdx).trim() : '';
      const name = delimIdx !== -1 ? courseRaw.substring(delimIdx + 3).trim() : courseRaw;
      subjects.push({
        id: `${code || 'sub'}_${slotType.toLowerCase()}`,
        code, name: `${name}${slotType ? ` (${slotType})` : ''}`,
        baseName: name, slotType, conducted, attended, absent,
        percentage: Math.round(pct * 100) / 100,
      });
    }
  }
  if (overall.conducted === 0 && subjects.length > 0) {
    const c = subjects.reduce((s, x) => s + x.conducted, 0);
    const a = subjects.reduce((s, x) => s + x.attended, 0);
    const ab = subjects.reduce((s, x) => s + x.absent, 0);
    overall = { conducted: c, attended: a, absent: ab, percentage: c > 0 ? Math.round((a / c) * 10000) / 100 : 0 };
  }
  return { studentName, usn: usn?.trim() || '', overall, subjects };
}

// ─── ERP Auth ───────────────────────────────────────────────────────────────

async function authenticateERP(username, password) {
  const loginUrl = `${ERP_BASE}${LOGIN_PATH}`;

  // Step 1: GET login page → get ASP.NET tokens + cookies
  let getRes;
  try {
    getRes = await fetch(loginUrl, {
      method: 'GET',
      headers: COMMON_HEADERS,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err?.message || '';
    if (/timed?\s*out|abort/i.test(msg) || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return { success: false, statusCode: 504, errorCode: 'ERP_TIMEOUT', error: 'DSU ERP server timed out. Please try again.' };
    }
    return { success: false, statusCode: 502, errorCode: 'ERP_UNREACHABLE', error: `Cannot reach DSU ERP: ${msg}` };
  }

  const getCookies = parseCookies(getRes);
  const getHtml = await getRes.text();
  const viewState = extractAspToken(getHtml, '__VIEWSTATE');
  const viewStateGenerator = extractAspToken(getHtml, '__VIEWSTATEGENERATOR') || 'C2EE9ABB';
  const eventValidation = extractAspToken(getHtml, '__EVENTVALIDATION');

  if (!viewState || !eventValidation) {
    return { success: false, statusCode: 502, errorCode: 'ERP_UNREACHABLE', error: 'Failed to load DSU ERP login page tokens.' };
  }

  // Step 2: POST credentials
  const params = new URLSearchParams();
  params.set('__LASTFOCUS', ''); params.set('__EVENTTARGET', ''); params.set('__EVENTARGUMENT', '');
  params.set('__VIEWSTATE', viewState); params.set('__VIEWSTATEGENERATOR', viewStateGenerator);
  params.set('__VIEWSTATEENCRYPTED', ''); params.set('__EVENTVALIDATION', eventValidation);
  params.set('hfWidth', '1920'); params.set('hfHeight', '1080');
  params.set('hfLoginMethod', ''); params.set('hfIsStaffLoginWithUserNameOTP', 'false');
  params.set('hfIsStudentLoginWithUserNameOTP', ''); params.set('hfIsForgotPassword', '');
  params.set('rblRole', 'Student');
  params.set('txtUsername', username.trim()); params.set('txtPassword', password);
  params.set('btnLogin', 'Login');

  const postHeaders = { ...COMMON_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': loginUrl };
  if (getCookies.cookieHeader) postHeaders['Cookie'] = getCookies.cookieHeader;

  let postRes;
  try {
    postRes = await fetch(loginUrl, {
      method: 'POST', headers: postHeaders, body: params.toString(),
      redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    return { success: false, statusCode: 502, errorCode: 'ERP_UNREACHABLE', error: `ERP login POST failed: ${err.message}` };
  }

  const postCookies = parseCookies(postRes);
  const merged = mergeCookies(getCookies, postCookies);
  const location = postRes.headers.get('Location') || postRes.headers.get('location') || '';
  const locLower = location.toLowerCase();
  const isRedirect = [301, 302, 303].includes(postRes.status);
  const isLoginRedirect = locLower.includes('login.aspx');
  const isAllowedTarget = locLower.includes('/studentpanel/') || locLower.includes('/changepassword.aspx') || locLower.includes('/default.aspx') || Boolean(merged.sessionId);

  if (isRedirect && location && !isLoginRedirect && isAllowedTarget) {
    return { success: true, cookieHeader: merged.cookieHeader, sessionId: merged.sessionId };
  }

  const postHtml = await postRes.text();
  const errorMsg = extractErrorMessage(postHtml);
  return {
    success: false, statusCode: 401, errorCode: 'INVALID_CREDENTIALS',
    error: errorMsg || 'Invalid Username or Password',
  };
}

async function fetchPage(cookieHeader, path) {
  const url = `${ERP_BASE}${path}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { ...COMMON_HEADERS, 'Cookie': cookieHeader, 'Referer': `${ERP_BASE}/StudentPanel/StudentDashboard.aspx` },
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if ([301, 302, 303].includes(res.status)) {
    const loc = res.headers.get('Location') || '';
    if (loc.toLowerCase().includes('login.aspx')) throw Object.assign(new Error('Session expired'), { statusCode: 401 });
  }
  if (!res.ok) throw Object.assign(new Error(`ERP returned ${res.status}`), { statusCode: 502 });
  return await res.text();
}

// ─── Express App ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json({ limit: '64kb' }));

// CORS
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error('Not allowed by CORS'));
  },
  methods: ['POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
}));

// Health check
app.get('/', (req, res) => res.json({ status: 'ok', service: 'dsu-erp-proxy', erp: ERP_BASE }));
app.get('/health', (req, res) => res.json({ status: 'ok' }));

// Main proxy endpoint — same interface as Vercel /api/erp/attendance
app.post('/api/erp/attendance', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password || typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password.trim()) {
    return res.status(400).json({ success: false, errorCode: 'VALIDATION_ERROR', error: 'Username and password are required' });
  }

  try {
    const auth = await authenticateERP(username.trim(), password);
    if (!auth.success) {
      return res.status(auth.statusCode || 401).json({ success: false, errorCode: auth.errorCode, error: auth.error });
    }

    // Fetch attendance
    const attHtml = await fetchPage(auth.cookieHeader, ATTENDANCE_PATH);
    const parsed = parseAttendanceHtml(attHtml, username);

    // Fetch timetable (optional)
    let timetable = null;
    try {
      const ttHtml = await fetchPage(auth.cookieHeader, TIMETABLE_PATH);
      // Basic timetable summary (full parsing is in the main app)
      timetable = { raw: ttHtml.length > 0 ? 'fetched' : null };
    } catch {
      // timetable is optional
    }

    return res.status(200).json({
      success: true,
      studentName: parsed.studentName,
      message: 'Authentication successful',
      authenticated: true,
      usn: username.trim(),
      overall: parsed.overall,
      subjects: parsed.subjects,
      timetable,
    });
  } catch (err) {
    const statusCode = err?.statusCode || 502;
    return res.status(statusCode).json({ success: false, errorCode: 'ERP_PROXY_ERROR', error: err.message || 'Proxy error' });
  }
});

app.listen(PORT, () => {
  console.log(`\n✅ DSU ERP Proxy running on port ${PORT}`);
  console.log(`   ERP target: ${ERP_BASE}`);
  console.log(`   Allowed origins: ${ALLOWED_ORIGINS.join(', ')}`);
  console.log(`   Endpoint: POST http://localhost:${PORT}/api/erp/attendance\n`);
});
