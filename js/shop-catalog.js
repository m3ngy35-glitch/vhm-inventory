// ============================================================================
// shop-catalog.js — VHM Shop logic with NO Firebase in it (so Node tests can run it).
//
//   parse / resolve pasted codes  → never guesses: unknown, archived, duplicate-code
//                                   ("ambiguous") and repeated codes are reported, not matched
//   membership edits              → add / remove / undo / move on an ordered id list, keeping
//                                   anyone else's changes (used inside Firestore transactions)
//   buildCatalog                  → the PUBLIC catalog, built from an explicit allowlist
//   validateCatalog               → checks every key, type, URL, slug and both directions
//                                   of every product ↔ category reference
//   diffCatalog / checkPublish    → the Publish preview and what blocks or needs a confirm
//   encode / decode / sha256 / firestoreDocBytes → what is written, and how big it really is
// ============================================================================

import { SHOP } from "./shop-config.js";

// ---------- codes ----------
// same cleaning as stock-sizes.js: invisible characters out, trimmed, capitals
export const normCode = s => (s ?? "").toString().replace(/[\u200B\u200C\u200D\u2060\uFEFF\u00AD]/g, "").trim().toUpperCase();

// "N500, n500\nN512 ; X1" → { codes: ["N500","N512","X1"], repeats: ["N500"] }
export function parseCodes(text) {
  const seen = new Set(), codes = [], repeats = [];
  for (const raw of (text || "").split(/[\s,;，、]+/)) {
    const c = normCode(raw);
    if (!c) continue;
    if (seen.has(c)) { if (!repeats.includes(c)) repeats.push(c); continue; }
    seen.add(c); codes.push(c);
  }
  return { codes, repeats };
}

// every product by its cleaned master code: { active: [...], archived: [...] }
export function indexByCode(products) {
  const m = new Map();
  for (const p of products || []) {
    const c = normCode(p.master_code);
    if (!c) continue;
    if (!m.has(c)) m.set(c, { active: [], archived: [] });
    m.get(c)[p.deleted ? "archived" : "active"].push(p);
  }
  return m;
}

// Pasted codes → what would happen. Exact code match only; nothing fuzzy, no prefixes.
export function resolveCodes(text, products, { inCategory = new Set() } = {}) {
  const { codes, repeats } = parseCodes(text);
  const byCode = indexByCode(products);
  const out = { add: [], already: [], unknown: [], archived: [], ambiguous: [], repeats };
  for (const code of codes) {
    const e = byCode.get(code);
    if (!e) out.unknown.push(code);
    else if (e.active.length > 1) out.ambiguous.push({ code, ids: e.active.map(p => p.id) });
    else if (e.active.length === 0) out.archived.push(code);
    else if (inCategory.has(e.active[0].id)) out.already.push(code);
    else out.add.push({ code, id: e.active[0].id });
  }
  return out;
}

// ---------- membership (ordered product id list inside a shop_categories doc) ----------
export function addIds(list, ids) {
  const next = [...(list || [])], have = new Set(next), added = [];
  for (const id of ids || []) if (id && !have.has(id)) { have.add(id); next.push(id); added.push(id); }
  return { list: next, added };
}
export function removeIds(list, ids) {
  const drop = new Set(ids || []), removed = [], next = [];
  (list || []).forEach((id, index) => { if (drop.has(id)) removed.push({ id, index }); else next.push(id); });
  return { list: next, removed };
}
// put removed ids back where they were; ids someone else re-added meanwhile are left alone
export function undoRemove(list, removed) {
  const next = [...(list || [])];
  for (const { id, index } of [...(removed || [])].sort((a, b) => a.index - b.index)) {
    if (next.includes(id)) continue;
    next.splice(Math.min(index, next.length), 0, id);
  }
  return next;
}
export const undoAdd = (list, addedIds) => removeIds(list, addedIds).list;
export function moveId(list, id, toIndex) {
  const next = (list || []).filter(x => x !== id);
  if (next.length === (list || []).length) return [...(list || [])];
  next.splice(Math.max(0, Math.min(toIndex, next.length)), 0, id);
  return next;
}

