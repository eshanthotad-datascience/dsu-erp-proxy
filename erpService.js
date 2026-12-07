/**
 * Full DSU ERP authentication, attendance parsing, and timetable parsing service.
 * Kept in 100% feature parity with dsu-paper-hub/api/erp/attendance.js.
 */

import fs from 'node:fs';
import { computeRemainingClasses } from './attendanceCalculations.js';

const getDsuErpBase = () => process.env.DSU_ERP_BASE_URL || 'https://ums.mydsi.org';
const LOGIN_PATH = '/Login.aspx/DSU';
const ATTENDANCE_PATH = '/StudentPanel/TTM_Attendance/TTM_Attendance_StudentAttendance.aspx';
const TIMETABLE_PATH = '/StudentPanel/TTM_TimeTable/TTM_TimeTable_StudentTimeTable.aspx';
const DEFAULT_TIMEOUT_MS = 10000;
const TOTAL_BUDGET_MS = 19000;
const MAX_REDIRECTS = 5;

let cachedAcademicCalendar = null;
function loadAcademicCalendar() {
  if (cachedAcademicCalendar) return cachedAcademicCalendar;
  try {
    const raw = fs.readFileSync(new URL('./academicCalendar.json', import.meta.url), 'utf8');
    cachedAcademicCalendar = JSON.parse(raw);
    return cachedAcademicCalendar;
  } catch {
    return {
      academicYear: '2026-2027',
      currentSemesterType: 'ODD',
      saturdayRule: 'OFF_2ND_4TH',
      semesterStartDate: '2026-08-17',
      lastWorkingDay: '2026-12-19',
      semesterEndDate: '2026-12-24',
      semesters: {
        ODD: { startDate: '2026-08-17', lastWorkingDay: '2026-12-19', endDate: '2026-12-24' },
      },
      holidays: [],
    };
  }
}

const COMMON_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

function getEffectiveTimeoutMs(options = {}, fallbackMs = DEFAULT_TIMEOUT_MS) {
  const baseTimeout = options.timeoutMs || fallbackMs;
  if (options.deadline) {
    const remaining = options.deadline - Date.now();
    if (remaining <= 0) {
      const err = new Error('Request deadline exceeded');
      err.name = 'TimeoutError';
      throw err;
    }
    return Math.max(250, Math.min(baseTimeout, remaining));
  }
  return baseTimeout;
}

export function classifyNetworkError(err) {
  const code = err?.cause?.code || err?.code || '';
  const name = err?.name || '';
  const msg = err?.message || '';

  if (err?.statusCode === 401 || err?.errorCode === 'SESSION_EXPIRED') {
    return {
      statusCode: 401,
      errorCode: 'SESSION_EXPIRED',
      error: msg || 'ERP session expired or unauthorized',
    };
  }

  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    /timed?\s*out/i.test(msg)
  ) {
    return {
      statusCode: 504,
      errorCode: 'ERP_TIMEOUT',
      error: 'DSU ERP server (ums.mydsi.org) timed out while connecting from the proxy server.',
    };
  }

  if (
    ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code) ||
    /fetch failed/i.test(msg)
  ) {
    return {
      statusCode: 502,
      errorCode: 'ERP_UNREACHABLE',
      error: `Unable to reach DSU ERP portal (${code || 'network error'}). Please try again later.`,
    };
  }

  if (err?.errorCode === 'ERP_PARSE_ERROR') {
    return {
      statusCode: err?.statusCode >= 400 ? err.statusCode : 502,
      errorCode: 'ERP_PARSE_ERROR',
      error: msg || 'Failed to parse attendance data from DSU ERP portal.',
    };
  }

  return {
    statusCode: err?.statusCode >= 400 ? err.statusCode : 502,
    errorCode: err?.errorCode || 'ERP_PROXY_ERROR',
    error: msg ? `ERP proxy error: ${msg}` : 'ERP proxy error',
  };
}

export function extractAspToken(html, tokenName) {
  if (!html || typeof html !== 'string') return '';
  const p1 = new RegExp(`(?:name|id)=["']${tokenName}["'][^>]*?\\bvalue=["']([^"']*)["']`, 'i');
  const m1 = html.match(p1);
  if (m1) return m1[1];

  const p2 = new RegExp(`\\bvalue=["']([^"']*)["'][^>]*?(?:name|id)=["']${tokenName}["']`, 'i');
  const m2 = html.match(p2);
  if (m2) return m2[1];

  return '';
}

