// ============================================================================
// shop-feed.js — keeps the website's two small public files up to date, from any
// signed-in VHM Inventory device that is open (staff or admin):
//   shop_public/stock   sizes in stock + weight guides, published codes only, no counts
//   shop_public/live    the last two lives, published codes only
// The website reads ONLY vhm-data shop_public/*; it never reads the staff project.
//
// Cost: every 5 minutes 1 read (catalog_meta) + the stock/guide snapshots this app already
// keeps; the live documents are read every 5 minutes, every minute while a live is running.
// Weights: with the live documents, 1 read of the host screen's edit list (published codes' lines only)
// + 1 read per published code whose KG changed; every published code once a day (kept on this device).
// A write happens only when the file really changed. With several devices open, the first
// one writes and the others see the same hash and skip; a device whose data is older is
// refused by the rules (each source time may only move forward), so devices never undo
// each other.
//
// Like shop-store.js it does not import Firebase: db.js hands it the Firestore functions,
// the emulator tests hand it the npm ones.
// ============================================================================

import { buildStockFeed, buildLiveFeed, FEED_VERSION, normCode, liveLogCode, entryWeights, weightsPlan, mergeGuides, listMaskPaths } from "./shop-feed-core.js";
import { decodeCatalog, sha256Hex } from "./shop-catalog.js";
import { SHOP } from "./shop-config.js";

// staff project, read-only here (the test copy points this one line at local files)
const KV = "https://firestore.googleapis.com/v1/projects/vhm-catalog/databases/(default)/documents/kv/";
const KV_KEY = "?key=AIzaSyDDQp5_gvuRdX0flKQ3gm3zXJM_SXWUJSE";

// A source time more than 1 hour ahead of this device means a wrong clock somewhere. Saving it would block
// every correct copy after it (the files only move forward), so it is not saved.
const FUTURE_MS = 60 * 60 * 1000;
const WEIGHTS_FULL_MS = 24 * 60 * 60 * 1000, WEIGHTS_LS = "vhminv_shop_weights_v1";
const isoT = v => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : ""; };
const isPermission = e => /permission|PERMISSION_DENIED|insufficient/i.test(`${e?.code || ""} ${e?.message || ""}`);