// ---------- text, price, colours, photos ----------
export function cleanText(s, max) {
  return (s ?? "").toString().replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
const money = n => "$" + (Number.isInteger(n) ? String(n) : n.toFixed(2));
// Owner 18 Dec: price is shown. A typed "Price shown" wins; otherwise the variant prices
// (one price → "$12", different prices → "$12" + price_from, the site says "from"). None → "".
export function priceInfo(product, override) {
  const typed = cleanText(override, SHOP.maxPriceText);
  if (typed) return { price: typed, price_from: false };
  const ps = (product?.variants || []).map(v => Number(v.price)).filter(n => Number.isFinite(n) && n > 0);
  if (!ps.length) return { price: "", price_from: false };
  const min = Math.min(...ps), max = Math.max(...ps);
  return { price: money(min), price_from: max > min };
}
const HEX6 = /^#[0-9a-f]{6}$/i;
export function colourList(product) {
  const seen = new Set(), out = [];
  for (const v of product?.variants || []) {
    const name = cleanText(v.color_name, 30);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name, hex: HEX6.test(v.color_hex || "") ? v.color_hex.toUpperCase() : "" });
  }
  return out.slice(0, 12);
}
// only https photos in VHM Inventory's own bucket, folder products/
export function isPhotoUrl(url) {
  if (typeof url !== "string" || url.length > 600 || /["'<>\s\\]/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.origin === SHOP.photoOrigin && u.pathname.startsWith(SHOP.photoBucketPath + "products%2F") && !u.username && !u.password;
  } catch (e) { return false; }
}
export function photoList(product) {
  return (product?.images || [])
    .map((img, i) => ({ url: img?.url, o: Number.isFinite(Number(img?.order)) ? Number(img.order) : 1e9 + i, i }))
    .sort((a, b) => a.o - b.o || a.i - b.i)
    .map(x => x.url).filter(isPhotoUrl).slice(0, SHOP.maxPhotos);
}

// ---------- category link names ----------
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export function slugify(s) {
  return (s || "").toString().toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SHOP.slugMax).replace(/-+$/, "");
}
export const validSlug = s => typeof s === "string" && s.length <= SHOP.slugMax && SLUG_RE.test(s);
// is this link name taken by ANOTHER category (now or before a rename, deleted ones included)?
export function slugTakenBy(categories, slug, selfId) {
  return (categories || []).find(c => c.id !== selfId && (c.slug === slug || (c.old_slugs || []).includes(slug))) || null;
}

// ---------- why a product is not on the site ----------
export const REASONS = {
  missing: "រកមិនឃើញក្នុង Inventory · Not in Inventory",
  archived: "បានលុបក្នុង Inventory · Archived in Inventory",
  hidden: "លាក់ពីវេបសាយ · Hidden from website",
  no_code: "គ្មានកូដ · No code",
  duplicate_code: "កូដស្ទួន · Same code on 2 products",
  no_photo: "គ្មានរូប · No photo",
  no_name: "គ្មានឈ្មោះ · No name",
  category_hidden: "ប្រភេទលាក់ · Only in hidden categories",
};
export const SORTS = ["newest", "manual", "stock"];

const tsMs = v => v == null ? 0 : typeof v === "number" ? v : typeof v.toMillis === "function" ? v.toMillis() : typeof v.__ts === "number" ? v.__ts : (Date.parse(v) || 0);
const natural = (a, b) => a.localeCompare(b, "en", { numeric: true });

// ---------- the PUBLIC catalog (explicit allowlist: nothing else can get in) ----------
export const ALLOW = {
  top: ["schema", "version", "published_at", "categories", "products"],
  category: ["id", "slug", "old_slugs", "km", "en", "cover", "show_home", "order", "sort", "codes"],
  product: ["code", "name", "km", "price", "price_from", "photos", "colours", "categories", "stock_keys", "updated"],
  colour: ["name", "hex"],
};

function publicProduct(p, item, code, photos) {
  const pr = priceInfo(p, item?.price);
  return {
    code,
    name: cleanText(p.name, SHOP.maxNameText),
    km: cleanText(item?.km, SHOP.maxNameText),
    price: pr.price,
    price_from: pr.price_from,
    photos,
    colours: colourList(p),
    categories: [],
    stock_keys: [code],            // same key stockRows() uses (master code; old pants by base)
    updated: "",
  };
}

