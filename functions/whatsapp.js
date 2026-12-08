// WhatsApp → Gemini → Home Assistant.
// Meta posts every incoming message here. The sender is identified by phone number (members/{email}.phone),
// Gemini only sees the devices that member may use, and every action goes through runCalls (same checks as the app).
const crypto = require('crypto');
const { onRequest, onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');

const WA_TOKEN = defineSecret('WA_TOKEN');           // permanent (system user) token
const WA_APP_SECRET = defineSecret('WA_APP_SECRET'); // to check Meta's signature
const WA_VERIFY = defineSecret('WA_VERIFY');         // our own string for the webhook handshake

const GRAPH = 'https://graph.facebook.com/v25.0';
const MODEL_DEFAULT = 'gemini-3.8-flash';            // Vertex AI, location "global"; override in config/app.geminiModel
const AREA_HE = {
  'Living Room': 'סלון', Kitchen: 'מטבח', 'Master Bedroom': 'חדר שינה הורים', "Adi's room": 'החדר של עדי',
  "Aviv's room": 'החדר של אביב', "Matan's room": 'החדר של מתן', Bathroom: 'אמבטיה', 'Dining Room': 'פינת אוכל',
  Entrance: 'כניסה', Garden: 'גינה', 'Gaming room': 'חדר משחקים', Storage: 'מחסן', 'Parents restroom': 'שירותי הורים',
};
const YES = /^\s*(כן|כן\.|יאללה|אישור|מאשר|מאשרת|בטח|yes|y|ok|אוקיי)\s*[!.]*\s*$/i;

// 0501234567 / +972-50-123-4567 / 972501234567 → 972501234567
const normPhone = (p) => {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '972' + d.slice(1);
  return d;
};

module.exports = ({ ha, view, fetchHouse, getCfg, runCalls, db, dom, objId, getMember, SERVICES, HA_URL, HA_TOKEN }) => {
  let genai = null;
  async function gemini() {
    if (!genai) {
      const { GoogleGenAI } = require('@google/genai');
      genai = new GoogleGenAI({ vertexai: true, project: process.env.GCLOUD_PROJECT || 'home-app-f94e4', location: 'global' });
    }
    return genai;
  }
  // Gemini with a short thinking budget (much faster for transcripts and simple home commands).
  // If the model rejects the setting, fall back to its default once and remember it.
  let thinkOk = true;
  async function gen(req, level) {
    const ai = await gemini();
    if (thinkOk && level) {
      try { return await ai.models.generateContent({ ...req, config: { ...req.config, thinkingConfig: { thinkingLevel: level } } }); }
      catch (e) {
        if (!/think/i.test(e.message || '')) throw e;
        console.warn('thinkingLevel not supported, using the model default:', (e.message || '').slice(0, 160));
        thinkOk = false;
      }
    }
    return ai.models.generateContent(req);
  }

  async function send(phoneId, to, text) {
    const r = await fetch(`${GRAPH}/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + WA_TOKEN.value().trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text.slice(0, 4000) } }),
    });
    if (!r.ok) console.error('whatsapp send failed', r.status, await r.text());
  }

  function validSignature(req) {
    const sig = String(req.get('x-hub-signature-256') || '');
    const mine = 'sha256=' + crypto.createHmac('sha256', WA_APP_SECRET.value().trim()).update(req.rawBody || '').digest('hex');
    return sig.length === mine.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(mine));
  }

  // ---- what Gemini may do ----
  const TOOLS = [{
    functionDeclarations: [
      {
        name: 'control',
        description: 'Operate one device from the list. Call it once per device; several calls in one turn are fine.',
        parameters: {
          type: 'OBJECT',
          properties: {
            entity_id: { type: 'STRING', description: 'Exact id from the device list' },
            action: { type: 'STRING', enum: ['turn_on', 'turn_off', 'open', 'close', 'stop', 'lock', 'unlock', 'run', 'set_temperature'] },
            temperature: { type: 'NUMBER', description: 'Only for set_temperature' },
          },
          required: ['entity_id', 'action'],
        },
      },
      {
        name: 'tv_channel',
        description: 'Switch a TV box to a channel number (digits are sent one by one).',
        parameters: {
          type: 'OBJECT',
          properties: { tv_entity_id: { type: 'STRING' }, channel: { type: 'STRING', description: 'Channel number, digits only' } },
          required: ['tv_entity_id', 'channel'],
        },
      },
    ],
  }];

  // app only: a spoken reminder on a Google speaker, played by the `reminders` scheduler (index.js)
  const REMIND_TOOL = {
    name: 'remind',
    description: 'Schedule a spoken reminder on a Google speaker. Give either minutes (from now) or at (HH:MM, Israel time, the next time it comes). For another day use minutes.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: { type: 'STRING', description: 'Only the thing to do, short, in Hebrew as the user said it (e.g. "לכבות את הגז"). No "תזכורת", no name, no time.' },
        minutes: { type: 'NUMBER', description: 'In how many minutes from now (up to 7 days)' },
        at: { type: 'STRING', description: 'Clock time HH:MM (Israel), instead of minutes' },
        speaker: { type: 'STRING', description: 'Only if the user named a specific speaker: its exact id. Usually omit (the living-room Google Home is used).' },
      },
      required: ['text'],
    },
  };
  // app only: run a device action later (instead of speaking), executed by the same `reminders` scheduler
  const SCHEDULE_TOOL = {
    name: 'schedule_action',
    description: 'Schedule a device action for later (e.g. "turn off the living-room TV screen in 30 minutes"). Same entity_id/action as control, plus either minutes (from now) or at (HH:MM, Israel time, the next time it comes). For another day use minutes.',
    parameters: {
      type: 'OBJECT',
      properties: {
        entity_id: { type: 'STRING', description: 'Exact id from the device list' },
        action: { type: 'STRING', enum: ['turn_on', 'turn_off', 'open', 'close', 'stop', 'lock', 'run', 'set_temperature'] },
        temperature: { type: 'NUMBER', description: 'Only for set_temperature' },
        minutes: { type: 'NUMBER', description: 'In how many minutes from now (up to 7 days)' },
        at: { type: 'STRING', description: 'Clock time HH:MM (Israel), instead of minutes' },
      },
      required: ['entity_id', 'action'],
    },
  };
  const LIST_REMINDERS_TOOL = {
    name: 'list_reminders',
    description: "List the user's pending reminders and scheduled actions (id, text, when, kind say|action). Use before changing or cancelling one.",
    parameters: { type: 'OBJECT', properties: {} },
  };
  const CHANGE_REMINDER_TOOL = {
    name: 'change_reminder',
    description: 'Cancel or change one pending reminder or scheduled action (id from list_reminders). Give cancel=true, or any of: minutes (new time, from now), at (new HH:MM), postpone_minutes (push the current time later), text (spoken reminders only).',
    parameters: {
      type: 'OBJECT',
      properties: {
        id: { type: 'STRING' },
        cancel: { type: 'BOOLEAN' },
        minutes: { type: 'NUMBER' },
        at: { type: 'STRING' },
        postpone_minutes: { type: 'NUMBER' },
        text: { type: 'STRING' },
      },
      required: ['id'],
    },
  };
  const toolsFor = (channel) => channel === 'app'
    ? [{ functionDeclarations: [...TOOLS[0].functionDeclarations, REMIND_TOOL, SCHEDULE_TOOL, LIST_REMINDERS_TOOL, CHANGE_REMINDER_TOOL] }] : TOOLS;

  const REM_MAX = 7 * 24 * 60;   // minutes ahead
  const fmtAt = (at) => new Date(at).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  // a new time from {atMs | minutes | at "HH:MM" | postpone_minutes (from `base`)}; null if none given, throws if out of range
  function newTime(a, base) {
    let at = null;
    if (a.atMs != null) at = Math.round(Number(a.atMs) / 60000) * 60000;
    else if (a.at) at = nextAt(a.at);
    else if (a.minutes != null) at = Date.now() + Math.round(Number(a.minutes)) * 60000;
    else if (a.postpone_minutes != null && base) at = Math.max(base, Date.now()) + Math.round(Number(a.postpone_minutes)) * 60000;
    else return null;
    if (!(at >= Date.now() + 30 * 1000) || at > Date.now() + REM_MAX * 60000) throw new HttpsError('invalid-argument', 'time must be 1 minute to 7 days ahead');
    return at;
  }
  async function listReminders(m) {
    const q = await db.collection('reminders').where('email', '==', m.email).where('status', '==', 'pending').get();
    return q.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.at - b.at)
      .map((r) => ({ id: r.id, text: r.text, when: fmtAt(r.at), kind: r.kind === 'action' ? 'action' : 'say' }));
  }
  // owner, or a parent (for the kids' reminders)
  async function changeReminder(m, id, a) {
    const ref = db.collection('reminders').doc(String(id || ''));
    const snap = await ref.get();
    const r = snap.exists ? snap.data() : null;
    if (!r || r.status !== 'pending') throw new HttpsError('not-found', 'no such pending reminder');
    if (r.email !== m.email && m.role !== 'parent') throw new HttpsError('permission-denied', 'not your reminder');
    if (a.cancel) { await ref.delete(); return { status: 'cancelled', text: r.text }; }
    const upd = {};
    const at = newTime(a, r.at);
    if (at) upd.at = at;
    if (a.text != null && r.kind !== 'action') { const t = String(a.text).trim().slice(0, 200); if (!t) throw new HttpsError('invalid-argument', 'empty text'); upd.text = t; }
    if (!Object.keys(upd).length) throw new HttpsError('invalid-argument', 'nothing to change');
    upd.tries = 0; upd.edited = Date.now(); upd.editedBy = m.email;
    await ref.update(upd);
    return { status: 'changed', text: upd.text || r.text, when: fmtAt(upd.at || r.at) };
  }

  const isSpeaker = (e) => e && dom(e.id) === 'media_player' && !e.remote &&
    (e.device_class === 'speaker' || /speaker|רמקול|nest|google ?home|home mini|hub|sonos/i.test(e.name + ' ' + e.id));
  // Israel time "HH:MM" → the next such moment (ms)
  function nextAt(hhmm) {
    const mt = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!mt || +mt[1] > 23 || +mt[2] > 59) return null;
    const now = Date.now();
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
    const nowMin = (+p.hour % 24) * 60 + +p.minute;
    let diff = (+mt[1] * 60 + +mt[2]) - nowMin;
    if (diff <= 0) diff += 24 * 60;
    return Math.floor(now / 60000) * 60000 + diff * 60000;
  }
  async function addReminder(m, v, a) {
    const text = String(a.text || '').trim().slice(0, 200);
    if (!text) throw new HttpsError('invalid-argument', 'missing reminder text');
    const at = newTime(a);
    if (!at) throw new HttpsError('invalid-argument', 'give a time: minutes from now or HH:MM');
    // a real Google Home / Nest first; soundbars and TVs (which also show up as Cast speakers) last
    const rank = (x) => { const n = x.name + ' ' + x.id;
      return /sound ?bar|סאונד ?בר|\blg\b|tv|טלוויזיה|bravia|samsung/i.test(n) ? 2 : /google|גוגל|nest|home ?mini|\bhome\b/i.test(n) ? 0 : 1; };
    const pickIn = (vv, list) => {
      const speakers = [...list].sort((x, y) => rank(x) - rank(y));
      const areaOf = {}; for (const ar of vv.areas) for (const e of ar.entities) areaOf[e] = ar;
      const real = speakers.filter((x) => rank(x) < 2);
      return real.find((x) => areaOf[x.id] && areaOf[x.id].id === m.room) ||
        real.find((x) => areaOf[x.id] && /living|סלון/i.test(areaOf[x.id].id + ' ' + areaOf[x.id].name)) || speakers[0];
    };
    let allP = null;
    const all = () => (allP = allP || view({ role: 'parent' }));   // the whole house, only if needed
    let sp = a.speaker && v.entities[a.speaker];
    if (a.speaker && !isSpeaker(sp)) throw new HttpsError('invalid-argument', 'not a speaker this user may use: ' + a.speaker);
    // the house reminder speaker can be pinned in config/app.reminderSpeaker (a media_player id)
    const pinned = (await getCfg()).reminderSpeaker;
    if (!sp && pinned) sp = v.entities[pinned] || (await all()).entities[pinned];
    if (!sp) sp = pickIn(v, Object.values(v.entities).filter(isSpeaker));
    // a reminder only speaks, so anyone may use the house speaker (e.g. the living-room Google Home), even outside their rooms
    if (!sp || rank(sp) === 2) { const h = await all(); sp = pickIn(h, Object.values(h.entities).filter(isSpeaker)) || sp; }
    if (!sp) throw new HttpsError('failed-precondition', 'no Google speaker available to this user');
    const open = await db.collection('reminders').where('email', '==', m.email).where('status', '==', 'pending').get();
    if (open.size >= 20) throw new HttpsError('resource-exhausted', 'too many pending reminders (20)');
    const ref = await db.collection('reminders').add({ email: m.email, name: m.role === 'tablet' ? '' : (m.name || ''), text, speaker: sp.id, speakerName: sp.name || '', at, status: 'pending', created: Date.now() });
    return { status: 'scheduled', id: ref.id, at: fmtAt(at), speaker: sp.name };
  }

  // A device action at a set time (kind 'action'): checked now with the same rules as `control`, and again when it runs.
  const ACT_HE = { turn_on: 'הדלקת', turn_off: 'כיבוי', open: 'פתיחת', close: 'סגירת', stop: 'עצירת', lock: 'נעילת', run: 'הפעלת', set_temperature: 'כיוון' };
  async function addAction(m, v, a) {
    if (a.action === 'unlock') throw new HttpsError('invalid-argument', 'אי אפשר לתזמן פתיחת מנעול');
    // a TV screen's IR power toggle: "turn off/on the screen" sends the same toggle; the words are kept for the label
    const tv = Object.values(v.entities).find((x) => x.remote && x.vol_power === a.entity_id);
    const verb = a.action;
    if (tv && ['turn_on', 'turn_off'].includes(a.action)) a = { ...a, action: 'run' };
    const call = toCall(v, 'control', a);
    if (call.s === 'unlock') throw new HttpsError('invalid-argument', 'אי אפשר לתזמן פתיחת מנעול');
    const e = v.entities[call.e];
    if (!e) throw new HttpsError('permission-denied', 'אין הרשאה ל־' + call.e);
    if (call.s === 'set_temperature' && !(Number(a.temperature) >= 10 && Number(a.temperature) <= 35)) throw new HttpsError('invalid-argument', 'טמפרטורה לא תקינה');
    if (!(SERVICES[dom(call.e)] || []).includes(call.s)) throw new HttpsError('invalid-argument', 'פעולה לא מותרת');
    const at = newTime(a);
    if (!at) throw new HttpsError('invalid-argument', 'give a time: minutes from now or HH:MM');
    const open = await db.collection('reminders').where('email', '==', m.email).where('status', '==', 'pending').get();
    if (open.size >= 20) throw new HttpsError('resource-exhausted', 'too many pending reminders (20)');
    const name = String(tv ? 'מסך ' + tv.name : (e.name || call.e)).slice(0, 80);
    const text = `${ACT_HE[verb] || 'הפעלת'} ${name}${call.s === 'set_temperature' ? ' ל-' + call.data.temperature + '°' : ''}`;
    const ref = await db.collection('reminders').add({ kind: 'action', email: m.email, name: m.role === 'tablet' ? '' : (m.name || ''), text, entityName: name,
      call: call.data ? call : { e: call.e, s: call.s }, action: String(a.action), at, status: 'pending', created: Date.now() });
    return { status: 'scheduled', id: ref.id, at: fmtAt(at), action: text };
  }

  function toCall(v, name, a) {
    if (name === 'tv_channel') {
      const tv = v.entities[a.tv_entity_id];
      const ch = String(a.channel || '').replace(/\D/g, '');
      if (!tv || !tv.remote) throw new HttpsError('invalid-argument', 'אין שלט לטלוויזיה הזו');
      if (!ch || ch.length > 4) throw new HttpsError('invalid-argument', 'מספר ערוץ לא תקין');
      return { e: tv.remote, s: 'send_command', data: { command: ch.split('') } };
    }
    const e = String(a.entity_id || ''), d = dom(e);
    const map = {
      cover: { open: 'open_cover', close: 'close_cover', stop: 'stop_cover' },
      lock: { lock: 'lock', unlock: 'unlock' },
      script: { run: 'turn_on', turn_on: 'turn_on' },
      scene: { run: 'turn_on', turn_on: 'turn_on' },
      button: { run: 'press', turn_on: 'press' },
      climate: { turn_on: 'turn_on', turn_off: 'turn_off', set_temperature: 'set_temperature' },
    }[d] || { turn_on: 'turn_on', turn_off: 'turn_off' };
    const s = map[a.action];
    if (!s) throw new HttpsError('invalid-argument', `הפעולה ${a.action} לא מתאימה ל־${e}`);
    // no undefined fields: the call may be stored in Firestore (pending unlock), which rejects undefined
    return s === 'set_temperature' ? { e, s, data: { temperature: a.temperature } } : { e, s };
  }

  function deviceList(v, cfg) {
    const line = (id) => {
      const e = v.entities[id];
      let st = e.state;
      if (e.unit_of_measurement) st += e.unit_of_measurement;
      const extra = e.remote ? ' (TV box: use tv_channel for channels)' : isSpeaker(e) && !/sound ?bar|\blg\b/i.test(e.name + ' ' + e.id) ? ' (Google speaker: can play reminders)' : '';
      return `- ${id} | ${e.name} | ${st}${extra}`;
    };
    const skip = new Set();
    // remotes and TV volume scripts belong to their TV, not to the plain list
    for (const e of Object.values(v.entities)) if (e.remote) for (const k of ['remote', 'vol_up', 'vol_down', 'vol_mute', 'vol_power']) if (e[k]) skip.add(e[k]);
    const out = [];
    for (const a of v.areas) {
      const ids = a.entities.filter((id) => v.entities[id] && !skip.has(id));
      if (ids.length) out.push(`## ${AREA_HE[a.name] || a.name} (${a.name})`, ...ids.map(line));
    }
    const other = v.other.filter((id) => v.entities[id] && !skip.has(id));
    if (other.length) out.push('## Not in a room', ...other.map(line));
    // TV volume scripts are listed with their TV
    for (const e of Object.values(v.entities)) {
      if (!e.remote) continue;
      const vol = ['vol_up', 'vol_down', 'vol_mute'].filter((k) => e[k]).map((k) => `${k.slice(4)}=${e[k]}`);
      if (vol.length) out.push(`(volume of ${e.name}: run scripts ${vol.join(', ')})`);
      if (e.vol_power) out.push(`(the TV screen of ${e.name} has its own power toggle: script ${e.vol_power})`);
    }
    const ch = (Array.isArray(cfg.channels) ? cfg.channels : []).map((c) => `${c.name}=${c.n}`).join(', ');
    if (ch) out.push(`Saved TV channels: ${ch}`);
    return out.join('\n');
  }

  // who is where (from view(): already limited to what this member may know)
  function peopleList(v) {
    const t = (ms) => new Date(ms).toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
    return (v.people || []).map((p) => {
      const st = p.state === 'home' ? 'בבית' : p.state === 'zone' ? (p.near ? 'קרוב לבית (עד 2 ק"מ)' : 'ב' + (p.zoneName || 'אזור מוכר')) : p.state === 'away' ? 'לא בבית' : 'לא ידוע (הטלפון לא מדווח)';
      const extra = [p.since ? 'since ' + t(p.since) : '', p.km != null && p.state !== 'home' ? p.km.toFixed(1) + ' km from home' : ''].filter(Boolean).join(', ');
      return `- ${p.name}: ${st}${extra ? ' (' + extra + ')' : ''}`;
    }).join('\n');
  }

  function systemPrompt(m, v, cfg, channel) {
    const now = new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
    const who = m.role === 'tablet' ? 'whoever in the family is standing at the shared living-room tablet'
      : `${m.name} (${m.role === 'child' ? 'a child' : 'a parent'})`;
    const where = channel === 'app' ? 'by voice in the family home app (your reply is shown and read aloud)' : 'on WhatsApp';
    const style = channel === 'app' ? 'Plain text, no markdown, no emoji (it is spoken). One or two short sentences.' : 'Plain text, no markdown; one emoji at most.';
    return `You are the smart home of the Cohen-Netzer family, talking ${where} with ${who}.
Now: ${now} (Israel).
Rules:
- Reply in the language the user wrote in (usually Hebrew). Be short and warm. ${style}
- Act only on devices in the list below, using their exact ids. If a request matches nothing in the list, say you can't do it (the user may not have access).
- If the request is ambiguous (e.g. "the light" when a room has several), ask one short question instead of guessing.
- Air conditioners and fans are IR scripts (e.g. "AC cool 22", "Bedroom fan low"): run the script that matches the requested mode with action "run". They report no state.
- For "all lights" in a room, prefer that room's "lights all on/off" script if one exists; otherwise turn each light on/off.
- Lights driven by RF are one-way, so their state may be stale; don't argue about it.
- For questions about the home ("what's on?", "is the door locked?"), answer from the states below. Don't invent states.
- "Who is home?" / "where is X?" → answer from the People section below (from the family's phones). Never give coordinates or addresses. Someone not listed has no phone connected, so you don't know where they are; say so.
- A TV is two devices: the box (media_player, has a real on/off state) and sometimes a screen with an IR power *toggle* script.
- To turn a TV on and/or set a channel, just call tv_channel (or control turn_on on the box): if the box was off, the system turns on the box AND the screen itself and waits for boot. Don't call the screen script yourself for this.
- If the box was already on (the tool note says so), the screen is assumed on. Mention briefly that if the screen is dark they can say "תדליק את המסך".
- Run the screen power script only when the user explicitly talks about the screen being dark/off, or to turn the TV off (turn off the box and run the screen script once). Never toggle the screen twice.
- After acting, confirm briefly what you did. If a tool returns an error, explain it simply.
${channel === 'app' ? `- Reminders: "תזכיר לי בעוד X / בשעה HH:MM ..." → call remind right away, without asking which speaker (omit speaker; it is spoken on the house Google speaker, in the living room). Then confirm the time and speaker from the tool result. Reminders work up to 7 days ahead.
- Scheduled actions: "תכבה את X בעוד חצי שעה" / "תדליק את המזגן ב-22:00" → call schedule_action (same entity_id and action you would give control, plus minutes or at). Don't act now. For the TV screen use its power toggle script with action turn_off or turn_on, as the user said (it is a toggle; it is sent once). Then confirm what and when from the tool result. Door unlocking can't be scheduled.
- "מה התזכורות שלי?" → list_reminders (it also lists scheduled actions). To cancel / move / postpone / reword one: list_reminders first (unless you already have the id), then change_reminder. If it's unclear which one, ask.\n` : ''}- Unlocking a door needs a confirmation; the tool will tell you. Then ask the user to ${channel === 'app' ? 'say or tap "כן"' : 'reply "כן"'}.

Devices this user may use (id | name | state):
${deviceList(v, cfg)}

People (where each family member's phone is):
${peopleList(v) || '(no phones connected)'}`;
  }

  // A box that is off, or was just turned on, drops the first key presses: wake it and give it time to boot.
  const BOOT_MS = 9000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function wakeTv(m, v, tvId, woke) {
    const tv = v.entities[tvId];
    if (!tv || !tv.remote) return;
    const off = ['off', 'standby', 'unavailable', 'unknown'].includes(tv.state);
    let note = 'box was already on (screen assumed on)';
    if (off && !woke.has(tvId)) {
      await runCalls(m, v, [{ e: tv.remote, s: 'turn_on' }]);
      woke.set(tvId, Date.now());
      note = 'box was off: turned the box on';
      // the screen is a separate IR toggle; the box being off means the screen is most likely off too
      if (tv.vol_power && !woke.has(tv.vol_power)) {
        try { await runCalls(m, v, [{ e: tv.vol_power, s: 'turn_on' }]); woke.set(tv.vol_power, Date.now()); note += ' and toggled the screen on'; }
        catch (e) { console.error('whatsapp screen power', e.message); }
      }
    }
    if (woke.has(tvId)) {
      const left = BOOT_MS - (Date.now() - woke.get(tvId));
      if (left > 0) await sleep(left);
    }
    return note;
  }

  // ---- voice notes ----
  const MAX_AUDIO = 1.5 * 1024 * 1024;   // ~a minute or more of WhatsApp opus
  // audio bytes → text, with the same Gemini model. { text } or { error } (a Hebrew message for the user)
  async function speechToText(buf, mime, tag) {
    const model = (await getCfg()).geminiModel || MODEL_DEFAULT;
    const res = await gen({
      model,
      contents: [{ role: 'user', parts: [
        { inlineData: { mimeType: String(mime || 'audio/ogg').split(';')[0], data: Buffer.from(buf).toString('base64') } },
        { text: 'Transcribe this voice message exactly, in the language spoken (usually Hebrew). It is a request to a smart home. Output only the transcript, no quotes or notes. If there is no intelligible speech, output exactly: EMPTY' },
      ] }],
      config: { temperature: 0 },
    }, 'MINIMAL');
    const t = (res.text || '').trim().replace(/^["“”]+|["“”]+$/g, '');
    console.log(tag, 'voice', buf.byteLength, 'bytes →', t.slice(0, 80));
    if (!t || t === 'EMPTY') return { error: 'לא הצלחתי להבין את ההקלטה 🎤 אפשר לחזור על זה, או לכתוב?' };
    return { text: t.slice(0, 1000) };
  }

  async function transcribe(mediaId) {
    const auth = { Authorization: 'Bearer ' + WA_TOKEN.value().trim() };
    const meta = await fetch(`${GRAPH}/${mediaId}`, { headers: auth }).then((r) => r.json()).catch(() => ({}));
    if (!meta.url) { console.error('whatsapp media lookup failed', JSON.stringify(meta).slice(0, 200)); return { error: 'לא הצלחתי לקבל את ההקלטה 😕 נסו שוב.' }; }
    if (meta.file_size > MAX_AUDIO) return { error: 'ההקלטה ארוכה מדי. נסו הודעה קצרה, עד דקה 🎤' };
    const bin = await fetch(meta.url, { headers: auth }).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
    if (!bin) return { error: 'לא הצלחתי להוריד את ההקלטה 😕 נסו שוב.' };
    return speechToText(bin, meta.mime_type, 'whatsapp');
  }

  // ---- one incoming message ----
  // input: { text } or { audioId } (a voice note)
  async function handle(from, input, phoneId) {
    const snap = await db.collection('members').where('phone', '==', from).limit(1).get();
    if (snap.empty) { console.log('whatsapp: unknown sender', from.slice(0, 5) + '…'); return; } // stay silent
    const doc = snap.docs[0];
    const m = { email: doc.id, ...doc.data() };
    if (m.role === 'tablet') return;

    // voice notes become text first (only for known members, so strangers can't run up costs)
    let text = input.text, heard = '';
    if (input.audioId) {
      const r = await transcribe(input.audioId);
      if (r.error) { await send(phoneId, from, r.error); return; }
      text = heard = r.text;
    }
    const say = (t) => send(phoneId, from, (heard ? `🎤 "${heard}"\n` : '') + t);

    const r = await converse(m, text, db.doc('wa_chats/' + from), 'whatsapp');
    await say(r.reply);
  }

  // One turn of conversation: a pending unlock, short history, Gemini with tools. Returns { reply, pending }.
  // pre: { chat, house } promises started earlier by the caller (saves a round trip each)
  async function converse(m, text, chatRef, channel, pre = {}) {
    const chatSnap = await (pre.chat || chatRef.get());
    const chat = chatSnap.exists ? chatSnap.data() : {};
    const fresh = chat.at && Date.now() - chat.at < 10 * 60 * 1000;
    const history = fresh ? (chat.turns || []).slice(-6) : [];

    let v;
    try { v = await view(m, pre.house); } catch { return { reply: 'הבית לא עונה כרגע 😕 נסו שוב עוד מעט.' }; }

    // a pending door unlock waits for "כן"
    if (chat.pending && Date.now() - chat.pending.at < 3 * 60 * 1000) {
      await chatRef.set({ pending: null }, { merge: true });
      if (YES.test(text)) {
        try { await runCalls(m, v, chat.pending.calls); return { reply: '✅ פתחתי.', done: true }; }
        catch (e) { return { reply: 'לא הצלחתי: ' + e.message }; }
      }
    }

    const cfg = await getCfg();
    const model = cfg.geminiModel || MODEL_DEFAULT;
    const contents = [
      ...history.map((t) => ({ role: t.r === 'u' ? 'user' : 'model', parts: [{ text: t.t }] })),
      { role: 'user', parts: [{ text }] },
    ];
    let reply = '';
    let pending = null;
    const woke = new Map();   // TVs turned on during this message
    let acted = false;
    for (let round = 0; round < 4; round++) {
      const res = await gen({
        model, contents,
        config: { systemInstruction: systemPrompt(m, v, cfg, channel), tools: toolsFor(channel), temperature: 0.2 },
      }, 'LOW');
      const calls = res.functionCalls || [];
      if (!calls.length) { reply = (res.text || '').trim(); break; }
      contents.push(res.candidates[0].content);   // keeps Gemini's thought signatures
      const parts = [];
      for (const fc of calls) {
        let response;
        try {
          if (['list_reminders', 'change_reminder'].includes(fc.name)) {
            if (channel !== 'app') throw new HttpsError('failed-precondition', 'reminders only from the app');
            const a = fc.args || {};
            response = fc.name === 'list_reminders' ? { reminders: await listReminders(m) } : await changeReminder(m, a.id, a);
            if (fc.name === 'change_reminder') acted = true;
            console.log(fc.name, JSON.stringify(a).slice(0, 120));
            parts.push({ functionResponse: { name: fc.name, response } });
            continue;
          }
          if (fc.name === 'schedule_action') {
            if (channel !== 'app') throw new HttpsError('failed-precondition', 'scheduled actions only from the app');
            response = await addAction(m, v, fc.args || {});
            acted = true;
            console.log('schedule_action', JSON.stringify(fc.args), response.status);
            parts.push({ functionResponse: { name: fc.name, response } });
            continue;
          }
          if (fc.name === 'remind') {
            if (channel !== 'app') throw new HttpsError('failed-precondition', 'reminders only from the app');
            response = await addReminder(m, v, fc.args || {});
            console.log('remind', JSON.stringify(fc.args), response.status);
            parts.push({ functionResponse: { name: fc.name, response } });
            continue;
          }
          const call = toCall(v, fc.name, fc.args || {});
          if (call.s === 'unlock') {
            if (!v.entities[call.e]) throw new HttpsError('permission-denied', 'אין הרשאה');
            pending = { calls: [call], at: Date.now() };
            response = { status: 'needs_confirmation', message: 'Not done yet. Ask the user to confirm with "כן".' };
          } else {
            let note;
            if (fc.name === 'tv_channel') note = await wakeTv(m, v, fc.args.tv_entity_id, woke);
            const tv = Object.values(v.entities).find((x) => x.remote && x.vol_power === call.e);
            if (tv && woke.has(call.e)) note = 'screen was already toggled in this message; not toggled again';
            else {
              // "turn on the TV" on a box that is off: wake the screen with it, unless it was just done
              const box = v.entities[call.e];
              const boxOff = box?.remote && call.s === 'turn_on' && ['off', 'standby', 'unavailable', 'unknown'].includes(box.state);
              await runCalls(m, v, [call]);
              if (tv) woke.set(call.e, Date.now());
              if (call.s === 'turn_on' && box?.remote) woke.set(call.e, Date.now());
              if (boxOff && box.vol_power && !woke.has(box.vol_power)) {
                await runCalls(m, v, [{ e: box.vol_power, s: 'turn_on' }]); woke.set(box.vol_power, Date.now());
                note = 'turned the box on and toggled the screen on';
              }
            }
            acted = true;
            response = note ? { status: 'done', note } : { status: 'done' };
          }
        } catch (e) {
          response = { status: 'error', message: e.message };
        }
        console.log('whatsapp tool', fc.name, JSON.stringify(fc.args), response.status, response.message || '');
        parts.push({ functionResponse: { name: fc.name, response } });
      }
      contents.push({ role: 'user', parts });
    }
    if (!reply) reply = '✅';
    await chatRef.set({
      at: Date.now(), pending,
      turns: [...history, { r: 'u', t: text }, { r: 'm', t: reply }].slice(-6),
    });
    return { reply, pending: !!pending, acted };
  }

  let waPhoneId = null;
  const whatsapp = onRequest(
    { secrets: [HA_URL, HA_TOKEN, WA_TOKEN, WA_APP_SECRET, WA_VERIFY], invoker: 'public', timeoutSeconds: 60, memory: '512MiB' },
    async (req, res) => {
      // Meta's one-time handshake when the webhook is set up
      if (req.method === 'GET') {
        if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === WA_VERIFY.value().trim()) {
          res.status(200).send(String(req.query['hub.challenge'] || ''));
        } else res.sendStatus(403);
        return;
      }
      if (req.method !== 'POST') { res.sendStatus(405); return; }
      if (!validSignature(req)) { console.warn('whatsapp: bad signature'); res.sendStatus(401); return; }

      const value = req.body?.entry?.[0]?.changes?.[0]?.value || {};
      const msg = (value.messages || [])[0];
      if (!msg) { res.sendStatus(200); return; }         // delivery/read receipts
      const phoneId = value.metadata?.phone_number_id;
      // remember the bot's number id: house alerts (alerts.js) send from it
      if (phoneId && phoneId !== waPhoneId) { waPhoneId = phoneId; db.doc('config/wa').set({ phoneId }, { merge: true }).catch(() => {}); }
      const from = normPhone(msg.from);
      try {
        // Meta retries; handle each message once
        await db.doc('wa_msgs/' + msg.id).create({ at: Date.now() });
      } catch { res.sendStatus(200); return; }
      try {
        if (msg.type === 'text') await handle(from, { text: String(msg.text?.body || '').slice(0, 1000) }, phoneId);
        else if (msg.type === 'audio' && msg.audio?.id) await handle(from, { audioId: msg.audio.id }, phoneId);
        else await send(phoneId, from, 'אני מבין הודעות טקסט והודעות קוליות 🎤✍️');
      } catch (e) {
        console.error('whatsapp handle failed', e);
        await send(phoneId, from, 'משהו השתבש 😕 נסו שוב.').catch(() => {});
      }
      res.sendStatus(200);
    },
  );

  // ---- voice from the app: the same brain as WhatsApp, for the logged-in member ----
  // data: { audio: base64, mime } or { text } (e.g. "כן" from the confirm button). Returns { heard, reply, pending, acted } or { error }.
  const AUDIO_TYPES = /^audio\/(webm|ogg|mp4|mpeg|aac|wav|x-m4a|m4a)$/;
  const voice = onCall({ secrets: [HA_URL, HA_TOKEN], timeoutSeconds: 60, memory: '512MiB' }, async (req) => {
    const t0 = Date.now(), ms = {};
    const house = req.auth ? fetchHouse() : null;   // HA states/areas while we work on the audio
    if (house) house.catch(() => {});
    const m = await getMember(req);
    if ((req.data || {}).ping) { if (house) await house.catch(() => {}); return { ok: true }; }   // warm-up only
    const chatRef = db.doc('app_chats/' + m.email);
    const chat = chatRef.get();
    const d = req.data || {};
    let text = '', heard = '';
    if (d.audio) {
      const mime = String(d.mime || '').split(';')[0].toLowerCase();
      if (!AUDIO_TYPES.test(mime)) throw new HttpsError('invalid-argument', 'פורמט הקלטה לא נתמך');
      const buf = Buffer.from(String(d.audio), 'base64');
      if (buf.byteLength < 1500) return { error: 'ההקלטה קצרה מדי 🎤' };
      if (buf.byteLength > MAX_AUDIO) return { error: 'ההקלטה ארוכה מדי. נסו משפט קצר.' };
      const ts = Date.now();
      const r = await speechToText(buf, mime, 'app ' + m.email.split('@')[0]);
      ms.stt = Date.now() - ts;
      if (r.error) return { error: r.error };
      text = heard = r.text;
    } else {
      text = String(d.text || '').trim().slice(0, 1000);
      if (!text) throw new HttpsError('invalid-argument', 'אין מה לשלוח');
    }
    const tc = Date.now();
    const r = await converse(m, text, chatRef, 'app', { chat, house });
    ms.converse = Date.now() - tc; ms.total = Date.now() - t0;
    console.log('voice timing', JSON.stringify(ms));
    return { heard, ...r };
  });

  // ---- the reminders screen in the app: add / update / cancel (reading is direct from Firestore, see rules) ----
  // data: { op: 'add', text, at (ms) } | { op: 'add', kind: 'action', entity_id, action, at } | { op: 'update', id, text?, at? } | { op: 'cancel', id }
  const reminderOps = onCall({ secrets: [HA_URL, HA_TOKEN], timeoutSeconds: 30 }, async (req) => {
    const m = await getMember(req);
    const d = req.data || {};
    if (d.op === 'add') {
      const v = await view(m);
      if (d.kind === 'action') return addAction(m, v, { entity_id: d.entity_id, action: d.action, atMs: d.at });
      return addReminder(m, v, { text: d.text, atMs: d.at });
    }
    if (d.op === 'update') return changeReminder(m, d.id, { text: d.text, atMs: d.at });
    if (d.op === 'cancel') return changeReminder(m, d.id, { cancel: true });
    throw new HttpsError('invalid-argument', 'unknown op');
  });

  return { whatsapp, voice, reminderOps };
};

module.exports.normPhone = normPhone;
module.exports.WA_TOKEN = WA_TOKEN;
