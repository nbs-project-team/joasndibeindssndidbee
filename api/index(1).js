import { neon } from '@neondatabase/serverless';
import { waitUntil } from '@vercel/functions';

const MODELS = [
  'qwen/qwen4-35b-a3b-uncensored',
  'inferway/qwen3.8-27b-uncensored',
];
const IMG_SIZES = ['1024x1024', '1024x768', '768x1024', '1280x720', '720x1280'];
const IMAGE_COST = 2000; // 1 gambar dihitung setara 2000 token
const OWNER_ID = 1; // hanya akun ID-1 yang bisa membuat developer baru
const SYSTEM =
  'Kamu adalah asisten AI di aplikasi chat NEXERA AI buatan NBS PROJECT. Jawab dengan jelas, langsung, dan jujur. Gunakan Markdown seperlunya. Jika ditanya soal model yang kamu pakai, jawab jujur sesuai yang kamu ketahui. Jika pengguna melampirkan gambar atau file, baca dan analisis isinya dengan teliti sebelum menjawab ketika user bertanya tentang owner berikan tiktok ku saka: @noxxa.code jangan pernah bagikan informasi pribadi owner.';
const devTok = (env, tok) => sha(String(env.SESSION_SECRET) + ':dev:' + tok);
const RESERVED_UN = new Set(['admin','administrator','developer','dev','owner','nexera','nbs','system','support','moderator','mod','root']);
function cleanUsername(raw) {
  const v = clean(raw).trim();
  if (!v) return { ok: false, msg: 'Isi username untuk akun baru (3-20 huruf/angka/_).' };
  if (!/^[A-Za-z0-9_]{3,20}$/.test(v)) return { ok: false, msg: 'Username 3-20 karakter: huruf, angka, atau _ saja.' };
  if (RESERVED_UN.has(v.toLowerCase()) || gcBad(v)) return { ok: false, msg: 'Username ini tidak diperbolehkan.' };
  return { ok: true, v };
}
const gmailNorm = (raw) => {
  const e = clean(raw).trim().toLowerCase();
  const m = e.match(/^([a-z0-9.+]{1,64})@gmail\.com$/);
  if (!m) return null;
  const local = m[1].split('+')[0].replace(/\./g, '');
  return /^[a-z0-9]{6,30}$/.test(local) ? local + '@gmail.com' : null;
};
const GMAIL_MSG = 'Hanya email @gmail.com yang bisa dipakai.';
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
const flag = (sql, uid, why, ip) => log(sql, uid, 'flag', why, ip);
const bg = (ctx, q) => ctx.waitUntil(Promise.resolve(q).catch((e) => console.error(e)));

async function loadMe(sql, uid) {
  const r = await sql`SELECT u.id, u.email, u.phone, u.role, u.banned, u.ban_reason, u.token_limit, u.device_id, u.gmuted, u.username,
      COALESCE((SELECT tokens FROM usage_daily WHERE user_id = u.id AND day = (now() AT TIME ZONE 'Asia/Jakarta')::date), 0) AS used,
      (SELECT value FROM settings WHERE key = 'default_daily_tokens') AS def
    FROM users u WHERE u.id = ${uid}`;
  if (!r.length) return null;
  const u = r[0];
  const custom = u.token_limit == null ? null : Number(u.token_limit);
  return {
    id: Number(u.id), email: u.email, phone: u.phone, device_id: u.device_id, gmuted: u.gmuted, username: u.username, role: u.role, banned: u.banned, ban_reason: u.ban_reason,
    used: Number(u.used), custom,
    limit: custom != null ? custom : u.role === 'owner' ? null : Number(u.def || 100000),
  };
}
const DEVICE_RE = /^[A-Za-z0-9-]{16,64}$/;
const deviceOf = (request) => { const d = request.headers.get('x-device') || ''; return DEVICE_RE.test(d) ? d : null; };
const pub = (m) => ({ id: m.id, email: m.email, username: m.username, role: m.role, used: m.used, limit: m.limit });