// products: VHM Inventory's synced list (deleted ones included, so "archived" can be told apart)
// categories: shop_categories docs; items: shop_admin/items map { productId: { hidden, km, price } }
// prev: the catalog that is live now (decoded), for stable "updated" times
export function buildCatalog({ products, categories, items = {}, prev = null, now = new Date() }) {
  const byId = new Map((products || []).map(p => [p.id, p]));
  const byCode = indexByCode(products);
  const nowIso = new Date(now).toISOString();
  const status = new Map();          // productId → { code, cats: [catId], reasons: [], published }
  const report = { brokenRefs: [], repeatedIds: [], dupCodes: [] };

  const statusOf = pid => {
    if (status.has(pid)) return status.get(pid);
    const p = byId.get(pid), reasons = [];
    let code = "", photos = [];
    if (!p) reasons.push("missing");
    else {
      code = normCode(p.master_code);
      photos = photoList(p);
      if (p.deleted) reasons.push("archived");
      if (items[pid]?.hidden === true) reasons.push("hidden");
      if (!code) reasons.push("no_code");
      else if ((byCode.get(code)?.active.length || 0) > 1 && !p.deleted) reasons.push("duplicate_code");
      if (!cleanText(p.name, SHOP.maxNameText)) reasons.push("no_name");
      if (!photos.length) reasons.push("no_photo");
    }
    const st = { id: pid, code, photos, cats: [], visibleCats: [], reasons, published: false };
    status.set(pid, st);
    return st;
  };

  const liveCats = (categories || []).filter(c => !c.deleted);
  for (const cat of liveCats) {
    const seen = new Set();
    for (const pid of cat.product_ids || []) {
      if (seen.has(pid)) { report.repeatedIds.push({ cat: cat.id, id: pid }); continue; }
      seen.add(pid);
      const st = statusOf(pid);
      if (st.reasons.includes("missing")) { report.brokenRefs.push({ cat: cat.id, id: pid }); }
      st.cats.push(cat.id);
      if (cat.show === true) st.visibleCats.push(cat.id);
    }
  }
  for (const st of status.values()) {
    if (st.reasons.includes("duplicate_code") && st.visibleCats.length && !report.dupCodes.includes(st.code)) report.dupCodes.push(st.code);
    if (!st.reasons.length && !st.visibleCats.length && st.cats.length) st.reasons.push("category_hidden");
    st.published = !st.reasons.length && st.visibleCats.length > 0;
  }

  // products, in code order (so the JSON — and its hash — never depends on list order)
  const products_ = {};
  const pubIds = [...status.values()].filter(s => s.published).sort((a, b) => natural(a.code, b.code));
  for (const st of pubIds) products_[st.code] = publicProduct(byId.get(st.id), items[st.id], st.code, st.photos);

  const visible = liveCats.filter(c => c.show === true)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || natural(a.id, b.id));
  const cats = visible.map((c, i) => {
    let ids = [...new Set(c.product_ids || [])].filter(id => status.get(id)?.published);
    const sort = SORTS.includes(c.sort) ? c.sort : "manual";
    if (sort === "newest") {
      ids = ids.sort((a, b) => {
        const pa = byId.get(a), pb = byId.get(b);
        return (tsMs(pb.created_at) - tsMs(pa.created_at)) || natural(normCode(pb.master_code), normCode(pa.master_code));
      });
    }
    const codes = ids.map(id => status.get(id).code);
    codes.forEach(code => products_[code].categories.push(c.id));
    const first = codes.length ? products_[codes[0]].photos[0] : "";
    return {
      id: c.id,
      slug: validSlug(c.slug) ? c.slug : "",
      old_slugs: (c.old_slugs || []).filter(s => validSlug(s) && s !== c.slug),
      km: cleanText(c.km, 60),
      en: cleanText(c.en, 60),
      cover: isPhotoUrl(c.cover?.url) ? c.cover.url : (first || ""),
      show_home: c.show_home === true,
      order: i + 1,
      sort,
      codes,
    };
  });

  // "updated" = when this code's public content last changed (kept from the live catalog if not)
  for (const [code, p] of Object.entries(products_)) {
    const old = prev?.products?.[code];
    p.updated = old && sameProduct(old, p) ? old.updated : nowIso;
  }

  const catalog = { schema: SHOP.schema, version: SHOP.version, published_at: nowIso, categories: cats, products: products_ };
  return { catalog, status, report };
}

const withoutUpdated = p => { const { updated, ...rest } = p; return rest; };
const sameProduct = (a, b) => JSON.stringify(withoutUpdated(a)) === JSON.stringify(withoutUpdated(b));

// the part of a catalog its hash covers (not the publish time, so an unchanged re-publish has the same hash)
export const contentJson = cat => JSON.stringify({ schema: cat.schema, version: cat.version, categories: cat.categories, products: cat.products });

