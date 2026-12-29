/* ============================================================================
   Orchid in the cloud: keeps this browser's saved data in step with the school's Supabase project.
   Loaded after vendor/supabase.js and orchid.js.

   The pages still read and write localStorage exactly as before, and nothing on them waits on the
   network. This sits underneath:
     - a device signs in anonymously the first time it joins a school with a code: no account,
       only a check that a person is there (Cloudflare Turnstile, when a site key is set below);
     - a person on the list has a PIN, and any device that types it is signed in as them, so one person
       can use a laptop and a phone (addPerson, signInPerson and the rest, near the end);
     - pull() copies the school's rows into the same localStorage keys the pages read, then fires the
       storage event a second tab would, so each page redraws the way it already knows how to;
     - changed(key), called after a save, works out what moved since the last sync and queues it.
       The queue survives going offline and is sent when the connection comes back.
   Only real schools sync. The demo board, and anything saved before joining, stays on this device.
   With no project set below, Orchid.cloud is null and Orchid works as it always has.

   Kept in localStorage:
     orchid.cloud.auth             this device's sign-in (Supabase keeps it)
     orchid.cloud.schools.v1       the schools this device has joined: [{ id, admin }]
     orchid.cloud.outbox.v1        changes not sent yet, oldest first
     orchid.cloud.shadow.v1:<key>  each synced key as last agreed with the server, to diff against
     orchid.cloud.version.v1:<key> the server's version of a board that this device's copy came from
     orchid.cloud.sent.v1:<key>    the last few saves of a board sent from here, to know our own again
     orchid.cloud.clash.v1:<key>   somebody else's version of a board, waiting for the admin to choose

   A board is one record that several admins can write, so a save goes up only if the server still has
   the version it was made from. If not, both versions are held until the admin picks one: the board
   page asks (see clash and settle below), and nothing is overwritten in the meantime.
   ========================================================================== */
