/**
 * dsu-erp-proxy/server.js
 * Standalone Express proxy server for DSU ERP (ums.mydsi.org).
 *
 * Returns identical JSON payload (overall, subjects, parsed weekly timetable,
 * and remaining class projections) to dsu-paper-hub/api/erp/attendance.js.
 */

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import {
  classifyNetworkError,
  fetchStudentAttendanceAndTimetable,
  probeErpConnectivity,
} from './erpService.js';

const PORT = process.env.PORT || 3001;
const ERP_BASE = process.env.DSU_ERP_BASE_URL || 'https://ums.mydsi.org';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || '*')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PROXY_AUTH_TOKEN = (process.env.PROXY_AUTH_TOKEN || '').trim();

function isValidProxyToken(provided, expected) {
  if (!expected) return true;
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
        return cb(null, true);
      }
      const corsErr = new Error('Origin not allowed by CORS');
      corsErr.status = 403;
      corsErr.errorCode = 'CORS_FORBIDDEN';
      cb(corsErr);
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Proxy-Token'],
  })
);

// Health check
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'dsu-erp-proxy', erp: ERP_BASE });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Live upstream ERP reachability diagnostic (no credentials required)
app.get('/test-erp', async (req, res) => {
  const result = await probeErpConnectivity(8000);
  res.status(result.reachable ? 200 : result.statusCode || 502).json(result);
});

// Main ERP attendance + timetable endpoint
app.post('/api/erp/attendance', async (req, res) => {
  if (!isValidProxyToken(req.headers['x-proxy-token'], PROXY_AUTH_TOKEN)) {
    return res.status(401).json({
      success: false,
      errorCode: 'UNAUTHORIZED_PROXY',
      error: 'Invalid or missing proxy token',
    });
  }

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({
      success: false,
      errorCode: 'VALIDATION_ERROR',
      error: 'Username and password are required',
    });
  }

  const { username, password } = body;
  if (
    !username ||
    !password ||
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    !username.trim() ||
    !password.trim()
  ) {
    return res.status(400).json({
      success: false,
      errorCode: 'VALIDATION_ERROR',
      error: 'Username and password are required',
    });
  }

  try {
    const result = await fetchStudentAttendanceAndTimetable(username, password);
    return res.status(result.statusCode).json(result.payload);
  } catch (err) {
    const classified = classifyNetworkError(err);
    return res.status(classified.statusCode).json({
      success: false,
      errorCode: classified.errorCode,
      error: classified.error,
    });
  }
});

// Enforce POST-only on /api/erp/attendance
app.all('/api/erp/attendance', (req, res) => {
  res.status(405).set('Allow', 'POST').json({
    success: false,
    errorCode: 'METHOD_NOT_ALLOWED',
    error: 'Method Not Allowed',
  });
});

// JSON 404 fallback
app.use((req, res) => {
  res.status(404).json({
    success: false,
    errorCode: 'NOT_FOUND',
    error: 'Not Found',
  });
});

// Handle CORS rejections, malformed JSON, and unexpected Express errors as JSON
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({
      success: false,
      errorCode: 'INVALID_JSON',
      error: 'Invalid JSON request body',
    });
  }
  if (err?.errorCode === 'CORS_FORBIDDEN' || err?.status === 403) {
    return res.status(403).json({
      success: false,
      errorCode: 'CORS_FORBIDDEN',
      error: 'Origin not allowed by CORS',
    });
  }
  if (err) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 500;
    return res.status(status).json({
      success: false,
      errorCode: err.errorCode || 'INTERNAL_ERROR',
      error: err.message || 'Internal server error',
    });
  }
  next();
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nDSU ERP Proxy listening on 0.0.0.0:${PORT}`);
  console.log(`ERP target: ${ERP_BASE}`);
  console.log(`Allowed origins: ${ALLOWED_ORIGINS.join(', ')}`);
});
