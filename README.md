# DSU ERP Proxy

A lightweight Express proxy that relays DSU ERP (`ums.mydsi.org`) requests for [DSU Hub](https://dsu-paper-hub-l31l.vercel.app), returning full student profile, attendance (`#tblAttendance`), and parsed weekly timetable (`#sample_1`) + calendar projections.

## Endpoints

- `GET /health` — Health check (`{ "status": "ok" }`)
- `GET /test-erp` — Connectivity probe to `https://ums.mydsi.org/Login.aspx/DSU`
- `POST /api/erp/attendance` — Body: `{ "username": "<USN>", "password": "<PASSWORD>" }`

## Deploy to Railway or Render

### Option A: Railway
1. Go to [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo** → select `eshanthotad-datascience/dsu-erp-proxy`.
2. Add environment variable (optional): `ALLOWED_ORIGIN=https://dsu-paper-hub-l31l.vercel.app`
3. Copy your public Railway URL (e.g. `https://dsu-erp-proxy-production.up.railway.app`).
4. Test `https://<your-railway-url>/test-erp` in a browser to verify `reachable: true`.

### Option B: Render
1. Go to [render.com](https://render.com) → **New Web Service** → connect `eshanthotad-datascience/dsu-erp-proxy` (`render.yaml` is included).
2. Copy your public Render URL (`https://dsu-erp-proxy.onrender.com`) and test `/test-erp`.

### Connect to Vercel
1. Open [Vercel Dashboard](https://vercel.com/dashboard) → **dsu-paper-hub** project → **Settings** → **Environment Variables**.
2. Add `DSU_ERP_PROXY_URL` = your Railway/Render URL (e.g. `https://dsu-erp-proxy-production.up.railway.app`).
3. Redeploy the Vercel project.

## Run Locally

```bash
npm install
node server.js
```
