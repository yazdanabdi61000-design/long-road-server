/* LONG ROAD 3D — Cloudflare Worker + Durable Object
 * Version 14: v13 + accounts (email/password, Google sign-in, emailed reset code). Entitlements follow the account's cid.
 * Version 13: v12 + support tickets and staff roles (support / helper) via codes.
 * Version 12: v11 + real online payment (Zarinpal) for shop items.
 * Version 11: v10 + admin (ADMIN_KEY secret), bans (timed / permanent / paid), shop codes.
 * Keeps: room list/passwords, 5 players, owner transfer, kick, RTC relay,
 * per-player saves, shared vehicles/items/doors, reconnect tickets.
 * Binding: ROOMS -> Durable Object class Room.
 */

const VERSION = 14;
const BIOMES = ['desert', 'grass', 'mixed'];
const MAX_CRATES = 2000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 5;
const MAX_MESSAGE = 300000;
const ROOM_TTL = 30 * 24 * 3600 * 1000;
const REGISTRY_TTL = 2 * 24 * 3600 * 1000;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function safeEq(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const normKey = x => String(x || '').trim().toUpperCase();
const isAdminKey = (env, k) => !!env.ADMIN_KEY && safeEq(normKey(k), normKey(env.ADMIN_KEY));

function banMessage(b) {
  if (b.mode === 'perm') return 'تو برای همیشه از این بازی بن شده‌ای.';
  if (b.mode === 'fee') return 'تو بن شده‌ای. برای رفع بن ' + (b.fee | 0) + ' تومان پرداخت کن و به ادمین خبر بده.';
  const left = Math.max(1, Math.ceil(((b.until || 0) - Date.now()) / 60000));
  return left >= 120 ? 'تو بن شده‌ای؛ حدود ' + Math.ceil(left / 60) + ' ساعت دیگر باز می‌شود.' : 'تو بن شده‌ای؛ ' + left + ' دقیقه دیگر باز می‌شود.';
}

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' }
});
const fail = (message, status = 400) => json({ error: message }, status);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const num = v => typeof v === 'number' && Number.isFinite(v);

function makeCode() {
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  return [...a].map(b => ALPHABET[b % ALPHABET.length]).join('');
}

function randomHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map(x => x.toString(16).padStart(2, '0')).join('');
}

function cleanText(v, n) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f<>]/g, '')
    .trim()
    .slice(0, n);
}

async function sha256(value) {
  const b = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value)
  );
  return [...new Uint8Array(b)]
    .map(x => x.toString(16).padStart(2, '0'))
    .join('');
}

async function readBody(request) {
  try {
    const b = await request.json();
    return isObj(b) ? b : {};
  } catch {
    return {};
  }
}

function normalizeWorld(w) {
  w = isObj(w) ? w : {};

  const out = {
    vehicles: {},
    items: {},
    removed: Array.isArray(w.removed)
      ? w.removed.filter(x => typeof x === 'string').slice(-2000)
      : []
  };

  if (Array.isArray(w.vehicles)) {
    for (const v of w.vehicles) {
      if (v && typeof v.key === 'string') {
        out.vehicles[v.key] = {
          phys: isObj(v.phys) ? v.phys : null,
          state: isObj(v.state) ? v.state : {}
        };
      }
    }
  } else if (isObj(w.vehicles)) {
    out.vehicles = w.vehicles;
  }

  if (Array.isArray(w.items)) {
    for (const it of w.items) {
      if (
        it &&
        typeof it.netId === 'string' &&
        it.netId.startsWith('d:')
      ) {
        out.items[it.netId] = it;
      }
    }
  } else if (isObj(w.items)) {
    out.items = w.items;
  }

  return out;
}

function defaultGameState() {
  return {
    mission: {
      revision: 0,
      mask: 0,
      stage: 0,
      completed: false,
      updatedAt: 0
    },
    cutscene: {
      active: false,
      id: '',
      step: 0,
      startedAt: 0,
      endedAt: 0,
      skipped: false
    },
    radio: {
      playing: false,
      track: '',
      index: 0,
      position: 0,
      updatedAt: 0
    },
    credits: {
      active: false,
      startedAt: 0,
      duration: 29230
    },
    biome: '',
    crates: [],
    adm: [],
    time: { t: 0, at: 0 }
  };
}

function normalizeGameState(g) {
  const d = defaultGameState();
  if (!isObj(g)) return d;

  const m = isObj(g.mission) ? g.mission : {};
  const c = isObj(g.cutscene) ? g.cutscene : {};
  const r = isObj(g.radio) ? g.radio : {};
  const cr = isObj(g.credits) ? g.credits : {};

  const revision = Math.max(
    0,
    Math.min(1000000, Number(m.revision) | 0)
  );

  const mask = Math.max(
    0,
    Math.min(4000003, Number(m.mask) | 0)
  );

  return {
    mission: {
      revision,
      mask,
      stage: Math.max(0, Math.min(3, Number(m.stage) | 0)),
      completed: !!m.completed,
      updatedAt: Number(m.updatedAt) || 0
    },

    cutscene: {
      active: !!c.active,
      id: cleanText(c.id, 100),
      step: Math.max(0, Math.min(6, Number(c.step) | 0)),
      startedAt: Number(c.startedAt) || 0,
      endedAt: Number(c.endedAt) || 0,
      skipped: !!c.skipped
    },

    radio: {
      playing: !!r.playing,
      track: cleanText(r.track, 120),
      index: Math.max(0, Math.min(500, Number(r.index) | 0)),
      position: Math.max(
        0,
        Math.min(86400, Number(r.position) || 0)
      ),
      updatedAt: Number(r.updatedAt) || 0
    },

    credits: {
      active: !!cr.active,
      startedAt: Number(cr.startedAt) || 0,
      duration: Math.max(
        1000,
        Math.min(120000, Number(cr.duration) || 29230)
      )
    },

    biome: BIOMES.includes(g.biome) ? g.biome : '',

    time: isObj(g.time)
      ? { t: Number(g.time.t) || 0, at: Number(g.time.at) || 0 }
      : { t: 0, at: 0 },

    crates: Array.isArray(g.crates)
      ? g.crates
          .filter(x => typeof x === 'string' && x.length <= 40)
          .slice(-MAX_CRATES)
      : [],

    adm: Array.isArray(g.adm)
      ? g.adm.filter(isObj).slice(-40)
      : []
  };
}

const registry = env =>
  env.ROOMS.get(env.ROOMS.idFromName('__registry__'));

const roomStub = (env, code) =>
  env.ROOMS.get(env.ROOMS.idFromName(code));

const STATIC_CODES = {};
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
const rndHex = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a); };
async function pbkdf(pw, saltHex) {
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256));
}
async function sha(txt) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(txt))); }
const okEmail = e => /^[^\s@<>]{1,64}@[^\s@<>]{1,200}\.[^\s@<>]{2,20}$/.test(e) && e.length <= 120;
const SHOP_PRICES = { outfit: 5000 };
const zarinBase = env => env.ZARINPAL_SANDBOX ? 'https://sandbox.zarinpal.com' : 'https://payment.zarinpal.com';