// Firestore REST typed value → plain JS
function plain(v) {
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
async function restKv(name) {
  const r = await fetch(KV + name + KV_KEY);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(name + " HTTP " + r.status);
  const doc = await r.json(), o = {};
  for (const [k, v] of Object.entries(doc.fields || {})) o[k] = plain(v);
  return o;
}
// kv/<name> with its server save time: { fields, t }, or null when it does not exist
async function restDoc(name, mask = []) {
  const r = await fetch(KV + name + KV_KEY + mask.map(m => "&mask.fieldPaths=" + encodeURIComponent(m)).join(""));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(name + " HTTP " + r.status);
  const doc = await r.json(), o = {};
  for (const [k, v] of Object.entries(doc.fields || {})) o[k] = plain(v);
  return { fields: o, t: doc.updateTime || "" };
}
// the KG typed on the host screen (see shop-feed-core.js)
export const weightSources = {
  async list(codes) {                           // kv/live_log_remote_edits → { t, marks: { CODE: time } }, published codes' lines only
    const d = await restDoc("live_log_remote_edits", listMaskPaths(codes) || []);
    const m = d && d.fields.data && typeof d.fields.data === "object" ? d.fields.data : {}, marks = {};
    for (const [k, v] of Object.entries(m)) if (normCode(k)) marks[normCode(k)] = String(v);
    return { t: d ? d.t : "", marks };
  },
  async entry(code) {                           // one code's entry → { w: weights | null (no entry), t }
    const name = "live_log:" + encodeURIComponent(liveLogCode(code));
    let d = await restDoc(name, ["data.code", "data.weights"]);   // ~1 KB instead of the whole entry
    if (d && (!d.fields.data || typeof d.fields.data !== "object")) d = await restDoc(name);   // old entries keep JSON text
    return d ? { w: entryWeights(d.fields.data), t: d.t } : { w: null, t: "" };
  },
};
const localStore = {
  load() { try { return JSON.parse(globalThis.localStorage?.getItem(WEIGHTS_LS) || "null"); } catch (e) { return null; } },
  save(v) { try { globalThis.localStorage?.setItem(WEIGHTS_LS, JSON.stringify(v)); } catch (e) {} },
};
// fn over items, at most n at a time; never throws: [{ ok, v | e }]
async function eachLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  const worker = async () => { while (i < items.length) { const k = i++; try { out[k] = { ok: true, v: await fn(items[k]) }; } catch (e) { out[k] = { ok: false, e }; } } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

// the two live documents as plain objects: shown = { codes: {…} }, last = live_last's data
export async function fetchLiveSources(get = restKv) {
  const [shownDoc, lastDoc] = await Promise.all([get("live_overlay_shown"), get("live_last")]);
  let last = lastDoc ? lastDoc.data : null;
  if (typeof last === "string") { try { last = JSON.parse(last); } catch (e) { last = null; } }
  return { shown: shownDoc && typeof shownDoc.codes === "object" ? { codes: shownDoc.codes } : { codes: {} }, last: last && typeof last === "object" ? last : null };
}

// fs = { doc, getDoc, setDoc, serverTimestamp }
export function createShopFeed(fs, db, { liveSources = fetchLiveSources, weights = weightSources, weightStore = localStore, fewLeft = SHOP.fewLeft, log = () => {}, now = () => Date.now() } = {}) {
  const ref = id => fs.doc(db, "shop_public", id);
  let cat = null, catHash = "", catRev = 0;
  const written = { stock: "", live: "" };       // hash this device last saw on the server
  let status = { stock: "", live: "", weights: "", error: "" };
  let wc = weightStore.load() || {}, wBusy = null; // the KG this device read: see weightsPlan()

  async function loadCatalog() {
    const m = await fs.getDoc(ref("catalog_meta"));
    if (!m.exists()) { cat = null; catHash = ""; catRev = 0; return null; }
    const meta = m.data();
    if (cat && meta.hash === catHash) return cat;
    const c = await fs.getDoc(ref("catalog"));
    if (!c.exists()) return cat;
    const decoded = await decodeCatalog(c.data());          // throws if broken: keep what we had
    cat = decoded; catHash = meta.hash; catRev = Number(meta.rev) || 0;
    return cat;
  }

  // write `data` to shop_public/<id> unless the server already has it or has newer sources
  async function save(id, data, src) {
    const text = JSON.stringify(data), hash = sha256Hex(text);
    if (written[id] === hash) return "same";
    if ([src.a, src.b].some(x => x && Date.parse(x) > Date.now() + FUTURE_MS)) { log(new Error(`${id}: source time ${src.a || src.b} is in the future; not saved (check the clock of the PC that copied it)`)); return "future"; }
    const cur = await fs.getDoc(ref(id));
    if (cur.exists()) {
      const d = cur.data();
      if (d.hash === hash) { written[id] = hash; return "same"; }
      if ((Number(d.src_cat) || 0) > catRev || String(d.src_a || "") > src.a || String(d.src_b || "") > src.b) return "older";
    }
    try {
      await fs.setDoc(ref(id), { v: FEED_VERSION, data: text, hash, src_cat: catRev, src_a: src.a, src_b: src.b, at: fs.serverTimestamp() });
    } catch (e) {
      if (isPermission(e)) return "refused";               // another device saved newer data at the same moment, or not signed in
      throw e;
    }
    written[id] = hash;
    return "saved";
  }

  // read the KG of published codes that changed on the host screen; true when the stock file may change
  function checkWeights(bundle) {
    if (wBusy) return wBusy;
    wBusy = (async () => {
      try {
        if (!(await loadCatalog())) return false;
        const codes = Object.keys(cat.products || {}).map(normCode).filter(Boolean);
        if (!codes.length) return false;
        const sig = await weights.list(codes), t = now();
        const plan = weightsPlan({ codes, cache: wc, sig, bundleAt: bundle?.at, now: t, fullMs: WEIGHTS_FULL_MS });
        const res = await eachLimit(plan.read, 6, c => weights.entry(c));
        const own = {}, published = new Set(codes);
        for (const [c, v] of Object.entries(wc.own || {})) if (!plan.full || published.has(c)) own[c] = v;   // a full read drops unpublished codes
        let failed = 0;
        res.forEach((r, i) => { if (r.ok) own[plan.read[i]] = r.v; else failed++; });
        const ok = !failed, bAt = isoT(bundle?.at), sigT = isoT(sig.t);
        const next = {
          own,
          marks: ok ? sig.marks : (wc.marks || {}),                    // a failed code is read again next time
          sigT: ok && sigT ? sigT : (wc.sigT || ""),
          bundleAt: ok && bAt ? bAt : (wc.bundleAt || ""),
          fullAt: ok && plan.full ? new Date(t).toISOString() : (wc.fullAt || ""),
        };
        if (failed) log(new Error(`weights: ${failed} of ${plan.read.length} codes not read`));
        status.weights = `${plan.full ? "all" : "changed"}: ${plan.read.length - failed}/${plan.read.length} read`;
        const changed = JSON.stringify(next) !== JSON.stringify(wc);
        if (changed) { wc = next; weightStore.save(wc); }
        return changed;
      } catch (e) { status.weights = "error"; status.error = "weights: " + e.message; log(e); return false; }
      finally { wBusy = null; }
    })();
    return wBusy;
  }

  async function syncStock({ snap, snapAt, guides }) {
    try {
      if (!(await loadCatalog())) return (status.stock = "nothing published");
      const f = buildStockFeed({ catalog: cat, snap, snapAt, guides: mergeGuides(guides, wc), fewLeft });
      return (status.stock = await save("stock", f.data, f.src));
    } catch (e) { status.error = "stock: " + e.message; log(e); return "error"; }
  }
  async function syncLive() {
    try {
      if (!(await loadCatalog())) return { result: (status.live = "nothing published"), latest: 0 };
      const { shown, last } = await liveSources();
      const f = buildLiveFeed({ catalog: cat, shown, last });
      return { result: (status.live = await save("live", f.data, f.src)), latest: Date.parse(f.src.a) || 0 };
    } catch (e) { status.error = "live: " + e.message; log(e); return { result: "error", latest: 0 }; }
  }

  // ---- running in the app
  let stockTimer = null, liveTimer = null, unsub = null, src = null, pending = null, running = false;
  const STOCK_MS = 5 * 60 * 1000, LIVE_IDLE_MS = 5 * 60 * 1000, LIVE_ON_MS = 60 * 1000, LIVE_ACTIVE_MS = 30 * 60 * 1000;
  function stockSoon() {                       // collect bursts of changes into one sync
    if (!running || pending) return;
    pending = setTimeout(async () => { pending = null; if (running) await syncStock(src()); }, 3000);
  }
  async function liveLoop() {
    if (!running) return;
    const { latest } = await syncLive();
    if (!running) return;
    if (await checkWeights(src?.()?.guides)) stockSoon();
    if (!running) return;
    liveTimer = setTimeout(liveLoop, latest && Date.now() - latest < LIVE_ACTIVE_MS ? LIVE_ON_MS : LIVE_IDLE_MS);
  }
  // sources() → { snap, snapAt, guides }; subscribe(fn) → unsubscribe, called when stock or guides change
  function start({ sources, subscribe }) {
    stop();
    running = true; src = sources;
    unsub = subscribe ? subscribe(stockSoon) : null;
    stockSoon();
    stockTimer = setInterval(stockSoon, STOCK_MS);
    liveTimer = setTimeout(liveLoop, 5000);
  }
  function stop() {
    running = false;
    clearInterval(stockTimer); clearTimeout(liveTimer); clearTimeout(pending);
    stockTimer = liveTimer = pending = null;
    if (unsub) { try { unsub(); } catch (e) {} unsub = null; }
  }
  // after Publish: the published list changed, so both files may change
  function refresh() { if (!running) return; stockSoon(); clearTimeout(liveTimer); liveTimer = setTimeout(liveLoop, 1000); }

  return { start, stop, refresh, syncStock, syncLive, checkWeights, loadCatalog, status: () => ({ ...status }) };
}