export function extractErrorMessage(html) {
  if (!html || typeof html !== 'string') return null;

  const lblMatch = html.match(/<span[^>]*id=["']ucMessage_lblError["'][^>]*>([\s\S]*?)<\/span>/i);
  if (lblMatch && lblMatch[1].trim()) {
    return lblMatch[1].replace(/<[^>]+>/g, '').trim();
  }

  const genericMatch = html.match(/<[^>]*id=["'][^"']*lblError["'][^>]*>([\s\S]*?)<\/[^>]+>/i);
  if (genericMatch && genericMatch[1].trim()) {
    return genericMatch[1].replace(/<[^>]+>/g, '').trim();
  }

  const alertMatches = [...html.matchAll(/class=["'][^"']*alert-danger[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi)];
  for (const m of alertMatches) {
    const text = m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (text && !text.includes('under maintenance everyday')) {
      return text;
    }
  }

  return null;
}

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

export function parseCookies(response) {
  let rawCookies = [];
  if (typeof response?.headers?.getSetCookie === 'function') {
    rawCookies = response.headers.getSetCookie();
  } else if (typeof response?.headers?.raw === 'function') {
    rawCookies = response.headers.raw()['set-cookie'] || [];
  } else if (response?.headers?.get) {
    const single = response.headers.get('set-cookie');
    if (single) {
      rawCookies = single.split(/,(?=[^;]+=[^;]+)/g);
    }
  }

  const cookieMap = new Map();
  for (const cookieStr of rawCookies) {
    if (!cookieStr) continue;
    const [nameVal] = cookieStr.split(';');
    if (nameVal) {
      const eqIdx = nameVal.indexOf('=');
      if (eqIdx !== -1) {
        const k = nameVal.substring(0, eqIdx).trim();
        const v = nameVal.substring(eqIdx + 1).trim();
        cookieMap.set(k, v);
      }
    }
  }

  const cookieHeader = Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  return {
    cookieHeader,
    sessionId: cookieMap.get('ASP.NET_SessionId') || null,
    ncbl: cookieMap.get('NCBL') || null,
    cookies: Object.fromEntries(cookieMap.entries()),
  };
}

export function mergeCookieMaps(...parsedCookieResults) {
  const merged = new Map();
  for (const entry of parsedCookieResults) {
    if (!entry) continue;
    if (entry.cookies && typeof entry.cookies === 'object') {
      for (const [k, v] of Object.entries(entry.cookies)) {
        merged.set(k, v);
      }
    } else if (typeof entry.cookieHeader === 'string' && entry.cookieHeader) {
      for (const part of entry.cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx !== -1) {
          merged.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
        }
      }
    }
  }

  const cookieHeader = Array.from(merged.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  return {
    cookieHeader,
    sessionId: merged.get('ASP.NET_SessionId') || null,
    ncbl: merged.get('NCBL') || null,
    cookies: Object.fromEntries(merged.entries()),
  };
}

export async function authenticateDsuErp(username, password, options = {}) {
  const baseUrl = options.baseUrl || getDsuErpBase();
  const loginUrl = `${baseUrl}${LOGIN_PATH}`;

  if (!username || !password || typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password.trim()) {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'VALIDATION_ERROR',
      error: 'Username and password are required',
    };
  }

  let getRes;
  let handshakeErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const stepTimeout = getEffectiveTimeoutMs(options);
      getRes = await fetch(loginUrl, {
        method: 'GET',
        headers: COMMON_HEADERS,
        signal: AbortSignal.timeout(stepTimeout),
      });
      if (getRes.ok || getRes.status < 500) {
        handshakeErr = null;
        break;
      }
      handshakeErr = null;
      if (attempt < 2 && (!options.deadline || options.deadline - Date.now() > 2500)) {
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
    } catch (err) {
      handshakeErr = err;
      const classified = classifyNetworkError(err);
      if (classified.statusCode === 504) break;
      if (attempt < 2 && (!options.deadline || options.deadline - Date.now() > 2500)) {
        await new Promise((r) => setTimeout(r, 200));
      } else {
        break;
      }
    }
  }

  if (handshakeErr) {
    const classified = classifyNetworkError(handshakeErr);
    return {
      success: false,
      statusCode: classified.statusCode,
      errorCode: classified.errorCode,
      error: classified.error,
    };
  }

  if (getRes.status >= 500) {
    return {
      success: false,
      statusCode: 502,
      errorCode: 'ERP_UNREACHABLE',
      error: `DSU ERP portal returned upstream status ${getRes.status} during handshake.`,
    };
  }

  const getCookies = parseCookies(getRes);
  const getHtml = await getRes.text();
  const viewState = extractAspToken(getHtml, '__VIEWSTATE');
  const viewStateGenerator = extractAspToken(getHtml, '__VIEWSTATEGENERATOR') || 'C2EE9ABB';
  const eventValidation = extractAspToken(getHtml, '__EVENTVALIDATION');

  if (!viewState || !eventValidation) {
    return {
      success: false,
      statusCode: 502,
      errorCode: 'ERP_UNREACHABLE',
      error: 'Failed to extract ASP.NET authentication tokens from DSU ERP portal.',
    };
  }

  const params = new URLSearchParams();
  params.set('__LASTFOCUS', '');
  params.set('__EVENTTARGET', '');
  params.set('__EVENTARGUMENT', '');
  params.set('__VIEWSTATE', viewState);
  params.set('__VIEWSTATEGENERATOR', viewStateGenerator);
  params.set('__VIEWSTATEENCRYPTED', '');
  params.set('__EVENTVALIDATION', eventValidation);
  params.set('hfWidth', '1920');
  params.set('hfHeight', '1080');
  params.set('hfLoginMethod', '');
  params.set('hfIsStaffLoginWithUserNameOTP', 'false');
  params.set('hfIsStudentLoginWithUserNameOTP', '');
  params.set('hfIsForgotPassword', '');
  params.set('rblRole', 'Student');
  params.set('txtUsername', username.trim());
  params.set('txtPassword', password);
  params.set('btnLogin', 'Login');

  const postHeaders = {
    ...COMMON_HEADERS,
    'Content-Type': 'application/x-www-form-urlencoded',
    'Referer': loginUrl,
  };
  if (getCookies.cookieHeader) {
    postHeaders['Cookie'] = getCookies.cookieHeader;
  }

  let postRes;
  try {
    postRes = await fetch(loginUrl, {
      method: 'POST',
      headers: postHeaders,
      body: params.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(getEffectiveTimeoutMs(options)),
    });
  } catch (err) {
    const classified = classifyNetworkError(err);
    return {
      success: false,
      statusCode: classified.statusCode,
      errorCode: classified.errorCode,
      error: classified.error,
    };
  }

  const postCookies = parseCookies(postRes);
  const mergedCookies = mergeCookieMaps(getCookies, postCookies);
  const location = postRes.headers.get('Location') || postRes.headers.get('location') || '';
  const locLower = location.toLowerCase();

  const isRedirect = postRes.status === 302 || postRes.status === 301 || postRes.status === 303;
  const isLoginRedirect = locLower.includes('login.aspx');
  const hasSessionCookies = Boolean(mergedCookies.sessionId || mergedCookies.ncbl);
  const isAllowedTarget =
    locLower.includes('/studentpanel/') ||
    locLower.includes('/changepassword.aspx') ||
    locLower.includes('/default.aspx') ||
    hasSessionCookies;

  if (isRedirect && location && !isLoginRedirect && isAllowedTarget) {
    return {
      success: true,
      statusCode: 200,
      cookieHeader: mergedCookies.cookieHeader,
      sessionId: mergedCookies.sessionId,
      ncbl: mergedCookies.ncbl,
      location,
    };
  }

  const postHtml = await postRes.text();
  const errorMessage = extractErrorMessage(postHtml);
  if (errorMessage) {
    return {
      success: false,
      statusCode: 401,
      errorCode: 'INVALID_CREDENTIALS',
      error: errorMessage,
    };
  }

  if (postRes.status >= 500) {
    return {
      success: false,
      statusCode: 502,
      errorCode: 'ERP_UNREACHABLE',
      error: `DSU ERP portal returned an upstream error (${postRes.status}).`,
    };
  }

  return {
    success: false,
    statusCode: 401,
    errorCode: 'INVALID_CREDENTIALS',
    error: 'Invalid Username or Password',
  };
}

async function fetchWithSessionRedirects(startUrl, cookieHeader, refererUrl, baseUrl, options = {}) {
  let cookieState = mergeCookieMaps({ cookieHeader });
  let currentUrl = startUrl;
  let currentReferer = refererUrl;
  const baseOrigin = new URL(baseUrl).origin;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers = {
      ...COMMON_HEADERS,
      ...(cookieState.cookieHeader ? { Cookie: cookieState.cookieHeader } : {}),
      Referer: currentReferer,
    };

    const res = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(getEffectiveTimeoutMs(options)),
    });

    cookieState = mergeCookieMaps(cookieState, parseCookies(res));

    if (res.status === 401 || res.status === 403) {
      const err = new Error('ERP session expired or unauthorized');
      err.statusCode = 401;
      err.errorCode = 'SESSION_EXPIRED';
      throw err;
    }

    if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
      const loc = res.headers.get('Location') || res.headers.get('location') || '';
      if (!loc) {
        const err = new Error('ERP portal returned redirect without Location header');
        err.statusCode = 502;
        err.errorCode = 'ERP_UNREACHABLE';
        throw err;
      }

      let nextUrl;
      try {
        nextUrl = new URL(loc, currentUrl);
      } catch {
        const err = new Error('ERP portal returned invalid redirect URL');
        err.statusCode = 502;
        err.errorCode = 'ERP_UNREACHABLE';
        throw err;
      }

      if (nextUrl.origin !== baseOrigin) {
        const err = new Error('Unexpected cross-origin redirect from DSU ERP portal');
        err.statusCode = 502;
        err.errorCode = 'ERP_UNREACHABLE';
        throw err;
      }

      if (nextUrl.pathname.toLowerCase().includes('login.aspx') || loc.toLowerCase().includes('login.aspx')) {
        const err = new Error('ERP session expired or unauthorized');
        err.statusCode = 401;
        err.errorCode = 'SESSION_EXPIRED';
        throw err;
      }

      if (hop === MAX_REDIRECTS) {
        const err = new Error('Too many redirects from DSU ERP portal');
        err.statusCode = 502;
        err.errorCode = 'ERP_UNREACHABLE';
        throw err;
      }

      currentReferer = currentUrl;
      currentUrl = nextUrl.toString();
      continue;
    }

    if (!res.ok) {
      const err = new Error(`ERP fetch failed with status ${res.status}`);
      err.statusCode = res.status >= 500 ? 502 : res.status;
      err.errorCode = res.status >= 500 ? 'ERP_UNREACHABLE' : 'ERP_PROXY_ERROR';
      throw err;
    }

    return {
      res,
      finalUrl: currentUrl,
      cookieHeader: cookieState.cookieHeader,
    };
  }

  const err = new Error('Too many redirects from DSU ERP portal');
  err.statusCode = 502;
  err.errorCode = 'ERP_UNREACHABLE';
  throw err;
}

