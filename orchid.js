/* Orchid's onboarding registry: the schools people join, and the admins, teachers and students under each.
   The prototype keeps it in this browser's localStorage, so everyone onboards in the same browser.
   A live deployment swaps load() and save() for calls to a shared server; the record shapes stay the same.

   schools:  { id, name, createdAt }
   admins:   { id, school, name, level, joinedAt }
   teachers: { id, school, name, number, level, subject, advisory, section, status: "pending"|"onboarded", joinedAt }
             advisory = the section they said they advise when joining ("" for no); section = the one the admin assigned
   students: { id, school, name, level, section, gender, enrolled, enrolledBy, joinedAt } */
(function () {
  const KEY = "orchid.registry.v1";
  const LEVELS = [7, 8, 9, 10, 11, 12];
  const empty = () => ({ schools: [], admins: [], teachers: [], students: [] });
  const norm = s => String(s ?? "").trim().replace(/\s+/g, " ");
  const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || "null");
      if (raw && typeof raw === "object") {
        const d = empty();
        for (const k of Object.keys(d)) if (Array.isArray(raw[k])) d[k] = raw[k].filter(x => x && typeof x === "object");
        return d;
      }
    } catch (e) {}
    return empty();
  }
  function save(reg) {
    reg.updatedAt = Date.now();
    try { localStorage.setItem(KEY, JSON.stringify(reg)); } catch (e) {}
    if (window.Orchid && window.Orchid.cloud) window.Orchid.cloud.changed(KEY);   // orchid-cloud.js sends it on
  }
  // random rather than counted: two devices adding a teacher at once must not both make "T5"
  function uid(prefix, list) {
    let id;
    do id = prefix + "-" + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 6); while (list.some(x => x.id === id));
    return id;
  }

  const schoolByName = (reg, name) => reg.schools.find(s => same(s.name, name));
  function ensureSchool(reg, name) {
    let s = schoolByName(reg, name);
    if (!s) { s = { id: uid("SCH", reg.schools), name: norm(name), createdAt: Date.now() }; reg.schools.push(s); }
    return s;
  }
  const levelLabel = level => "Grade " + level;
  // the sections a level knows about: advisory classes the admin assigned, then the ones teachers named when joining
  function sectionsOf(reg, school, level) {
    const names = [];
    const add = n => { n = norm(n); if (n && !names.some(x => same(x, n))) names.push(n); };
    for (const t of reg.teachers) if (t.school === school && t.level === level && t.status === "onboarded") add(t.section);
    for (const t of reg.teachers) if (t.school === school && t.level === level) add(t.advisory);
    return names.sort((a, b) => a.localeCompare(b));
  }
  // each school's year level has its own class program board, saved under its own key
  const boardKey = (school, level) => "orchid.board.v1:" + school + ":" + level;


  window.Orchid = { KEY, LEVELS, load, save, uid, norm, same, schoolByName, ensureSchool, levelLabel, sectionsOf, boardKey };
})();

/* ============================================================================
   The shared layer the three pages sit on: who is signed in, how a saved board
   is read back, where lessons and handed-in work live, and the small helpers
   all three used to keep their own copy of. Loaded after orchid.js.

   Storage, all under this browser:
     orchid.registry.v1                                the schools and the people in them (orchid.js)
     orchid.session.v1                                 who is using this browser
     orchid.board.v1:<school>:<level>                  a year level's class program, written by its admin
     orchid.lessons.v1:<board>:<teacher>:<subject>     what a teacher posts: one shelf per subject, seen by
                                                       every section they teach it to
     orchid.work.v1:<board>:<teacher>:<subject>        what learners hand back for that shelf
   ========================================================================== */
