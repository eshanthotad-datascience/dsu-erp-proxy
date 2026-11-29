# DSU ERP Proxy

A lightweight Express proxy that relays DSU ERP (`ums.mydsi.org`) requests for the [DSU Hub](https://dsu-paper-hub-l31l.vercel.app) frontend.

## Why This Exists

Vercel's cloud servers (even Mumbai `bom1` region) are blocked by DSU's campus firewall from reaching `ums.mydsi.org`. This proxy runs on a network that **can** reach the ERP, forwarding requests from the DSU Hub frontend.

## Deploy to Railway (Free)

1. Push this folder to a GitHub repo (or upload directly)
2. Go to [railway.app](https://railway.app) → New Project → Deploy from GitHub
3. Set environment variables:
   ```
   PORT=3001
   ALLOWED_ORIGIN=https://dsu-paper-hub-l31l.vercel.app
   ```
4. After deploy, copy your Railway URL (e.g. `https://dsu-erp-proxy.up.railway.app`)
5. In Vercel Dashboard → DSU Hub project → Settings → Environment Variables, add:
   ```
   DSU_ERP_PROXY_URL=https://dsu-erp-proxy.up.railway.app
   ```
6. Redeploy the Vercel project

## Run Locally

```bash
npm install
node server.js
# or for development with auto-reload:
npm run dev
```

## API

```
POST /api/erp/attendance
Content-Type: application/json

{ "username": "26UGENG2233", "password": "your-password" }
```

Returns the same JSON structure as the Vercel function.