const post = (stub, path, body) =>
  stub.fetch('https://room' + path, {
    method: 'POST',
    body: JSON.stringify(body || {})
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: CORS
      });
    }

    if (url.pathname === '/' || url.pathname === '/health') {
      return json({
        ok: true,
        service: 'long-road-rooms',
        version: VERSION,
        protocol: 11
      });
    }

    // WebSocket endpoint remains /ws/<CODE>?t=<ticket>.
    if (url.pathname.startsWith('/ws/')) {
      if (
        (request.headers.get('Upgrade') || '').toLowerCase() !==
        'websocket'
      ) {
        return fail('WebSocket لازم است.', 426);
      }

      const code = url.pathname.slice(4).toUpperCase();

      if (!/^[A-Z0-9]{4,12}$/.test(code)) {
        return fail('کد اتاق نامعتبر است.', 404);
      }

      return roomStub(env, code).fetch(request);
    }

    if (url.pathname === '/api/shop/callback') {
      const auth = cleanText(url.searchParams.get('Authority'), 60);
      const okStatus = url.searchParams.get('Status') === 'OK';
      const r0 = await post(registry(env), '/reg/buy_get', { authority: auth });
      const p0 = await r0.json().catch(() => ({}));
      let paid = false;
      if (okStatus && p0 && p0.item && env.ZARINPAL_MERCHANT) {
        const vr = await fetch(zarinBase(env) + '/pg/v4/payment/verify.json', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ merchant_id: env.ZARINPAL_MERCHANT, amount: p0.toman * 10, authority: auth })
        }).then(r => r.json()).catch(() => ({}));
        const code = vr && vr.data && vr.data.code;
        if (code === 100 || code === 101) {
          paid = true;
          await post(registry(env), '/reg/buy_done', { authority: auth });
        }
      }
      if (env.GAME_URL) {
        const u = new URL(env.GAME_URL);
        u.searchParams.set('paid', paid ? '1' : '0');
        return Response.redirect(u.toString(), 302);
      }
      return new Response(
        '<meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:20px sans-serif;text-align:center;direction:rtl;padding:40px">' +
        (paid ? 'پرداخت انجام شد ✅<br>به بازی برگرد.' : 'پرداخت انجام نشد ❌<br>به بازی برگرد.') + '</body>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }

    if (request.method === 'GET' && ['/home', '/privacy', '/terms'].includes(url.pathname)) {
      const contact = env.CONTACT_EMAIL ? ' ' + String(env.CONTACT_EMAIL).replace(/[<>"&]/g, '') : '';
      const pages = {
        '/home': ['LONG ROAD 3D', '<p>LONG ROAD 3D is a mobile 3D open-world driving and survival game. You can play alone or with friends online.</p><p>An optional account (email and password, or Google sign-in) keeps your purchases and progress available on every device.</p><p><a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a></p>'],
        '/privacy': ['Privacy Policy', '<p>LONG ROAD 3D ("the game") collects only what it needs to run accounts and online play.</p><h3>What we collect</h3><ul><li>Your email address, when you create an account or sign in with Google. Google sign-in gives us only your email address.</li><li>A salted, hashed version of your password (we never store the password itself).</li><li>A random device ID, your purchases and access level, your support messages, and the player name you choose for online rooms.</li></ul><h3>How we use it</h3><ul><li>To sign you in and restore your purchases on any device.</li><li>To send you a one-time password-reset code when you ask for it.</li><li>To answer your support messages and keep online rooms safe.</li></ul><h3>Sharing</h3><p>We do not sell your data or share it with advertisers. Data is stored on Cloudflare and, for reset emails, passed to our email provider only to deliver your message.</p><h3>Your choices</h3><p>You can ask us to delete your account and data at any time through the in-game Support screen.' + contact + '</p>'],
        '/terms': ['Terms of Service', '<p>By using LONG ROAD 3D you agree to play fairly and not to cheat, harass other players, or abuse the service.</p><ul><li>We may ban players who break these rules.</li><li>Paid items unlock cosmetic features and are tied to your account or device. They are not refundable once delivered, except where the law requires.</li><li>The game is provided "as is", without warranty. Features and servers may change or stop at any time.</li></ul><p>Questions: use the in-game Support screen.' + contact + '</p>']
      };
      const [title, body] = pages[url.pathname];
      return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + title + ' - LONG ROAD 3D</title><body style="font:16px/1.7 system-ui,sans-serif;max-width:720px;margin:24px auto;padding:0 16px"><h1>' + title + '</h1>' + body + '</body>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (url.pathname === '/auth/google/start') {
      const st = url.searchParams.get('state') || '';
      if (!env.GOOGLE_CLIENT_ID || !/^[A-Za-z0-9]{16,64}$/.test(st)) return new Response('bad request', { status: 400 });
      const q = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        redirect_uri: url.origin + '/auth/google/callback',
        response_type: 'code',
        scope: 'openid email',
        state: st,
        prompt: 'select_account'
      });
      return Response.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q.toString(), 302);
    }

    if (url.pathname === '/auth/google/callback') {
      const st = url.searchParams.get('state') || '';
      const code = url.searchParams.get('code') || '';
      let email = '';
      if (code && /^[A-Za-z0-9]{16,64}$/.test(st) && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
        const tr = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            redirect_uri: url.origin + '/auth/google/callback',
            grant_type: 'authorization_code'
          }).toString()
        }).then(r => r.json()).catch(() => ({}));
        if (tr && tr.id_token) {
          const gi = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(tr.id_token)).then(r => r.json()).catch(() => ({}));
          if (gi && gi.aud === env.GOOGLE_CLIENT_ID && String(gi.email_verified) === 'true' && gi.email) email = String(gi.email).toLowerCase();
        }
      }
      if (email) await post(registry(env), '/reg/gstate_set', { state: st, email });
      const back = env.GAME_URL ? '<p><a href="' + env.GAME_URL.replace(/[<>"]/g, '') + '" style="color:#e0a43a;font-size:20px">بازگشت به بازی</a></p>' : '';
      return new Response(
        '<meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:20px sans-serif;text-align:center;direction:rtl;padding:40px;background:#101820;color:#fff">' +
        (email ? 'ورود با گوگل انجام شد ✅<br>به بازی برگرد؛ خودکار وارد می‌شوی.' : 'ورود با گوگل انجام نشد ❌<br>به بازی برگرد و دوباره امتحان کن.') + back + '</body>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }

    if (request.method !== 'POST') {
      return fail('Not found', 404);
    }

    if (url.pathname === '/api/create') {
      const b = await readBody(request);

      const name = cleanText(b.name, 18) || 'بازیکن';
      const roomName = cleanText(b.roomName, 24) || 'اتاق دوستان';
      const passwordEnabled = !!b.passwordEnabled;
      const password = String(b.password || '').slice(0, 24);
      const listed = b.listed !== false;
      const biome = BIOMES.includes(b.biome) ? b.biome : 'grass';

      const roomId = randomHex(6);
      const cid = cleanText(b.cid, 64) || randomHex(8);

      if (passwordEnabled && password.length < 4) {
        return fail('رمز باید حداقل ۴ نویسه باشد.');
      }

      for (let i = 0; i < 6; i++) {
        const code = makeCode();
        const stub = roomStub(env, code);

        const res = await post(stub, '/init', {
          code,
          roomName,
          passwordEnabled,
          password,
          name,
          cid,
          roomId,
          listed,
          biome
        });

        if (res.status === 409) continue;

        if (!res.ok) {
          return fail('ساخت اتاق انجام نشد.', 500);
        }

        const jr = await post(stub, '/join', {
          cid,
          name,
          password
        });

        const jd = await jr.json().catch(() => ({}));

        if (!jr.ok) {
          return fail(
            jd.error || 'ورود به اتاق انجام نشد.',
            jr.status
          );
        }

        return json({
          ok: true,
          code,
          roomId,
          roomName,
          biome,
          hasPassword: passwordEnabled,
          wsUrl:
            'wss://' +
            url.host +
            '/ws/' +
            code +
            '?t=' +
            jd.ticket
        });
      }

      return fail('کد آزاد پیدا نشد؛ دوباره تلاش کن.', 503);
    }

    if (url.pathname === '/api/join') {
      const b = await readBody(request);

      const name = cleanText(b.name, 18) || 'بازیکن';
      const cid = cleanText(b.cid, 64) || randomHex(8);
      const password = String(b.password || '').slice(0, 24);

      let code = cleanText(b.code, 12).toUpperCase();
      let viaId = false;

      if (!code && b.roomId) {
        const rr = await post(registry(env), '/reg/code', {
          roomId: cleanText(b.roomId, 32)
        });

        const rd = await rr.json().catch(() => ({}));

        if (!rd.code) {
          return fail('این اتاق دیگر وجود ندارد.', 404);
        }

        code = rd.code;
        viaId = true;
      }

      if (!/^[A-Z0-9]{4,12}$/.test(code)) {
        return fail('کد اتاق نامعتبر است.', 404);
      }

      const jr = await post(roomStub(env, code), '/join', {
        cid,
        name,
        password
      });

      const jd = await jr.json().catch(() => ({}));

      if (!jr.ok) {
        return fail(
          jd.error || 'ورود انجام نشد.',
          jr.status
        );
      }

      return json({
        ok: true,
        code: (viaId && jd.hasPassword) ? '' : code,
        roomId: jd.roomId,
        roomName: jd.roomName,
        biome: jd.biome || 'grass',
        hasPassword: !!jd.hasPassword,
        wsUrl:
          'wss://' +
          url.host +
          '/ws/' +
          code +
          '?t=' +
          jd.ticket
      });
    }

    if (url.pathname === '/api/redeem') {
      const b = await readBody(request);
      const r = await post(registry(env), '/reg/redeem', {
        code: cleanText(b.code, 20).toUpperCase(),
        cid: cleanText(b.cid, 64)
      });
      const d = await r.json().catch(() => ({}));
      return json(d, r.status);
    }

    if (url.pathname === '/api/shop/buy') {
      const b = await readBody(request);
      const item = cleanText(b.item, 20) || 'outfit';
      const cid = cleanText(b.cid, 64);
      const toman = SHOP_PRICES[item];
      if (!toman || !cid) return fail('کالای نامعتبر.', 400);
      if (!env.ZARINPAL_MERCHANT) return fail('درگاه پرداخت روی سرور تنظیم نشده است.', 503);
      const zp = zarinBase(env);
      const cb = url.origin + '/api/shop/callback';
      const zr = await fetch(zp + '/pg/v4/payment/request.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          merchant_id: env.ZARINPAL_MERCHANT,
          amount: toman * 10,
          callback_url: cb,
          description: 'LONG ROAD 3D - ' + item
        })
      }).then(r => r.json()).catch(() => ({}));
      const auth = zr && zr.data && zr.data.authority;
      if (!auth) return fail('درگاه پرداخت جواب نداد. کمی بعد دوباره امتحان کن.', 502);
      await post(registry(env), '/reg/buy_new', { authority: auth, cid, item, toman });
      return json({ ok: true, url: zp + '/pg/StartPay/' + auth });
    }

    if (url.pathname === '/api/shop/owned') {
      const b = await readBody(request);
      const r = await post(registry(env), '/reg/buy_owned', { cid: cleanText(b.cid, 64) });
      return json(await r.json().catch(() => ({})), r.status);
    }

    if (url.pathname.startsWith('/api/acct/') || url.pathname === '/api/admin/acct_reset') {
      const b = await readBody(request);
      const op = url.pathname.split('/').pop();
      const payload = {
        cid: cleanText(b.cid, 64),
        email: cleanText(b.email, 130).toLowerCase(),
        password: String(b.password || '').slice(0, 100),
        code: cleanText(b.code, 12),
        token: cleanText(b.token, 80),
        state: cleanText(b.state, 70)
      };
      if (op === 'config') return json({ googleClientId: env.GOOGLE_CLIENT_ID || '', google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET), mail: !!((env.BREVO_API_KEY || env.RESEND_API_KEY) && env.MAIL_FROM) });
      if (op === 'acct_reset') {
        if (!isAdminKey(env, b.key)) return fail('اجازه نداری.', 403);
        payload.admin = true;
      }
      if (op === 'google') {
        if (!env.GOOGLE_CLIENT_ID) return fail('ورود با گوگل روی سرور تنظیم نشده است.', 503);
        const gi = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(b.idToken || ''))).then(r => r.json()).catch(() => ({}));
        if (!gi || gi.aud !== env.GOOGLE_CLIENT_ID || String(gi.email_verified) !== 'true' || !gi.email) return fail('ورود با گوگل تأیید نشد.', 401);
        payload.email = String(gi.email).toLowerCase();
      }
      if (op === 'forgot') {
        if (!okEmail(payload.email)) return fail('ایمیل درست نیست.');
        if (!(env.BREVO_API_KEY || env.RESEND_API_KEY) || !env.MAIL_FROM) return fail('ارسال ایمیل روی سرور تنظیم نشده است. از ادمین بخواه رمزت را عوض کند.', 503);
        const r0 = await post(registry(env), '/reg/acct_forgot', payload);
        const d0 = await r0.json().catch(() => ({}));
        if (d0.code) {
          const subject = 'کد بازیابی رمز - LONG ROAD 3D';
          const html = '<div dir="rtl" style="font:16px sans-serif">کد بازیابی رمز تو: <b style="font-size:24px;letter-spacing:3px">' + d0.code + '</b><br>این کد ۱۵ دقیقه اعتبار دارد. اگر خودت درخواست نکردی نادیده بگیر.</div>';
          if (env.BREVO_API_KEY) {
            await fetch('https://api.brevo.com/v3/smtp/email', {
              method: 'POST',
              headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ sender: { email: env.MAIL_FROM, name: 'LONG ROAD 3D' }, to: [{ email: payload.email }], subject, htmlContent: html })
            }).catch(() => null);
          } else {
            await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
              body: JSON.stringify({ from: env.MAIL_FROM, to: [payload.email], subject, html })
            }).catch(() => null);
          }
        }
        return json({ ok: true });
      }
      const r = await post(registry(env), '/reg/acct_' + op, payload);
      return json(await r.json().catch(() => ({})), r.status);
    }

    if (url.pathname === '/api/role/get') {
      const b = await readBody(request);
      const r = await post(registry(env), '/reg/role_get', { cid: cleanText(b.cid, 64) });
      return json(await r.json().catch(() => ({})), r.status);
    }

    if (url.pathname.startsWith('/api/support/')) {
      const b = await readBody(request);
      const op = url.pathname.slice(13);
      if (!['send', 'mine', 'list', 'reply', 'del'].includes(op)) return fail('Not found', 404);
      const r = await post(registry(env), '/reg/sup_' + op, {
        cid: cleanText(b.cid, 64),
        name: cleanText(b.name, 20),
        text: String(b.text || '').slice(0, 400),
        id: cleanText(b.id, 30),
        admin: isAdminKey(env, String(b.key || '')),
        hasKey: !!b.key
      });
      return json(await r.json().catch(() => ({})), r.status);
    }

    if (url.pathname === '/api/admin/check') {
      const b = await readBody(request);
      return isAdminKey(env, b.key) ? json({ ok: true }) : fail('کلید ادمین اشتباه است یا روی سرور تنظیم نشده.', 403);
    }

    if (url.pathname === '/api/admin/codes') {
      const b = await readBody(request);
      if (!isAdminKey(env, b.key)) return fail('اجازه نداری.', 403);
      const r = await post(registry(env), '/reg/code_new', {
        item: cleanText(b.item, 90) || 'outfit',
        count: Math.max(1, Math.min(20, b.count | 0 || 1)),
        uses: Math.max(0, Math.min(100000, b.uses | 0)),
        dur: ['hour', 'day'].includes(b.dur) ? b.dur : 'perm'
      });
      return json(await r.json().catch(() => ({})), r.status);
    }

    if (url.pathname === '/api/admin/codes_list' || url.pathname === '/api/admin/code_del') {
      const b = await readBody(request);
      if (!isAdminKey(env, b.key)) return fail('اجازه نداری.', 403);
      const r = await post(registry(env), url.pathname === '/api/admin/codes_list' ? '/reg/code_list' : '/reg/code_del', { code: cleanText(b.code, 20) });
      return json(await r.json().catch(() => ({})), r.status);
    }

    if (url.pathname === '/api/list') {
      const r = await post(registry(env), '/reg/list', {});
      return json(
        await r.json().catch(() => ({ rooms: [] }))
      );
    }

    return fail('Not found', 404);
  }
};

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;

    this.meta = null;
    this.saves = {};
    this.world = normalizeWorld({});
    this.rooms = {};
    this.codes = {};
    this.bans = {};
    this.buys = { pending: {}, owned: {} };
    this.roles = {};
    this.accts = {};
    this.sess = {};
    this.resets = {};
    this.gstates = {};
    this.tries = {};
    this.supTickets = [];
    this.rate = {};
    this.game = defaultGameState();

    this.players = new Map();
    this.tickets = new Map();
    this.drivers = new Map();

    this.ownerId = '';
    this.persistTimer = 0;
    this.busyAt = 0;

    state.blockConcurrencyWhile(async () => {
      this.meta = (await state.storage.get('meta')) || null;
      this.saves = (await state.storage.get('saves')) || {};

      const w = await state.storage.get('world');
      if (w) this.world = normalizeWorld(w);

      this.rooms = (await state.storage.get('rooms')) || {};
      this.codes = (await state.storage.get('codes')) || {};
      this.bans = (await state.storage.get('bans')) || {};
      this.buys = (await state.storage.get('buys')) || { pending: {}, owned: {} };
      this.roles = (await state.storage.get('roles')) || {};
      this.supTickets = (await state.storage.get('sup_tickets')) || [];
      this.accts = (await state.storage.get('accts')) || {};
      this.sess = (await state.storage.get('sess')) || {};
      this.resets = (await state.storage.get('resets')) || {};
      this.gstates = (await state.storage.get('gstates')) || {};
      this.game = normalizeGameState(
        await state.storage.get('game')
      );
    });
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/reg/')) {
      return this.regFetch(url, request);
    }

    if (url.pathname === '/init' && request.method === 'POST') {
      return this.init(await readBody(request));
    }

    if (url.pathname === '/join' && request.method === 'POST') {
      return this.join(await readBody(request));
    }

    if (url.pathname.startsWith('/ws/')) {
      return this.upgrade(url, request);
    }

    return new Response('Not found', { status: 404 });
  }

  async regFetch(url, request) {
    const b = await readBody(request);
    const now = Date.now();

    if (url.pathname === '/reg/put' && b.roomId) {
      this.rooms[b.roomId] = {
        ...b,
        updated: now
      };

      await this.state.storage.put('rooms', this.rooms);
      return json({ ok: true });
    }

    if (url.pathname === '/reg/code_new') {
      const out = [];
      for (let i = 0; i < (b.count | 0); i++) {
        const a = new Uint8Array(8);
        crypto.getRandomValues(a);
        const s = [...a].map(x => ALPHABET[x % ALPHABET.length]).join('');
        const code = s.slice(0, 4) + '-' + s.slice(4);
        this.codes[code] = { item: cleanText(b.item, 90) || 'outfit', at: now, uses: Math.max(0, Math.min(100000, b.uses | 0)), dur: ['hour', 'day'].includes(b.dur) ? b.dur : 'perm', usedBy: [] };
        out.push(code);
      }
      await this.state.storage.put('codes', this.codes);
      return json({ ok: true, codes: out });
    }

    if (url.pathname === '/reg/buy_new') {
      const pend = this.buys.pending;
      const keys = Object.keys(pend);
      if (keys.length > 300) for (const k of keys.slice(0, keys.length - 200)) delete pend[k];
      pend[String(b.authority)] = { cid: String(b.cid), item: String(b.item), toman: b.toman | 0, at: now };
      await this.state.storage.put('buys', this.buys);
      return json({ ok: true });
    }

    if (url.pathname === '/reg/buy_get') {
      const p = this.buys.pending[String(b.authority)];
      return json(p ? { item: p.item, toman: p.toman } : {});
    }

    if (url.pathname === '/reg/buy_done') {
      const p = this.buys.pending[String(b.authority)];
      if (p) {
        (this.buys.owned[p.cid] = this.buys.owned[p.cid] || {})[p.item] = now;
        delete this.buys.pending[String(b.authority)];
        await this.state.storage.put('buys', this.buys);
      }
      return json({ ok: true });
    }

    if (url.pathname === '/reg/buy_owned') {
      return json({ items: Object.keys(this.buys.owned[String(b.cid)] || {}) });
    }

    if (url.pathname === '/reg/gstate_set') {
      for (const k of Object.keys(this.gstates)) if (this.gstates[k].exp < now) delete this.gstates[k];
      this.gstates[String(b.state)] = { email: String(b.email), exp: now + 300000 };
      await this.state.storage.put('gstates', this.gstates);
      return json({ ok: true });
    }

    if (url.pathname.startsWith('/reg/acct_')) {
      const op = url.pathname.slice(10);
      let email = String(b.email || '');
      const cid = String(b.cid || '');
      const save = () => this.state.storage.put('accts', this.accts);
      const session = async (em) => {
        const tok = rndHex(24);
        this.sess[await sha(tok)] = em;
        const ks = Object.keys(this.sess);
        if (ks.length > 2000) for (const k of ks.slice(0, 500)) delete this.sess[k];
        await this.state.storage.put('sess', this.sess);
        return tok;
      };
      const merge = async (from, to) => {
        if (!from || !to || from === to) return;
        const o = this.buys.owned[from];
        if (o) { this.buys.owned[to] = { ...(this.buys.owned[to] || {}), ...o }; await this.state.storage.put('buys', this.buys); }
        if (this.roles[from] && !this.roles[to]) { this.roles[to] = this.roles[from]; await this.state.storage.put('roles', this.roles); }
      };
      const lim = (k) => {
        const t = this.tries[k] = (this.tries[k] || []).filter(x => now - x < 600000);
        if (t.length >= 8) return true;
        t.push(now);
        return false;
      };
      const ok = async (a) => json({ ok: true, email, cid: a.cid, token: await session(email) });

      if (op === 'gpoll') {
        const g = this.gstates[String(b.state || '')];
        if (!g || g.exp < now) return json({ pending: true }, 202);
        delete this.gstates[String(b.state)];
        await this.state.storage.put('gstates', this.gstates);
        email = g.email;
      }
      if (op === 'google' || op === 'gpoll') {
        if (!okEmail(email)) return json({ error: 'ایمیل نامعتبر.' }, 400);
        let a = this.accts[email];
        if (!a) { a = this.accts[email] = { cid: cid || ('p' + rndHex(6)), created: now, google: true }; }
        await merge(cid, a.cid);
        await save();
        return ok(a);
      }
      if (op === 'register') {
        if (!okEmail(email)) return json({ error: 'ایمیل درست نیست.' }, 400);
        if (b.password.length < 6) return json({ error: 'رمز باید حداقل ۶ حرف باشد.' }, 400);
        if (this.accts[email] && this.accts[email].hash) return json({ error: 'این ایمیل قبلاً ثبت شده است. وارد شو.' }, 409);
        const salt = rndHex(16);
        const hash = await pbkdf(b.password, salt);
        const a = this.accts[email] || { cid: cid || ('p' + rndHex(6)), created: now };
        a.salt = salt; a.hash = hash;
        this.accts[email] = a;
        await merge(cid, a.cid);
        await save();
        return ok(a);
      }
      if (op === 'login') {
        if (lim('l:' + email)) return json({ error: 'تلاش‌های زیاد. ۱۰ دقیقه بعد دوباره امتحان کن.' }, 429);
        const a = this.accts[email];
        if (!a || !a.hash || (await pbkdf(b.password, a.salt)) !== a.hash) {
          return json({ error: a && !a.hash ? 'این حساب با گوگل ساخته شده؛ با دکمه‌ی گوگل وارد شو.' : 'ایمیل یا رمز اشتباه است.' }, 401);
        }
        await merge(cid, a.cid);
        return ok(a);
      }
      if (op === 'forgot') {
        if (lim('f:' + email)) return json({ ok: true });
        if (!this.accts[email]) return json({ ok: true });
        const a = new Uint8Array(1); crypto.getRandomValues(a);
        const code = String(100000 + (parseInt(rndHex(4), 16) % 900000));
        this.resets[email] = { h: await sha(code + email), exp: now + 900000, n: 0 };
        await this.state.storage.put('resets', this.resets);
        return json({ ok: true, code });
      }
      if (op === 'reset') {
        const r = this.resets[email];
        if (!r || r.exp < now || r.n >= 5) return json({ error: 'کد منقضی شده یا نامعتبر است. دوباره درخواست بده.' }, 400);
        r.n++;
        if ((await sha(String(b.code || '') + email)) !== r.h) { await this.state.storage.put('resets', this.resets); return json({ error: 'کد اشتباه است.' }, 400); }
        if (b.password.length < 6) return json({ error: 'رمز باید حداقل ۶ حرف باشد.' }, 400);
        const a = this.accts[email];
        if (!a) return json({ error: 'حساب پیدا نشد.' }, 404);
        a.salt = rndHex(16); a.hash = await pbkdf(b.password, a.salt);
        delete this.resets[email];
        await save();
        await this.state.storage.put('resets', this.resets);
        await merge(cid, a.cid);
        return ok(a);
      }
      if (op === 'acct_reset') {
        const a = this.accts[email];
        if (!a) return json({ error: 'حسابی با این ایمیل نیست.' }, 404);
        if (b.password.length < 6) return json({ error: 'رمز حداقل ۶ حرف.' }, 400);
        a.salt = rndHex(16); a.hash = await pbkdf(b.password, a.salt);
        await save();
        return json({ ok: true });
      }
      if (op === 'me') {
        const em = this.sess[await sha(String(b.token || ''))];
        return json(em ? { email: em, cid: (this.accts[em] || {}).cid || '' } : {}, em ? 200 : 401);
      }
      return json({ error: 'Not found' }, 404);
    }

    if (url.pathname === '/reg/role_get') {
      return json({ role: this.roleOf(String(b.cid)) });
    }

    if (url.pathname.startsWith('/reg/sup_')) {
      const cid = String(b.cid || '');
      const rl = this.roleOf(cid);
      const staff = !!b.admin || rl === 'support' || (rl.startsWith('perm:') && rl.split(':')[1].split(',').includes('reply'));
      const op = url.pathname.slice(9);
      if (op === 'send') {
        const text = String(b.text || '').trim().slice(0, 400);
        if (!text || !cid) return json({ error: 'پیام خالی است.' }, 400);
        if (now - (this.rate[cid] || 0) < 8000) return json({ error: 'کمی صبر کن، بعد پیام بعدی را بفرست.' }, 429);
        this.rate[cid] = now;
        this.supTickets.push({ id: now.toString(36) + Math.random().toString(36).slice(2, 5), cid, name: String(b.name || 'بازیکن').slice(0, 20), text, at: now, replies: [] });
        if (this.supTickets.length > 300) this.supTickets = this.supTickets.slice(-250);
        await this.state.storage.put('sup_tickets', this.supTickets);
        return json({ ok: true });
      }
      if (op === 'mine') {
        return json({ tickets: this.supTickets.filter(t => t.cid === cid).slice(-20).map(t => ({ id: t.id, text: t.text, at: t.at, replies: t.replies })) });
      }
      if (!staff) return json({ error: b.hasKey ? 'سرور کلید ادمین را قبول نکرد: متغیر ADMIN_KEY را در Cloudflare درست بگذار (Variables and Secrets) و Deploy کن.' : 'اجازه نداری.' }, 403);
      if (op === 'list') {
        return json({ tickets: this.supTickets.slice(-100).reverse().map(t => ({ id: t.id, name: t.name, text: t.text, at: t.at, replies: t.replies })) });
      }
      if (op === 'del') {
        const n = this.supTickets.length;
        this.supTickets = this.supTickets.filter(x => x.id !== String(b.id));
        if (this.supTickets.length !== n) await this.state.storage.put('sup_tickets', this.supTickets);
        return json({ ok: true });
      }
      if (op === 'reply') {
        const t = this.supTickets.find(x => x.id === String(b.id));
        const text = String(b.text || '').trim().slice(0, 400);
        if (!t || !text) return json({ error: 'پیام پیدا نشد.' }, 404);
        t.replies.push({ text, by: b.admin ? 'ادمین' : 'پشتیبان', at: now });
        await this.state.storage.put('sup_tickets', this.supTickets);
        return json({ ok: true });
      }
      return json({ error: 'نامعتبر' }, 404);
    }

    if (url.pathname === '/reg/redeem') {
      const key = String(b.code || '');
      if (!this.codes[key] && STATIC_CODES[key]) this.codes[key] = { item: STATIC_CODES[key], at: now, used: '' };
      const c = this.codes[key];
      if (!c) return json({ error: 'این کد وجود ندارد.' }, 404);
      if (!Array.isArray(c.usedBy)) { c.usedBy = c.used ? [c.used] : []; if (c.uses == null) c.uses = 1; }
      const cidS = String(b.cid || 'x');
      const again = c.usedBy.includes(cidS);
      if (!again && c.uses > 0 && c.usedBy.length >= c.uses) return json({ error: 'ظرفیت استفاده‌ی این کد تمام شده است.' }, 409);
      if (!again) c.usedBy.push(cidS);
      const until = c.dur === 'hour' ? now + 3600000 : c.dur === 'day' ? now + 86400000 : 0;
      await this.state.storage.put('codes', this.codes);
      if (c.item.startsWith('role:') && b.cid) {
        if (!again || !this.roles[String(b.cid)]) this.roles[String(b.cid)] = { r: c.item.slice(5), until };
        await this.state.storage.put('roles', this.roles);
      } else if (b.cid) {
        (this.buys.owned[String(b.cid)] = this.buys.owned[String(b.cid)] || {})[c.item] = now;
        await this.state.storage.put('buys', this.buys);
      }
      return json({ ok: true, item: c.item, until });
    }

    if (url.pathname === '/reg/code_list') {
      return json({ codes: Object.entries(this.codes).filter(([k]) => !STATIC_CODES[k] || this.codes[k].usedBy).map(([k, c]) => ({ code: k, item: c.item, uses: c.uses == null ? 1 : c.uses, used: Array.isArray(c.usedBy) ? c.usedBy.length : (c.used ? 1 : 0), dur: c.dur || 'perm', at: c.at })).sort((a, b) => b.at - a.at).slice(0, 200) });
    }

    if (url.pathname === '/reg/code_del') {
      const k = String(b.code || '');
      const c = this.codes[k];
      if (!c) return json({ ok: true });
      for (const cid of (Array.isArray(c.usedBy) ? c.usedBy : (c.used ? [c.used] : []))) delete this.roles[cid];
      delete this.codes[k];
      await this.state.storage.put('codes', this.codes);
      await this.state.storage.put('roles', this.roles);
      return json({ ok: true });
    }

    if (url.pathname === '/reg/del') {
      delete this.rooms[b.roomId];
      await this.state.storage.put('rooms', this.rooms);
      return json({ ok: true });
    }

    if (url.pathname === '/reg/code') {
      const r = this.rooms[b.roomId];
      return json({ code: r ? r.code : '' });
    }

    if (url.pathname === '/reg/list') {
      let changed = false;
      const list = [];

      for (const [id, r] of Object.entries(this.rooms)) {
        if (now - r.updated > REGISTRY_TTL) {
          delete this.rooms[id];
          changed = true;
          continue;
        }

        if (
          r.listed &&
          (
            r.count > 0 ||
            now - r.updated < 10 * 60 * 1000
          )
        ) {
          list.push({
            id,
            name: r.name,
            hasPassword: !!r.hasPassword,
            ownerName: r.ownerName || '',
            count: r.count | 0,
            max: MAX_PLAYERS
          });
        }
      }

      if (changed) {
        await this.state.storage.put('rooms', this.rooms);
      }

      list.sort((a, b) => b.count - a.count);

      return json({
        rooms: list.slice(0, 50)
      });
    }

    return json({ error: 'bad' }, 404);
  }

  report() {
    if (!this.meta) return;

    const owner = this.players.get(this.ownerId);

    post(registry(this.env), '/reg/put', {
      roomId: this.meta.roomId,
      code: this.meta.code,
      name: this.meta.roomName,
      hasPassword: this.meta.hasPassword,
      listed: this.meta.listed,
      ownerName: owner
        ? owner.name
        : this.meta.ownerName,
      count: this.players.size
    }).catch(() => {});
  }

  async init(b) {
    if (this.meta) {
      return json({ error: 'exists' }, 409);
    }

    const salt = randomHex(8);

    this.meta = {
      code: cleanText(b.code, 12),
      roomId: cleanText(b.roomId, 32),
      roomName:
        cleanText(b.roomName, 24) || 'اتاق دوستان',

      hasPassword: !!b.passwordEnabled,
      salt,

      passHash: b.passwordEnabled
        ? await sha256(salt + String(b.password || ''))
        : '',

      listed: b.listed !== false,
      ownerCid: cleanText(b.cid, 64),
      ownerName: cleanText(b.name, 18) || 'بازیکن',

      created: Date.now(),
      last: Date.now(),
      started: false
    };

    this.game = defaultGameState();
    this.game.biome = BIOMES.includes(b.biome) ? b.biome : 'grass';

    await this.state.storage.put({
      meta: this.meta,
      game: this.game
    });

    try {
      await this.state.storage.setAlarm(
        Date.now() + 12 * 3600 * 1000
      );
    } catch {}

    this.report();

    return json({ ok: true });
  }

  async join(b) {
    if (!this.meta) {
      return json({
        error: 'این اتاق وجود ندارد.'
      }, 404);
    }

    if (
      this.meta.hasPassword &&
      (
        await sha256(
          this.meta.salt + String(b.password || '')
        )
      ) !== this.meta.passHash
    ) {
      return json({
        error: 'رمز اتاق اشتباه است.'
      }, 403);
    }

    const cid = cleanText(b.cid, 64);

    if (!cid) {
      return json({
        error: 'شناسه بازیکن نامعتبر است.'
      }, 400);
    }

    {
      const ban = this.bans[cid];
      if (ban) {
        if (ban.mode === 'hour' || ban.mode === 'day') {
          if (ban.until < Date.now()) {
            delete this.bans[cid];
            this.persist();
          } else {
            return json({ error: banMessage(ban), banned: true }, 403);
          }
        } else {
          return json({ error: banMessage(ban), banned: true }, 403);
        }
      }
    }

    const now = Date.now();

    for (const [ticket, value] of this.tickets) {
      if (value.exp < now) {
        this.tickets.delete(ticket);
      }
    }

    const alreadyHere = [...this.players.values()]
      .some(p => p.cid === cid);

    const reservedByOthers = [...this.tickets.values()]
      .filter(t => t.cid !== cid && t.exp >= now)
      .length;

    if (
      !alreadyHere &&
      this.players.size + reservedByOthers >= MAX_PLAYERS
    ) {
      return json({
        error: 'اتاق پر است.'
      }, 403);
    }

    const ticket = randomHex(12);

    this.tickets.set(ticket, {
      cid,
      name: cleanText(b.name, 18) || 'بازیکن',
      exp: now + 90000
    });

    return json({
      ticket,
      roomName: this.meta.roomName,
      roomId: this.meta.roomId,
      hasPassword: this.meta.hasPassword,
      code: this.meta.code,
      biome: this.game.biome || 'grass'
    });
  }

  upgrade(url, request) {
    if (
      (request.headers.get('Upgrade') || '').toLowerCase() !==
      'websocket'
    ) {
      return new Response('expected websocket', {
        status: 426
      });
    }

    const ticket = url.searchParams.get('t') || '';
    const tk = this.tickets.get(ticket);

    if (!this.meta || !tk || tk.exp < Date.now()) {
      return new Response('bad ticket', {
        status: 403
      });
    }

    this.tickets.delete(ticket);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    server.accept();
    this.addPlayer(server, tk);

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  send(ws, value) {
    try {
      ws.send(
        typeof value === 'string'
          ? value
          : JSON.stringify(value)
      );
    } catch {}
  }

  gameFor() {
    const g = this.game;
    if (!g.time || !g.time.at) return g;

    const t = (g.time.t + (Date.now() - g.time.at) / 600000) % 1;
    return { ...g, time: { t, at: Date.now() } };
  }

  pub(p) {
    return {
      id: p.id,
      name: p.name,
      ...p.state
    };
  }

  broadcast(value, exceptId) {
    const raw =
      typeof value === 'string'
        ? value
        : JSON.stringify(value);

    for (const p of this.players.values()) {
      if (p.id !== exceptId) {
        this.send(p.ws, raw);
      }
    }
  }

  persistSoon() {
    if (this.persistTimer) return;

    this.persistTimer = setTimeout(() => {
      this.persistTimer = 0;
      this.persist();
    }, 1200);
  }

  async persist() {
    try {
      await this.state.storage.put({
        world: this.world,
        saves: this.saves,
        meta: this.meta,
        game: this.game,
        bans: this.bans
      });
    } catch {}
  }

  roleOf(cid) {
    const v = this.roles[cid];
    if (!v) return '';
    if (typeof v === 'string') return v;
    if (v.until && v.until < Date.now()) { delete this.roles[cid]; this.state.storage.put('roles', this.roles); return ''; }
    return v.r || '';
  }

  banList() {
    return Object.entries(this.bans).map(([cid, b]) => ({
      cid, name: b.name, mode: b.mode, until: b.until || 0, fee: b.fee | 0
    }));
  }

  addPlayer(ws, tk) {
    for (const old of [...this.players.values()]) {
      if (old.cid === tk.cid) {
        this.dropPlayer(old.id, true);
        try {
          old.ws.close(4000, 'replaced');
        } catch {}
      }
    }

    const id = randomHex(4);

    const p = {
      id,
      cid: tk.cid,
      name: tk.name,
      ws,
      state: {},
      last: Date.now()
    };

    const ownerHere = this.players.has(this.ownerId);

    if (
      !ownerHere &&
      (
        this.players.size === 0 ||
        tk.cid === this.meta.ownerCid
      )
    ) {
      this.ownerId = id;
      this.meta.ownerCid = tk.cid;
      this.meta.ownerName = tk.name;
    }

    this.players.set(id, p);
    this.meta.last = Date.now();

    this.send(ws, {
      type: 'welcome',
      version: VERSION,
      id,
      isOwner: this.ownerId === id,
      ownerId: this.ownerId,
      roomName: this.meta.roomName,
      started: !!this.meta.started,
      count: this.players.size,
      players: [...this.players.values()].map(q => this.pub(q)),
      saved: this.saves[tk.cid] || null,
      code: this.meta.code,
      biome: this.game.biome || 'grass',
      game: this.gameFor()
    });

    const w = this.world;

    this.send(ws, {
      type: 'world',
      vehicles: Object.entries(w.vehicles).map(
        ([key, v]) => ({
          key,
          state: v.state || {},
          phys: v.phys || null
        })
      ),
      items: Object.values(w.items),
      removed: w.removed
    });

    this.broadcast({
      type: 'joined',
      player: this.pub(p),
      count: this.players.size
    }, id);

    ws.addEventListener('message', e => {
      try {
        this.onMessage(p, e.data);
      } catch {}
    });

    ws.addEventListener('close', () => {
      this.dropPlayer(id);
    });

    ws.addEventListener('error', () => {
      this.dropPlayer(id);
    });

    this.report();
  }

  dropPlayer(id) {
    const p = this.players.get(id);
    if (!p) return;

    this.players.delete(id);

    for (const [key, driver] of this.drivers) {
      if (driver === id) {
        this.drivers.delete(key);
      }
    }

    this.meta.last = Date.now();

    if (this.ownerId === id) {
      const next = this.players.values().next().value;

      this.ownerId = next ? next.id : '';

      if (next) {
        this.meta.ownerCid = next.cid;
        this.meta.ownerName = next.name;
      }

      if (this.ownerId) {
        this.broadcast({
          type: 'owner',
          id: this.ownerId
        });
      }
    }

    this.broadcast({
      type: 'left',
      id,
      count: this.players.size
    });

    this.persist();
    this.report();
  }

  onMessage(p, raw) {
    if (
      typeof raw !== 'string' ||
      raw.length > MAX_MESSAGE
    ) {
      return;
    }

    let m;

    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }

    if (
      !isObj(m) ||
      typeof m.type !== 'string' ||
      m.type.length > 32
    ) {
      return;
    }

    const t = m.type;
    p.last = Date.now();

    if (t === 'ping') {
      this.send(p.ws, '{"type":"pong"}');
      return;
    }

    if (t === 'bye') {
      try {
        p.ws.close(1000, 'bye');
      } catch {}
      return;
    }

    if (t === 'name') {
      const name = cleanText(m.name, 18);

      if (name) {
        p.name = name;

        this.broadcast({
          type: 'state',
          player: this.pub(p)
        }, p.id);

        this.report();
      }

      return;
    }

    if (t === 'admin_auth') {
      p.authN = (p.authN || 0) + 1;
      if (p.authN > 6) return;
      if (isAdminKey(this.env, String(m.key || ''))) {
        p.isAdmin = true;
        this.send(p.ws, { type: 'admin_ok', bans: this.banList() });
      } else {
        this.send(p.ws, { type: 'admin_err', message: 'کلید ادمین روی سرور قبول نشد (ADMIN_KEY را در Cloudflare تنظیم کرده‌ای؟).' });
      }
      return;
    }

    if (t.startsWith('admin_')) {
      if (!p.isAdmin) return;

      if (t === 'admin_bans') {
        this.send(p.ws, { type: 'admin_bans', bans: this.banList() });
        return;
      }

      if (t === 'admin_unban') {
        delete this.bans[String(m.cid || '')];
        this.persist();
        this.send(p.ws, { type: 'admin_bans', bans: this.banList() });
        return;
      }

      if (t === 'admin_ban') {
        const target = this.players.get(String(m.id || ''));
        if (!target || target.id === p.id) return;

        const mode = ['hour', 'day', 'perm', 'fee'].includes(m.mode) ? m.mode : 'hour';
        const ban = {
          name: target.name,
          mode,
          until: mode === 'hour' ? Date.now() + 3600000 : mode === 'day' ? Date.now() + 86400000 : 0,
          fee: mode === 'fee' ? Math.max(0, Math.min(1000000000, Number(m.fee) || 0)) : 0,
          at: Date.now()
        };

        this.bans[target.cid] = ban;
        this.persist();
        this.send(target.ws, { type: 'banned', message: banMessage(ban) });

        const ws = target.ws;
        this.dropPlayer(target.id);
        setTimeout(() => { try { ws.close(4002, 'banned'); } catch {} }, 300);

        this.send(p.ws, { type: 'admin_bans', bans: this.banList() });
        return;
      }

      return;
    }

    if (t === 'state') {
      if (
        raw.length > 16000 ||
        !num(m.x) ||
        !num(m.z) ||
        Math.abs(m.x) > 1e7 ||
        Math.abs(m.z) > 1e7
      ) {
        return;
      }

      const s = { ...m };

      delete s.type;
      delete s.id;
      delete s.name;

      p.state = s;

      const key = String(s.vehKey || '');

      for (const [k, driver] of this.drivers) {
        if (
          driver === p.id &&
          !(
            s.mode === 'car' &&
            (s.seat | 0) === 0 &&
            k === key
          )
        ) {
          this.drivers.delete(k);
        }
      }

      if (
        s.mode === 'car' &&
        (s.seat | 0) === 0 &&
        key &&
        !this.drivers.has(key)
      ) {
        this.drivers.set(key, p.id);
      }

      this.broadcast({
        type: 'state',
        player: this.pub(p)
      }, p.id);

      return;
    }

    if (t === 'world') {
      this.onWorld(p, m);
      return;
    }

    if (t === 'save') {
      if (!isObj(m.data)) return;

      let serialized;

      try {
        serialized = JSON.stringify(m.data);
      } catch {
        return;
      }

      if (serialized.length > 12000) return;

      this.saves[p.cid] = m.data;
      this.persistSoon();

      return;
    }

    if (t === 'rtc') {
      const to = this.players.get(String(m.to || ''));

      if (!to || to.id === p.id) return;
      if (m.kind === 'kick' && p.id !== this.ownerId) return;

      if (
        ![
          'offer',
          'answer',
          'ice',
          'kick',
          'voffer',
          'vanswer',
          'vice'
        ].includes(String(m.kind))
      ) {
        return;
      }

      let data;

      try {
        data = JSON.stringify(
          m.data === undefined ? null : m.data
        );
      } catch {
        return;
      }

      if (data.length > 80000) return;

      this.send(to.ws, {
        type: 'rtc',
        from: p.id,
        kind: m.kind,
        data: m.data === undefined ? null : m.data,
        side: cleanText(m.side, 8)
      });

      return;
    }

    if (t === 'start') {
      if (
        p.id !== this.ownerId ||
        this.meta.started
      ) {
        return;
      }

      this.meta.started = true;
      this.persist();
      this.broadcast({ type: 'start' });

      return;
    }

    if (t === 'game_request') {
      if (p.id === this.ownerId) return;

      const action = String(m.action || '');

      if (
        ![
          'mission_update',
          'cutscene_start',
          'radio_state',
          'credits_start',
          'credits_end',
          'fauna_hit'
        ].includes(action)
      ) {
        return;
      }

      const reqGap = action === 'fauna_hit' ? 40 : 150;

      if (!p.reqAt) p.reqAt = {};

      if (Date.now() - (p.reqAt[action] || 0) < reqGap) {
        return;
      }

      p.reqAt[action] = Date.now();

      let data;

      try {
        data = JSON.stringify(m.data || {});
      } catch {
        return;
      }

      if (data.length > 8000) return;

      const owner = this.players.get(this.ownerId);

      if (owner) {
        this.send(owner.ws, {
          type: 'game_request',
          from: p.id,
          action,
          data: m.data || {}
        });
      }

      return;
    }

    if (t === 'game_event' && m.action === 'adm_spawn') {
      // vehicles/items spawned with the admin panel: relayed to everyone and kept for late joiners
      const d = isObj(m.data) ? m.data : {};
      const kind = d.k === 'veh' ? 'veh' : d.k === 'item' ? 'item' : '';
      const type = cleanText(d.t, 24);
      const x = Number(d.x);
      const z = Number(d.z);
      if (!kind || !type || !Number.isFinite(x) || !Number.isFinite(z)) return;
      if (Math.abs(x) > 1e6 || Math.abs(z) > 1e6) return;
      if (kind === 'veh' && type !== 'moto' && type !== 'truck') return;

      const nowA = Date.now();
      if (nowA - (p.admAt || 0) < 300) return;
      p.admAt = nowA;

      const rec = { k: kind, t: type, x, z, id: cleanText(d.id, 60) };
      if (kind === 'veh') {
        rec.key = cleanText(d.key, 60);
        if (rec.key.indexOf('adm:') !== 0) return;
        rec.psi = Number(d.psi) || 0;
        let st = isObj(d.st) ? d.st : {};
        try { if (JSON.stringify(st).length > 900) st = {}; } catch { st = {}; }
        rec.st = st;
      }

      if (!Array.isArray(this.game.adm)) this.game.adm = [];
      this.game.adm.push(rec);
      if (this.game.adm.length > 40) this.game.adm.splice(0, this.game.adm.length - 40);
      this.emitGame('adm_spawn', rec, p.id);
      return;
    }

    if (t === 'game_event' && m.action === 'crate') {
      // any player may break a crate; id is validated, stored and relayed
      const id = isObj(m.data) ? cleanText(m.data.id, 40) : '';
      if (!id) return;

      const now = Date.now();
      if (now - (p.crateAt || 0) < 60) return;
      p.crateAt = now;

      if (!this.game.crates.includes(id)) {
        this.game.crates.push(id);

        if (this.game.crates.length > MAX_CRATES) {
          this.game.crates.splice(
            0,
            this.game.crates.length - MAX_CRATES
          );
        }

        this.emitGame('crate', { id }, p.id);
      }

      return;
    }

    if (t === 'game_event') {
      if (p.id !== this.ownerId) {
        this.send(p.ws, {
          type: 'error',
          message:
            'فقط میزبان می‌تواند رویداد سراسری را تغییر دهد.'
        });

        return;
      }

      const eventAction = String(m.action || '');
      const eventNow = Date.now();

      if (!p.gameEventAt) {
        p.gameEventAt = {};
      }

      const minGap =
        eventAction === 'cutscene_step'
          ? 80
          : eventAction === 'radio_state'
            ? 400
            : eventAction === 'fauna'
              ? 120
              : eventAction === 'time'
                ? 1000
                : 0;

      if (
        eventNow -
        (p.gameEventAt[eventAction] || 0) <
        minGap
      ) {
        return;
      }

      p.gameEventAt[eventAction] = eventNow;

      this.onGameEvent(m, p.id);

      return;
    }

    if (t === 'kick') {
      if (p.id !== this.ownerId && !p.isAdmin) return;

      const target = this.players.get(
        String(m.id || '')
      );

      if (!target || target.id === p.id) return;

      this.send(target.ws, {
        type: 'kicked'
      });

      const ws = target.ws;

      this.dropPlayer(target.id);

      setTimeout(() => {
        try {
          ws.close(4001, 'kicked');
        } catch {}
      }, 250);

      return;
    }
  }

  onGameEvent(m, senderId) {
    const a = String(m.action || '');
    const d = isObj(m.data) ? m.data : {};
    const now = Date.now();
    const g = this.game;

    if (a === 'biome') {
      // fixed at room creation; owner may only repeat the same value
      return;
    }

    if (a === 'time') {
      // shared clock: relay, keep latest (a day lasts 600 s)
      const t = Number(d.t);
      if (!Number.isFinite(t)) return;

      g.time = { t: ((t % 1) + 1) % 1, at: now };

      this.broadcast({
        type: 'game_event',
        action: 'time',
        data: { t: g.time.t },
        from: senderId || '',
        at: now
      }, senderId);

      return;
    }

    if (a === 'fauna') {
      // transient creature snapshot: relay only, never stored
      if (JSON.stringify(d).length > 24000) return;

      this.broadcast({
        type: 'game_event',
        action: 'fauna',
        data: d,
        from: senderId || '',
        at: now
      }, senderId);

      return;
    }

    if (a === 'fauna_dmg') {
      const to = this.players.get(String(d.to || ''));
      if (!to) return;

      this.send(to.ws, {
        type: 'game_event',
        action: 'fauna_dmg',
        data: {
          to: to.id,
          dmg: Math.max(0, Math.min(60, Number(d.dmg) || 0))
        },
        from: senderId || '',
        at: now
      });

      return;
    }

    if (a === 'mission_update') {
      const mask = Math.max(
        0,
        Math.min(4000003, Number(d.mask) | 0)
      );

      const revision = Math.floor(mask / 4);
      const bits = mask & 3;

      if (revision < g.mission.revision) return;

      if (revision > g.mission.revision) {
        g.mission.revision = revision;
        g.mission.mask = mask;
        g.mission.completed = !!(bits & 2);
      } else {
        g.mission.mask |= mask;

        if (g.mission.completed) {
          g.mission.mask |= 2;
        }

        if (bits & 2) {
          g.mission.completed = true;
        }
      }

      g.mission.stage = g.mission.completed
        ? 3
        : ((g.mission.mask & 1) ? 1 : 0);

      g.mission.updatedAt = now;

      this.emitGame(
        'mission_update',
        { ...g.mission },
        senderId
      );

      return;
    }

    if (a === 'cutscene_start') {
      const id =
        cleanText(d.id, 100) || randomHex(8);

      g.cutscene = {
        active: true,
        id,
        step: 0,
        startedAt: now,
        endedAt: 0,
        skipped: false
      };

      this.emitGame(
        'cutscene_start',
        { ...g.cutscene },
        senderId
      );

      return;
    }

    if (a === 'cutscene_step') {
      if (
        !g.cutscene.active ||
        (d.id && d.id !== g.cutscene.id)
      ) {
        return;
      }

      const step = Math.max(
        0,
        Math.min(6, Number(d.step) | 0)
      );

      if (step < g.cutscene.step) return;

      g.cutscene.step = step;

      this.emitGame(
        'cutscene_step',
        { ...g.cutscene },
        senderId
      );

      return;
    }

    if (
      a === 'cutscene_end' ||
      a === 'cutscene_skip'
    ) {
      if (!g.cutscene.active) return;

      if (
        d.id &&
        d.id !== g.cutscene.id
      ) {
        return;
      }

      g.cutscene.active = false;
      g.cutscene.endedAt = now;
      g.cutscene.skipped = a === 'cutscene_skip';

      this.emitGame(
        a,
        { ...g.cutscene },
        senderId
      );

      return;
    }

    if (a === 'radio_state') {
      g.radio = {
        playing: !!d.playing,
        track: cleanText(d.track, 120),
        index: Math.max(
          0,
          Math.min(500, Number(d.index) | 0)
        ),
        position: Math.max(
          0,
          Math.min(86400, Number(d.position) || 0)
        ),
        updatedAt: now
      };

      this.emitGame(
        'radio_state',
        { ...g.radio },
        senderId
      );

      return;
    }

    if (a === 'credits_start') {
      g.credits = {
        active: true,
        startedAt: now,
        duration: Math.max(
          1000,
          Math.min(120000, Number(d.duration) || 29230)
        )
      };

      this.emitGame(
        'credits_start',
        { ...g.credits },
        senderId
      );

      return;
    }

    if (a === 'credits_end') {
      if (!g.credits.active) return;

      g.credits.active = false;

      this.emitGame(
        'credits_end',
        { ...g.credits },
        senderId
      );

      return;
    }
  }

  emitGame(action, data, senderId) {
    this.persistSoon();

    this.broadcast({
      type: 'game_event',
      action,
      data,
      from: senderId || '',
      at: Date.now()
    });
  }

  onWorld(p, m) {
    const w = this.world;
    const outV = [];
    const outI = [];
    const outR = [];

    for (
      const d of (
        Array.isArray(m.vehicles)
          ? m.vehicles.slice(0, 40)
          : []
      )
    ) {
      if (
        !d ||
        typeof d.key !== 'string' ||
        d.key.length > 64
      ) {
        continue;
      }

      const e =
        w.vehicles[d.key] ||
        (
          w.vehicles[d.key] = {
            phys: null,
            state: {}
          }
        );

      const o = {
        key: d.key
      };

      if (isObj(d.state)) {
        Object.assign(e.state, d.state);
        o.state = d.state;
      }

      if (
        isObj(d.phys) &&
        num(d.phys.x) &&
        num(d.phys.z)
      ) {
        const driver = this.drivers.get(d.key);

        if (
          driver &&
          driver !== p.id &&
          this.players.has(driver)
        ) {
          const now = Date.now();

          if (now - this.busyAt > 1000) {
            this.busyAt = now;

            this.send(p.ws, {
              type: 'vehicle_busy',
              key: d.key
            });
          }
        } else {
          e.phys = d.phys;
          o.phys = d.phys;
        }
      }

      if (o.state || o.phys) {
        outV.push(o);
      }
    }

    for (
      const id of (
        Array.isArray(m.removed)
          ? m.removed.slice(0, 300)
          : []
      )
    ) {
      if (
        typeof id !== 'string' ||
        id.length > 80
      ) {
        continue;
      }

      delete w.items[id];

      if (!w.removed.includes(id)) {
        w.removed.push(id);

        if (w.removed.length > 2000) {
          w.removed.splice(
            0,
            w.removed.length - 2000
          );
        }
      }

      outR.push(id);
    }

    for (
      const it of (
        Array.isArray(m.items)
          ? m.items.slice(0, 80)
          : []
      )
    ) {
      if (
        !it ||
        typeof it.netId !== 'string' ||
        !it.netId.startsWith('d:') ||
        it.netId.length > 80
      ) {
        continue;
      }

      const isDoor =
        it.netId.startsWith('d:door:');

      if (
        !isDoor &&
        w.removed.includes(it.netId)
      ) {
        continue;
      }

      if (
        !isDoor &&
        !w.items[it.netId] &&
        Object.keys(w.items).length >= 800
      ) {
        continue;
      }

      w.items[it.netId] = it;
      outI.push(it);
    }

    if (
      outV.length ||
      outI.length ||
      outR.length
    ) {
      this.broadcast({
        type: 'world',
        vehicles: outV,
        items: outI,
        removed: outR
      }, p.id);

      this.persistSoon();
    }
  }

  async alarm() {
    if (
      this.meta &&
      this.players.size === 0 &&
      Date.now() - this.meta.last > ROOM_TTL
    ) {
      try {
        await post(
          registry(this.env),
          '/reg/del',
          { roomId: this.meta.roomId }
        );
      } catch {}

      await this.state.storage.deleteAll();

      this.meta = null;
      this.saves = {};
      this.world = normalizeWorld({});
      this.game = defaultGameState();

      return;
    }

    try {
      await this.state.storage.setAlarm(
        Date.now() + 12 * 3600 * 1000
      );
    } catch {}
  }
}
