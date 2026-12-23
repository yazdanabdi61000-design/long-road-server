/* LONG ROAD 3D — Cloudflare Worker + Durable Object
 * Version 10: v9 + biome per room, creature (fauna) relay, crate sync.
 * Keeps: room list/passwords, 5 players, owner transfer, kick, RTC relay,
 * per-player saves, shared vehicles/items/doors, reconnect tickets.
 * Binding: ROOMS -> Durable Object class Room.
 */

const VERSION = 10;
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
      : []
  };
}

const registry = env =>
  env.ROOMS.get(env.ROOMS.idFromName('__registry__'));

const roomStub = (env, code) =>
  env.ROOMS.get(env.ROOMS.idFromName(code));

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
        protocol: 10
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
        game: this.game
      });
    } catch {}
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
      if (p.id !== this.ownerId) return;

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
