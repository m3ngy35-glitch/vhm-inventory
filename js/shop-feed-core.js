// ============================================================================
// shop-feed-core.js — builds the two small public files the shop website reads
// (shop_public/stock and shop_public/live in vhm-data). Pure functions: no Firebase,
// no network, so tests run exactly this code. shop-feed.js does the reading/writing.
//
// Why: the website must never read the staff project where stock and live data are
// kept today. VHM Inventory (signed in) copies only what the website needs:
//   stock  published codes only; each colour + size in stock (1) or sold out (0); a
//          "few left" flag. NO counts, no unpublished code, no staff data.
//   guides the weight → size chart of published codes (weights only, no notes).
//   live   the codes of the last two lives, worked out from the send times, so it is
//          right whether or not staff press End live. Published codes only.
// ============================================================================

export const FEED_VERSION = 1;

const ZW = /[\u200B\u200C\u200D\u2060\uFEFF\u00AD]/g;
export const normCode = s => String(s == null ? "" : s).replace(ZW, "").trim().toUpperCase();
const normName = s => String(s || "").replace(ZW, "").replace(/\s+/g, " ").trim().toLowerCase();
export const normSize = s => { s = String(s || "").trim().toUpperCase(); return s === "XXL" ? "2XL" : s === "XXXL" ? "3XL" : s; };
const iso = v => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : ""; };

// ---------------------------------------------------------------- stock
// snap = the stock snapshot VHM Inventory already keeps (stock-sizes.js):
//   { byCode: Map(CODE → [{colour, size, qty, base}]), byBase: Map(BASE → rows) }
// The code itself, else old pants whose codes carry the waist (AA28 …) — same as stockRows().
export function rowsForKeys(snap, keys) {
  const out = [];
  if (!snap) return out;
  for (const k of keys || []) {
    const key = normCode(k);
    const rows = snap.byCode?.get(key) || snap.byBase?.get(key);
    if (rows) out.push(...rows);
  }
  return out;
}

// one product → { few, rows: [[colour, size, 1|0], …] }; equal colour + size rows are added up
export function stockEntry(rows, fewLeft) {
  const cells = new Map(); let total = 0;
  for (const r of rows) {
    const colour = String(r.colour == null ? "" : r.colour).trim().slice(0, 40);
    const size = normSize(String(r.size == null ? "" : r.size).slice(0, 12));
    const q = Math.max(0, Number(r.qty) || 0);
    total += q;
    const k = normName(colour) + "\u0001" + size;
    if (!cells.has(k)) cells.set(k, { colour, size, q: 0 });
    cells.get(k).q += q;
  }
  return { few: total > 0 && total <= fewLeft, rows: [...cells.values()].map(c => [c.colour, c.size, c.q > 0 ? 1 : 0]) };
}

// guides payload = kv/live_guides_v1 as VHM Inventory keeps it: { schema, version, at, guides: { CODE: { weights: { SIZE: "60-70" }, … } } }
export function guidesFor(payload, codes) {
  const src = payload && payload.guides && typeof payload.guides === "object" ? payload.guides : null;
  if (!src) return {};
  const byNorm = new Map(Object.entries(src).map(([k, v]) => [normCode(k), v]));
  const out = {};
  for (const code of codes) {
    const g = byNorm.get(normCode(code));
    if (!g || typeof g !== "object" || !g.weights || typeof g.weights !== "object") continue;
    const w = {};
    for (const [size, v] of Object.entries(g.weights)) {
      const s = normSize(String(size).slice(0, 12)), val = String(v == null ? "" : v).trim().slice(0, 20);
      if (s && val) w[s] = val;
    }
    if (Object.keys(w).length) out[code] = w;
  }
  return out;
}

