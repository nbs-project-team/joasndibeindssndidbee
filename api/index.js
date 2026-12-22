import { neon } from '@neondatabase/serverless';
import { waitUntil } from '@vercel/functions';

const MODELS = [
  'qwen/qwen4-35b-a3b-uncensored',
  'inferway/qwen3.8-27b-uncensored',
  'deepseek/deepseek-v4.1-uncensored',
  'moonshotai/kimi-k3.1-pro-uncensored',
  'z-ai/glm-5.3-flash-uncensored',
];
const IMG_SIZES = ['1024x1024', '1024x768', '768x1024', '1280x720', '720x1280'];
const IMAGE_COST = 2000; // 1 gambar dihitung setara 2000 token
const OWNER_ID = 1; // hanya akun ID-1 yang bisa membuat developer baru
const SYSTEM =
  'Kamu adalah asisten AI di aplikasi chat NEXERA AI buatan NBS PROJECT. Jawab dengan jelas, langsung, dan jujur. Gunakan Markdown seperlunya. Jika ditanya soal model yang kamu pakai, jawab jujur sesuai yang kamu ketahui. Jika pengguna melampirkan gambar atau file, baca dan analisis isinya dengan teliti sebelum menjawab ketika user bertanya tentang owner berikan tiktok ku saka: @noxxa.code jangan pernah bagikan informasi pribadi owner.';
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,255}\.[^@\s]{2,}$/;
const COOKIE = 'nx_session';
const MAX_BODY = 25 * 1024 * 1024;

/* ---------- pengaman input (anti SQL injection / data aneh) ---------- */
// Semua query memakai parameter (sql`...${nilai}`), nilai tidak pernah jadi bagian perintah SQL.
// Helper di bawah menjaga tipe & ukuran nilai. DILARANG: menyambung string SQL manual / sql.unsafe.
const clean = (v) => String(v == null ? '' : v).replace(/\u0000/g, '');
const toInt = (v, min = 0, max = 1e12) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const safeId = (v) => clean(v).replace(/[^\w-]/g, '').slice(0, 40);
async function readJson(req) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) return {};
  try {
    const text = await req.text();
    if (text.length > MAX_BODY) return {};
    const o = JSON.parse(text, (k, v) => (typeof v === 'string' ? v.replace(/\u0000/g, '') : v));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch { return {}; }
}

const enc = new TextEncoder();
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
const fail = (status, code, message, extra) => json({ error: { code, message } }, status, extra);

