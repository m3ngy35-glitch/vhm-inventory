// ============================================================================
// live-feed.js — the last live from VHM Live Log, for the 📍 Scan tab's
// "Put back" list.
//
// Live Log (live.html, vhm-catalog project) has ⏺ Start live / ⏹ End live.
// While live, the codes sent to OBS / copied are kept on that computer; End live
// atomically publishes kv/live_last (+ kv/live_session:<id> as history), shaped
//   { id, startedAt, endedAt, by, codes: [...], guideChanges: { CODE: guide } }
//
// VHM Overlay also saves every code the moment it is put on stream, in
// kv/live_overlay_shown  { codes: { CODE: { first, last, n } } }  — nobody has to
// press Start / End live. The newest day in it is the "last live" here, unless
// Live Log sent a newer one; both on the same day are joined. End live moves the
// overlay's list into live_last and empties it.
//
// This file reads both with the same public read access the phone relay uses.
// Cost: 2 reads when the Scan tab opens and every 5 minutes while it is on
// screen; both are kept on the device.
// ============================================================================

const kvUrl = id => `https://firestore.googleapis.com/v1/projects/vhm-catalog/databases/(default)/documents/kv/${id}?key=AIzaSyDDQp5_gvuRdX0flKQ3gm3zXJM_SXWUJSE`;
const LS = "vhminv_live_last_v1", LS_DAYS = "vhminv_overlay_days_v1";
const norm = s => (s || "").toString().replace(/[​⁠﻿­]/g, "").trim().toUpperCase();

let sent = null;     // kv/live_last: the last live sent by Live Log
let days = [];       // the overlay's codes, one entry per day, oldest first
let last = null, err = "", checking = null;
try { sent = JSON.parse(localStorage.getItem(LS) || "null"); } catch (e) {}
try { days = JSON.parse(localStorage.getItem(LS_DAYS) || "[]") || []; } catch (e) {}
last = pickLast(sent, days);
const listeners = new Set();
export const onLive = fn => { listeners.add(fn); return () => listeners.delete(fn); };
export const liveLast = () => last;
export const liveError = () => err;
// Each code sits on the day it was LAST shown (the overlay keeps one time per code),
// so days before the newest one can miss codes that were shown again later.
export const overlayDays = () => days;

function dayOf(t) { const d = new Date(t), p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }

export function daysFromOverlay(codes) {
  const by = new Map();
  for (const [k, v] of Object.entries(codes || {})) {
    const code = norm(k), end = v && v.last;
    if (!code || !end || isNaN(new Date(end))) continue;
    const day = dayOf(end), sameDay = v.first && dayOf(v.first) === day;
    if (!by.has(day)) by.set(day, []);
    by.get(day).push({ code, first: sameDay ? v.first : end, last: end, n: sameDay ? Number(v.n) || 1 : 1 });
  }
  return [...by.keys()].sort().map(day => {
    const list = by.get(day).sort((a, b) => a.first.localeCompare(b.first));
    return { id: `overlay_${day}`, day, startedAt: list[0].first, endedAt: list.reduce((m, c) => (c.last > m ? c.last : m), ""), by: "", codes: list };
  });
}

// End live sends everything the overlay had saved, also from days before that live
// when End was not pressed for a while: keep only the codes of that live.
function onlyThatLive(rec) {
  const from = dayOf(rec.startedAt), dated = rec.codes.filter(c => c.last);
  const keep = rec.codes.filter(c => !c.last || dayOf(c.last) >= from);
  if (keep.length || !dated.length) return { ...rec, codes: keep };
  const newest = dated.map(c => dayOf(c.last)).sort().pop(), list = dated.filter(c => dayOf(c.last) === newest);
  return { ...rec, startedAt: list.map(c => c.last).sort()[0], codes: list };
}

export function pickLast(rec, overlay) {
  const o = overlay && overlay[overlay.length - 1];
  const r = rec && Array.isArray(rec.codes) ? onlyThatLive(rec) : null;
  if (!o || !r) return r || o || null;
  if (dayOf(r.startedAt) === o.day) {              // End live, then more codes the same day
    const by = new Map(r.codes.map(c => [norm(c.code), { ...c }]));
    for (const c of o.codes) {
      const x = by.get(c.code);
      if (!x) by.set(c.code, c);
      else { if (c.first < x.first) x.first = c.first; if (c.last > x.last) x.last = c.last; }
    }
    return { ...r, startedAt: o.startedAt < r.startedAt ? o.startedAt : r.startedAt, endedAt: o.endedAt > (r.endedAt || "") ? o.endedAt : r.endedAt, codes: [...by.values()] };
  }
  return o.endedAt > (r.endedAt || r.startedAt) ? o : r;
}

// Firestore REST typed value → plain JS
export function plain(v) {
  if (!v || typeof v !== "object") return v;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(plain);
  if ("mapValue" in v) { const o = {}; for (const [k, x] of Object.entries(v.mapValue.fields || {})) o[k] = plain(x); return o; }
  return null;
}

async function getDoc(id) {
  const r = await fetch(kvUrl(id));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

async function readSent() {
  const doc = await getDoc("live_last");
  if (!doc) return;
  let data = plain(doc.fields?.data);
  if (typeof data === "string") { try { data = JSON.parse(data); } catch (e) {} }
  if (!data || !data.id || !Array.isArray(data.codes)) throw new Error("unexpected live record");
  sent = data;
  try { localStorage.setItem(LS, JSON.stringify(sent)); } catch (e) {}
}

async function readOverlay() {
  const doc = await getDoc("live_overlay_shown");
  days = daysFromOverlay(plain(doc?.fields?.codes));
  try { localStorage.setItem(LS_DAYS, JSON.stringify(days)); } catch (e) {}
}

export function checkLive() {
  if (checking) return checking;
  checking = (async () => {
    try {
      const failed = (await Promise.allSettled([readSent(), readOverlay()])).find(x => x.status === "rejected");
      last = pickLast(sent, days);
      err = failed ? "Last live not updated: " + failed.reason.message
        : last ? "" : "No live yet — codes appear here when they are put on the VHM Overlay";
    }
    finally { checking = null; listeners.forEach(f => { try { f(); } catch (e) { console.error(e); } }); }
  })();
  return checking;
}

// The shown entry for a VHM product: its master code, or old pants saved as one
// product (JC) whose live code carried the waist (JC29).
export function shownEntry(product) {
  if (!last || !product) return null;
  const mc = norm(product.master_code);
  for (const c of last.codes) {
    const code = norm(c.code);
    if (code === mc) return c;
    const m = /^([A-Z]+)(\d{2})$/.exec(code);
    if (m && m[1] === mc && +m[2] >= 26 && +m[2] <= 46) return c;
  }
  return null;
}

// Shown in the last live and not scanned anywhere since that live started = still
// out in the Live Room (same rule as the 📍 Scan tab's "Put back" list).
export function liveOutOf(product) {
  const L = last, e = L && shownEntry(product);
  if (!e) return null;
  if (product.cycle_at && new Date(product.cycle_at) >= new Date(L.startedAt) && product.cycle_stage !== "LIVE") return null;
  return { ...e, liveId: L.id };
}