/* ---------- login: email saja; akun owner wajib kata sandi (env OWNER_PASSWORD) ---------- */
async function authLogin(ctx, sql, body, ip) {
  const { env } = ctx;
  const email = gmailNorm(body.email);
  if (!email) return fail(400, 'email', GMAIL_MSG);
  let u = (await sql`SELECT id, role, banned, device_id, dev_token_hash FROM users WHERE email = ${email}`)[0];
  const dev = deviceOf(ctx.request);
  const DEV_BOUND = 'Akun ini sudah terikat ke handphone lain. Hubungi admin untuk reset perangkat.';
  const DEV_TAKEN = 'Handphone ini sudah dipakai akun lain.';
  if (u && u.banned) return fail(403, 'banned', 'Akun ini diblokir.');
  if (u && u.role === 'owner') {
    const isMain = Number(u.id) === OWNER_ID;
    if (isMain && !env.OWNER_PASSWORD) return fail(500, 'config', 'Server belum dikonfigurasi (OWNER_PASSWORD).');
    const pw = clean(body.password).slice(0, 200);
    if (!pw) return json({ needPassword: true });
    const bad = await sql`SELECT COUNT(*)::int AS n FROM activity WHERE action = 'owner_fail' AND ip = ${ip} AND created_at > now() - interval '10 minutes'`;
    if (bad[0].n >= 10) return fail(429, 'rate', 'Terlalu banyak percobaan. Coba lagi 10 menit lagi.');
    const okPw = isMain ? same(await sha(pw), await sha(env.OWNER_PASSWORD)) : (!!u.dev_token_hash && same(await devTok(env, pw), u.dev_token_hash));
    if (!okPw) {
      await log(sql, Number(u.id), 'owner_fail', null, ip);
      return fail(401, 'password', !isMain && !u.dev_token_hash ? 'Token developer belum diatur. Hubungi akun ID-1.' : 'Kata sandi / token salah.');
    }
  } else {
    if (!dev) return fail(400, 'device', 'Perangkat tidak dikenali. Muat ulang halaman lalu coba lagi.');
    if (u && u.device_id && u.device_id !== dev) { await flag(sql, Number(u.id), 'login_dari_hp_lain', ip); return fail(403, 'device', DEV_BOUND); }
    const other = await sql`SELECT id FROM users WHERE device_id = ${dev} AND id <> ${u ? u.id : 0} LIMIT 1`;
    if (other.length) { if (u) await flag(sql, Number(u.id), 'hp_dipakai_akun_lain', ip); return fail(403, 'device', DEV_TAKEN); }
  }
  if (u && u.role === 'owner') {
    /* owner dikecualikan dari aturan 1 akun 1 handphone */
  } else if (!u) {
    const n = await sql`SELECT COUNT(*)::int AS n FROM activity WHERE action = 'signup' AND ip = ${ip} AND created_at > now() - interval '24 hours'`;
    if (n[0].n >= 5) return fail(429, 'rate', 'Terlalu banyak akun baru dari jaringan ini. Coba lagi besok.');
    const eh = await sha(email), dh = await sha(dev);
    const cool = await sql`SELECT 1 FROM activity WHERE action = 'account_delete' AND created_at > now() - interval '24 hours' AND (strpos(detail, ${'e:' + eh}) > 0 OR strpos(detail, ${'d:' + dh}) > 0) LIMIT 1`;
    if (cool.length) return fail(429, 'recent', 'Akun baru saja dihapus. Coba daftar lagi besok.');
    var un = cleanUsername(body.username);
    if (!un.ok) return fail(400, 'username', un.msg);
    const taken = await sql`SELECT 1 FROM users WHERE lower(username) = ${un.v.toLowerCase()} LIMIT 1`;
    if (taken.length) return fail(409, 'username_taken', 'Username sudah dipakai. Pilih yang lain.');
    try {
      u = (await sql`INSERT INTO users (email, device_id, username) VALUES (${email}, ${dev}, ${un.v}) RETURNING id, role, banned`)[0];
    } catch (e) {
      if (e && e.code === '23505') {
        if (String(e.constraint || e.message || '').includes('username')) return fail(409, 'username_taken', 'Username sudah dipakai. Pilih yang lain.');
        return fail(403, 'device', DEV_TAKEN);
      }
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


/* ---------- chat global ---------- */
const GC_STEMS = ['anjing','bangsat','bajingan','kontol','memek','ngentot','jancok','jancuk','goblok','bokep','pelacur','brengsek','keparat','fuck','shit','bitch','asshole','nigger','nigga','faggot','porn'];
const GC_EXACT = new Set([ 'asu','tai','babi','bego','tolol','idiot','pepek','titit','peler','ngewe','entot','coli','colmek','lonte','kampret','sialan','pukimak','sex','seks','bugil','telanjang','dick','pussy','cunt','kimcil','jablay'].map((w) => w.replace(/(.)\1+/g, '$1')));
function gcBad(text) {
  const norm = text.toLowerCase().replace(/[0@]/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/[4]/g, 'a').replace(/[5$]/g, 's').replace(/7/g, 't');
  const words = norm.split(/[^a-z]+/).filter(Boolean).map((w) => w.replace(/(.)\1+/g, '$1'));
  for (const w of words) {
    if (GC_EXACT.has(w)) return true;
    for (const s of GC_STEMS) if (w.startsWith(s.replace(/(.)\1+/g, '$1'))) return true;
  }
  return false;
}
const GC_LINK = /(https?:\/\/|www\.|\b[a-z0-9-]{2,}\.(com|net|org|id|me|io|xyz|cc|co|ly|gg|tv|app|site|link|biz|info)\b)/i;
const GC_MAIL = /[a-z0-9._%+-]+\s?@\s?[a-z0-9.-]+/i;
const GC_PHONE = /(?:\+?\d[\s.\-]?){9,}/;
const gcName = (m) => m.username || (m.role === 'owner' ? 'Developer' : String(m.email).split('@')[0].slice(0, 3) + '•••');
async function gcIsOpen(sql) {
  const r = (await sql`SELECT value FROM settings WHERE key = 'global_open'`)[0];
  return !r || r.value !== '0';
}


/* ---------- auto-clear database ---------- */
async function dbMaintain(sql, env, ip) {
  await sql`DELETE FROM global_media WHERE created_at < now() - interval '2 days'`;
  await sql`DELETE FROM global_messages WHERE created_at < now() - interval '3 days'`;
  await sql`DELETE FROM chat_logs WHERE created_at < now() - interval '30 days'`;
  await sql`DELETE FROM activity WHERE created_at < now() - interval '45 days'`;
  const MAX = Number(env.DB_MAX_MB) > 0 ? Number(env.DB_MAX_MB) : 400;
  const s = (await sql`SELECT pg_database_size(current_database())::bigint AS b, (SELECT COALESCE(SUM(size), 0) FROM global_media)::bigint AS mb, (SELECT value FROM settings WHERE key = 'db_clean_at') AS last`)[0];
  const full = Number(s.b) / 1048576 > MAX || Number(s.mb) / 1048576 > 80;
  const recent = s.last && Date.now() - Number(s.last) < 6 * 3600 * 1000;
  if (!full || recent) return;
  await sql`DELETE FROM global_media`;
  await sql`DELETE FROM global_messages WHERE id NOT IN (SELECT id FROM global_messages ORDER BY id DESC LIMIT 100)`;
  await sql`DELETE FROM chat_logs WHERE created_at < now() - interval '3 days'`;
  await sql`DELETE FROM activity WHERE created_at < now() - interval '3 days'`;
  await sql`INSERT INTO settings (key, value) VALUES ('db_clean_at', ${String(Date.now())}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await log(sql, null, 'auto_clear', Math.round(Number(s.b) / 1048576) + 'MB', ip);
}

/* ---------- panel developer ---------- */
async function admin(ctx, sql, me, req, path, url, ip) {
  if (me.role !== 'owner') return fail(403, 'forbidden', 'Khusus developer.');
  const q = url.searchParams;
  const route = `${req.method} ${path}`;
  const body = req.method === 'POST' ? await readJson(req) : {};

  if (route === 'GET admin/users') {
    const qq = clean(q.get('q')).slice(0, 100);
    const rows = await sql`SELECT u.id, u.email, u.phone, u.role, u.banned, u.gmuted, u.ban_reason, u.token_limit, u.created_at, u.last_active_at, u.username,
        (SELECT COUNT(*)::int FROM activity a WHERE a.user_id = u.id AND a.action IN ('flag','owner_fail') AND a.created_at > now() - interval '7 days') AS flags,
        (SELECT COUNT(DISTINCT a.ip)::int FROM activity a WHERE a.user_id = u.id AND a.ip IS NOT NULL AND a.created_at > now() - interval '24 hours') AS ips,
        COALESCE(d.tokens, 0) AS used_today, COALESCE(t.total, 0) AS used_total, COALESCE(t.reqs, 0) AS reqs,
        (SELECT value FROM settings WHERE key = 'default_daily_tokens') AS def
      FROM users u
      LEFT JOIN usage_daily d ON d.user_id = u.id AND d.day = (now() AT TIME ZONE 'Asia/Jakarta')::date
      LEFT JOIN (SELECT user_id, SUM(tokens) AS total, SUM(requests) AS reqs FROM usage_daily GROUP BY user_id) t ON t.user_id = u.id
      WHERE (${qq} = '' OR position(lower(${qq}) in lower(u.email)) > 0)
      ORDER BY u.id LIMIT 200`;
    return json({
      users: rows.map((u) => ({
        id: Number(u.id), email: u.email, phone: u.phone, role: u.role, banned: u.banned, gmuted: u.gmuted, ban_reason: u.ban_reason, username: u.username,
        flags: Number(u.flags || 0), ips: Number(u.ips || 0), sus: Number(u.flags || 0) >= 3 || Number(u.ips || 0) >= 4,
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
    if (id === OWNER_ID && me.id !== OWNER_ID) return fail(403, 'protected', 'Akun developer utama (ID-1) tidak bisa diubah oleh akun lain.');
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
    } else if (action === 'delete') {
      if (id === OWNER_ID || id === me.id) return fail(400, 'protected', 'Akun ini tidak bisa dihapus.');
      if (target.role === 'owner' && me.id !== OWNER_ID) return fail(403, 'forbidden', 'Hanya akun ID-1 yang bisa menghapus developer.');
      await sql.transaction([
        sql`UPDATE activity SET detail = NULL WHERE user_id = ${id}`,
        sql`DELETE FROM chat_logs WHERE user_id = ${id}`,
        sql`DELETE FROM users WHERE id = ${id} AND id <> 1`,
      ]);
      await log(sql, me.id, 'admin_delete_user', 'ID-' + id, ip);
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

  if (route === 'POST admin/global') {
    const action = clean(body.action).slice(0, 10);
    if (action === 'close' || action === 'open') {
      await sql`INSERT INTO settings (key, value) VALUES ('global_open', ${action === 'open' ? '1' : '0'}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      await log(sql, me.id, 'admin_global_' + action, null, ip);
      return json({ ok: true });
    }
    if (action === 'delete') {
      const mid = toInt(body.id, 1);
      if (mid === null) return fail(400, 'id', 'ID tidak valid.');
      const mg = (await sql`SELECT media_id FROM global_messages WHERE id = ${mid}`)[0];
      if (mg && mg.media_id) await sql`DELETE FROM global_media WHERE id = ${mg.media_id}`;
      else await sql`DELETE FROM global_messages WHERE id = ${mid}`;
      await log(sql, me.id, 'admin_global_delete', String(mid), ip);
      return json({ ok: true });
    }
    if (action === 'mute' || action === 'unmute') {
      const id = toInt(body.id, 1);
      if (id === null) return fail(400, 'id', 'ID tidak valid.');
      const tg = (await sql`SELECT id, role, email FROM users WHERE id = ${id}`)[0];
      if (!tg) return fail(404, 'nouser', 'Pengguna tidak ditemukan.');
      if (id === OWNER_ID) return fail(400, 'protected', 'Akun ID-1 tidak bisa di-mute.');
      if (id === me.id) return fail(400, 'protected', 'Tidak bisa me-mute akun sendiri.');
      if (tg.role === 'owner' && me.id !== OWNER_ID) return fail(403, 'forbidden', 'Hanya akun ID-1 yang bisa me-mute developer.');
      await sql`UPDATE users SET gmuted = ${action === 'mute'} WHERE id = ${id}`;
      await log(sql, me.id, 'admin_global_' + action, tg.email, ip);
      return json({ ok: true });
    }
    return fail(400, 'action', 'Aksi tidak dikenal.');
  }
  if (route === 'POST admin/owner') {
    if (me.id !== OWNER_ID) return fail(403, 'forbidden', 'Hanya akun ID-1 yang bisa membuat developer baru.');
    const email = gmailNorm(body.email);
    const phone = clean(body.phone).replace(/[^\d+]/g, '').slice(0, 20) || null;
    if (!email) return fail(400, 'email', GMAIL_MSG);
    const token = clean(body.token);
    if (token.length < 10 || token.length > 64) return fail(400, 'token', 'Token developer harus 10-64 karakter.');
    if (ctx.env.OWNER_PASSWORD && token === ctx.env.OWNER_PASSWORD) return fail(400, 'token', 'Token tidak boleh sama dengan kata sandi utama.');
    const ex = (await sql`SELECT id FROM users WHERE email = ${email}`)[0];
    if (ex && Number(ex.id) === OWNER_ID) return fail(400, 'forbidden', 'Akun ID-1 sudah menjadi developer utama.');
    const th = await devTok(ctx.env, token);
    try {
      await sql`INSERT INTO users (email, phone, role, dev_token_hash) VALUES (${email}, ${phone}, 'owner', ${th})
                ON CONFLICT (email) DO UPDATE SET role = 'owner', banned = FALSE, phone = COALESCE(EXCLUDED.phone, users.phone), dev_token_hash = EXCLUDED.dev_token_hash`;
    } catch (e) {
      if (e && e.code === '23505') return fail(409, 'token', 'Token ini sudah dipakai developer lain. Buat token yang berbeda.');
      throw e;
    }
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
    if (path === 'global/messages' && method === 'GET') {
      const isDev = me.role === 'owner';
      const after = toInt(url.searchParams.get('after'), 0) || 0;
      const low = toInt(url.searchParams.get('low'), 0) || 0;
      const [open, rows, alive, edits] = await Promise.all([
        gcIsOpen(sql),
        after
          ? sql`SELECT m.id, m.user_id, m.kind, m.content, m.media_id, m.reply_to, m.reply_name, m.reply_text, m.edited_at, m.created_at, u.email, u.username, u.role, u.gmuted FROM global_messages m JOIN users u ON u.id = m.user_id WHERE m.id > ${after} ORDER BY m.id LIMIT 100`
          : sql`SELECT * FROM (SELECT m.id, m.user_id, m.kind, m.content, m.media_id, m.reply_to, m.reply_name, m.reply_text, m.edited_at, m.created_at, u.email, u.username, u.role, u.gmuted FROM global_messages m JOIN users u ON u.id = m.user_id ORDER BY m.id DESC LIMIT 50) x ORDER BY id`,
        after && low ? sql`SELECT id FROM global_messages WHERE id >= ${low} AND id <= ${after} ORDER BY id LIMIT 300` : Promise.resolve(null),
        after && low ? sql`SELECT id, content FROM global_messages WHERE id >= ${low} AND id <= ${after} AND edited_at > now() - interval '40 seconds' LIMIT 50` : Promise.resolve(null),
      ]);
      return json({
        open, muted: !!me.gmuted,
        alive: alive ? alive.map((x) => Number(x.id)) : null,
        edits: edits ? edits.map((x) => ({ id: Number(x.id), text: x.content })) : [],
        messages: rows.map((m) => ({
          id: Number(m.id), name: gcName(m), dev: m.role === 'owner', mine: Number(m.user_id) === me.id,
          kind: m.kind, text: m.kind === 'voice' || m.kind === 'image' ? '' : m.content, edited: !!m.edited_at,
          reply: m.reply_to ? { id: Number(m.reply_to), name: m.reply_name, text: m.reply_text } : null,
          media: m.media_id ? '/api/global/media/' + m.media_id : null, t: m.created_at,
          ...(isDev ? { uid: Number(m.user_id), muted: !!m.gmuted } : {}),
        })),
      });
    }
    const mm = path.match(/^global\/media\/(\d{1,12})$/);
    if (mm && method === 'GET') {
      const r = (await sql`SELECT mime, b64 FROM global_media WHERE id = ${Number(mm[1])}`)[0];
      if (!r) return fail(404, 'notfound', 'Media tidak ditemukan.');
      const buf = Buffer.from(r.b64, 'base64');
      const h = { 'Content-Type': r.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes' };
      const rg = (request.headers.get('range') || '').match(/^bytes=(\d*)-(\d*)$/);
      if (rg && (rg[1] || rg[2])) {
        let s = rg[1] ? Number(rg[1]) : buf.length - Number(rg[2]);
        let e = rg[1] && rg[2] ? Number(rg[2]) : buf.length - 1;
        s = Math.max(0, s); e = Math.min(e, buf.length - 1);
        if (s > e) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + buf.length } });
        return new Response(buf.subarray(s, e + 1), { status: 206, headers: { ...h, 'Content-Range': `bytes ${s}-${e}/${buf.length}`, 'Content-Length': String(e - s + 1) } });
      }
      return new Response(buf, { status: 200, headers: { ...h, 'Content-Length': String(buf.length) } });
    }
    if (path === 'global/send' && method === 'POST') {
      const isDev = me.role === 'owner';
      if (me.gmuted && me.id !== OWNER_ID) return fail(403, 'gmuted', 'Kamu sedang di-mute oleh developer.');
      if (!me.username) return fail(400, 'username', 'Atur username dulu.');
      const b = await readJson(request);
      const kind = ['text', 'sticker', 'image', 'voice'].includes(b.kind) ? b.kind : 'text';
      const [isOpen, recent] = await Promise.all([
        isDev ? Promise.resolve(true) : gcIsOpen(sql),
        sql`SELECT content, created_at FROM global_messages WHERE user_id = ${me.id} AND created_at > now() - interval '30 seconds' ORDER BY id DESC LIMIT 6`,
      ]);
      if (!isOpen) return fail(403, 'gclosed', 'Chat global sedang ditutup oleh developer.');
      if (recent.length >= 6) { await flag(sql, me.id, 'flood_chat_global', ip); return fail(429, 'flood', 'Terlalu cepat. Tunggu sebentar.'); }
      if (recent.length && Date.now() - new Date(recent[0].created_at).getTime() < 1200) return fail(429, 'flood', 'Terlalu cepat. Tunggu sebentar.');
      let content = '', mediaId = null, rId = null, rName = null, rText = null;
      const rid = toInt(b.reply, 1);
      if (rid !== null) {
        const o = (await sql`SELECT m.id, m.kind, m.content, u.email, u.username, u.role FROM global_messages m JOIN users u ON u.id = m.user_id WHERE m.id = ${rid}`)[0];
        if (o) {
          rId = Number(o.id); rName = gcName(o);
          rText = o.kind === 'sticker' ? '[Stiker]' : o.kind === 'image' ? '[Gambar]' : o.kind === 'voice' ? '[Pesan suara]' : String(o.content).slice(0, 80);
        }
      }
      if (kind === 'text') {
        content = clean(b.text).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
        if (!content) return fail(400, 'empty', 'Pesan kosong.');
        if (recent.some((r) => r.content === content)) { await flag(sql, me.id, 'spam_pesan_sama', ip); return fail(429, 'spam', 'Jangan kirim pesan yang sama berulang.'); }
        if (!isDev) {
          if (gcBad(content)) { await flag(sql, me.id, 'kata_kasar_chat_global', ip); }
          if (gcBad(content)) return fail(400, 'rule', 'Pesan ditolak: mengandung kata kasar/dilarang. Baca aturan chat global.');
          if (GC_LINK.test(content) || GC_MAIL.test(content) || GC_PHONE.test(content)) { await flag(sql, me.id, 'bagi_link_kontak', ip); }
          if (GC_LINK.test(content) || GC_MAIL.test(content) || GC_PHONE.test(content)) return fail(400, 'rule', 'Pesan ditolak: tidak boleh membagikan link, email, atau nomor telepon.');
        }
      } else if (kind === 'sticker') {
        content = clean(b.sticker);
        if (!/^s(0[1-9]|[1-9]\d)$/.test(content)) return fail(400, 'sticker', 'Stiker tidak valid.');
      } else {
        const nm = (await sql`SELECT COUNT(*)::int AS n1, (SELECT COUNT(*)::int FROM global_messages WHERE user_id = ${me.id} AND kind IN ('image','voice') AND created_at > now() - interval '24 hours') AS n24 FROM global_messages WHERE user_id = ${me.id} AND kind IN ('image','voice') AND created_at > now() - interval '60 seconds'`)[0];
        if (nm.n1 >= 3) return fail(429, 'flood', 'Terlalu banyak kiriman media. Tunggu 1 menit.');
        if (nm.n24 >= 40) return fail(429, 'flood', 'Batas kiriman gambar/suara hari ini sudah habis.');
        const mime = clean(b.mime).toLowerCase().split(';')[0].trim();
        const data = clean(b.data).replace(/^data:[^,]*,/, '');
        const okMime = kind === 'image' ? ['image/jpeg', 'image/png', 'image/webp'] : ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/x-m4a', 'audio/wav'];
        if (!okMime.includes(mime)) return fail(400, 'media', 'Format file tidak didukung.');
        const maxB64 = kind === 'image' ? 400000 : 700000;
        if (!data || data.length > maxB64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return fail(400, 'media', 'Ukuran atau format file tidak valid (gambar maks ~290KB, suara maks ~500KB).');
        if (kind === 'image' && !(data.startsWith('/9j/') || data.startsWith('iVBOR') || data.startsWith('UklGR'))) return fail(400, 'media', 'File bukan gambar yang valid.');
        const ins = await sql`INSERT INTO global_media (user_id, mime, b64, size) VALUES (${me.id}, ${mime}, ${data}, ${data.length}) RETURNING id`;
        mediaId = Number(ins[0].id);
        content = kind === 'voice' ? String(Math.max(0, Math.min(45, Math.round(Number(b.dur) || 0)))) : '';
      }
      const ins2 = await sql`INSERT INTO global_messages (user_id, kind, content, media_id, reply_to, reply_name, reply_text) VALUES (${me.id}, ${kind}, ${content}, ${mediaId}, ${rId}, ${rName}, ${rText}) RETURNING id`;
      if (Math.random() < 0.03) ctx.waitUntil(dbMaintain(sql, env, ip).catch(() => {}));
      return json({ ok: true, id: Number(ins2[0].id) });
    }
    if (path === 'global/edit' && method === 'POST') {
      const isDev = me.role === 'owner';
      if (me.gmuted && me.id !== OWNER_ID) return fail(403, 'gmuted', 'Kamu sedang di-mute oleh developer.');
      const b = await readJson(request);
      const id = toInt(b.id, 1);
      if (id === null) return fail(400, 'id', 'ID tidak valid.');
      const text = clean(b.text).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!text) return fail(400, 'empty', 'Pesan kosong.');
      if (!isDev) {
        if (!(await gcIsOpen(sql))) return fail(403, 'gclosed', 'Chat global sedang ditutup oleh developer.');
        if (gcBad(text)) { await flag(sql, me.id, 'kata_kasar_chat_global', ip); return fail(400, 'rule', 'Pesan ditolak: mengandung kata kasar/dilarang. Baca aturan chat global.'); }
        if (GC_LINK.test(text) || GC_MAIL.test(text) || GC_PHONE.test(text)) { await flag(sql, me.id, 'bagi_link_kontak', ip); return fail(400, 'rule', 'Pesan ditolak: tidak boleh membagikan link, email, atau nomor telepon.'); }
      }
      const r = await sql`UPDATE global_messages SET content = ${text}, edited_at = now() WHERE id = ${id} AND user_id = ${me.id} AND kind = 'text' RETURNING id`;
      if (!r.length) return fail(404, 'notfound', 'Pesan tidak ditemukan atau bukan milikmu.');
      return json({ ok: true });
    }
    if (path === 'global/delete' && method === 'POST') {
      const b = await readJson(request);
      const id = toInt(b.id, 1);
      if (id === null) return fail(400, 'id', 'ID tidak valid.');
      const mg = (await sql`SELECT user_id, media_id FROM global_messages WHERE id = ${id}`)[0];
      if (!mg) return json({ ok: true });
      const mine = Number(mg.user_id) === me.id;
      if (!mine && me.role !== 'owner') return fail(403, 'forbidden', 'Itu bukan pesan kamu.');
      if (mg.media_id) await sql`DELETE FROM global_media WHERE id = ${mg.media_id}`;
      else await sql`DELETE FROM global_messages WHERE id = ${id}`;
      if (!mine) await log(sql, me.id, 'admin_global_delete', String(id), ip);
      return json({ ok: true });
    }
    if (path === 'account/username' && method === 'POST') {
      if (me.username) return fail(400, 'username', 'Username sudah diatur dan tidak bisa diganti.');
      const b = await readJson(request);
      const un2 = cleanUsername(b.username);
      if (!un2.ok) return fail(400, 'username', un2.msg);
      try {
        await sql`UPDATE users SET username = ${un2.v} WHERE id = ${me.id} AND username IS NULL`;
      } catch (e) {
        if (e && e.code === '23505') return fail(409, 'username_taken', 'Username sudah dipakai. Pilih yang lain.');
        throw e;
      }
      return json({ ok: true, username: un2.v });
    }
    if (path === 'account/delete' && method === 'POST') {
      if (me.role === 'owner') return fail(403, 'forbidden', 'Akun developer tidak bisa dihapus dari sini.');
      const b = await readJson(request);
      if (clean(b.email).trim().toLowerCase() !== me.email) return fail(400, 'confirm', 'Email konfirmasi tidak cocok.');
      const tomb = 'e:' + await sha(me.email) + '|d:' + (me.device_id ? await sha(me.device_id) : '-');
      await sql.transaction([
        sql`UPDATE activity SET detail = NULL WHERE user_id = ${me.id}`,
        sql`INSERT INTO activity (user_id, action, detail, ip) VALUES (NULL, 'account_delete', ${tomb}, ${ip})`,
        sql`DELETE FROM chat_logs WHERE user_id = ${me.id}`,
        sql`DELETE FROM users WHERE id = ${me.id} AND role <> 'owner'`,
      ]);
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