/* ---------- kripto sederhana ---------- */
function b64u(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function hmac(secret, data) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}
const sha = async (s) => b64u(await crypto.subtle.digest('SHA-256', enc.encode(s)));
function same(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ---------- sesi (cookie bertanda tangan) ---------- */
const cookie = (v, maxAge) => `${COOKIE}=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
async function sessionToken(env, uid) {
  const p = `${uid}.${Math.floor(Date.now() / 1000) + 30 * 86400}`;
  return `${p}.${await hmac(env.SESSION_SECRET, p)}`;
}
async function readSession(env, req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.get('Cookie') || '');
  if (!m) return null;
  const [uid, exp, sig] = m[1].split('.');
  if (!/^\d+$/.test(uid || '') || !/^\d+$/.test(exp || '') || !sig || Number(exp) < Date.now() / 1000) return null;
  return same(sig, await hmac(env.SESSION_SECRET, `${uid}.${exp}`)) ? Number(uid) : null;
}

/* ---------- data ---------- */
const log = (sql, uid, action, detail, ip) =>
  sql`INSERT INTO activity (user_id, action, detail, ip) VALUES (${uid}, ${action}, ${detail == null ? null : clean(detail).slice(0, 500)}, ${ip == null ? null : clean(ip).slice(0, 64)})`;
const bg = (ctx, q) => ctx.waitUntil(Promise.resolve(q).catch((e) => console.error(e)));

async function loadMe(sql, uid) {
  const r = await sql`SELECT u.id, u.email, u.phone, u.role, u.banned, u.ban_reason, u.token_limit, u.device_id,
      COALESCE((SELECT tokens FROM usage_daily WHERE user_id = u.id AND day = (now() AT TIME ZONE 'Asia/Jakarta')::date), 0) AS used,
      (SELECT value FROM settings WHERE key = 'default_daily_tokens') AS def
    FROM users u WHERE u.id = ${uid}`;
  if (!r.length) return null;
  const u = r[0];
  const custom = u.token_limit == null ? null : Number(u.token_limit);
  return {
    id: Number(u.id), email: u.email, phone: u.phone, device_id: u.device_id, role: u.role, banned: u.banned, ban_reason: u.ban_reason,
    used: Number(u.used), custom,
    limit: custom != null ? custom : u.role === 'owner' ? null : Number(u.def || 100000),
  };
}
const DEVICE_RE = /^[A-Za-z0-9-]{16,64}$/;
const deviceOf = (request) => { const d = request.headers.get('x-device') || ''; return DEVICE_RE.test(d) ? d : null; };
const pub = (m) => ({ id: m.id, email: m.email, role: m.role, used: m.used, limit: m.limit });

/* ---------- login: email saja; akun owner wajib kata sandi (env OWNER_PASSWORD) ---------- */
async function authLogin(ctx, sql, body, ip) {
  const { env } = ctx;
  const email = clean(body.email).trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(400, 'email', 'Alamat email tidak valid.');
  let u = (await sql`SELECT id, role, banned, device_id FROM users WHERE email = ${email}`)[0];
  const dev = deviceOf(ctx.request);
  const DEV_BOUND = 'Akun ini sudah terikat ke handphone lain. Hubungi admin untuk reset perangkat.';
  const DEV_TAKEN = 'Handphone ini sudah dipakai akun lain.';
  if (u && u.banned) return fail(403, 'banned', 'Akun ini diblokir.');
  if (u && u.role === 'owner') {
    if (!env.OWNER_PASSWORD) return fail(500, 'config', 'Server belum dikonfigurasi (OWNER_PASSWORD).');
    const pw = clean(body.password).slice(0, 200);
    if (!pw) return json({ needPassword: true });
    const bad = await sql`SELECT COUNT(*)::int AS n FROM activity WHERE action = 'owner_fail' AND ip = ${ip} AND created_at > now() - interval '10 minutes'`;
    if (bad[0].n >= 10) return fail(429, 'rate', 'Terlalu banyak percobaan. Coba lagi 10 menit lagi.');
    if (!same(await sha(pw), await sha(env.OWNER_PASSWORD))) {
      await log(sql, Number(u.id), 'owner_fail', null, ip);
      return fail(401, 'password', 'Kata sandi salah.');
    }
  } else {
    if (!dev) return fail(400, 'device', 'Perangkat tidak dikenali. Muat ulang halaman lalu coba lagi.');
    if (u && u.device_id && u.device_id !== dev) return fail(403, 'device', DEV_BOUND);
    const other = await sql`SELECT id FROM users WHERE device_id = ${dev} AND id <> ${u ? u.id : 0} LIMIT 1`;
    if (other.length) return fail(403, 'device', DEV_TAKEN);
  }
  if (u && u.role === 'owner') {
    /* owner dikecualikan dari aturan 1 akun 1 handphone */
  } else if (!u) {
    const n = await sql`SELECT COUNT(*)::int AS n FROM activity WHERE action = 'signup' AND ip = ${ip} AND created_at > now() - interval '24 hours'`;
    if (n[0].n >= 5) return fail(429, 'rate', 'Terlalu banyak akun baru dari jaringan ini. Coba lagi besok.');
    try {
      u = (await sql`INSERT INTO users (email, device_id) VALUES (${email}, ${dev}) RETURNING id, role, banned`)[0];
    } catch (e) {
      if (e && e.code === '23505') return fail(403, 'device', DEV_TAKEN);
      throw e;
    }
    await log(sql, Number(u.id), 'signup', email, ip);
  }
  if (u.role !== 'owner' && !u.device_id && dev) {
    try { await sql`UPDATE users SET device_id = ${dev} WHERE id = ${u.id} AND device_id IS NULL`; }
    catch (e) { if (e && e.code === '23505') return fail(403, 'device', DEV_TAKEN); throw e; }
  }
  await sql`UPDATE users SET last_login_at = now(), last_active_at = now() WHERE id = ${u.id}`;
  await log(sql, Number(u.id), 'login', null, ip);
  const me = await loadMe(sql, Number(u.id));
  return json({ ok: true, me: pub(me) }, 200, { 'Set-Cookie': cookie(await sessionToken(env, u.id), 2592000) });
}

/* ---------- chat (proxy ke Inferway + kuota + log) ---------- */
function cleanMessages(arr) {
  const out = [];
  for (const m of arr.slice(-40)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content.slice(0, 200000) }); continue; }
    if (m.role === 'user' && Array.isArray(m.content)) {
      const parts = [];
      for (const p of m.content.slice(0, 8)) {
        if (p && p.type === 'text' && typeof p.text === 'string') parts.push({ type: 'text', text: p.text.slice(0, 200000) });
        else if (p && p.type === 'image_url' && p.image_url && /^data:image\/(jpeg|png|webp);base64,/.test(p.image_url.url || '') && p.image_url.url.length < 6e6)
          parts.push({ type: 'image_url', image_url: { url: p.image_url.url } });
      }
      if (parts.length) out.push({ role: 'user', content: parts });
    }
  }
  return out;
}
const textOf = (m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '[gambar]')).join('\n'));
const upstreamBase = (env) => env.INFERWAY_BASE_URL || 'https://api.inferway.ai/v1';
const upstreamStatus = (s) => (s === 401 || s === 403 ? 502 : s);

async function addUsage(sql, uid, tokens) {
  await sql`INSERT INTO usage_daily (user_id, day, tokens, requests) VALUES (${uid}, (now() AT TIME ZONE 'Asia/Jakarta')::date, ${tokens}, 1)
            ON CONFLICT (user_id, day) DO UPDATE SET tokens = usage_daily.tokens + EXCLUDED.tokens, requests = usage_daily.requests + 1`;
}

async function chat(ctx, sql, me, body, ip) {
  const { env } = ctx;
  if (!MODELS.includes(body.model)) return fail(400, 'model', 'Model tidak tersedia.');
  const msgs = cleanMessages(Array.isArray(body.messages) ? body.messages : []);
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return fail(400, 'messages', 'Pesan tidak valid.');
  if (me.limit != null && me.used >= me.limit) return fail(429, 'quota', 'Batas token harian kamu sudah habis. Coba lagi besok.');
  const lang = /^[A-Za-z ()-]{2,30}$/.test(body.lang || '') ? body.lang : 'Indonesian';
  const chatId = safeId(body.chatId) || 'x';
  let chars = 0, imgs = 0;
  for (const m of msgs) {
    if (typeof m.content === 'string') chars += m.content.length;
    else for (const p of m.content) p.type === 'text' ? (chars += p.text.length) : imgs++;
  }
  const estIn = Math.ceil(chars / 4) + imgs * 800 + 60;
  const lastUser = msgs[msgs.length - 1];
  const userText = textOf(lastUser).slice(0, 20000);

  const up = await fetch(`${upstreamBase(env)}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.INFERWAY_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: body.model,
      stream: true,
      messages: [{ role: 'system', content: `${SYSTEM} Reply in ${lang} by default, unless the user writes in or asks for another language.` }, ...msgs],
    }),
  });
  if (!up.ok) {
    const t = (await up.text()).slice(0, 300);
    console.error('upstream', up.status, t);
    const auth = up.status === 401 || up.status === 403;
    return fail(upstreamStatus(up.status), 'upstream', auth ? 'Server menolak API key Inferway. Periksa INFERWAY_API_KEY.' : t || `Layanan AI error (${up.status}).`);
  }

  let done = false, acc = '', usage = null, buf = '';
  const dc = new TextDecoder();
  const record = async () => {
    if (done) return;
    done = true;
    const inTok = Number(usage && usage.prompt_tokens) || estIn;
    const outTok = Number(usage && usage.completion_tokens) || Math.ceil(acc.length / 4);
    try {
      await addUsage(sql, me.id, inTok + outTok);
      await sql`INSERT INTO chat_logs (user_id, chat_id, role, content, model, tokens)
                VALUES (${me.id}, ${chatId}, 'user', ${userText}, ${body.model}, ${inTok}),
                       (${me.id}, ${chatId}, 'assistant', ${clean(acc).slice(0, 100000)}, ${body.model}, ${outTok})`;
      await log(sql, me.id, 'chat', `${body.model} · ${inTok + outTok} token`, ip);
    } catch (e) { console.error('catat gagal', e); }
  };
  const ts = new TransformStream({
    transform(chunk, ctl) {
      ctl.enqueue(chunk);
      buf += dc.decode(chunk, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) {
        if (!l.startsWith('data:')) continue;
        const d = l.slice(5).trim();
        if (d === '[DONE]') continue;
        try {
          const j = JSON.parse(d);
          const c = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
          if (c) acc += c;
          if (j.usage) usage = j.usage;
        } catch {}
      }
    },
    flush() { ctx.waitUntil(record()); },
    cancel() { ctx.waitUntil(record()); },
  });
  return new Response(up.body.pipeThrough(ts), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function image(ctx, sql, me, body, ip) {
  const { env } = ctx;
  const prompt = String(body.prompt || '').trim().slice(0, 2000);
  const size = IMG_SIZES.includes(body.size) ? body.size : '1024x1024';
  const chatId = safeId(body.chatId) || 'x';
  if (!prompt) return fail(400, 'prompt', 'Deskripsi gambar kosong.');
  if (me.limit != null && me.used + IMAGE_COST > me.limit) return fail(429, 'quota', 'Batas token harian kamu sudah habis. Coba lagi besok.');
  const up = await fetch(`${upstreamBase(env)}/images/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.INFERWAY_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ model: env.IMAGE_MODEL || 'inferway/image-2.1-uncensored', prompt, n: 1, size, response_format: 'b64_json' }),
  });
  const text = await up.text();
  if (!up.ok) return new Response(text, { status: upstreamStatus(up.status), headers: { 'Content-Type': 'application/json' } });
  bg(ctx, (async () => {
    await addUsage(sql, me.id, IMAGE_COST);
    await sql`INSERT INTO chat_logs (user_id, chat_id, role, content, model, tokens) VALUES (${me.id}, ${chatId}, 'user', ${'[buat gambar] ' + prompt}, ${'image'}, ${IMAGE_COST})`;
    await log(sql, me.id, 'image', prompt.slice(0, 200), ip);
  })());
  return new Response(text, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

/* ---------- panel developer ---------- */
async function admin(ctx, sql, me, req, path, url, ip) {
  if (me.role !== 'owner') return fail(403, 'forbidden', 'Khusus developer.');
  const q = url.searchParams;
  const route = `${req.method} ${path}`;
  const body = req.method === 'POST' ? await readJson(req) : {};

  if (route === 'GET admin/users') {
    const qq = clean(q.get('q')).slice(0, 100);
    const rows = await sql`SELECT u.id, u.email, u.phone, u.role, u.banned, u.ban_reason, u.token_limit, u.created_at, u.last_active_at,
        COALESCE(d.tokens, 0) AS used_today, COALESCE(t.total, 0) AS used_total, COALESCE(t.reqs, 0) AS reqs,
        (SELECT value FROM settings WHERE key = 'default_daily_tokens') AS def
      FROM users u
      LEFT JOIN usage_daily d ON d.user_id = u.id AND d.day = (now() AT TIME ZONE 'Asia/Jakarta')::date
      LEFT JOIN (SELECT user_id, SUM(tokens) AS total, SUM(requests) AS reqs FROM usage_daily GROUP BY user_id) t ON t.user_id = u.id
      WHERE (${qq} = '' OR position(lower(${qq}) in lower(u.email)) > 0)
      ORDER BY u.id LIMIT 200`;
    return json({
      users: rows.map((u) => ({
        id: Number(u.id), email: u.email, phone: u.phone, role: u.role, banned: u.banned, ban_reason: u.ban_reason,
        custom: u.token_limit == null ? null : Number(u.token_limit),
        limit: u.token_limit != null ? Number(u.token_limit) : u.role === 'owner' ? null : Number(u.def || 100000),
        used_today: Number(u.used_today), used_total: Number(u.used_total), reqs: Number(u.reqs),
        created_at: u.created_at, last_active_at: u.last_active_at,
      })),
    });
  }

  if (route === 'POST admin/user') {
    const id = toInt(body.id, 1), action = clean(body.action).slice(0, 20);
    if (id === null) return fail(400, 'id', 'ID tidak valid.');
    const target = (await sql`SELECT id, role, email FROM users WHERE id = ${id}`)[0];
    if (!target) return fail(404, 'nouser', 'Pengguna tidak ditemukan.');
    if (action === 'ban') {
      if (id === OWNER_ID || id === me.id) return fail(400, 'protected', 'Akun ini tidak bisa diblokir.');
      if (target.role === 'owner' && me.id !== OWNER_ID) return fail(403, 'forbidden', 'Hanya akun ID-1 yang bisa memblokir developer.');
      const reason = clean(body.reason).slice(0, 200) || null;
      await sql`UPDATE users SET banned = TRUE, ban_reason = ${reason} WHERE id = ${id}`;
      await log(sql, me.id, 'admin_ban', `${target.email}${reason ? ' · ' + reason : ''}`, ip);
    } else if (action === 'unban') {
      await sql`UPDATE users SET banned = FALSE, ban_reason = NULL WHERE id = ${id}`;
      await log(sql, me.id, 'admin_unban', target.email, ip);
    } else if (action === 'limit') {
      const v = body.value == null ? null : toInt(body.value);
      if (body.value != null && v === null) return fail(400, 'value', 'Angka tidak valid.');
      await sql`UPDATE users SET token_limit = ${v} WHERE id = ${id}`;
      await log(sql, me.id, 'admin_limit', `${target.email} → ${v == null ? 'default' : v}`, ip);
    } else if (action === 'unbind') {
      await sql`UPDATE users SET device_id = NULL WHERE id = ${id}`;
      await log(sql, me.id, 'admin_unbind', target.email, ip);
    } else if (action === 'reset') {
      await sql`DELETE FROM usage_daily WHERE user_id = ${id} AND day = (now() AT TIME ZONE 'Asia/Jakarta')::date`;
      await log(sql, me.id, 'admin_reset', target.email, ip);
    } else return fail(400, 'action', 'Aksi tidak dikenal.');
    return json({ ok: true });
  }

  if (route === 'GET admin/activity') {
    const uid = toInt(q.get('user_id'), 1);
    const lim = toInt(q.get('limit'), 1, 300) || 100;
    const rows = uid
      ? await sql`SELECT a.id, a.action, a.detail, a.ip, a.created_at, u.email FROM activity a LEFT JOIN users u ON u.id = a.user_id WHERE a.user_id = ${uid} ORDER BY a.id DESC LIMIT ${lim}`
      : await sql`SELECT a.id, a.action, a.detail, a.ip, a.created_at, u.email FROM activity a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ${lim}`;
    return json({ items: rows });
  }

  if (route === 'GET admin/chats') {
    const uid = toInt(q.get('user_id'), 1);
    if (uid === null) return fail(400, 'id', 'ID tidak valid.');
    const rows = await sql`SELECT chat_id, COUNT(*)::int AS n, MAX(created_at) AS last, (array_agg(content ORDER BY created_at))[1] AS preview
      FROM chat_logs WHERE user_id = ${uid} GROUP BY chat_id ORDER BY MAX(created_at) DESC LIMIT 100`;
    return json({ chats: rows });
  }

  if (route === 'GET admin/messages') {
    const uid = toInt(q.get('user_id'), 1), cid = safeId(q.get('chat_id'));
    if (uid === null) return fail(400, 'id', 'ID tidak valid.');
    const rows = await sql`SELECT role, content, model, tokens, created_at FROM chat_logs WHERE user_id = ${uid} AND chat_id = ${cid} ORDER BY created_at, id LIMIT 500`;
    await log(sql, me.id, 'admin_view_chat', `user ${uid} · chat ${cid}`, ip);
    return json({ messages: rows });
  }

  if (route === 'GET admin/settings') {
    const r = (await sql`SELECT value FROM settings WHERE key = 'default_daily_tokens'`)[0];
    return json({ default_daily_tokens: Number(r ? r.value : 100000) });
  }
  if (route === 'POST admin/settings') {
    const v = toInt(body.default_daily_tokens);
    if (v === null) return fail(400, 'value', 'Angka tidak valid.');
    await sql`INSERT INTO settings (key, value) VALUES ('default_daily_tokens', ${String(v)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await log(sql, me.id, 'admin_settings', `default ${v}`, ip);
    return json({ ok: true });
  }

  if (route === 'POST admin/owner') {
    if (me.id !== OWNER_ID) return fail(403, 'forbidden', 'Hanya akun ID-1 yang bisa membuat developer baru.');
    const email = clean(body.email).trim().toLowerCase();
    const phone = clean(body.phone).replace(/[^\d+]/g, '').slice(0, 20) || null;
    if (!EMAIL_RE.test(email)) return fail(400, 'email', 'Alamat email tidak valid.');
    await sql`INSERT INTO users (email, phone, role) VALUES (${email}, ${phone}, 'owner')
              ON CONFLICT (email) DO UPDATE SET role = 'owner', banned = FALSE, phone = COALESCE(EXCLUDED.phone, users.phone)`;
    await log(sql, me.id, 'admin_create_owner', email, ip);
    return json({ ok: true });
  }
  return fail(404, 'notfound', 'Endpoint tidak ditemukan.');
}

/* ---------- router ---------- */
async function handle(ctx) {
  const { request, env } = ctx;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  const method = request.method;
  try {
    if (method !== 'GET' && method !== 'HEAD') {
      const o = request.headers.get('Origin');
      if (o && new URL(o).host !== url.host) return fail(403, 'origin', 'Permintaan ditolak.');
    }
    if (!env.DATABASE_URL || !env.SESSION_SECRET) return fail(500, 'config', 'Server belum dikonfigurasi (DATABASE_URL / SESSION_SECRET).');
    const sql = neon(env.DATABASE_URL);
    const ip = (request.headers.get('x-vercel-forwarded-for') || request.headers.get('x-forwarded-for') || '').split(',')[0].trim();

    if (method === 'POST' && path === 'auth/login') return await authLogin(ctx, sql, await readJson(request), ip);

    const uid = await readSession(env, request);
    if (!uid) return fail(401, 'auth', 'Silakan masuk.');
    const me = await loadMe(sql, uid);
    if (!me) return fail(401, 'auth', 'Silakan masuk.', { 'Set-Cookie': cookie('', 0) });
    if (me.banned) return fail(403, 'banned', 'Akun ini diblokir.', { 'Set-Cookie': cookie('', 0) });
    if (me.role !== 'owner' && me.device_id && deviceOf(request) !== me.device_id) return fail(401, 'device', 'Akun ini terikat ke handphone lain.', { 'Set-Cookie': cookie('', 0) });
    bg(ctx, sql`UPDATE users SET last_active_at = now() WHERE id = ${uid} AND (last_active_at IS NULL OR last_active_at < now() - interval '1 minute')`);

    if (path === 'me' && method === 'GET') return json({ me: pub(me) });
    if (path === 'auth/logout' && method === 'POST') {
      await log(sql, uid, 'logout', null, ip);
      return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });
    }
    if (path === 'chat' && method === 'POST') {
      if (!env.INFERWAY_API_KEY) return fail(500, 'config', 'Server belum dikonfigurasi (INFERWAY_API_KEY).');
      return await chat(ctx, sql, me, await readJson(request), ip);
    }
    if (path === 'image' && method === 'POST') {
      if (!env.INFERWAY_API_KEY) return fail(500, 'config', 'Server belum dikonfigurasi (INFERWAY_API_KEY).');
      return await image(ctx, sql, me, await readJson(request), ip);
    }
    if (path.startsWith('admin/')) return await admin(ctx, sql, me, request, path, url, ip);
    return fail(404, 'notfound', 'Endpoint tidak ditemukan.');
  } catch (e) {
    console.error('server error', e && e.stack ? e.stack : e);
    return fail(500, 'server', 'Terjadi kesalahan di server.');
  }
}


export default {
  fetch: (request) => handle({ request, env: process.env, waitUntil }),
};