// ---------- checks ----------
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const FORBIDDEN_KEYS = /^(storage_location|sample_location|location|stock_quantity|updated_by|created_by|deleted|deleted_by|deleted_at|cost|tag_ids|pos_code|alternate_codes|variants|description|desc|notes?|cycle_.*|_comment|_never_include|_rules|email)$/i;
const CODE_RE = /^[A-Z0-9][A-Z0-9 ._\/+#-]{0,31}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function keysExactly(obj, allowed, where, errors) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) { errors.push(`${where}: not an object`); return false; }
  const keys = Object.keys(obj);
  for (const k of keys) if (!allowed.includes(k)) errors.push(`${where}: field "${k}" is not allowed`);
  for (const k of allowed) if (!(k in obj)) errors.push(`${where}: field "${k}" is missing`);
  return true;
}
const isStr = (v, max, { empty = true } = {}) => typeof v === "string" && v.length <= max && (empty || v.length > 0);

export function validateCatalog(cat) {
  const errors = [];
  if (!keysExactly(cat, ALLOW.top, "catalog", errors)) return errors;
  if (cat.schema !== SHOP.schema) errors.push("catalog: wrong schema");
  if (cat.version !== SHOP.version) errors.push("catalog: wrong version");
  if (!ISO_RE.test(cat.published_at || "")) errors.push("catalog: bad published_at");
  if (!Array.isArray(cat.categories)) { errors.push("catalog: categories is not a list"); return errors; }
  if (!cat.products || typeof cat.products !== "object" || Array.isArray(cat.products)) { errors.push("catalog: products is not a map"); return errors; }

  const slugs = new Map(), catIds = new Set();
  cat.categories.forEach((c, i) => {
    const w = `category ${c?.id || i}`;
    if (!keysExactly(c, ALLOW.category, w, errors)) return;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(c.id)) errors.push(`${w}: bad id`);
    if (catIds.has(c.id)) errors.push(`${w}: id used twice`);
    catIds.add(c.id);
    if (!validSlug(c.slug)) errors.push(`${w}: link name "${c.slug}" is not valid (a-z, 0-9, dashes)`);
    if (!Array.isArray(c.old_slugs) || c.old_slugs.some(s => !validSlug(s))) errors.push(`${w}: bad old link names`);
    for (const s of [c.slug, ...(c.old_slugs || [])]) {
      if (slugs.has(s) && slugs.get(s) !== c.id) errors.push(`${w}: link name "${s}" is also used by ${slugs.get(s)}`);
      slugs.set(s, c.id);
    }
    if (!isStr(c.km, 60, { empty: false })) errors.push(`${w}: Khmer name missing`);
    if (!isStr(c.en, 60)) errors.push(`${w}: bad English name`);
    if (c.cover !== "" && !isPhotoUrl(c.cover)) errors.push(`${w}: cover is not a VHM photo link`);
    if (typeof c.show_home !== "boolean") errors.push(`${w}: show_home must be true/false`);
    if (!Number.isInteger(c.order)) errors.push(`${w}: bad order`);
    if (!SORTS.includes(c.sort)) errors.push(`${w}: bad sort`);
    if (!Array.isArray(c.codes)) { errors.push(`${w}: codes is not a list`); return; }
    if (new Set(c.codes).size !== c.codes.length) errors.push(`${w}: a code is listed twice`);
    for (const code of c.codes) {
      const p = cat.products[code];
      if (!p) errors.push(`${w}: lists ${code}, which is not in products`);
      else if (!Array.isArray(p.categories) || !p.categories.includes(c.id)) errors.push(`${w}: lists ${code}, but ${code} does not list this category`);
    }
  });

  for (const [code, p] of Object.entries(cat.products)) {
    const w = `product ${code}`;
    if (!keysExactly(p, ALLOW.product, w, errors)) continue;
    if (p.code !== code || !CODE_RE.test(code)) errors.push(`${w}: bad code`);
    if (!isStr(p.name, SHOP.maxNameText, { empty: false })) errors.push(`${w}: name missing`);
    if (!isStr(p.km, SHOP.maxNameText)) errors.push(`${w}: bad Khmer name`);
    if (!isStr(p.price, SHOP.maxPriceText)) errors.push(`${w}: bad price`);
    if (typeof p.price_from !== "boolean") errors.push(`${w}: price_from must be true/false`);
    if (!Array.isArray(p.photos) || !p.photos.length || p.photos.length > SHOP.maxPhotos || p.photos.some(u => !isPhotoUrl(u))) errors.push(`${w}: photos must be 1–${SHOP.maxPhotos} VHM photo links`);
    if (!Array.isArray(p.colours)) errors.push(`${w}: colours is not a list`);
    else p.colours.forEach((c, i) => { if (keysExactly(c, ALLOW.colour, `${w} colour ${i + 1}`, errors) && (!isStr(c.name, 30, { empty: false }) || !(c.hex === "" || HEX6.test(c.hex)))) errors.push(`${w}: bad colour ${i + 1}`); });
    if (!Array.isArray(p.categories) || !p.categories.length) errors.push(`${w}: in no category`);
    else for (const id of p.categories) {
      const c = cat.categories.find(x => x?.id === id);
      if (!c) errors.push(`${w}: lists category ${id}, which is not in the catalog`);
      else if (!c.codes?.includes(code)) errors.push(`${w}: lists category ${id}, but that category does not list ${code}`);
    }
    if (!Array.isArray(p.stock_keys) || !p.stock_keys.length || p.stock_keys.some(k => !CODE_RE.test(k))) errors.push(`${w}: bad stock_keys`);
    if (!ISO_RE.test(p.updated || "")) errors.push(`${w}: bad updated time`);
  }

  // belt and braces: walk every key and look for an email anywhere in the text
  const walk = (v, path) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_KEYS.test(k)) errors.push(`${path}.${k}: private field name`);
      walk(x, `${path}.${k}`);
    }
  };
  walk(cat, "catalog");
  if (EMAIL_RE.test(JSON.stringify(cat))) errors.push("catalog: contains an email address");
  return errors;
}

