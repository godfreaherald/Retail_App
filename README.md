# Shop Stock & Sales
Vercel (static frontend in /public + serverless API in /api) + MySQL-compatible database (TiDB Cloud free tier recommended).

Environment variables (Vercel > Project > Settings > Environment Variables):
- DATABASE_URL = mysql://USER:PASSWORD@HOST:4000/DATABASE   (URL-encode special characters in the password)
- JWT_SECRET   = long random string (e.g. output of: openssl rand -hex 32)
- DB_SSL=off   (optional, only if your database does not use TLS)

Tables are created automatically on the first request. The first visitor creates the admin account.
Local test: npm i -g vercel && npm i && vercel dev
