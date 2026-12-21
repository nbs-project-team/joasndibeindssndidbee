# NEXERA AI (NBS PROJECT) — deploy di Vercel dari HP

## 1. Database (Neon)
1. Neon → SQL Editor → jalankan `schema.sql`.
2. Ganti password di `security.sql`, lalu jalankan. Pakai connection string role `nexera_app` sebagai `DATABASE_URL`.

## 2. GitHub
Upload semua isi folder ini ke repo GitHub (private).

## 3. Vercel
1. vercel.com → Add New → Project → pilih repo. Framework: Other. Build Command kosong, Output Directory `public` (sudah diatur di `vercel.json`).
2. Settings → Environment Variables (jangan tulis rahasia di chat atau file):
   - `DATABASE_URL`
   - `SESSION_SECRET` (acak ≥ 32 karakter)
   - `INFERWAY_API_KEY` (buat key baru)
   - `OWNER_PASSWORD` (acak, ≥ 16 karakter)
   - Opsional: `INFERWAY_BASE_URL`, `IMAGE_MODEL`
3. Deploy. Setiap perubahan file di GitHub otomatis dideploy ulang.

## 4. Domain dari Cloudflare
Vercel → Settings → Domains → tambah domain. Di Cloudflare → DNS, tambah record yang ditampilkan Vercel, proxy "DNS only" (awan abu-abu).

## Login
Cukup email. Akun owner (ID-1) juga diminta kata sandi `OWNER_PASSWORD`. Akun baru dibatasi 5 per IP per 24 jam.

## Keamanan database
- Semua query memakai parameter (sql`... ${nilai}`). Jangan menyambung string SQL atau memakai `sql.unsafe`.
- Helper `clean`, `toInt`, `safeId`, `readJson` menjaga tipe, ukuran, dan karakter NUL pada input.