export async function fetchAttendanceHtml(cookieHeader, options = {}) {
  const baseUrl = options.baseUrl || getDsuErpBase();
  const attUrl = `${baseUrl}${ATTENDANCE_PATH}`;
  const { res: attRes } = await fetchWithSessionRedirects(
    attUrl,
    cookieHeader,
    `${baseUrl}/StudentPanel/StudentDashboard.aspx`,
    baseUrl,
    options
  );
  return await attRes.text();
}

export function safeExtractAspToken(html, name) {
  return extractAspToken(html, name);
}

function formatDdmmyyyy(date) {
  const d = String(date.getDate()).padStart(2, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const y = date.getFullYear();
  return `${d}-${m}-${y}`;
}

function buildTimeTableGrid(html) {
  if (!html || typeof html !== 'string') return null;

  const tIdx = html.indexOf('id="sample_1"');
  if (tIdx === -1) return null;
  const tEnd = html.indexOf('</table>', tIdx);
  if (tEnd === -1) return null;
  const tableHtml = html.substring(tIdx, tEnd + 8);

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rMatch;
  const rows = [];
  while ((rMatch = rowRegex.exec(tableHtml)) !== null) {
    rows.push(rMatch[1]);
  }
  if (rows.length < 2) return null;

  const numDataRows = rows.length - 1;
  const grid = [];
  for (let r = 0; r < numDataRows; r++) {
    grid[r] = new Array(7).fill(null);
  }

  for (let r = 0; r < numDataRows; r++) {
    const rowHtml = rows[r + 1];
    const cellRegex = /<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi;
    let cMatch;
    let currentGridCol = 0;

    while ((cMatch = cellRegex.exec(rowHtml)) !== null) {
      while (currentGridCol < 7 && grid[r][currentGridCol] !== null) {
        currentGridCol++;
      }
      if (currentGridCol >= 7) break;

      const attrs = cMatch[1];
      const rawText = decodeHtmlEntities(
        cMatch[2]
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<[^>]+>/g, ' ')
          .replace(/[ \t]+/g, ' ')
          .trim()
      );

      const rowspanMatch = attrs.match(/rowspan=["']?(\d+)["']?/i);
      const rowspan = rowspanMatch ? Math.max(1, parseInt(rowspanMatch[1], 10)) : 1;

      const colspanMatch = attrs.match(/colspan=["']?(\d+)["']?/i);
      const colspan = colspanMatch ? Math.max(1, parseInt(colspanMatch[1], 10)) : 1;

      for (let rs = 0; rs < rowspan; rs++) {
        for (let cs = 0; cs < colspan; cs++) {
          if (r + rs < numDataRows && currentGridCol + cs < 7) {
            grid[r + rs][currentGridCol + cs] = {
              text: rawText,
              rowspan: rs === 0 && cs === 0 ? rowspan : 1,
              colspan: rs === 0 && cs === 0 ? colspan : 1,
              isContinuation: rs > 0 || cs > 0,
            };
          }
        }
      }

      currentGridCol += colspan;
    }
  }

  return { grid, numDataRows };
}

function analyzeMonFriWeek(html) {
  const built = buildTimeTableGrid(html);
  if (!built) {
    return { hasTable: false, hasMonFriHoliday: false, monFriClassCount: 0, monFriHolidayDays: 5 };
  }
  const { grid, numDataRows } = built;
  let hasMonFriHoliday = false;
  let monFriClassCount = 0;
  const holidayCols = new Set();

  for (let r = 0; r < numDataRows; r++) {
    for (let c = 1; c <= 5; c++) {
      const cellObj = grid[r][c];
      if (!cellObj || cellObj.isContinuation) continue;
      const text = (cellObj.text || '').trim();
      if (!text || text === 'Short Break' || text === 'Lunch Break') continue;
      if (/^holiday/i.test(text) || /\bholiday\b/i.test(text)) {
        hasMonFriHoliday = true;
        holidayCols.add(c);
        continue;
      }
      if (/^(LIBRARY-HR|OFFICE-HR|MENTOR-HR|CLUB-HR|SPORTS-HR|COUNSELLING-HR)$/i.test(text)) {
        continue;
      }
      monFriClassCount += cellObj.rowspan || 1;
    }
  }

  return {
    hasTable: true,
    hasMonFriHoliday,
    monFriClassCount,
    monFriHolidayDays: holidayCols.size,
  };
}

export async function fetchTimeTableHtml(cookieHeader, options = {}) {
  const baseUrl = options.baseUrl || getDsuErpBase();
  const ttUrl = `${baseUrl}${TIMETABLE_PATH}`;

  const { res: ttRes, finalUrl, cookieHeader: activeCookieHeader } = await fetchWithSessionRedirects(
    ttUrl,
    cookieHeader,
    `${baseUrl}/StudentPanel/StudentDashboard.aspx`,
    baseUrl,
    options
  );

  const initialHtml = await ttRes.text();
  const initialAnalysis = analyzeMonFriWeek(initialHtml);

  if (initialAnalysis.hasMonFriHoliday || initialAnalysis.monFriClassCount === 0) {
    const refDate = options.referenceDate ? new Date(options.referenceDate) : new Date();
    const offsets = [7, 14, -7, -14, 21, -21];
    const candidateDates = [];
    for (const offset of offsets) {
      const d = new Date(refDate);
      d.setDate(d.getDate() + offset);
      const formatted = formatDdmmyyyy(d);
      if (!candidateDates.includes(formatted)) {
        candidateDates.push(formatted);
      }
    }
    if (!candidateDates.includes('18-11-2026')) {
      candidateDates.push('18-11-2026');
    }

    let currentHtml = initialHtml;
    let bestHtml = initialHtml;
    let bestScore = initialAnalysis.monFriClassCount;

    for (const dateStr of candidateDates.slice(0, 5)) {
      if (options.deadline && options.deadline - Date.now() < 1500) break;
      try {
        const vs = extractAspToken(currentHtml, '__VIEWSTATE');
        const vsg = extractAspToken(currentHtml, '__VIEWSTATEGENERATOR') || 'C2EE9ABB';
        const ev = extractAspToken(currentHtml, '__EVENTVALIDATION');
        if (!vs || !ev) break;

        const params = new URLSearchParams();
        params.set('__EVENTTARGET', 'ctl00$cphPageContent$dtpTimeTableAsOn');
        params.set('__EVENTARGUMENT', '');
        params.set('__LASTFOCUS', '');
        params.set('__VIEWSTATE', vs);
        params.set('__VIEWSTATEGENERATOR', vsg);
        params.set('__VIEWSTATEENCRYPTED', '');
        params.set('__EVENTVALIDATION', ev);
        params.set('ctl00$cphPageContent$dtpTimeTableAsOn', dateStr);

        const postRes = await fetch(finalUrl, {
          method: 'POST',
          headers: {
            ...COMMON_HEADERS,
            ...(activeCookieHeader ? { Cookie: activeCookieHeader } : {}),
            'Content-Type': 'application/x-www-form-urlencoded',
            'Referer': finalUrl,
          },
          body: params.toString(),
          redirect: 'manual',
          signal: AbortSignal.timeout(getEffectiveTimeoutMs(options)),
        });

        if (postRes.status === 301 || postRes.status === 302 || postRes.status === 303 || postRes.status === 307 || postRes.status === 308) {
          break;
        }
        if (!postRes.ok) continue;

        const postHtml = await postRes.text();
        if (!postHtml.includes('id="sample_1"')) continue;

        currentHtml = postHtml;
        const analysis = analyzeMonFriWeek(postHtml);
        if (!analysis.hasMonFriHoliday && analysis.monFriClassCount > 0) {
          return postHtml;
        }
        if (analysis.monFriClassCount > bestScore) {
          bestScore = analysis.monFriClassCount;
          bestHtml = postHtml;
        }
      } catch (postErr) {
        if (postErr?.name === 'TimeoutError' || (options.deadline && options.deadline - Date.now() < 1500)) {
          break;
        }
      }
    }

    return bestHtml;
  }

  return initialHtml;
}

export function parseTimeTableHtml(html, options = {}) {
  const built = buildTimeTableGrid(html);
  if (!built) return null;

  const { grid, numDataRows } = built;
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  const rowTimes = [];
  for (let r = 0; r < numDataRows; r++) {
    const rawTime = (grid[r][0]?.text || '').replace(/\s+/g, ' ').trim();
    const tm = rawTime.match(/(\d{1,2}:\d{2}\s*(?:AM|PM))\s*(?:to|-)\s*(\d{1,2}:\d{2}\s*(?:AM|PM))/i);
    if (tm) {
      rowTimes.push({
        start: tm[1].replace(/\s+/g, ' ').trim(),
        end: tm[2].replace(/\s+/g, ' ').trim(),
        raw: `${tm[1].replace(/\s+/g, ' ').trim()} to ${tm[2].replace(/\s+/g, ' ').trim()}`,
      });
    } else {
      rowTimes.push({ start: '', end: '', raw: rawTime });
    }
  }

  const scheduleByDay = {
    Monday: [],
    Tuesday: [],
    Wednesday: [],
    Thursday: [],
    Friday: [],
    Saturday: [],
  };

  const weeklyHoursByCourse = {};
  const weeklyHoursBySlot = {};
  const weeklyHoursByDay = {
    Monday: 0,
    Tuesday: 0,
    Wednesday: 0,
    Thursday: 0,
    Friday: 0,
    Saturday: 0,
  };
  let totalWeeklyClasses = 0;

  for (let r = 0; r < numDataRows; r++) {
    for (let c = 1; c <= 6; c++) {
      const dayName = days[c - 1];
      const cellObj = grid[r][c];

      if (!cellObj || cellObj.isContinuation) continue;

      const cell = (cellObj.text || '').trim();
      if (!cell || cell === 'Short Break' || cell === 'Lunch Break' || /^holiday/i.test(cell)) {
        continue;
      }

      const rowspan = Math.max(1, cellObj.rowspan || 1);
      const startTime = rowTimes[r]?.start;
      const endRowIdx = Math.min(numDataRows - 1, r + rowspan - 1);
      const endTime = rowTimes[endRowIdx]?.end;
      const timeSlot = startTime && endTime
        ? `${startTime} to ${endTime}`
        : (rowTimes[r]?.raw || '');

      if (/^(LIBRARY-HR|OFFICE-HR|MENTOR-HR|CLUB-HR|SPORTS-HR|COUNSELLING-HR)$/i.test(cell)) {
        scheduleByDay[dayName].push({
          code: cell.toUpperCase(),
          title: cell.toUpperCase(),
          time: timeSlot,
          slotType: 'Activity',
          hours: rowspan,
          location: '',
          faculty: '',
        });
        continue;
      }

      const codeMatch = cell.match(/\b(\d{2}[A-Z]{2,5}\d{3,4}|[A-Z]{2,5}\d{3,4})\b/i);
      const code = codeMatch ? codeMatch[1].toUpperCase() : 'OTHER';

      const isLabText = /\b(lab|laboratory|practical)\b/i.test(cell);
      const slotType = (isLabText || rowspan >= 2) ? 'Practical' : 'Theory';

      const titleCleanedCell = cell
        .replace(/\{[\s\S]*?\}/g, ' ')
        .replace(/\[[\s\S]*?\]/g, ' ');
      const lines = titleCleanedCell.split('\n').map((l) => l.trim()).filter(Boolean);
      let title = lines[0] || titleCleanedCell;
      if (code !== 'OTHER' && title.toUpperCase().startsWith(code)) {
        title = title.substring(code.length).replace(/^[\s-]+/, '').trim();
      }
      title = title.replace(/\s+/g, ' ').trim();

      let location = '';
      const locMatch = cell.match(/\[([\s\S]*?)\]/);
      if (locMatch) {
        location = locMatch[1].replace(/\s+/g, ' ').trim();
      }

      let faculty = '';
      const facMatch = cell.match(/\{([\s\S]*?)\}/);
      if (facMatch) {
        faculty = facMatch[1]
          .replace(/\s*\n\s*/g, ', ')
          .replace(/\s+/g, ' ')
          .replace(/,\s*,+/g, ', ')
          .replace(/,\s+/g, ', ')
          .replace(/^,\s*|,\s*$/g, '')
          .trim();
      }

      const hours = rowspan;
      weeklyHoursByCourse[code] = (weeklyHoursByCourse[code] || 0) + hours;
      const slotKey = `${code}_${slotType.toLowerCase()}`;
      weeklyHoursBySlot[slotKey] = (weeklyHoursBySlot[slotKey] || 0) + hours;
      weeklyHoursByDay[dayName] += hours;
      totalWeeklyClasses += hours;

      scheduleByDay[dayName].push({
        code,
        title,
        time: timeSlot,
        slotType,
        hours,
        location,
        faculty,
      });
    }
  }

  const cal = options.academicCalendar || loadAcademicCalendar();
  const semType = options.semesterType || cal?.currentSemesterType || 'ODD';
  const activeSem = cal?.semesters?.[semType] || cal?.semesters?.ODD || {};
  const lastWorkingDay = activeSem.lastWorkingDay || cal?.lastWorkingDay || '2026-12-19';
  const semesterEndDate = activeSem.endDate || cal?.semesterEndDate || '2026-12-24';

  const approxRemainingClasses = computeRemainingClasses({
    timetableByDay: scheduleByDay,
    holidays: cal?.holidays || [],
    saturdayRule: cal?.saturdayRule || 'OFF_2ND_4TH',
    semesterEndDate: lastWorkingDay,
    startDate: options.startDate || new Date(),
  });

  return {
    scheduleByDay,
    weeklyHoursByCourse,
    weeklyHoursBySlot,
    weeklyHoursByDay,
    totalWeeklyClasses,
    approxRemainingClasses,
    semesterType: semType,
    lastWorkingDay,
    semesterEndDate,
    academicYear: cal?.academicYear || '2026-2027',
  };
}

function getActiveSemesterInfo(options = {}) {
  const cal = options.academicCalendar || loadAcademicCalendar();
  const type = options.semesterType || cal?.currentSemesterType || 'ODD';
  const activeSem = cal?.semesters?.[type] || cal?.semesters?.ODD || {};
  return {
    type,
    startDate: activeSem.startDate || cal?.semesterStartDate || '2026-08-17',
    lastWorkingDay: activeSem.lastWorkingDay || cal?.lastWorkingDay || '2026-12-19',
    endDate: activeSem.endDate || cal?.semesterEndDate || '2026-12-24',
  };
}

export function parseAttendanceHtml(html, usn) {
  const tableMatch = typeof html === 'string' ? html.match(/id=["']tblAttendance["']/i) : null;
  if (!tableMatch) {
    const isLoginPage = typeof html === 'string' &&
      /id=["']txtUsername["']/i.test(html) &&
      /id=["']txtPassword["']/i.test(html);
    if (isLoginPage) {
      const err = new Error('ERP session expired or unauthorized');
      err.statusCode = 401;
      err.errorCode = 'SESSION_EXPIRED';
      throw err;
    }
    const isMaintenance = typeof html === 'string' && /under\s+maintenance/i.test(html);
    const err = new Error(
      isMaintenance
        ? 'DSU ERP portal (ums.mydsi.org) is currently under scheduled maintenance. Please try again shortly.'
        : 'DSU ERP did not return the attendance table (#tblAttendance). The portal may be under maintenance or returned an unexpected page.'
    );
    err.statusCode = 502;
    err.errorCode = 'ERP_PARSE_ERROR';
    throw err;
  }

  const nameMatch = html.match(/id=["']ctl00_lblCurrentUsername["'][^>]*>([^<]+)<\/span>/i) ||
                    html.match(/<span[^>]*id=["']ctl00_lblCurrentUsername["'][^>]*>([^<]+)<\/span>/i);
  const studentName = nameMatch ? decodeHtmlEntities(nameMatch[1].trim()) : 'Student';

  const subjects = [];
  let overall = { conducted: 0, attended: 0, absent: 0, noAttendance: 0, pending: 0, totalSlots: 0, percentage: 0 };
  let headerMap = null;

  const tableIdx = tableMatch.index;
  const tableEndMatch = html.slice(tableIdx).match(/<\/table>/i);
  const tableHtml = tableEndMatch
    ? html.slice(tableIdx, tableIdx + tableEndMatch.index + 8)
    : html.slice(tableIdx);
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;

  while ((rowMatch = rowRegex.exec(tableHtml)) !== null) {
    const rowContent = rowMatch[1];
    const cellRegex = /<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi;
    let cellMatch;
    const cells = [];
    while ((cellMatch = cellRegex.exec(rowContent)) !== null) {
      cells.push(decodeHtmlEntities(cellMatch[2].replace(/<[^>]+>/g, '').trim()));
    }

    if (cells.length < 5) continue;

    const isHeaderRow =
      /^(sr\.?|s\.?\s*no\.?)$/i.test(cells[0]) ||
      cells.some((c) => /slot\s*type/i.test(c)) ||
      (cells.some((c) => /conducted/i.test(c)) && cells.some((c) => /present|attended/i.test(c)));

    if (isHeaderRow) {
      const findCol = (re) => {
        const idx = cells.findIndex((c) => re.test(c));
        return idx !== -1 ? idx : null;
      };
      headerMap = {
        slotType: findCol(/slot\s*type/i) ?? 1,
        course: findCol(/course|subject/i) ?? 2,
        conducted: findCol(/conducted/i) ?? findCol(/total/i) ?? 3,
        present: findCol(/present|attended/i) ?? 4,
        absent: findCol(/absent/i) ?? 5,
        noAttendance: findCol(/no\s*att(?:endance|\.)?|^n\/?a$|not\s*marked/i),
        pending: findCol(/pending/i),
        percentage: findCol(/%|percentage/i) ?? findCol(/^att(?:endance)?(?:\s*%)?$/i) ?? (cells.length - 1),
        columnCount: cells.length,
      };
      continue;
    }

    const totalCellIdx = cells.slice(0, 3).findIndex((c) => /^total\b/i.test(c));
    const isTotalRow = totalCellIdx !== -1 && (totalCellIdx <= 1 || (!cells[0] && !cells[1]));

    if (isTotalRow) {
      let conducted;
      let attended;
      let absent;
      let noAttendance;
      let pending;
      let pctStr;

      if (headerMap) {
        const shift = Math.max(0, (headerMap.columnCount ?? 7) - cells.length);
        const getVal = (colIdx) => {
          if (colIdx == null) return 0;
          const adj = colIdx - shift;
          return adj > totalCellIdx && adj < cells.length ? (parseInt(cells[adj], 10) || 0) : 0;
        };
        conducted = getVal(headerMap.conducted);
        attended = getVal(headerMap.present);
        absent = getVal(headerMap.absent);
        noAttendance = getVal(headerMap.noAttendance);
        pending = getVal(headerMap.pending);
        const pctIdx = headerMap.percentage != null ? headerMap.percentage - shift : cells.length - 1;
        const pctRaw = pctIdx > totalCellIdx && pctIdx < cells.length ? cells[pctIdx] : cells[cells.length - 1];
        pctStr = pctRaw?.replace('%', '').trim() || '';
      } else {
        const firstNumIdx = cells.findIndex((c, idx) => idx > totalCellIdx && /^\d/.test(c.trim()));
        const tail = firstNumIdx !== -1 ? cells.slice(firstNumIdx) : cells.slice(totalCellIdx + 1);
        conducted = parseInt(tail[0], 10) || 0;
        attended = parseInt(tail[1], 10) || 0;
        absent = parseInt(tail[2], 10) || 0;
        noAttendance = tail.length >= 5 ? (parseInt(tail[3], 10) || 0) : 0;
        pending = tail.length >= 6 ? (parseInt(tail[4], 10) || 0) : 0;
        pctStr = tail[tail.length - 1]?.replace('%', '').trim() || '';
      }

      const parsedPct = parseFloat(pctStr);
      const percentage = Number.isFinite(parsedPct)
        ? parsedPct
        : (conducted > 0 ? (attended / conducted) * 100 : 0);
      overall = {
        conducted,
        attended,
        absent,
        noAttendance,
        pending,
        totalSlots: conducted + noAttendance + pending,
        percentage: Math.round(percentage * 100) / 100,
      };
      continue;
    }

    const slotType = cells[headerMap?.slotType ?? 1] || 'Theory';
    const courseRaw = cells[headerMap?.course ?? 2] || '';
    const conducted = parseInt(cells[headerMap?.conducted ?? 3], 10) || 0;
    const attended = parseInt(cells[headerMap?.present ?? 4], 10) || 0;
    const absent = parseInt(cells[headerMap?.absent ?? 5], 10) || 0;
    const noAttendance = headerMap
      ? (headerMap.noAttendance != null ? (parseInt(cells[headerMap.noAttendance], 10) || 0) : 0)
      : (cells.length >= 8 ? (parseInt(cells[6], 10) || 0) : 0);
    const pending = headerMap
      ? (headerMap.pending != null ? (parseInt(cells[headerMap.pending], 10) || 0) : 0)
      : (cells.length >= 9 ? (parseInt(cells[7], 10) || 0) : 0);
    const pctStr = cells[headerMap?.percentage ?? (cells.length - 1)]?.replace('%', '').trim();
    const parsedPct = parseFloat(pctStr);
    const pct = Number.isFinite(parsedPct)
      ? parsedPct
      : (conducted > 0 ? (attended / conducted) * 100 : 100);

    const delimiterIdx = courseRaw.indexOf(' - ');
    const code = delimiterIdx !== -1 ? courseRaw.substring(0, delimiterIdx).trim() : '';
    const name = delimiterIdx !== -1 ? courseRaw.substring(delimiterIdx + 3).trim() : courseRaw;

    subjects.push({
      id: `${code || 'sub'}_${slotType.toLowerCase()}`,
      code,
      name: `${name}${slotType ? ` (${slotType})` : ''}`,
      baseName: name,
      slotType,
      conducted,
      attended,
      absent,
      noAttendance,
      pending,
      percentage: Math.round(pct * 100) / 100,
    });
  }

  if (overall.conducted === 0 && subjects.length > 0) {
    const totalConducted = subjects.reduce((sum, s) => sum + s.conducted, 0);
    const totalAttended = subjects.reduce((sum, s) => sum + s.attended, 0);
    const totalAbsent = subjects.reduce((sum, s) => sum + s.absent, 0);
    const totalNoAtt = subjects.reduce((sum, s) => sum + (s.noAttendance || 0), 0);
    const totalPending = subjects.reduce((sum, s) => sum + (s.pending || 0), 0);
    overall = {
      conducted: totalConducted,
      attended: totalAttended,
      absent: totalAbsent,
      noAttendance: totalNoAtt,
      pending: totalPending,
      totalSlots: totalConducted + totalNoAtt + totalPending,
      percentage: totalConducted > 0 ? Math.round((totalAttended / totalConducted) * 10000) / 100 : 0,
    };
  } else {
    if (!overall.noAttendance && subjects.length > 0) {
      overall.noAttendance = subjects.reduce((sum, s) => sum + (s.noAttendance || 0), 0);
    }
    if (!overall.pending && subjects.length > 0) {
      overall.pending = subjects.reduce((sum, s) => sum + (s.pending || 0), 0);
    }
    overall.totalSlots = overall.conducted + (overall.noAttendance || 0) + (overall.pending || 0);
  }

  return {
    studentName,
    usn: usn ? usn.trim() : '',
    overall,
    subjects,
  };
}

export async function fetchStudentAttendanceAndTimetable(username, password, options = {}) {
  const deadline = options.deadline || (Date.now() + TOTAL_BUDGET_MS);

  const authResult = await authenticateDsuErp(username, password, { ...options, deadline });
  if (!authResult.success) {
    return {
      statusCode: authResult.statusCode || 401,
      payload: {
        success: false,
        errorCode: authResult.errorCode || 'INVALID_CREDENTIALS',
        error: authResult.error || 'Invalid Username or Password',
      },
    };
  }

  const html = await fetchAttendanceHtml(authResult.cookieHeader, { ...options, deadline });
  const parsed = parseAttendanceHtml(html, username);

  let timetable = null;
  if (deadline - Date.now() >= 1200) {
    try {
      const ttHtml = await fetchTimeTableHtml(authResult.cookieHeader, { ...options, deadline });
      timetable = parseTimeTableHtml(ttHtml, options);
    } catch (ttErr) {
      console.warn('[dsu-erp-proxy] Timetable optional warning:', ttErr?.message || ttErr);
    }
  } else {
    console.warn('[dsu-erp-proxy] Skipping timetable fetch: insufficient remaining deadline budget');
  }

  return {
    statusCode: 200,
    payload: {
      success: true,
      studentName: parsed.studentName || 'Student',
      message: 'Authentication successful',
      authenticated: true,
      usn: username.trim(),
      overall: parsed.overall,
      subjects: parsed.subjects,
      timetable,
      semester: getActiveSemesterInfo(options),
      fetchedAt: new Date().toISOString(),
    },
  };
}

export async function probeErpConnectivity(timeoutMs = 8000) {
  const loginUrl = `${getDsuErpBase()}${LOGIN_PATH}`;
  const start = Date.now();
  try {
    const res = await fetch(loginUrl, {
      method: 'GET',
      headers: COMMON_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const hasAspTokens = text.includes('__VIEWSTATE') && text.includes('__EVENTVALIDATION');
    const reachable = res.ok && hasAspTokens;
    const statusCode = reachable
      ? 200
      : (res.status >= 500 || res.status === 403 || !hasAspTokens ? 502 : res.status);
    return {
      reachable,
      statusCode,
      status: res.status,
      elapsedMs: Date.now() - start,
      hasAspTokens,
    };
  } catch (err) {
    const classified = classifyNetworkError(err);
    return {
      reachable: false,
      statusCode: classified.statusCode === 504 ? 504 : 502,
      errorCode: classified.errorCode,
      error: classified.error,
      elapsedMs: Date.now() - start,
      hasAspTokens: false,
    };
  }
}