// ---------- Publish preview: what changes, by code ----------
export function diffCatalog(prev, next) {
  const pp = prev?.products || {}, np = next?.products || {};
  const added = Object.keys(np).filter(c => !(c in pp)).sort(natural);
  const removed = Object.keys(pp).filter(c => !(c in np)).sort(natural);
  const changed = [];
  for (const code of Object.keys(np)) {
    if (!(code in pp)) continue;
    const fields = ALLOW.product.filter(k => k !== "updated" && k !== "categories" && JSON.stringify(pp[code][k]) !== JSON.stringify(np[code][k]));
    if (fields.length) changed.push({ code, fields });
  }
  changed.sort((a, b) => natural(a.code, b.code));
  const pc = new Map((prev?.categories || []).map(c => [c.id, c])), nc = new Map((next?.categories || []).map(c => [c.id, c]));
  const categories = [];
  for (const [id, c] of nc) {
    const o = pc.get(id);
    if (!o) { categories.push({ id, km: c.km, kind: "added", added: [...c.codes], removed: [], fields: [] }); continue; }
    const fields = ALLOW.category.filter(k => k !== "codes" && JSON.stringify(o[k]) !== JSON.stringify(c[k]));
    const add = c.codes.filter(x => !o.codes.includes(x)), rem = o.codes.filter(x => !c.codes.includes(x));
    const common = c.codes.filter(x => o.codes.includes(x)), oldCommon = o.codes.filter(x => c.codes.includes(x));
    const reordered = JSON.stringify(common) !== JSON.stringify(oldCommon);
    if (fields.length || add.length || rem.length || reordered) categories.push({ id, km: c.km, kind: "changed", added: add, removed: rem, reordered, fields });
  }
  for (const [id, o] of pc) if (!nc.has(id)) categories.push({ id, km: o.km, kind: "removed", added: [], removed: [...o.codes], fields: [] });
  const count = added.length + removed.length + changed.length + categories.length;
  return { added, removed, changed, categories, count };
}

// What stops a Publish, what needs an extra "yes", and what is only a warning.
export function checkPublish({ built, prev, synced, bytes }) {
  const blocks = [], confirms = [], warnings = [];
  const n = Object.keys(built.catalog.products).length, prevN = Object.keys(prev?.products || {}).length;
  if (!synced) blocks.push("ទំនិញកំពុងផ្ទុក · Products are still loading — wait until the list has finished syncing.");
  if (built.report.dupCodes.length) blocks.push(`កូដស្ទួន · The same code is on 2 products: ${built.report.dupCodes.join(", ")}. Fix the codes in Inventory first.`);
  const errors = validateCatalog(built.catalog);
  if (errors.length) blocks.push(`ទិន្នន័យមិនត្រឹមត្រូវ · Invalid data: ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? ` (+${errors.length - 5} more)` : ""}`);
  if (bytes > SHOP.blockAtBytes) blocks.push(`ធំពេក · Catalog too big (${bytes.toLocaleString()} bytes; limit ${SHOP.blockAtBytes.toLocaleString()}). Take some codes off.`);
  const d = diffCatalog(prev, built.catalog);
  if (n === 0) confirms.push("វេបសាយនឹងទទេ · The website will show NO products.");
  if (prevN && d.removed.length >= SHOP.massRemovalMin && d.removed.length >= SHOP.massRemovalShare * prevN) confirms.push(`ដកចេញច្រើន · ${d.removed.length} of ${prevN} codes will leave the website.`);
  if (n > SHOP.launchMaxCodes) warnings.push(`${n} codes — more than the launch size (${SHOP.launchMaxCodes}). The page gets heavier.`);
  if (built.report.brokenRefs.length) warnings.push(`${built.report.brokenRefs.length} product(s) in a category no longer exist in Inventory (left out).`);
  return { blocks, confirms, warnings, diff: d, errors, count: n };
}