(function () {
  const PROJECT_URL = "https://qlkmsdbvsrmifmuehgqg.supabase.co";
  const PUBLISHABLE_KEY = "sb_publishable_gPqboVTdpka_L6w_mrZyZQ_afwZ6Qep";   // meant to be public: the access rules protect the data
  // Cloudflare Turnstile site key, also public. Empty: a new device signs in with no check (see "a person, not a program")
  const TURNSTILE_KEY = "0x4AAAAAAHH07zRv3KPt1I_g";

  const O = window.Orchid;
  O.cloud = null;
  if (!PROJECT_URL || !PUBLISHABLE_KEY || !window.supabase || !window.supabase.createClient) return;

  const sb = window.supabase.createClient(PROJECT_URL, PUBLISHABLE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "orchid.cloud.auth" },
  });

  const K = { schools: "orchid.cloud.schools.v1", outbox: "orchid.cloud.outbox.v1", shadow: "orchid.cloud.shadow.v1:",
    version: "orchid.cloud.version.v1:", sent: "orchid.cloud.sent.v1:", clash: "orchid.cloud.clash.v1:" };
  const BOARD = "orchid.board.v1:", LESSONS = "orchid.lessons.v1:", WORK = "orchid.work.v1:";
  const LISTS = { admin: "admins", teacher: "teachers", student: "students" };

  const get = k => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } };
  const put = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
  // the server hands JSON back with its keys reordered, so records are compared with sorted keys
  const stable = v => JSON.stringify(v, (k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);

  /* ---------- which schools and keys are shared ---------- */
  const mySchools = () => get(K.schools) || [];
  const isShared = id => mySchools().some(s => s.id === id);
  const canAdmin = id => mySchools().some(s => s.id === id && s.admin);

  // orchid.board.v1:<school>:<level>
  function boardOf(key) {
    if (!key.startsWith(BOARD)) return null;
    const [school, level] = key.slice(BOARD.length).split(":");
    return isShared(school) ? { school, level: Number(level) } : null;
  }
  // orchid.lessons.v1:orchid.board.v1:<school>:<level>:<teacher>:<subject>, and the same for work
  function shelfOf(key) {
    const prefix = key.startsWith(LESSONS) ? LESSONS : key.startsWith(WORK) ? WORK : "";
    if (!prefix || !key.startsWith(prefix + BOARD)) return null;
    const [school, level, teacher, ...subject] = key.slice((prefix + BOARD).length).split(":");
    if (!isShared(school)) return null;
    return { table: prefix === LESSONS ? "shelf" : "work", school, level: Number(level), teacher, subject: subject.join(":") };
  }
  const listKey = (prefix, r) => prefix + O.boardKey(r.school, r.level) + ":" + r.teacher + ":" + r.subject;

  /* ---------- what a save changed ---------- */
  function diffRegistry(now, was) {
    const ops = [];
    for (const [role, list] of Object.entries(LISTS)) {
      const before = new Map(((was && was[list]) || []).filter(p => isShared(p.school)).map(p => [p.id, p]));
      for (const p of (now && now[list]) || []) {
        if (!isShared(p.school)) continue;
        const b = before.get(p.id);
        before.delete(p.id);
        if (b && stable(b) === stable(p)) continue;
        ops.push({ table: "people", op: "update", id: p.id,   // new people go through addPerson, never here
          row: { id: p.id, school: p.school, role, level: p.level || null, data: p } });
      }
      for (const id of before.keys()) ops.push({ table: "people", op: "delete", id });
    }
    return ops;
  }
  function diffList(now, was, m) {
    const ops = [], before = new Map((was || []).map(x => [x.id, x]));
    for (const x of now || []) {
      const b = before.get(x.id);
      before.delete(x.id);
      if (b && stable(b) === stable(x)) continue;
      const row = { id: x.id, school: m.school, level: m.level, teacher: m.teacher, subject: m.subject, data: x };
      if (m.table === "shelf") row.hidden = !!x.hidden; else row.student = x.student || "";
      ops.push({ table: m.table, op: "upsert", id: x.id, row });
    }
    for (const id of before.keys()) ops.push({ table: m.table, op: "delete", id });
    return ops;
  }
  // called by orchid.js and the board after they write a key
  function changed(key) {
    if (!mySchools().length) return;
    const now = get(key), was = get(K.shadow + key);
    let ops = [];
    if (key === O.KEY) ops = diffRegistry(now, was);
    else if (boardOf(key)) {
      const m = boardOf(key);
      if (now && stable(now) !== stable(was)) ops = [{ table: "boards", op: "upsert", id: m.school + ":" + m.level, row: { school: m.school, level: m.level, data: now } }];
    } else if (shelfOf(key)) ops = diffList(now, was, shelfOf(key));
    if (!ops.length) return;
    put(K.shadow + key, now);
    queue(ops);
  }

  /* ---------- the outbox ---------- */
  const outbox = () => get(K.outbox) || [];
  function queue(ops) {
    const list = outbox();
    for (const op of ops) {
      op.n = O.uuid("op");
      const i = list.findIndex(o => o.table === op.table && o.id === op.id);
      if (i >= 0) list.splice(i, 1);
      list.push(op);
    }
    put(K.outbox, list);
    flushSoon();
  }
  const transient = r => !r || r.status === 0 || r.status === 401 || r.status === 408 || r.status === 429 || r.status >= 500;
  async function send(op) {
    if (op.table === "boards") return sendBoard(op);
    const t = op.table === "device" ? null : sb.from(op.table);
    const q = !t ? sb.rpc("sign_out_device")
      : op.op === "delete" ? t.delete().eq("id", op.id)
      : op.op === "update" ? t.update({ level: op.row.level, data: op.row.data }).eq("id", op.id)
      : t.upsert(op.row);
    let r;
    try { r = await q; } catch (e) { return "retry"; }
    if (!r.error) return "ok";
    if (transient(r)) return "retry";
    console.warn("[Orchid cloud] not saved:", op.table, op.op, op.id, r.error.message);
    return "dropped";
  }

  /* ---------- boards: never on top of a version this device has not seen ---------- */
  const keyOf = op => O.boardKey(op.row.school, op.row.level);
  const clash = key => get(K.clash + key);
  const held = op => op.table === "boards" && !!clash(keyOf(op));
  async function sendBoard(op) {
    const key = keyOf(op), { school, level, data } = op.row, base = get(K.version + key);
    const refused = m => { console.warn("[Orchid cloud] not saved: board", op.id, m); return "dropped"; };
    put(K.sent + key, [data.updatedAt, ...(get(K.sent + key) || [])].slice(0, 10));
    let r, now;
    try {
      r = base ? await sb.from("boards").update({ data }).eq("school", school).eq("level", level).eq("updated_at", base).select("updated_at")
        : await sb.from("boards").insert({ school, level, data }).select("updated_at");
      if (r.error && r.error.code !== "23505") return transient(r) ? "retry" : refused(r.error.message);
      if (!r.error && r.data.length) { put(K.version + key, r.data[0].updated_at); return "ok"; }
      // nothing was written, so the server's board is not the one this save was made from: see what it has
      now = await sb.from("boards").select("data, updated_at").eq("school", school).eq("level", level).maybeSingle();
    } catch (e) { return "retry"; }
    if (now.error) return transient(now) ? "retry" : refused(now.error.message);
    if (!now.data) {
      if (!base) return refused("no such board");
      localStorage.removeItem(K.version + key);   // gone from the server: put it back as new
      return sendBoard(op);
    }
    if (now.data.updated_at === base) return refused("this device may not edit it");
    if (!ours(key, data, now.data)) return "clash";
    return stable(now.data.data) === stable(data) ? "ok" : sendBoard(op);
  }
  // the server's row is a version we have not seen: either an earlier save of our own whose answer got
  // lost on the way back, or somebody else's, which then waits for the admin to choose
  function ours(key, mine, row) {
    if (stable(row.data) === stable(mine) || (get(K.sent + key) || []).includes(row.data && row.data.updatedAt)) {
      put(K.version + key, row.updated_at);
      localStorage.removeItem(K.clash + key);
      return true;
    }
    const was = clash(key);
    if (!was || was.version !== row.updated_at) {
      put(K.clash + key, { data: row.data, version: row.updated_at });
      try { window.dispatchEvent(new CustomEvent("orchid:clash", { detail: key })); } catch (e) {}
    }
    return false;
  }
  // the admin chose. "theirs" puts the other version on this device; "mine" sends ours on top of it
  function settle(key, keep) {
    const c = clash(key), m = boardOf(key);
    if (!c || !m) return;
    put(K.version + key, c.version);
    if (keep === "theirs") {
      put(K.outbox, outbox().filter(o => !(o.table === "boards" && o.id === m.school + ":" + m.level)));
      write(key, c.data, []);
    }
    localStorage.removeItem(K.clash + key);
    flushSoon(0);
  }

  let flushing = null, flushTimer = 0;
  const flushSoon = ms => { clearTimeout(flushTimer); flushTimer = setTimeout(flush, ms == null ? 600 : ms); };
  // sends the outbox in order; resolves to { offline, dropped } so a caller can tell what happened
  function flush() {
    if (!flushing) flushing = (async () => {
      const result = { offline: false, dropped: [] };
      if (!(await session())) return Object.assign(result, { offline: true });
      for (let op; (op = outbox().find(o => !held(o)));) {   // a board waiting for a choice does not hold up the rest
        status("syncing");
        const res = await send(op);
        if (res === "clash") continue;
        if (res === "retry") { status("offline"); return Object.assign(result, { offline: true }); }
        if (res === "dropped") result.dropped.push(op);
        if (op.table === "device") pullSoon(0);   // what only they could see goes from this device
        put(K.outbox, outbox().filter(o => o.n !== op.n));
      }
      status(outbox().length ? "waiting" : "synced");
      if (result.dropped.length) pullSoon(0);   // what the server refused comes back as it really is
      return result;
    })().finally(() => { flushing = null; });
    return flushing;
  }

  /* ---------- bringing the school down ---------- */
  let pullTimer = 0;
  const pullSoon = ms => { clearTimeout(pullTimer); pullTimer = setTimeout(pull, ms == null ? 800 : ms); };
  // every row the access rules let this device see, a thousand at a time (the server's page size)
  async function rows(table, cols, order) {
    const out = [];
    for (let from = 0; ; from += 1000) {
      let q = sb.from(table).select(cols);
      for (const c of order) q = q.order(c);
      const r = await q.range(from, from + 999);
      if (r.error) return r;
      out.push(...r.data);
      if (r.data.length < 1000) return { data: out, error: null, status: r.status };
    }
  }
  async function pull() {
    if (!(await session())) return false;
    status("syncing");
    const began = Date.now();
    let res;
    try {
      res = await Promise.all([
        rows("school_users", "school, can_admin", ["school"]),
        rows("schools", "id, name, created_at", ["id"]),
        rows("people", "id, role, data", ["id"]),
        rows("boards", "school, level, data, updated_at", ["school", "level"]),
        rows("shelf", "id, school, level, teacher, subject, data", ["id"]),
        rows("work", "id, school, level, teacher, subject, data", ["id"]),
        rows("person_devices", "person", ["person"]),
      ]);
    } catch (e) { status("offline"); return false; }
    const bad = res.find(r => r.error);
    if (bad) { status(transient(bad) ? "offline" : "error"); if (!transient(bad)) console.warn("[Orchid cloud] could not read:", bad.error.message); return false; }
    const [mem, sch, ppl, brd, shf, wrk, who] = res.map(r => r.data);
    put(K.schools, mem.map(m => ({ id: m.school, admin: !!m.can_admin })));
    const shared = new Set(mem.map(m => m.school)), pending = outbox(), touched = [];

    // the registry: shared schools come from the server, anything else on this device stays as it was
    const reg = O.load();
    reg.schools = reg.schools.filter(s => !shared.has(s.id));
    for (const list of Object.values(LISTS)) reg[list] = reg[list].filter(p => !shared.has(p.school));
    for (const s of sch) reg.schools.push({ id: s.id, name: s.name, createdAt: Date.parse(s.created_at) || Date.now() });
    for (const p of ppl) if (LISTS[p.role]) reg[LISTS[p.role]].push(p.data);
    for (const op of pending) if (op.table === "people") {   // what has not been sent yet stays on top
      for (const list of Object.values(LISTS)) reg[list] = reg[list].filter(p => p.id !== op.id);
      if (op.op !== "delete") reg[LISTS[op.row.role]].push(op.row.data);
    }
    write(O.KEY, reg, touched);

    const boardOps = new Map(pending.filter(o => o.table === "boards").map(o => [o.id, o]));
    for (const b of brd) {
      const key = O.boardKey(b.school, b.level), op = boardOps.get(b.school + ":" + b.level), at = get(K.version + key);
      // a save of ours is waiting to go up: leave this device's copy alone, and note if the server moved on
      if (op) { if (b.updated_at !== at) ours(key, op.row.data, b); continue; }
      if (at && b.updated_at < at) continue;   // read just before our own last save reached the server
      put(K.version + key, b.updated_at);
      write(key, b.data, touched);
    }
    // an admin's board that was built here before the school synced goes up once
    const me = O.session();
    if (me && me.role === "admin" && shared.has(me.school)) {
      const key = O.boardKey(me.school, me.level);
      if (localStorage.getItem(key) && !brd.some(b => b.school === me.school && b.level === me.level) && !boardOps.has(me.school + ":" + me.level)) {
        localStorage.removeItem(K.shadow + key);
        setTimeout(() => changed(key), 0);
      }
    }
    lists("shelf", LESSONS, shf, pending, shared, touched);
    lists("work", WORK, wrk, pending, shared, touched);

    // tell the page, the same way another tab's save would
    for (const [key, oldValue, newValue] of touched) {
      try { window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue, url: location.href, storageArea: localStorage })); } catch (e) {}
    }
    status(outbox().some(held) ? "waiting" : pending.length ? "syncing" : "synced");
    listen();
    // an admin reset their PIN, which signs a person out everywhere. Somebody who signed in after this
    // read began is not in it yet, so only an older sign-in counts.
    const on = O.session();
    if (on && shared.has(on.school) && on.at < began && !who.some(w => w.person === on.id)) signedOut(on);
    return true;
  }
  function signedOut(was) {
    try { localStorage.removeItem("orchid.session.v1"); } catch (e) {}
    location.replace("Orchid-join.html?" + new URLSearchParams({ school: was.school, role: was.role, level: was.level, out: 1 }));
  }
  function lists(table, prefix, rows, pending, shared, touched) {
    const by = new Map();
    const at = k => by.get(k) || (by.set(k, []), by.get(k));
    for (const r of rows) at(listKey(prefix, r)).push(r.data);
    for (const op of pending) if (op.table === table) {
      for (const l of by.values()) { const i = l.findIndex(x => x.id === op.id); if (i >= 0) l.splice(i, 1); }
      if (op.op !== "delete") at(listKey(prefix, op.row)).push(op.row.data);
    }
    // a shared list the server has nothing left in was emptied somewhere else
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix + BOARD) && !by.has(k) && shelfOf(k) && shared.has(shelfOf(k).school)) by.set(k, []);
    }
    for (const [k, l] of by) write(k, l.sort((a, b) => String(a.id).localeCompare(String(b.id))), touched);
  }
  function write(key, value, touched) {
    put(K.shadow + key, value);
    const old = localStorage.getItem(key);
    let same = false;
    try { same = old != null && stable(JSON.parse(old)) === stable(value); } catch (e) {}
    if (same) return;
    const text = JSON.stringify(value);
    try { localStorage.setItem(key, text); } catch (e) { return; }
    touched.push([key, old, text]);
  }

  /* ---------- live: another device saved ---------- */
  let channel = null;
  function listen() {
    if (channel || !mySchools().length) return;
    channel = sb.channel("orchid-sync");
    for (const table of ["people", "boards", "shelf", "work"]) channel.on("postgres_changes", { event: "*", schema: "public", table }, () => pullSoon());
    channel.subscribe();
  }

  /* ---------- signing the device in, and joining ---------- */
  async function session() { try { const { data } = await sb.auth.getSession(); return data && data.session; } catch (e) { return null; } }
  function plain(error) {
    const m = (error && error.message) || String(error);
    if (/fetch|network|load failed/i.test(m)) return NO_NET;
    if (/anonymous sign-ins are disabled/i.test(m)) return "This Orchid is not open for joining yet (anonymous sign-ins are off in its Supabase project).";
    if (/captcha/i.test(m)) return NOT_SURE;
    return m;
  }

  /* ---------- a person, not a program ----------
     A device signs in once, the first time it joins or adds a school. With a site key set above,
     Cloudflare Turnstile checks that one sign-in. It runs unseen and shows a box to tick only when it
     is unsure; the page says where that box goes (check(el)) and hears on orchid:check when to show it
     ("ask", then "done") and how it went ("pass" or "fail"). A device that is already signed in never
     loads it. Supabase has the matching secret key, and turns away a sign-in that comes without a
     token. */
  const NO_NET = "No connection. Joining a school or signing in needs the internet.";
  const NOT_SURE = "Orchid could not confirm you are a person, so you have not joined yet. Try again.";
  const check = { el: null, id: null, token: "", asking: false, waiting: [], script: null };
  function tell(what) {
    check.asking = what === "ask";
    try { window.dispatchEvent(new CustomEvent("orchid:check", { detail: what })); } catch (e) {}
  }
  // no answer came: say so, unless it is only the connection
  function lost() {
    const offline = navigator.onLine === false;
    tell(offline ? "done" : "fail");
    return new Error(offline ? NO_NET : NOT_SURE);
  }
  function answer(token, error) {
    check.token = token || "";
    const waiting = check.waiting.splice(0);
    if (token && waiting.length) check.token = "";   // a token is good for one sign-in
    for (const w of waiting) token ? w.ok(token) : w.no(error);
  }
  // Cloudflare's script, straight from them each time: a kept copy stops working when they update it
  function turnstile() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    return check.script || (check.script = new Promise((ok, no) => {
      const s = document.createElement("script");
      const failed = () => { check.script = null; s.remove(); no(lost()); };
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.onload = () => window.turnstile ? ok(window.turnstile) : failed();
      s.onerror = failed;
      document.head.appendChild(s);
    }));
  }
  // starts the check, in el if the page gave one; nothing to do with no key or on a signed-in device
  async function prove(el) {
    if (el) check.el = el;
    if (!TURNSTILE_KEY || check.id != null || (await session())) return;
    const t = await turnstile();
    if (check.id != null) return;
    if (!check.el) check.el = document.body.appendChild(document.createElement("div"));
    check.id = t.render(check.el, {
      sitekey: TURNSTILE_KEY, action: "join", appearance: "interaction-only",
      size: check.el.clientWidth && check.el.clientWidth < 300 ? "compact" : "flexible",
      callback: token => { tell("pass"); answer(token); },
      "expired-callback": () => { check.token = ""; },
      "error-callback": () => { answer("", lost()); return true; },
      "unsupported-callback": () => { tell("fail"); answer("", new Error("This browser cannot run the check that keeps programs out. Try a newer browser.")); },
      "before-interactive-callback": () => tell("ask"),
      "after-interactive-callback": () => tell("done"),
    });
  }
  // the token for one sign-in, waiting for the check if it has not finished; undefined with no key
  async function person() {
    if (!TURNSTILE_KEY) return undefined;
    await prove();
    if (check.token) { const t = check.token; check.token = ""; return t; }
    return new Promise((ok, no) => {
      const w = { ok, no };
      check.waiting.push(w);
      (function wait() {
        setTimeout(() => {
          if (!check.waiting.includes(w)) return;
          if (check.asking) return wait();   // somebody is looking at the box: give them the time
          check.waiting.splice(check.waiting.indexOf(w), 1);
          no(lost());
        }, 30000);
      })();
    });
  }
  // after the sign-in: signed in, the check goes away; refused, it runs again for the next try
  function proved(ok) {
    if (check.id == null || !window.turnstile) return;
    check.token = "";
    if (ok) { window.turnstile.remove(check.id); check.id = null; tell("done"); }
    else window.turnstile.reset(check.id);
  }
  async function rpc(name, args) {
    if (!(await session())) {
      const captchaToken = await person();
      const { error } = await sb.auth.signInAnonymously({ options: { captchaToken } });
      proved(!error);
      if (error) throw new Error(plain(error));
      put(K.outbox, outbox().filter(o => o.table !== "device"));   // a new sign-in has nobody to sign out
    }
    const { data, error } = await sb.rpc(name, args);
    if (error) throw new Error(plain(error));
    return data;
  }
  // both resolve to { id, name, admin }, with the school's rows already on this device
  /* Whatever the last person on this device left goes up before anybody new comes in: their changes, while
     the device may still send them, and their sign-out, which would undo the new sign-in if it went after. */
  async function settled() {
    if (!(await session())) return;   // nobody was here
    await flush();
    if (outbox().some(o => o.table === "device")) throw new Error(NO_NET);
  }
  async function joinWithCode(code) { await settled(); const s = await rpc("join_school", { p_code: code }); await pull(); return s; }
  async function createSchool(name) { await settled(); const s = await rpc("create_school", { p_name: name }); await pull(); return s; }
  /* A person is on the list once and signs in with their PIN on as many devices as they like. Nothing
     here keeps a PIN: it goes to the server, which holds only a hash of it. */
  async function become(name, args) {
    await settled();
    const res = await rpc(name, args);
    if (name !== "sign_in_person" || res.ok) await pull();
    return res;
  }
  // somebody new: resolves to their record as the school keeps it
  const addPerson = (role, person, pin) => become("add_person", { p_role: role, p_person: person, p_pin: pin });
  // somebody on the list. With no PIN it asks whether this device is signed in as them already.
  // Resolves to { ok, change } or, when not let in, { ok: false } with ask, left, wait or none
  const signInPerson = (id, pin) => become("sign_in_person", { p_id: id, p_pin: pin || null });
  const setPin = (id, pin) => rpc("set_pin", { p_id: id, p_pin: pin });   // in place of a temporary one
  const resetPin = id => rpc("reset_pin", { p_id: id });                   // for an admin: the temporary PIN
  // signing out, queued so that it also works offline and goes after whatever was still waiting
  function leave() { queue([{ table: "device", op: "leave", id: "me", row: {} }]); }
  // { code, adminCode } for an admin of the school, otherwise null
  async function codes(school) {
    if (!(await session())) return null;
    const { data, error } = await sb.rpc("school_codes", { p_school: school });
    return error ? null : data;
  }
  const formatCode = c => c ? String(c).replace(/^(.{4})(.{4})$/, "$1-$2") : "";

  /* ---------- status, for anything that wants to show it ---------- */
  function status(s) {
    if (O.cloud.status === s) return;
    O.cloud.status = s;
    try { window.dispatchEvent(new CustomEvent("orchid:cloud", { detail: s })); } catch (e) {}
  }

  O.cloud = {
    status: "idle", changed, flush, pull, joinWithCode, createSchool, addPerson, signInPerson, setPin, resetPin, leave, codes, formatCode,
    isShared, canAdmin, schools: mySchools, clash, settle,
    check: el => prove(el).catch(() => {}),
  };

  /* ---------- start: send what waited, bring the school down, then keep listening ---------- */
  O.cloud.ready = (async () => { if (mySchools().length && (await session())) { await flush(); await pull(); } })()
    .catch(e => console.warn("[Orchid cloud]", e));
  addEventListener("online", () => { flush().then(() => pull()); });
  addEventListener("focus", () => { if (mySchools().length) pullSoon(200); });
  setInterval(() => { if (mySchools().length) { flush(); pullSoon(0); } }, 60 * 1000);
})();