// ---------------------------------------------------------------- weights typed on the host screen
// Each code's Live Log entry (kv/live_log:<CODE>) keeps the KG the team typed on the host screen:
// data.weights = { SIZE: "60-70" }. Live Log copies every entry into kv/live_guides_v1 only when
// End live is pressed. A team that runs lives from the overlay alone never presses it, so that copy
// stays at its last End live. VHM Inventory therefore also reads the entries of PUBLISHED codes.
// The host screen adds each code it saves to kv/live_log_remote_edits ({ CODE: time }) and End live
// empties that list, so one read of it shows which codes changed.
export const liveLogCode = code => normCode(code).replace(/\//g, "-");     // its id is "live_log:" + this

// The edit list only grows while End live isn't pressed (212 codes, 19 KB on 19 Dec), so only the lines of
// published codes are asked for (~50 bytes each). null = too many codes for one address: read it whole.
export const LIST_MASK_MAX = 300;
export function listMaskPaths(codes) {
  if (!codes || !codes.length || codes.length > LIST_MASK_MAX) return null;
  return codes.map(c => "data.`" + String(c).replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`");
}

// an entry's data (an object, or the JSON text some old entries hold) → its weights object ({} = none)
export function entryWeights(data) {
  if (typeof data === "string") { try { data = JSON.parse(data); } catch (e) { return {}; } }
  const w = data && typeof data === "object" ? data.weights : null;
  return w && typeof w === "object" && !Array.isArray(w) ? w : {};
}

// Which published codes to read now.
//   cache = what this device applied last: { own: { CODE: { w, t } }, marks, sigT, bundleAt, fullAt }
//           own[CODE].w = that code's weights, or null when it has no entry; t = the entry's save time
//   sig   = kv/live_log_remote_edits: { t: its update time, marks: { CODE: time } }
// Every published code is read again once a day, after End live replaced the combined copy, and when
// the list was emptied (End live): edits made in the Live Log page itself are not on the list.
export function weightsPlan({ codes, cache, sig, bundleAt, now, fullMs }) {
  const own = cache?.own || {}, seen = cache?.marks || {}, marks = sig?.marks || {}, pub = new Set(codes);
  const fullT = Date.parse(cache?.fullAt || "");
  const bAt = iso(bundleAt);
  const full = !Number.isFinite(fullT) || now - fullT >= fullMs || fullT > now + 60 * 60 * 1000
    || (!!bAt && bAt !== (cache?.bundleAt || ""))
    || Object.keys(seen).some(k => pub.has(k) && !(k in marks));   // only published codes' lines are read
  const read = full ? codes.slice() : codes.filter(c => !(c in own) || (c in marks && marks[c] !== seen[c]));
  return { full, read };
}

// The guides the stock file uses: a published code's own entry wins over the combined copy (an older
// copy of the same entries). A code with no entry keeps the copy's guide: a guide is never dropped
// because an entry could not be found.
//   at = the time for the "only forward" check: the newest of the combined copy and of the edit list this
//        device has applied, so it is the same on every device whatever codes are published.
export function mergeGuides(bundle, cache) {
  const guides = {}, bAt = iso(bundle?.at);
  for (const [k, v] of Object.entries(bundle?.guides && typeof bundle.guides === "object" ? bundle.guides : {})) {
    if (v && typeof v === "object") guides[normCode(k)] = { weights: v.weights, t: bAt };
  }
  for (const [k, v] of Object.entries(cache?.own || {})) {
    const c = normCode(k);
    if (v && v.w && typeof v.w === "object") guides[c] = { weights: v.w, t: iso(v.t) || bAt };
  }
  return { at: [bAt, iso(cache?.sigT)].sort().pop(), guides };
}

// newest time among the guides that are in the file (an entry without its own time has the copy's)
function guidesShownAt(payload, codes) {
  const src = payload && payload.guides && typeof payload.guides === "object" ? payload.guides : {};
  const byNorm = new Map(Object.entries(src).map(([k, v]) => [normCode(k), v]));
  let at = "";
  for (const code of codes) { const t = iso(byNorm.get(normCode(code))?.t) || iso(payload?.at); if (t > at) at = t; }
  return at;
}

// catalog = the PUBLISHED catalog (shop_public/catalog, decoded): products keyed by code.
// guides  = kv/live_guides_v1's payload, or mergeGuides(…) of it and the codes' own entries.
export function buildStockFeed({ catalog, snap, snapAt, guides, fewLeft }) {
  const codes = Object.keys(catalog?.products || {}).sort();
  let stock = null;
  if (snap) {
    stock = {};
    for (const code of codes) stock[code] = stockEntry(rowsForKeys(snap, catalog.products[code].stock_keys), fewLeft);
  }
  const g = guidesFor(guides, codes);
  return {
    // guides_at moves only when a published code's guide changed, so edits of other codes write nothing
    data: { v: FEED_VERSION, stock_at: snap ? iso(snapAt) : "", stock, guides_at: guidesShownAt(guides, Object.keys(g)), guides: g },
    src: { a: snap ? iso(snapAt) : "", b: iso(guides?.at) },
  };
}

// ---------------------------------------------------------------- live
// A code shown on live that is not itself published may be an old pants code with the waist
// on the end (AA28 → AA). Returns the published code or "".
export function publishedCode(products, code) {
  const c = normCode(code);
  if (Object.prototype.hasOwnProperty.call(products, c)) return c;
  const m = /^([A-Z]+)(\d{2})$/.exec(c);
  return m && +m[2] >= 26 && +m[2] <= 46 && Object.prototype.hasOwnProperty.call(products, m[1]) ? m[1] : "";
}

// shown = kv/live_overlay_shown: { codes: { CODE: { first, last, n } } } — the overlay adds every code it
//         sends to the stream; only End live empties it, so it can hold many lives.
// last  = kv/live_last.data: { startedAt, endedAt?, codes: [{ code, first }] } — written by End live.
// A live = sends less than gapMs apart. Returns the 2 newest lives that show a published code,
// newest first: [{ start, end, items: [{ code, at }] }] (items newest first, each code once).
export function liveRuns({ shown, last, products, gapMs = 90 * 60 * 1000 }) {
  const ev = [];
  const codes = shown && shown.codes && typeof shown.codes === "object" ? shown.codes : {};
  for (const [code, v] of Object.entries(codes)) {
    if (!v || typeof v !== "object") continue;
    const first = Date.parse(v.first), lastT = Date.parse(v.last) || first;
    if (!Number.isFinite(lastT)) continue;
    ev.push({ code, first: Number.isFinite(first) ? first : lastT, last: lastT });
  }
  ev.sort((a, b) => b.last - a.last);
  const runs = [];
  for (const e of ev) {
    const cur = runs[runs.length - 1];
    if (cur && cur.lo - e.last <= gapMs) { cur.ev.push(e); cur.lo = e.last; }
    else runs.push({ hi: e.last, lo: e.last, ev: [e] });
  }
  // shown-code runs: a code's own first send counts if it belongs to this live, else its last send
  const cand = runs.map(r => ({
    hi: r.hi,
    items: r.ev.map(e => ({ code: e.code, t: e.first >= r.lo - gapMs ? e.first : e.last })),
  }));
  // End live's record is one more live (it is usually emptied out of `shown` by then)
  if (last && Array.isArray(last.codes)) {
    const items = last.codes.map(c => ({ code: c && c.code, t: Date.parse(c && c.first) })).filter(x => x.code && Number.isFinite(x.t));
    if (items.length) cand.push({ hi: Math.max(...items.map(x => x.t), Date.parse(last.endedAt) || 0), items });
  }
  cand.sort((a, b) => b.hi - a.hi);
  // the same live in both sources (End live pressed but `shown` not emptied yet) → one live
  const merged = [];
  for (const c of cand) {
    const lo = Math.min(...c.items.map(x => x.t));
    const prev = merged[merged.length - 1];
    if (prev && prev.lo - c.hi <= gapMs) { prev.items.push(...c.items); prev.lo = Math.min(prev.lo, lo); }
    else merged.push({ hi: c.hi, lo, items: c.items.slice() });
  }
  const out = [];
  for (const r of merged) {
    const best = new Map();
    for (const it of r.items) {
      const code = publishedCode(products || {}, it.code);
      if (code && (!best.has(code) || it.t < best.get(code))) best.set(code, it.t);
    }
    if (!best.size) continue;                     // a live with no published code is not shown
    const items = [...best].sort((a, b) => b[1] - a[1]).map(([code, t]) => ({ code, at: new Date(t).toISOString() }));
    out.push({ start: new Date(Math.min(...best.values())).toISOString(), end: new Date(r.hi).toISOString(), items });
    if (out.length === 2) break;
  }
  return out;
}

export function buildLiveFeed({ catalog, shown, last }) {
  const runs = liveRuns({ shown, last, products: catalog?.products || {} });
  // newest live activity seen by this device: never goes backwards, even after End live empties `shown`
  let a = 0;
  for (const v of Object.values(shown?.codes || {})) a = Math.max(a, Date.parse(v?.last) || 0, Date.parse(v?.first) || 0);
  for (const c of last?.codes || []) a = Math.max(a, Date.parse(c?.first) || 0);
  a = Math.max(a, Date.parse(last?.endedAt) || 0);
  return { data: { v: FEED_VERSION, runs }, src: { a: a ? new Date(a).toISOString() : "", b: "" } };
}