(function () {
  const O = window.Orchid;
  const KEYS = { lessons: "orchid.lessons.v1", work: "orchid.work.v1" };

  /* ---------- small helpers the pages used to keep their own copy of ---------- */
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = m => (Math.floor(m / 60) % 12 || 12) + ":" + String(m % 60).padStart(2, "0");
  const ampm = m => fmt(m) + (m < 12 * 60 ? " AM" : " PM");
  const span = (a, b) => fmt(a) + " – " + ampm(b);
  const hourLabel = h => (h % 12 || 12) + (h < 12 ? " AM" : " PM");
  const hrs = m => { const h = Math.floor(m / 60), r = m % 60; return r ? h + "h " + r + "m" : h + "h"; };
  const PARTICLES = ["delos", "dela", "de", "del", "san", "santa"];
  function surname(full) { const w = (full || "").trim().split(" "); if (w.length > 2 && PARTICLES.includes(w[w.length - 2].toLowerCase())) return w.slice(-2).join(" "); return w[w.length - 1]; }
  // "Lorenzo C. Abad" -> "Abad, Lorenzo C."; "Grace Ann delos Reyes" -> "delos Reyes, Grace Ann"
  function lastFirst(full) { const f = (full || "").trim(), sn = surname(f); const rest = f.slice(0, f.length - sn.length).trim(); return rest ? sn + ", " + rest : sn; }
  function initials(full) { const w = (full || "").replace(/^Ma\.\s*/, "M").split(" ").filter(Boolean); if (!w.length) return "?"; return (w[0][0] + (surname(full)[0] || "")).toUpperCase(); }
  const schoolInitials = n => (n || "").split(" ").filter(w => /^[A-Z]/.test(w) && !["Of", "The", "And"].includes(w)).map(w => w[0]).join("").slice(0, 3) || "CP";
  const ago = t => { if (!t) return ""; const s = Math.max(0, Math.round((Date.now() - t) / 1000)); if (s < 10) return "just now"; if (s < 60) return s + "s ago"; const m = Math.round(s / 60); if (m < 60) return m + " min ago"; const h = Math.round(m / 60); if (h < 24) return h + " h ago"; return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " " + new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); };
  const fsize = b => !b ? "0 KB" : b < 1024 * 1024 ? Math.max(1, Math.round(b / 1024)) + " KB" : (b / 1048576).toFixed(1) + " MB";
  const ftype = n => { const x = String(n || "").split(".").pop().toLowerCase(); return x === "pdf" ? "pdf" : /^docx?$/.test(x) ? "doc" : /^pptx?$/.test(x) ? "ppt" : /^(xlsx?|csv)$/.test(x) ? "xls" : /^(jpe?g|png|gif|webp|heic)$/.test(x) ? "img" : /^(mp4|mov|webm)$/.test(x) ? "vid" : "file"; };
  const shortDate = t => new Date(t || Date.now()).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const uuid = p => (p || "x") + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  /* ---------- what colour a teacher is ----------
     A teacher is shown in the colour of the section they advise, so an adviser and their class read as
     one. A teacher who advises no section keeps their learning area's colour rather than going flat. */
  function teacherHue(teacher, sections, subject) {
    if (!teacher) return 212;
    const adv = (sections || []).find(s => s && s.adviser === teacher.id);
    if (adv && typeof adv.hue === "number") return adv.hue;
    return subject && typeof subject.hue === "number" ? subject.hue : 212;
  }

  /* ---------- reading a saved board ----------
     The admin's page owns the full shape; the teacher and student pages only need it read back and
     sanity-checked. Anything that is not a class program is refused. */
  const BOARD_HUES = [212, 352, 264, 172, 26, 96, 320, 44, 190, 300, 60, 140, 238, 8, 120];
  function normalizeBoard(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.schedule)) throw new Error("not a class program file");
    const d = {
      school: Object.assign({ name: "Class program", division: "", sy: "" }, raw.school || {}),
      days: Array.isArray(raw.days) && raw.days.length ? raw.days.map(String) : ["Mon", "Tue", "Wed", "Thu", "Fri"],
      day: raw.day && Number.isFinite(raw.day.start) && Number.isFinite(raw.day.end) && raw.day.end > raw.day.start ? { start: raw.day.start, end: raw.day.end } : { start: 6 * 60, end: 18 * 60 + 30 },
      sections: (raw.sections || []).filter(x => x && x.id), subjects: (raw.subjects || []).filter(x => x && x.id), teachers: (raw.teachers || []).filter(x => x && x.id),
      breaks: (raw.breaks || []).filter(b => b && Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > b.start),
      schedule: raw.schedule.filter(e => e && Number.isFinite(e.start) && Number.isFinite(e.end) && e.end > e.start && e.day && e.section),
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
    };
    d.subjects.forEach((s, i) => { if (typeof s.hue !== "number") s.hue = BOARD_HUES[i % BOARD_HUES.length]; });
    d.sections.forEach((s, i) => { if (typeof s.hue !== "number") s.hue = BOARD_HUES[(i + 3) % BOARD_HUES.length]; });
    return d;
  }

  /* ---------- the shelf a teacher keeps for one subject ----------
     Posted once and seen by every section that teacher takes for that subject: the key names the
     teacher and the subject, never a section. A quiz is the same record with kind "quiz", a due date
     and a point total. An answer key is marked hidden, so learners are never shown it. */
  const shelfKey = (board, teacher, subject) => KEYS.lessons + ":" + board + ":" + teacher + ":" + subject;
  const workKey = (board, teacher, subject) => KEYS.work + ":" + board + ":" + teacher + ":" + subject;
  const readList = k => { try { const v = JSON.parse(localStorage.getItem(k) || "[]"); return Array.isArray(v) ? v.filter(x => x && typeof x === "object") : []; } catch (e) { return []; } };
  const writeList = (k, list) => {
    try { localStorage.setItem(k, JSON.stringify(list)); } catch (e) {}
    if (O.cloud) O.cloud.changed(k);   // orchid-cloud.js sends it on
  };

  // a file the teacher keeps to themselves: the answers to a quiz, and what it is marked against
  const isKey = n => /\b(answer\s*keys?|answers|marking\s*guide|rubric)\b/i.test(String(n || ""));

  const Shelf = {
    // everything the teacher posted for this subject, newest first
    all: (board, teacher, subject) => readList(shelfKey(board, teacher, subject)).sort((a, b) => (b.posted || 0) - (a.posted || 0)),
    // what a learner is allowed to see: answer keys stay with the teacher
    forLearners: (board, teacher, subject) => Shelf.all(board, teacher, subject).filter(m => !m.hidden),
    add(board, teacher, subject, item) {
      const e = Object.assign({ id: uuid("m"), kind: "lesson", name: "", size: 0, url: "", due: "", points: 0, posted: Date.now() }, item);
      e.hidden = e.hidden != null ? !!e.hidden : isKey(e.name);
      writeList(shelfKey(board, teacher, subject), [e, ...Shelf.all(board, teacher, subject)]);
      return e.id;
    },
    remove(board, teacher, subject, id) { writeList(shelfKey(board, teacher, subject), Shelf.all(board, teacher, subject).filter(x => x.id !== id)); },
    update(board, teacher, subject, id, patch) {
      const list = Shelf.all(board, teacher, subject), it = list.find(x => x.id === id);
      if (it) { Object.assign(it, patch); writeList(shelfKey(board, teacher, subject), list); }
      return !!it;
    },
  };

  /* ---------- what learners hand back ----------
     Filed against the same teacher-and-subject shelf, so the teacher reads one place per subject and
     a learner reads their own rows out of it. Each row names the section it came from, which is how
     the teacher's page groups them. */
  const Work = {
    all: (board, teacher, subject) => readList(workKey(board, teacher, subject)).sort((a, b) => (b.ts || 0) - (a.ts || 0)),
    mine: (board, teacher, subject, student) => Work.all(board, teacher, subject).filter(w => w.student === student),
    forItem: (board, teacher, subject, itemId) => Work.all(board, teacher, subject).filter(w => w.item === itemId),
    add(board, teacher, subject, entry) {
      const e = Object.assign({ id: uuid("w"), item: "", student: "", studentName: "", section: "", name: "", size: 0, url: "", ts: Date.now() }, entry);
      writeList(workKey(board, teacher, subject), [e, ...Work.all(board, teacher, subject)]);
      return e.id;
    },
    remove(board, teacher, subject, id) { writeList(workKey(board, teacher, subject), Work.all(board, teacher, subject).filter(x => x.id !== id)); },
  };

  /* ---------- carrying the school and level from page to page ----------
     Every link between the pages keeps ?school=...&level=..., so a teacher who follows a link from
     the admin's board lands on the same board rather than on the demo. */
  function params() {
    const p = new URLSearchParams(location.search);
    const school = p.get("school"), level = Number(p.get("level"));
    return school && level ? { school, level } : null;
  }
  function link(page, extra) {
    const s = session();
    const m = params() || (s && s.school && s.level ? { school: s.school, level: s.level } : null);
    const q = new URLSearchParams();
    if (m) { q.set("school", m.school); q.set("level", m.level); }
    for (const k of Object.keys(extra || {})) { const v = extra[k]; if (v != null && v !== "") q.set(k, v); }
    const qs = q.toString();
    return page + (qs ? "?" + qs : "");
  }

  /* ---------- who is using this browser ----------
     A stand-in for signing in: the join page writes it, the three pages read it. A session names the
     role, the person's registry id, and the school and level whose board they belong to. */
  const SESSION = "orchid.session.v1";
  function session() { try { const s = JSON.parse(localStorage.getItem(SESSION) || "null"); return s && s.role && s.id ? s : null; } catch (e) { return null; } }
  function signIn(s) { try { localStorage.setItem(SESSION, JSON.stringify(Object.assign({ at: Date.now() }, s))); } catch (e) {} }
  function signOut() {
    const s = session();
    try { localStorage.removeItem(SESSION); } catch (e) {}
    if (s && O.cloud && O.cloud.isShared(s.school)) O.cloud.leave();   // this device stops acting as them
  }
  // the person behind the session, looked up fresh: their name and section can change after they joined
  function whoami() {
    const s = session();
    if (!s) return null;
    const reg = O.load(), list = s.role === "admin" ? reg.admins : s.role === "teacher" ? reg.teachers : reg.students;
    const person = list.find(x => x.id === s.id);
    return person ? Object.assign({}, s, { person: person }) : null;
  }
  const HOME = { admin: "Orchid-admin.html", teacher: "Orchid-teacher.html", student: "Orchid-student.html" };
  // send whoever is signed in to their own page; nobody signed in goes to the join page
  function home(s) { s = s || session(); return s ? link(HOME[s.role] || HOME.student, {}) : "Orchid-join.html"; }

  Object.assign(O, {
    esc: esc, fmt: fmt, ampm: ampm, span: span, hourLabel: hourLabel, hrs: hrs, surname: surname, lastFirst: lastFirst,
    initials: initials, schoolInitials: schoolInitials, ago: ago, fsize: fsize, ftype: ftype, shortDate: shortDate, uuid: uuid,
    normalizeBoard: normalizeBoard, BOARD_HUES: BOARD_HUES, teacherHue: teacherHue, Shelf: Shelf, Work: Work, isKey: isKey,
    params: params, link: link, session: session, signIn: signIn, signOut: signOut, whoami: whoami, home: home, HOME: HOME,
  });
})();