// ---------- hashing, gzip+base64, Firestore size ----------
const enc = new TextEncoder();
export const utf8Len = s => enc.encode(s).length;

// SHA-256 in plain JS (same result everywhere: https, file://, Node)
const K256 = new Uint32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
export function sha256Hex(str) {
  const msg = enc.encode(str), len = msg.length, total = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total); buf.set(msg); buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(len / 0x20000000)); dv.setUint32(total - 4, (len * 8) >>> 0);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]), W = new Uint32Array(64);
  const r = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) W[i] = (W[i - 16] + (r(W[i - 15], 7) ^ r(W[i - 15], 18) ^ (W[i - 15] >>> 3)) + W[i - 7] + (r(W[i - 2], 17) ^ r(W[i - 2], 19) ^ (W[i - 2] >>> 10))) >>> 0;
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + W[i]) >>> 0;
      const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  return [...H].map(v => v.toString(16).padStart(8, "0")).join("");
}

function bytesToB64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
export async function gzipB64(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return bytesToB64(new Uint8Array(await new Response(stream).arrayBuffer()));
}
export async function gunzipB64(b64) {
  const bin = atob(b64), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

// Firestore's own document size rules (firebase.google.com/docs/firestore/storage-size):
// string = UTF-8 bytes + 1, number/timestamp = 8, boolean/null = 1, map/array = sum of entries,
// field name = UTF-8 bytes + 1, document name = Σ(segment bytes + 1) + 16, + 32 per document.
export function valueBytes(v) {
  if (v === null || v === undefined || typeof v === "boolean") return 1;
  if (typeof v === "number" || v instanceof Date || (v && (typeof v.toMillis === "function" || v.__serverTimestamp))) return 8;
  if (typeof v === "string") return utf8Len(v) + 1;
  if (Array.isArray(v)) return v.reduce((s, x) => s + valueBytes(x), 0);
  if (typeof v === "object") return Object.entries(v).reduce((s, [k, x]) => s + utf8Len(k) + 1 + valueBytes(x), 0);
  return 8;
}
export function firestoreDocBytes(path, fields) {
  const name = path.split("/").reduce((s, seg) => s + utf8Len(seg) + 1, 0) + 16;
  return name + valueBytes(fields) + 32;
}

// The two public docs, exactly as they will be written (time fields are filled by the caller).
export async function encodeCatalog(catalog, { rev, publishId }) {
  const json = JSON.stringify(catalog), hash = sha256Hex(contentJson(catalog));
  const data = await gzipB64(json);
  const count = Object.keys(catalog.products).length;
  const common = { schema: SHOP.schema, version: SHOP.version, hash, rev, count, publish_id: publishId };
  const catalogDoc = { ...common, data, json_bytes: utf8Len(json) };
  const bytes = firestoreDocBytes("shop_public/catalog", { ...catalogDoc, at: new Date() });
  const metaDoc = { ...common, cats: catalog.categories.length, bytes };
  return { catalogDoc, metaDoc, bytes, hash, jsonBytes: utf8Len(json), gzB64Bytes: data.length };
}

// Read side (admin "what is live", tests, and the same steps the website takes):
// decode → schema → hash → count; anything wrong = throw (the caller keeps what it had).
export async function decodeCatalog(doc) {
  if (!doc || typeof doc.data !== "string") throw new Error("catalog: no data");
  const catalog = JSON.parse(await gunzipB64(doc.data));
  if (catalog?.schema !== SHOP.schema || catalog?.version !== SHOP.version) throw new Error("catalog: wrong schema/version");
  if (sha256Hex(contentJson(catalog)) !== doc.hash) throw new Error("catalog: hash does not match");
  if (Object.keys(catalog.products || {}).length !== doc.count) throw new Error("catalog: count does not match");
  return catalog;
}
