// ============================================================================
// shop-tab.js — 🛍 Shop: the screens admins use to choose what the website shows.
//
//   A1  Categories            list, order, show/hide, new, edit, delete (manager PIN, soft)
//   A2  Products in a category  search, tick, paste codes (preview first), remove, drag order, Undo
//   A4  Edit category          names, link name (old links keep working), cover, home, sort
//   ★   Publish               preview by code → blocks / confirms → one transaction; Restore previous
//   A3  "On the shop" box      inside the product editor (renderShopBox)
//
// Nothing here changes a product, photo or stock record: shop data lives in shop_categories,
// shop_admin/items and shop_public. Customers see changes only after Publish.
// Every value from data is escaped before it goes into HTML.
// ============================================================================

import { shop, productsSynced, shopFeed } from "./db.js";
import { SHOP } from "./shop-config.js";
import { buildCatalog, diffCatalog, checkPublish, resolveCodes, normCode, REASONS, slugify, validSlug, slugTakenBy, photoList, priceInfo, encodeCatalog, moveId, contentJson, sha256Hex, validateCatalog } from "./shop-catalog.js";
import { stockRows, sizesLoaded, sizeTotals, onSizes } from "./stock-sizes.js";
import { toast, escapeHtml as esc, confirmDialog, undoToast } from "./ui-components.js";
import { askPin } from "./category-tag-manager.js";

// ======================= shared shop data (one set of listeners for every screen) =======================
const D = {
  cats: [], catsLoaded: false, catsErr: "",
  items: {}, itemsRev: 0, admin: null,          // admin: null = still checking, then true / false (server decides)
  live: { meta: null, catalog: null }, liveErr: "", liveLoaded: false,
  started: false, unsub: [], listeners: new Set(),
};
let getAllProducts = () => [];
export const registerShopProducts = fn => { getAllProducts = fn; };
const emit = () => D.listeners.forEach(f => { try { f(); } catch (e) { console.error(e); } });
const onData = fn => { D.listeners.add(fn); return () => D.listeners.delete(fn); };

function startData() {
  if (D.started) return;
  D.started = true;
  D.unsub.push(shop.watchCategories(list => { D.cats = list; D.catsLoaded = true; D.catsErr = ""; emit(); }, e => { D.catsErr = e.message; emit(); }));
  D.unsub.push(shop.watchItems(x => { D.admin = x.admin; D.items = x.items; D.itemsRev = x.rev; emit(); }, e => { D.catsErr = e.message; emit(); }));
  D.unsub.push(onSizes(() => emit()));
  refreshLive();
}
export function stopShopData() {
  D.unsub.forEach(u => { try { u(); } catch (e) {} });
  Object.assign(D, { cats: [], catsLoaded: false, items: {}, itemsRev: 0, admin: null, live: { meta: null, catalog: null }, liveLoaded: false, started: false, unsub: [] });
}

const LS_LIVE = "vhminv_shop_live_v1";
// fresh = skip this device's copy (Publish and Restore always read the server)
async function refreshLive(fresh = false) {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(LS_LIVE) || "null"); } catch (e) {}
  // a damaged copy on this device is dropped, never used: its hash and shape must still check out
  try { if (cached && (fresh || !cached.catalog || sha256Hex(contentJson(cached.catalog)) !== cached.hash || validateCatalog(cached.catalog).length)) cached = null; } catch (e) { cached = null; }
  try {
    const r = await shop.readLive(cached);
    D.live = { meta: r.meta, catalog: r.catalog }; D.liveErr = ""; D.liveLoaded = true;
    if (r.catalog && !r.fromCache) { try { localStorage.setItem(LS_LIVE, JSON.stringify({ hash: r.meta.hash, catalog: r.catalog })); } catch (e) {} }
  } catch (e) {
    D.liveErr = "Can't read what is on the website now: " + e.message; D.liveLoaded = true;   // keep the old copy
  }
  emit();
}

// ======================= helpers =======================
const catById = id => D.cats.find(c => c.id === id);
const liveCats = () => D.cats.filter(c => !c.deleted).sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || a.id.localeCompare(b.id));
const productById = id => getAllProducts().find(p => p.id === id);
const thumb = p => { const u = p?.images?.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0]?.url; return u ? `<img src="${esc(u)}" alt="" loading="lazy" decoding="async" />` : `<span class="shop-nothumb">—</span>`; };
const tsDate = v => !v ? null : typeof v.toDate === "function" ? v.toDate() : typeof v === "number" ? new Date(v) : new Date(v);
const pad = n => String(n).padStart(2, "0");
const fmtWhen = v => { const d = tsDate(v); return d && !isNaN(d) ? `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}` : "—"; };
const randId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const plural = (n, w) => `${n} ${n === 1 ? w : w === "category" ? "categories" : w + "s"}`;
function ask(message, opts) {
  const p = confirmDialog(message, opts);
  const box = [...document.querySelectorAll(".modal-overlay")].pop()?.querySelector(".modal-body p");
  if (box) box.style.whiteSpace = "pre-line";
  return p;
}

function inStock(p) {
  if (!sizesLoaded()) return null;
  const rows = stockRows(p);
  if (!rows) return { total: 0, sizes: [], none: true };
  const totals = sizeTotals(rows);
  return { total: totals.reduce((s, [, q]) => s + Math.max(0, q), 0), sizes: totals.filter(([, q]) => q > 0).map(([s]) => s) };
}
function stockText(p) {
  const s = inStock(p);
  if (!s) return `<span class="shop-stock-unknown">Stock not loaded · មិនទាន់ដឹងស្តុក</span>`;
  if (s.none) return `<span class="shop-stock shop-stock-out">No Vrich stock · អស់ស្តុក</span>`;
  if (!s.total) return `<span class="shop-stock shop-stock-out">Sold out · អស់ស្តុក — hidden on the site until restock</span>`;
  return `<span class="shop-stock">${esc(s.sizes.join(" "))} · ${s.total} pcs</span>`;
}

// keep what someone is typing when a screen redraws (inputs marked data-keep)
function patchHtml(el, html) {
  const keep = {}; let focusKey = null, a0 = null, a1 = null;
  el.querySelectorAll("[data-keep]").forEach(i => { if (i.value !== (i.dataset.saved ?? "")) keep[i.dataset.keep] = i.value; });
  const act = document.activeElement;
  if (act && el.contains(act) && act.dataset?.keep) { focusKey = act.dataset.keep; try { a0 = act.selectionStart; a1 = act.selectionEnd; } catch (e) {} }
  el.innerHTML = html;
  el.querySelectorAll("[data-keep]").forEach(i => { if (i.dataset.keep in keep) i.value = keep[i.dataset.keep]; });
  if (focusKey) { const f = [...el.querySelectorAll("[data-keep]")].find(i => i.dataset.keep === focusKey); if (f) { f.focus(); try { f.setSelectionRange(a0, a1); } catch (e) {} } }
}

// ---------- Saving / Saved / Failed / Conflict (shown only after the server answered) ----------
function friendly(e) {
  if (e?.conflict) return e.message;
  if (/permission|PERMISSION_DENIED|insufficient/i.test(`${e?.code} ${e?.message}`)) return "Only the shop admin account can change the shop · មានតែគណនីអ្នកគ្រប់គ្រងវេបសាយ";
  if (/unavailable|network|offline|deadline/i.test(`${e?.code} ${e?.message}`)) return "No connection — nothing was saved. Try again. · គ្មានអ៊ីនធឺណិត";
  return e?.message || String(e);
}
function saveLine(el, { onReload } = {}) {
  const busy = new Set();
  const set = (kind, text, retry) => {
    if (!el) return;
    el.className = `shop-save shop-save-${kind}`;
    el.innerHTML = `<span></span>${retry ? `<button type="button" class="btn btn-secondary shop-retry">Retry · ម្តងទៀត</button>` : ""}${kind === "conflict" ? `<button type="button" class="btn btn-secondary shop-reload">Reload · ផ្ទុកឡើងវិញ</button>` : ""}`;
    el.querySelector("span").textContent = text;
    if (retry) el.querySelector(".shop-retry").onclick = retry;
    const rl = el.querySelector(".shop-reload"); if (rl) rl.onclick = () => { if (onReload) return onReload(); refreshLive(); emit(); set("idle", ""); };
    if (kind === "saved") setTimeout(() => { if (el.classList.contains("shop-save-saved")) set("idle", ""); }, 4000);
  };
  // run one action: no double click, "Saved" only after the server accepted it, failures keep a Retry
  async function run(label, fn) {
    if (busy.has(label)) return { ok: false, busy: true };
    busy.add(label); set("saving", `${label} — saving… · កំពុងរក្សាទុក`);
    try { const value = await fn(); set("saved", `✓ ${label} — saved · បានរក្សាទុក`); return { ok: true, value }; }
    catch (e) {
      console.warn(label, e);
      if (e?.conflict) set("conflict", `⚠ ${label}: ${e.message}`);
      // Retry only helps when the connection failed; a refused or invalid change needs fixing first
      else set("failed", `✗ ${label}: ${friendly(e)}`, /unavailable|network|offline|deadline|timeout|failed to fetch/i.test(`${e?.code} ${e?.message}`) ? () => run(label, fn) : null);
      return { ok: false, error: e };
    } finally { busy.delete(label); }
  }
  set("idle", "");
  return { run, set };
}

// small modal with HTML body; returns { el, close }
function modal(title, bodyHtml, footHtml, { wide = false, onClose } = {}) {
  const ov = document.createElement("div");
  ov.className = "modal-overlay";
  ov.innerHTML = `<div class="modal ${wide ? "modal-lg" : ""} shop-modal"><div class="modal-header"><h2></h2><button class="btn-icon modal-close" title="Close">&times;</button></div><div class="modal-body">${bodyHtml}</div><div class="modal-footer">${footHtml}</div></div>`;
  ov.querySelector("h2").textContent = title;
  document.body.appendChild(ov);
  const close = () => { ov.remove(); onClose?.(); };
  ov.querySelectorAll(".modal-close").forEach(b => b.onclick = close);
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
  return { el: ov, close };
}

// drag rows to reorder (desktop); ↑ ↓ buttons do the same on phones
function wireDrag(listEl, onMove) {
  let dragId = null;
  listEl.querySelectorAll("[data-drag]").forEach(row => {
    row.addEventListener("dragstart", e => { dragId = row.dataset.drag; row.classList.add("shop-dragging"); e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", dragId); } catch (x) {} });
    row.addEventListener("dragend", () => { row.classList.remove("shop-dragging"); dragId = null; });
    row.addEventListener("dragover", e => { if (dragId) { e.preventDefault(); row.classList.add("shop-dragover"); } });
    row.addEventListener("dragleave", () => row.classList.remove("shop-dragover"));
    row.addEventListener("drop", e => {
      e.preventDefault(); row.classList.remove("shop-dragover");
      const ids = [...listEl.querySelectorAll("[data-drag]")].map(r => r.dataset.drag);
      if (dragId && dragId !== row.dataset.drag) onMove(dragId, ids.indexOf(row.dataset.drag));
    });
  });
}

// the draft (what Publish would put on the site), rebuilt when anything changes
let draftCache = { key: "", built: null };
function draft() {
  const products = getAllProducts();
  const key = `${products.length}|${products.reduce((m, p) => Math.max(m, p.updated_at?.toMillis?.() || 0), 0)}|${D.cats.map(c => `${c.id}:${c.rev}`).join(",")}|${D.itemsRev}|${D.live.meta?.hash || ""}`;
  if (draftCache.key !== key) draftCache = { key, built: buildCatalog({ products, categories: D.cats, items: D.items, prev: D.live.catalog }) };
  return draftCache.built;
}
const liveCodesOf = catId => D.live.catalog?.categories?.find(c => c.id === catId)?.codes || [];

// one product's place on the site, in words
function statusChips(pid, cat, built) {
  const st = built.status.get(pid), out = [];
  if (!st) return "";
  if (st.reasons.length) st.reasons.filter(r => r !== "category_hidden").forEach(r => out.push(`<span class="shop-chip shop-chip-hidden">${esc(REASONS[r] || r)}</span>`));
  if (cat && cat.show !== true) out.push(`<span class="shop-chip shop-chip-hidden">${esc(REASONS.category_hidden)}</span>`);
  if (cat) {
    const isLive = st.code && liveCodesOf(cat.id).includes(st.code);
    const willBe = st.code && built.catalog.categories.find(c => c.id === cat.id)?.codes.includes(st.code);
    if (willBe && isLive) out.push(`<span class="shop-chip shop-chip-live">លើវេបសាយ · Live</span>`);
    else if (willBe) out.push(`<span class="shop-chip shop-chip-draft">រង់ចាំផ្សាយ · Waiting for Publish</span>`);
    else if (isLive) out.push(`<span class="shop-chip shop-chip-draft">ចេញពេលផ្សាយ · Leaves at Publish</span>`);
  }
  return out.join("");
}

// ======================= the Shop tab =======================
export function initShopTab(container, { getProducts, onProducts, editProduct }) {
  registerShopProducts(getProducts);
  startData();
  const route = { view: "cats", catId: null };
  const sel = { remove: new Set(), add: new Set() };
  let visible = true, timer = null;
  const redraw = () => { if (!visible) return; clearTimeout(timer); timer = setTimeout(render, 120); };
  const offData = onData(redraw);
  const offProducts = onProducts(redraw);

  container.innerHTML = `<div class="shop-wrap"><div class="shop-top"></div><div class="shop-save"></div><div class="shop-body"></div></div>`;
  const $top = container.querySelector(".shop-top"), $body = container.querySelector(".shop-body");
  const save = saveLine(container.querySelector(".shop-save"));

  function render() {
    renderTop();
    if (D.catsErr) { $body.innerHTML = `<p class="shop-error">${esc(D.catsErr)}</p>`; return; }
    if (!D.catsLoaded) { $body.innerHTML = `<p class="muted">Loading shop… · កំពុងផ្ទុក</p>`; return; }
    if (route.view === "cat" && catById(route.catId)) renderCategory(route.catId);
    else { route.view = "cats"; renderCategories(); }
  }

  // ---------- top bar: what is live, what is waiting, Publish ----------
  function renderTop() {
    const built = draft(), meta = D.live.meta;
    const d = diffCatalog(D.live.catalog, built.catalog);
    const nLive = meta?.count ?? 0, nDraft = Object.keys(built.catalog.products).length;
    patchHtml($top, `
      <div class="shop-topline">
        <strong>🛍 វេបសាយ · Shop</strong>
        <span class="shop-live">${meta ? `ផ្សាយចុងក្រោយ · Last published <b>${esc(fmtWhen(meta.at))}</b> · ${plural(nLive, "code")} live` : D.liveLoaded ? "Not published yet · មិនទាន់ផ្សាយ" : "Checking the website… "}</span>
        <span class="shop-pending ${d.count ? "shop-pending-on" : ""}">${d.count ? `${plural(d.count, "change")} not published · ការកែមិនទាន់ផ្សាយ (${plural(nDraft, "code")} after Publish)` : meta ? "Everything is published · ផ្សាយរួច" : ""}</span>
        <span class="shop-spacer"></span>
        <a class="btn btn-secondary" href="${esc(SHOP.siteUrl)}" target="_blank" rel="noopener">មើលវេបសាយ · View website ↗</a>
        <button type="button" class="btn btn-secondary" id="shop-restore" ${D.admin && meta ? "" : "disabled"}>↶ Restore previous</button>
        <button type="button" class="btn btn-primary" id="shop-publish" ${D.admin ? "" : "disabled"}>ផ្សាយ · Publish</button>
      </div>
      ${D.admin === false ? `<p class="shop-readonly">👁 មើលបានតែប៉ុណ្ណោះ · View only. This account can't change the shop — sign in with the shop admin account.</p>` : ""}
      ${D.liveErr ? `<p class="shop-error">${esc(D.liveErr)}</p>` : ""}
      ${!productsSynced() ? `<p class="muted">Products are still syncing — Publish waits for that. · ទំនិញកំពុងផ្ទុក</p>` : ""}`);
    $top.querySelector("#shop-publish").onclick = () => openPublish(getProducts);
    $top.querySelector("#shop-restore").onclick = () => openRestore();
  }

  // ---------- A1 categories ----------
  function renderCategories() {
    const built = draft(), cats = liveCats(), gone = D.cats.filter(c => c.deleted), admin = !!D.admin;
    const row = (c, i) => {
      const ids = [...new Set(c.product_ids || [])];
      const onSite = built.catalog.categories.find(x => x.id === c.id)?.codes.length;
      const stocked = sizesLoaded() ? ids.filter(id => { const p = productById(id); const s = p && inStock(p); return s && s.total > 0; }).length : null;
      const cover = c.cover?.url || (ids.map(productById).map(p => p && photoList(p)[0]).find(Boolean)) || "";
      return `<div class="shop-row shop-cat-row" data-drag="${esc(c.id)}" draggable="${admin}">
        <span class="shop-handle" title="Drag to change the order">⠿</span>
        <span class="shop-updown"><button type="button" class="btn-icon" data-up="${esc(c.id)}" ${!admin || i === 0 ? "disabled" : ""} title="Up">↑</button><button type="button" class="btn-icon" data-down="${esc(c.id)}" ${!admin || i === cats.length - 1 ? "disabled" : ""} title="Down">↓</button></span>
        <span class="shop-thumb">${cover ? `<img src="${esc(cover)}" alt="" loading="lazy" />` : `<span class="shop-nothumb">—</span>`}</span>
        <span class="shop-name"><b>${esc(c.km)}</b><span class="muted"> ${esc(c.en || "")}</span><span class="shop-link muted">?cat=${esc(c.slug || "")}</span></span>
        <span class="shop-num" title="Codes in this category">${ids.length}<small>codes</small></span>
        <span class="shop-num" title="On the website after Publish">${c.show ? onSite ?? 0 : "—"}<small>on site</small></span>
        <span class="shop-num" title="${stocked == null ? "Vrich stock not loaded yet (Copy Stock feed)" : "With Vrich stock"}">${stocked ?? "?"}<small>in stock</small></span>
        <label class="shop-switch" title="Show in the website's tabs and menu"><input type="checkbox" data-show="${esc(c.id)}" ${c.show ? "checked" : ""} ${admin ? "" : "disabled"} /> <span>${c.show ? "បង្ហាញ · Shown" : "លាក់ · Hidden"}</span></label>
        <span class="shop-actions">
          <button type="button" class="btn btn-secondary" data-open="${esc(c.id)}">បើក · Open</button>
          <button type="button" class="btn btn-secondary" data-edit="${esc(c.id)}">✏️</button>
          <button type="button" class="btn-icon" data-del="${esc(c.id)}" title="Delete category (manager PIN)" ${admin ? "" : "disabled"}>🗑</button>
        </span>
      </div>`;
    };
    patchHtml($body, `
      <div class="shop-head"><h2>ប្រភេទលើវេបសាយ · Shop categories</h2><p class="muted">The tabs and menu customers see. A product can be in several categories. Drag (or ↑ ↓) to change the order. · ទំនិញមួយអាចនៅក្នុងប្រភេទច្រើន</p></div>
      <div class="shop-list" id="shop-cat-list">${cats.map(row).join("") || `<p class="muted">No shop categories yet. Make the first one below. · មិនទាន់មានប្រភេទ</p>`}</div>
      ${admin ? `<form class="shop-new" id="shop-new-cat">
        <strong>ប្រភេទថ្មី · New category</strong>
        <input data-keep="new-km" id="nc-km" placeholder="ឈ្មោះខ្មែរ · Khmer name" maxlength="60" />
        <input data-keep="new-en" id="nc-en" placeholder="English (e.g. POLO)" maxlength="60" />
        <input data-keep="new-slug" id="nc-slug" placeholder="link name: polo" maxlength="${SHOP.slugMax}" />
        <label><input type="checkbox" id="nc-show" /> បង្ហាញលើវេបសាយ · Show on website</label>
        <button type="submit" class="btn btn-primary">រក្សាទុក · Save</button>
      </form>` : ""}
      ${gone.length ? `<details class="shop-deleted"><summary>🗑 Deleted categories (${gone.length}) — restore · ស្តារវិញ</summary>${gone.map(c => `<div class="shop-row"><span class="shop-name"><b>${esc(c.km)}</b> <span class="muted">${esc(c.en || "")} · ${plural((c.product_ids || []).length, "code")} kept</span></span><button type="button" class="btn btn-secondary" data-restore="${esc(c.id)}" ${admin ? "" : "disabled"}>Restore · ស្តារ</button></div>`).join("")}</details>` : ""}`);

    const list = $body.querySelector("#shop-cat-list");
    const reorder = async (id, to) => {
      const order = moveId(cats.map(c => c.id), id, to);
      await save.run("Category order", () => shop.reorderCategories(order.map(x => ({ id: x, rev: Number(catById(x).rev) || 0 }))));
    };
    if (admin) wireDrag(list, reorder);
    list.querySelectorAll("[data-up]").forEach(b => b.onclick = () => reorder(b.dataset.up, cats.findIndex(c => c.id === b.dataset.up) - 1));
    list.querySelectorAll("[data-down]").forEach(b => b.onclick = () => reorder(b.dataset.down, cats.findIndex(c => c.id === b.dataset.down) + 1));
    list.querySelectorAll("[data-show]").forEach(cb => cb.onchange = async () => {
      const c = catById(cb.dataset.show);
      const r = await save.run(`${c.km}: ${cb.checked ? "show" : "hide"}`, () => shop.updateCategory(c.id, Number(c.rev) || 0, { show: cb.checked }, D.cats));
      if (!r.ok) cb.checked = !cb.checked;
    });
    list.querySelectorAll("[data-open]").forEach(b => b.onclick = () => { route.view = "cat"; route.catId = b.dataset.open; sel.remove.clear(); sel.add.clear(); render(); window.scrollTo(0, 0); });
    list.querySelectorAll("[data-edit]").forEach(b => b.onclick = () => openEditCategory(b.dataset.edit));
    list.querySelectorAll("[data-del]").forEach(b => b.onclick = () => deleteCategory(b.dataset.del));
    $body.querySelectorAll("[data-restore]").forEach(b => b.onclick = async () => {
      const c = catById(b.dataset.restore);
      if (slugTakenBy(D.cats.filter(x => !x.deleted), c.slug, c.id)) return toast(`Link name "${c.slug}" is used by another category now — change that one first`, "error");
      await save.run(`Restore ${c.km}`, () => shop.setCategoryDeleted(c.id, Number(c.rev) || 0, false));
    });

    const form = $body.querySelector("#shop-new-cat");
    if (form) {
      const en = form.querySelector("#nc-en"), slug = form.querySelector("#nc-slug");
      en.addEventListener("input", () => { if (!slug.dataset.touched) slug.value = slugify(en.value); });
      slug.addEventListener("input", () => { slug.dataset.touched = "1"; });
      form.onsubmit = async e => {
        e.preventDefault();
        const km = form.querySelector("#nc-km").value, s = slug.value.trim() || slugify(en.value);
        const r = await save.run(`New category ${km}`, () => shop.createCategory({ km, en: en.value, slug: s, show: form.querySelector("#nc-show").checked, order: cats.length + 1 }, D.cats));
        if (r.ok) form.reset();
      };
    }
  }

  async function deleteCategory(id) {
    const c = catById(id), built = draft();
    const live = liveCodesOf(id);
    // codes that are on the site only through this category leave it at the next Publish
    const onlyHere = live.filter(code => { const p = D.live.catalog?.products?.[code]; return p && p.categories.every(x => x === id); });
    const ok = await ask(`លុបប្រភេទ "${c.km}"? Delete this category?\n\n• ${plural((c.product_ids || []).length, "product")} in it ${(c.product_ids || []).length === 1 ? "stays" : "stay"} in VHM Inventory and in ${(c.product_ids || []).length === 1 ? "its" : "their"} other categories (nothing is deleted).\n• ${plural(live.length, "code")} ${live.length === 1 ? "shows" : "show"} in it on the website now${onlyHere.length ? `; ${onlyHere.length} of them are in no other category and leave the website at the next Publish: ${onlyHere.slice(0, 20).join(", ")}${onlyHere.length > 20 ? "…" : ""}` : ""}.\n• You can restore it from "Deleted categories".`, { confirmLabel: "Delete · លុប" });
    if (!ok) return;
    if (!(await askPin(`Delete shop category "${c.km}"? Products are not deleted.`))) return;
    const r = await save.run(`Delete ${c.km}`, () => shop.setCategoryDeleted(id, Number(catById(id)?.rev) || 0, true));
    if (r.ok) undoToast(`"${c.km}" deleted (Publish to take it off the site)`, async () => { await save.run(`Restore ${c.km}`, () => shop.setCategoryDeleted(id, Number(catById(id)?.rev) || 0, false)); });
    void built;
  }

  // ---------- A2 products in a category ----------
  function renderCategory(id) {
    const c = catById(id), built = draft(), admin = !!D.admin;
    const ids = [...new Set(c.product_ids || [])];
    const manual = (c.sort || "manual") === "manual";
    for (const x of [...sel.remove]) if (!ids.includes(x)) sel.remove.delete(x);
    const draftCodes = new Set(ids.map(productById).filter(Boolean).map(p => normCode(p.master_code)));
    const leaving = liveCodesOf(id).filter(code => !draftCodes.has(code));
    const others = pid => liveCats().filter(x => x.id !== id && (x.product_ids || []).includes(pid)).map(x => x.km);
    const row = (pid, i) => {
      const p = productById(pid);
      return `<div class="shop-row shop-prod-row" data-drag="${esc(pid)}" draggable="${admin && manual}">
        <input type="checkbox" data-selrm="${esc(pid)}" ${sel.remove.has(pid) ? "checked" : ""} ${admin ? "" : "disabled"} />
        ${manual ? `<span class="shop-handle">⠿</span><span class="shop-updown"><button type="button" class="btn-icon" data-pup="${esc(pid)}" ${!admin || i === 0 ? "disabled" : ""}>↑</button><button type="button" class="btn-icon" data-pdown="${esc(pid)}" ${!admin || i === ids.length - 1 ? "disabled" : ""}>↓</button></span>` : ""}
        <span class="shop-thumb">${thumb(p)}</span>
        <span class="shop-name"><b>${esc(p ? normCode(p.master_code) : "?")}</b> <span>${esc(p?.name || "Not in Inventory")}</span>
          <span class="shop-chips">${statusChips(pid, c, built)}</span>
          <span class="muted shop-small">${p ? stockText(p) : ""}${others(pid).length ? ` · also in ${esc(others(pid).join(", "))}` : ""}</span></span>
        <span class="shop-actions">${p ? `<button type="button" class="btn btn-secondary" data-editp="${esc(pid)}" title="Open the product (On the shop box inside)">✏️</button>` : ""}<button type="button" class="btn-icon" data-rm="${esc(pid)}" title="Remove from this category" ${admin ? "" : "disabled"}>✕</button></span>
      </div>`;
    };
    const sortTxt = { newest: "ថ្មីមុន · newest first", manual: "ដោយដៃ · manual (drag)", stock: "ស្តុកច្រើនមុន · most stock first" }[c.sort || "manual"];
    patchHtml($body, `
      <div class="shop-crumbs"><a href="#" id="shop-back">ប្រភេទ · Categories</a> › <b>${esc(c.km)}</b> <span class="muted">${esc(c.en || "")}</span> <button type="button" class="btn btn-secondary" id="shop-editcat">✏️ កែប្រភេទ · Edit</button></div>
      <p class="muted">${plural(ids.length, "code")} · order on the website: ${esc(sortTxt)}${manual ? "" : " (switch to Manual in Edit to drag)"} · ${c.show ? "shown on the website" : "<b>hidden from the website</b>"}</p>
      <div class="shop-cols">
        <section class="shop-col">
          <div class="shop-colhead"><h3>ទំនិញក្នុងប្រភេទនេះ · In this category</h3>
            <button type="button" class="btn btn-danger" id="shop-rmsel" ${admin && sel.remove.size ? "" : "disabled"}>Remove ${sel.remove.size || ""} from ${esc(c.km)}</button></div>
          <div class="shop-list" id="shop-prod-list">${ids.map(row).join("") || `<p class="muted">No products yet — add some on the right. · មិនទាន់មានទំនិញ</p>`}</div>
          ${leaving.length ? `<p class="shop-warn shop-small">ចេញពេលផ្សាយ · Still on the website in ${esc(c.km)} until the next Publish: <b>${esc(leaving.join(", "))}</b></p>` : ""}
        </section>
        <section class="shop-col shop-addcol">
          <h3>បន្ថែមទំនិញ · Add products</h3>
          <input type="search" data-keep="add-q" id="shop-add-q" placeholder="Code or name · កូដ ឬ ឈ្មោះ (N5 → N500, N512…)" ${admin ? "" : "disabled"} />
          <div id="shop-add-results" class="shop-list shop-add-results"></div>
          <button type="button" class="btn btn-primary" id="shop-addsel" ${admin && sel.add.size ? "" : "disabled"}>Add ${sel.add.size || ""} to ${esc(c.km)}</button>
          <details class="shop-paste" ${admin ? "" : "hidden"}><summary>ឬបិទភ្ជាប់កូដច្រើន · Or paste many codes</summary>
            <textarea data-keep="paste" id="shop-paste" rows="4" placeholder="N500 N512, N520…"></textarea>
            <button type="button" class="btn btn-secondary" id="shop-paste-check">Check codes · ពិនិត្យ</button>
          </details>
        </section>
      </div>`);
    $body.querySelector("#shop-back").onclick = e => { e.preventDefault(); route.view = "cats"; render(); };
    $body.querySelector("#shop-editcat").onclick = () => openEditCategory(id);
    const list = $body.querySelector("#shop-prod-list");
    const reorder = async (pid, to) => {
      const cur = catById(id);
      await save.run(`Order in ${cur.km}`, () => shop.reorder(id, Number(cur.rev) || 0, moveId([...new Set(cur.product_ids || [])], pid, to)));
    };
    if (admin && manual) wireDrag(list, reorder);
    list.querySelectorAll("[data-pup]").forEach(b => b.onclick = () => reorder(b.dataset.pup, ids.indexOf(b.dataset.pup) - 1));
    list.querySelectorAll("[data-pdown]").forEach(b => b.onclick = () => reorder(b.dataset.pdown, ids.indexOf(b.dataset.pdown) + 1));
    list.querySelectorAll("[data-selrm]").forEach(cb => cb.onchange = () => { cb.checked ? sel.remove.add(cb.dataset.selrm) : sel.remove.delete(cb.dataset.selrm); render(); });
    list.querySelectorAll("[data-rm]").forEach(b => b.onclick = () => removeProducts(id, [b.dataset.rm]));
    list.querySelectorAll("[data-editp]").forEach(b => b.onclick = () => { const p = productById(b.dataset.editp); if (p) editProduct(p); });
    $body.querySelector("#shop-rmsel").onclick = () => removeProducts(id, [...sel.remove]);

    // add panel: search (code prefix first, then name), tick, add
    const q = $body.querySelector("#shop-add-q"), res = $body.querySelector("#shop-add-results");
    const showResults = () => {
      const term = q.value.trim(), T = normCode(term), t = term.toLowerCase();
      const pool = getAllProducts().filter(p => !p.deleted && !ids.includes(p.id));
      const byCode = T ? pool.filter(p => normCode(p.master_code).startsWith(T)).sort((a, b) => normCode(a.master_code).localeCompare(normCode(b.master_code), "en", { numeric: true })) : [];
      const byName = t ? pool.filter(p => !byCode.includes(p) && (p.name || "").toLowerCase().includes(t)) : [];
      const hits = [...byCode, ...byName].slice(0, 60);
      res.innerHTML = !term ? `<p class="muted">Type a code or a name. Only products not in ${esc(c.km)} are listed.</p>`
        : hits.map(p => `<label class="shop-row shop-add-row"><input type="checkbox" data-seladd="${esc(p.id)}" ${sel.add.has(p.id) ? "checked" : ""} ${admin ? "" : "disabled"} />
            <span class="shop-thumb">${thumb(p)}</span>
            <span class="shop-name"><b>${esc(normCode(p.master_code))}</b> ${esc(p.name || "")}<span class="muted shop-small">${photoList(p).length ? "" : "⚠ no photo · "}${stockText(p)}${others(p.id).length ? ` · in ${esc(others(p.id).join(", "))}` : ""}</span></span></label>`).join("")
          + (hits.length ? "" : `<p class="muted">Nothing found for “${esc(term)}”.</p>`);
      res.querySelectorAll("[data-seladd]").forEach(cb => cb.onchange = () => { cb.checked ? sel.add.add(cb.dataset.seladd) : sel.add.delete(cb.dataset.seladd); const b = $body.querySelector("#shop-addsel"); b.disabled = !admin || !sel.add.size; b.textContent = `Add ${sel.add.size || ""} to ${c.km}`; });
    };
    q.addEventListener("input", showResults);
    showResults();
    $body.querySelector("#shop-addsel").onclick = () => {
      const codes = [...sel.add].map(productById).filter(Boolean).map(p => normCode(p.master_code)).join(" ");
      addPreview(id, codes, () => sel.add.clear());
    };
    const pasteBtn = $body.querySelector("#shop-paste-check");
    if (pasteBtn) pasteBtn.onclick = () => addPreview(id, $body.querySelector("#shop-paste").value, () => { const ta = $body.querySelector("#shop-paste"); if (ta) ta.value = ""; });
  }

  // preview → confirm → add (one transaction) → Undo
  function addPreview(catId, text, onDone) {
    const c = catById(catId);
    const r = resolveCodes(text, getAllProducts(), { inCategory: new Set(c.product_ids || []) });
    const line = (label, arr, cls = "") => arr.length ? `<p class="${cls}"><b>${esc(label)} (${arr.length}):</b> ${esc(arr.join(", "))}</p>` : "";
    const m = modal(`Add to ${c.km} · បន្ថែមទៅ ${c.km}`,
      `<p>Target: <b>${esc(c.km)}</b> ${esc(c.en || "")} — now ${plural((c.product_ids || []).length, "code")}.</p>
       ${line("Will be added · នឹងបន្ថែម", r.add.map(x => x.code), "shop-ok")}
       ${line("Already in this category (skipped)", r.already, "muted")}
       ${line("Typed more than once (counted once)", r.repeats, "muted")}
       ${line("Not found in VHM Inventory · រកមិនឃើញ", r.unknown, "shop-bad")}
       ${line("Archived in Inventory (not added)", r.archived, "shop-bad")}
       ${line("Same code on 2+ products — fix the codes in Inventory first", r.ambiguous.map(a => a.code), "shop-bad")}
       ${r.add.length ? `<p class="muted">Customers see this only after Publish. Codes with no photo or sold out stay hidden on the site.</p>` : `<p class="shop-bad">Nothing to add.</p>`}
       <div class="shop-save"></div>`,
      `<button class="btn btn-secondary modal-close">Cancel</button><button class="btn btn-primary" id="do-add" ${r.add.length && D.admin ? "" : "disabled"}>Add ${r.add.length} to ${esc(c.km)}</button>`);
    const line2 = saveLine(m.el.querySelector(".modal-body .shop-save"));
    m.el.querySelector("#do-add").onclick = async e => {
      e.target.disabled = true;
      const out = await line2.run(`Add ${r.add.length} to ${c.km}`, () => shop.addToCategory(catId, r.add.map(x => x.id)));
      if (!out.ok) { e.target.disabled = false; return; }
      m.close(); onDone?.(); render();
      const added = out.value.added || [];
      toast(`Added ${added.length} to ${c.km} — waiting for Publish`);
      undoToast(`Added ${added.length} to ${c.km}`, async () => { await save.run(`Undo add (${c.km})`, () => shop.undoAdd(catId, added)); });
    };
  }

  async function removeProducts(catId, pids) {
    const c = catById(catId);
    const codes = pids.map(productById).map(p => p ? normCode(p.master_code) : "?");
    const live = liveCodesOf(catId).filter(x => codes.includes(x));
    const ok = await ask(`Remove ${plural(pids.length, "code")} from "${c.km}"? · ដកចេញពី ${c.km}\n${codes.join(", ")}\n\nThey stay in VHM Inventory and in their other categories. ${live.length ? `${live.join(", ")} ${live.length === 1 ? "is" : "are"} on the website in this category now and leave${live.length === 1 ? "s" : ""} it at the next Publish.` : ""}`, { confirmLabel: `Remove ${pids.length}` });
    if (!ok) return;
    const r = await save.run(`Remove ${pids.length} from ${c.km}`, () => shop.removeFromCategory(catId, pids));
    if (!r.ok) return;
    pids.forEach(x => sel.remove.delete(x));
    const removed = r.value.removed || [];
    undoToast(`Removed ${removed.length} from ${c.km}`, async () => { await save.run(`Undo remove (${c.km})`, () => shop.undoRemove(catId, removed)); });
  }

  // ---------- A4 edit category ----------
  function openEditCategory(id) {
    const c = catById(id); if (!c) return;
    const baseRev = Number(c.rev) || 0, admin = !!D.admin;
    const photos = [...new Set((c.product_ids || []).map(productById).filter(Boolean).flatMap(p => photoList(p).slice(0, 1)))].slice(0, 24);
    let cover = c.cover?.url || "";
    const cats = liveCats(), pos = cats.findIndex(x => x.id === id);
    const m = modal(`កែប្រភេទ · Edit category`, `
      <div class="shop-edit">
        <div class="shop-edit-form">
          <label>ឈ្មោះខ្មែរ · Khmer name <input id="e-km" maxlength="60" value="${esc(c.km)}" ${admin ? "" : "disabled"} /></label>
          <label>ឈ្មោះអង់គ្លេស · English name <input id="e-en" maxlength="60" value="${esc(c.en || "")}" ${admin ? "" : "disabled"} /></label>
          <label>ឈ្មោះក្នុងតំណ · Link name <span class="muted">…/vhm-shop/?cat=</span><input id="e-slug" maxlength="${SHOP.slugMax}" value="${esc(c.slug || "")}" ${admin ? "" : "disabled"} /></label>
          <p class="muted shop-small">Old shared links keep working after a change · តំណចាស់នៅដំណើរការ${(c.old_slugs || []).length ? ` (old: ${esc(c.old_slugs.join(", "))})` : ""}</p>
          <div><b>រូបគម្រប · Cover photo</b> <span class="muted shop-small">(home page tile and menu)</span>
            <div class="shop-covers"><button type="button" class="shop-cover ${cover ? "" : "on"}" data-cover="">Use first product's photo · រូបទំនិញទីមួយ</button>${photos.map(u => `<button type="button" class="shop-cover ${u === cover ? "on" : ""}" data-cover="${esc(u)}"><img src="${esc(u)}" alt="" loading="lazy" /></button>`).join("")}</div></div>
          <label class="shop-switch"><input type="checkbox" id="e-show" ${c.show ? "checked" : ""} ${admin ? "" : "disabled"} /> បង្ហាញលើវេបសាយ · Show in the tabs and menu</label>
          <label class="shop-switch"><input type="checkbox" id="e-home" ${c.show_home ? "checked" : ""} ${admin ? "" : "disabled"} /> ដាក់នៅទំព័រដើម · Show as a tile on the home page</label>
          <div>លំដាប់ · Position: <b>${pos + 1} of ${cats.length}</b> <button type="button" class="btn-icon" id="e-up" ${admin && pos > 0 ? "" : "disabled"}>↑</button><button type="button" class="btn-icon" id="e-down" ${admin && pos < cats.length - 1 ? "" : "disabled"}>↓</button></div>
          <label>តម្រៀបទំនិញ · Sort products <select id="e-sort" ${admin ? "" : "disabled"}>
            <option value="newest" ${c.sort === "newest" ? "selected" : ""}>ថ្មីមុន · Newest first</option>
            <option value="manual" ${(c.sort || "manual") === "manual" ? "selected" : ""}>ដោយដៃ · Manual (drag)</option>
            <option value="stock" ${c.sort === "stock" ? "selected" : ""}>ស្តុកច្រើនមុន · Most stock first</option></select></label>
        </div>
        <div class="shop-preview"><p class="muted shop-small">មើលជាមុន · PREVIEW ON THE PHONE</p><div class="shop-pv-tabs"><span>ទាំងអស់ · ALL</span><span class="on" id="pv-tab"></span></div>
          <div class="shop-pv-tile"><div class="shop-pv-img" id="pv-img"></div><b id="pv-km"></b><span id="pv-en"></span></div><p class="shop-bad shop-small" id="pv-hidden"></p></div>
      </div>
      <div class="shop-save"></div>
      <p class="muted shop-small">Deleting the category never deletes products (manager PIN). · លុបប្រភេទ មិនលុបទំនិញទេ</p>`,
      `<button class="btn btn-danger" id="e-del" ${admin ? "" : "disabled"}>លុប · Delete</button><span class="shop-spacer"></span><button class="btn btn-secondary modal-close">បោះបង់ · Cancel</button><button class="btn btn-primary" id="e-save" ${admin ? "" : "disabled"}>រក្សាទុក · Save</button>`, { wide: true });
    const $ = s => m.el.querySelector(s);
    // Reload after a conflict = reopen with the saved version (the other admin's change), then edit again
    const line = saveLine($(".modal-body > .shop-save"), { onReload: () => { m.close(); openEditCategory(id); toast("Reloaded the saved version — make your change again · បានផ្ទុកឡើងវិញ"); } });
    const firstPhoto = photos[0] || "";
    const preview = () => {
      $("#pv-tab").textContent = `${$("#e-km").value} · ${$("#e-en").value.toUpperCase()}`;
      $("#pv-km").textContent = $("#e-km").value; $("#pv-en").textContent = $("#e-en").value.toUpperCase();
      const u = cover || firstPhoto; $("#pv-img").innerHTML = u ? `<img src="${esc(u)}" alt="" />` : "";
      $("#pv-hidden").textContent = $("#e-show").checked ? "" : "លាក់ពីវេបសាយ — អតិថិជនមិនឃើញ · Hidden: customers won't see it";
    };
    ["#e-km", "#e-en", "#e-show"].forEach(s => $(s).addEventListener("input", preview));
    $("#e-show").addEventListener("change", preview);
    m.el.querySelectorAll("[data-cover]").forEach(b => b.onclick = () => { if (!admin) return; cover = b.dataset.cover; m.el.querySelectorAll("[data-cover]").forEach(x => x.classList.toggle("on", x === b)); preview(); });
    preview();
    const move = async to => { const order = moveId(cats.map(x => x.id), id, to); const r = await line.run("Position", () => shop.reorderCategories(order.map(x => ({ id: x, rev: Number(catById(x).rev) || 0 })))); if (r.ok) { m.close(); openEditCategory(id); } };
    $("#e-up").onclick = () => move(pos - 1); $("#e-down").onclick = () => move(pos + 1);
    $("#e-del").onclick = () => { m.close(); deleteCategory(id); };
    $("#e-save").onclick = async () => {
      const slug = $("#e-slug").value.trim().toLowerCase();
      if (!validSlug(slug)) return line.set("failed", "Link name: use a-z, 0-9 and dashes (e.g. polo-shirts)");
      const patch = { km: $("#e-km").value, en: $("#e-en").value, slug, show: $("#e-show").checked, show_home: $("#e-home").checked, sort: $("#e-sort").value, cover: cover ? { url: cover, source: "product" } : null };
      $("#e-save").disabled = true;
      const r = await line.run(`Save ${patch.km}`, () => shop.updateCategory(id, baseRev, patch, D.cats));
      $("#e-save").disabled = false;
      if (r.ok) { m.close(); toast("Saved — press Publish to show it on the website · ចុច Publish"); }
    };
  }

  // ---------- ★ Publish ----------
  async function openPublish(getProducts) {
    const m = modal("ផ្សាយ · Publish to the website", `<p class="muted">Checking… · កំពុងពិនិត្យ</p>`, `<button class="btn btn-secondary modal-close">Close</button>`, { wide: true });
    const body = m.el.querySelector(".modal-body"), foot = m.el.querySelector(".modal-footer");
    async function check() {
      body.innerHTML = `<p class="muted">Checking… · កំពុងពិនិត្យ</p>`;
      await refreshLive(true);
      const built = buildCatalog({ products: getProducts(), categories: D.cats, items: D.items, prev: D.live.catalog, now: new Date() });
      const basis = { metaRev: D.live.meta?.rev || 0, cats: Object.fromEntries(D.cats.map(c => [c.id, Number(c.rev) || 0])), itemsRev: D.itemsRev };
      const enc = await encodeCatalog(built.catalog, { rev: basis.metaRev + 1, publishId: "preview" });
      const chk = checkPublish({ built, prev: D.live.catalog, synced: productsSynced(), bytes: enc.bytes });
      if (D.liveErr) chk.blocks.push(D.liveErr);
      const d = chk.diff, codes = a => a.length ? esc(a.join(", ")) : "—";
      const catName = id => built.catalog.categories.find(c => c.id === id)?.km || D.live.catalog?.categories?.find(c => c.id === id)?.km || catById(id)?.km || id;
      body.innerHTML = `
        ${chk.blocks.map(b => `<p class="shop-block">⛔ ${esc(b)}</p>`).join("")}
        ${chk.warnings.map(w => `<p class="shop-warn">⚠ ${esc(w)}</p>`).join("")}
        ${chk.confirms.map((cf, i) => `<label class="shop-confirm"><input type="checkbox" data-cf="${i}" /> ${esc(cf)} — <b>I understand · យល់ព្រម</b></label>`).join("")}
        <p><b>${plural(chk.count, "code")}</b> in <b>${plural(built.catalog.categories.length, "category")}</b> after Publish (now ${D.live.meta?.count ?? 0}). Size ${Math.round(enc.bytes / 1024)} KB of ${Math.round(SHOP.blockAtBytes / 1024)} KB.</p>
        ${d.count ? `<table class="shop-diff">
          <tr><th>➕ New on the website</th><td>${codes(d.added)}</td></tr>
          <tr><th>➖ Leave the website</th><td>${codes(d.removed)}</td></tr>
          <tr><th>✏️ Changed</th><td>${d.changed.length ? d.changed.map(x => `${esc(x.code)} <span class="muted">(${esc(x.fields.join(", "))})</span>`).join(", ") : "—"}</td></tr>
          ${d.categories.map(c => `<tr><th>${c.kind === "added" ? "🆕" : c.kind === "removed" ? "🗑" : "📂"} ${esc(catName(c.id))}</th><td>${c.kind === "removed" ? "category leaves the website" : [c.added.length ? `+ ${esc(c.added.join(", "))}` : "", c.removed.length ? `− ${esc(c.removed.join(", "))}` : "", c.reordered ? "new order" : "", c.fields.length ? `changed: ${esc(c.fields.join(", "))}` : ""].filter(Boolean).join(" · ") || "new category"}</td></tr>`).join("")}
        </table>` : `<p class="muted">Nothing changed since the last Publish. · គ្មានការកែ</p>`}
        ${[...built.status.values()].some(s => s.cats.length && !s.published) ? `<details><summary>Not going on the website, and why (${[...built.status.values()].filter(s => s.cats.length && !s.published).length})</summary>${[...built.status.values()].filter(s => s.cats.length && !s.published).map(s => `<div>${esc(s.code || s.id)}: ${esc(s.reasons.map(r => REASONS[r] || r).join(", "))}</div>`).join("")}</details>` : ""}
        <p class="muted shop-small">Sold-out codes stay in the catalog; the website hides them while sold out and shows them again when stock comes back.</p>
        <div class="shop-save"></div>`;
      foot.innerHTML = `<button class="btn btn-secondary" id="p-close">Close</button><button class="btn btn-primary" id="p-go" disabled>ផ្សាយ · Publish ${plural(chk.count, "code")}</button>`;
      foot.querySelector("#p-close").onclick = m.close;
      const go = foot.querySelector("#p-go"), boxes = [...body.querySelectorAll("[data-cf]")];
      const ready = () => { go.disabled = !D.admin || chk.blocks.length > 0 || boxes.some(b => !b.checked); };
      boxes.forEach(b => b.onchange = ready); ready();
      const line = saveLine(body.querySelector(".shop-save"));
      go.onclick = async () => {
        go.disabled = true;
        const publishId = randId();
        line.set("saving", "Publishing… · កំពុងផ្សាយ");
        const result = await publishWithReconcile(built, basis, publishId, line);
        if (result === "ok") {
          await refreshLive();
          shopFeed.refresh();   // stock + live files follow the new list of codes
          line.set("saved", `✓ Published · បានផ្សាយ — rev ${D.live.meta?.rev}, ${plural(D.live.meta?.count || 0, "code")}, ${fmtWhen(D.live.meta?.at)}. The website shows it within a minute.`);
          foot.innerHTML = `<button class="btn btn-primary modal-close">Done</button>`; foot.querySelector(".modal-close").onclick = m.close;
        } else if (result === "conflict") {
          foot.innerHTML = `<button class="btn btn-secondary modal-close">Close</button><button class="btn btn-primary" id="p-again">Check again · ពិនិត្យម្តងទៀត</button>`;
          foot.querySelector(".modal-close").onclick = m.close; foot.querySelector("#p-again").onclick = check;
        } else {
          foot.innerHTML = `<button class="btn btn-secondary modal-close">Close</button><button class="btn btn-primary" id="p-again">Retry · ម្តងទៀត</button>`;
          foot.querySelector(".modal-close").onclick = m.close; foot.querySelector("#p-again").onclick = check;
        }
      };
    }
    check().catch(e => { body.innerHTML = `<p class="shop-block">⛔ ${esc(friendly(e))}</p>`; });
  }

  // a publish that times out is checked (did it land?) before anyone is told to retry
  async function publishWithReconcile(built, basis, publishId, line) {
    const p = shop.publish(built, basis, publishId);
    let timedOut = false;
    try {
      await Promise.race([p, new Promise((_, rej) => setTimeout(() => { timedOut = true; rej(new Error("timeout")); }, 45000))]);
      return "ok";
    } catch (e) {
      if (e?.conflict) { line.set("conflict", `⚠ ${e.message}`); return "conflict"; }
      if (timedOut) {
        line.set("saving", "No answer yet — waiting, then checking whether it was published… · កំពុងពិនិត្យ");
        try { await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 60000))]); return "ok"; } catch (e2) { if (e2?.conflict) { line.set("conflict", `⚠ ${e2.message}`); return "conflict"; } }
      }
      try {
        const r = await shop.reconcile(publishId);
        if (r.landed) return "ok";
        line.set("failed", `✗ Not published · មិនទាន់ផ្សាយ: ${friendly(e)} (checked: the website still shows rev ${r.meta?.rev ?? 0})`);
      } catch (e3) {
        line.set("failed", `✗ Can't tell if it was published (no connection). Don't press Publish again until this screen can check. · ${friendly(e3)}`);
      }
      return "failed";
    }
  }

  // ---------- Restore previous publish ----------
  async function openRestore() {
    const m = modal("↶ Restore the previous publish", `<p class="muted">Reading… · កំពុងអាន</p>`, `<button class="btn btn-secondary modal-close">Close</button>`);
    const body = m.el.querySelector(".modal-body"), foot = m.el.querySelector(".modal-footer");
    try {
      const [lg] = await Promise.all([shop.lastGoodInfo(), refreshLive(true)]);
      if (!lg) { body.innerHTML = `<p>No earlier publish is saved yet.</p>`; return; }
      body.innerHTML = `<p>The website now shows <b>rev ${esc(D.live.meta?.rev)}</b> (${esc(plural(D.live.meta?.count || 0, "code"))}, ${esc(fmtWhen(D.live.meta?.at))}).</p>
        <p>Restore the one before it: <b>${esc(plural(lg.count || 0, "code"))}</b> in ${esc(plural(lg.cats || 0, "category"))}, published ${esc(fmtWhen(lg.at))}?</p>
        <p class="muted">Only the website changes. Your categories and drafts here stay as they are, so the next Publish will put today's draft back — fix the draft first if it was wrong. You can restore back again.</p><div class="shop-save"></div>`;
      foot.innerHTML = `<button class="btn btn-secondary modal-close">Cancel</button><button class="btn btn-danger" id="r-go" ${D.admin ? "" : "disabled"}>Restore · ស្តារ</button>`;
      foot.querySelector(".modal-close").onclick = m.close;
      const line = saveLine(body.querySelector(".shop-save"));
      foot.querySelector("#r-go").onclick = async e => {
        e.target.disabled = true;
        const r = await line.run("Restore previous publish", () => shop.restoreLastGood(Number(D.live.meta?.rev) || 0, randId()));
        if (r.ok) { await refreshLive(); shopFeed.refresh(); line.set("saved", `✓ The website shows the previous publish again (rev ${r.value.rev}, ${plural(r.value.count || 0, "code")}).`); foot.innerHTML = `<button class="btn btn-primary modal-close">Done</button>`; foot.querySelector(".modal-close").onclick = m.close; }
        else e.target.disabled = false;
      };
    } catch (e) { body.innerHTML = `<p class="shop-block">⛔ ${esc(friendly(e))}</p>`; }
  }

  render();
  return {
    show() { visible = true; refreshLive(); render(); },
    hide() { visible = false; },
    stop() { offData(); offProducts(); stopShopData(); container.innerHTML = ""; },
  };
}

// ======================= A3 — "On the shop" box inside the product editor =======================
export function renderShopBox(container, product) {
  if (!container) return () => {};
  if (!product?.id) { container.innerHTML = `<div class="shop-box"><b>🛍 វេបសាយ · On the shop</b><p class="muted">Save the product first; then you can put it on the shop. · រក្សាទុកទំនិញជាមុនសិន</p></div>`; return () => {}; }
  startData();
  const pid = product.id;
  container.innerHTML = `<div class="shop-box"><div class="shop-box-body"></div><div class="shop-save"></div></div>`;
  const $b = container.querySelector(".shop-box-body");
  const line = saveLine(container.querySelector(".shop-save"));
  function draw() {
    const admin = !!D.admin, item = D.items[pid] || {};
    const cats = liveCats(), mine = cats.filter(c => (c.product_ids || []).includes(pid)), rest = cats.filter(c => !(c.product_ids || []).includes(pid));
    const built = getAllProducts().length ? draft() : null;
    const st = built?.status.get(pid);
    const code = normCode(product.master_code);
    const isLive = !!D.live.catalog?.products?.[code];
    const auto = priceInfo(product, "");
    const why = !mine.length ? "Not in any shop category · មិនទាន់នៅក្នុងប្រភេទ"
      : st?.published ? (isLive ? "On the website · លើវេបសាយ" : "Goes on the website at the next Publish · រង់ចាំផ្សាយ")
      : `Not on the website: ${(st?.reasons || []).map(r => REASONS[r] || r).join(", ")}${isLive ? " (still live until the next Publish)" : ""}`;
    patchHtml($b, `
      <div class="shop-box-head"><b>🛍 វេបសាយ · On the shop</b><span class="shop-box-why">${esc(why)}</span></div>
      ${D.admin === false ? `<p class="shop-readonly">👁 View only — only the shop admin account can change this.</p>` : D.admin === null ? `<p class="muted">Checking access… </p>` : ""}
      <label class="shop-switch"><input type="checkbox" id="sb-show" ${item.hidden ? "" : "checked"} ${admin ? "" : "disabled"} /> បង្ហាញលើវេបសាយ · Show on website <span class="muted shop-small">(off = hidden everywhere, categories kept)</span></label>
      <div><span class="muted">ប្រភេទលើវេបសាយ · Shop categories (one product can be in several)</span>
        <div class="shop-box-chips">${mine.map(c => `<span class="shop-chip ${c.show ? "" : "shop-chip-hidden"}">${esc(c.km)}${c.show ? "" : " (hidden)"} <button type="button" class="btn-icon" data-sbrm="${esc(c.id)}" title="Remove from ${esc(c.km)}" ${admin ? "" : "disabled"}>✕</button></span>`).join("") || `<span class="muted">—</span>`}
        <select id="sb-add" ${admin && rest.length ? "" : "disabled"}><option value="">+ បន្ថែមប្រភេទ · Add</option>${rest.map(c => `<option value="${esc(c.id)}">${esc(c.km)} · ${esc(c.en || "")} (${(c.product_ids || []).length})</option>`).join("")}</select></div></div>
      <div class="form-row">
        <label>ឈ្មោះខ្មែរ · Khmer name <input id="sb-km" data-keep="sb-km" data-saved="${esc(item.km || "")}" value="${esc(item.km || "")}" maxlength="${SHOP.maxNameText}" placeholder="${esc(product.name || "")}" ${admin ? "" : "disabled"} /></label>
        <label>តម្លៃលើវេបសាយ · Price shown <input id="sb-price" data-keep="sb-price" data-saved="${esc(item.price || "")}" value="${esc(item.price || "")}" maxlength="${SHOP.maxPriceText}" placeholder="${esc(auto.price ? (auto.price_from ? `from ${auto.price}` : auto.price) + " (from the variants)" : "no price → ask in chat")}" ${admin ? "" : "disabled"} /></label>
      </div>
      <p class="muted shop-small">These save by themselves (separate from Save Changes) and show on the website after Publish. · ការកែនឹងឃើញលើវេបសាយ បន្ទាប់ពីចុច “ផ្សាយ”</p>`);
    $b.querySelector("#sb-show").onchange = async e => {
      const hidden = !e.target.checked;
      const r = await line.run(hidden ? "Hide from website" : "Show on website", () => shop.setItem(pid, { hidden }));
      if (!r.ok) e.target.checked = !e.target.checked;
    };
    $b.querySelectorAll("[data-sbrm]").forEach(b => b.onclick = async () => {
      const c = catById(b.dataset.sbrm);
      const r = await line.run(`Remove from ${c.km}`, () => shop.removeFromCategory(c.id, [pid]));
      if (r.ok) undoToast(`${code} removed from ${c.km}`, async () => { await line.run(`Undo (${c.km})`, () => shop.undoRemove(c.id, r.value.removed)); });
    });
    $b.querySelector("#sb-add").onchange = async e => {
      const c = catById(e.target.value); if (!c) return;
      const r = await line.run(`Add to ${c.km}`, () => shop.addToCategory(c.id, [pid]));
      if (r.ok) undoToast(`${code} added to ${c.km}`, async () => { await line.run(`Undo (${c.km})`, () => shop.undoAdd(c.id, r.value.added)); });
    };
    for (const [sel, field, label] of [["#sb-km", "km", "Khmer name"], ["#sb-price", "price", "Price shown"]]) {
      const inp = $b.querySelector(sel);
      const commit = async () => {
        if (inp.value.trim() === (inp.dataset.saved || "")) return;
        const r = await line.run(label, () => shop.setItem(pid, { [field]: inp.value }));
        if (r.ok) inp.dataset.saved = r.value.item[field] || "";
      };
      inp.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); inp.blur(); } if (e.key === "Escape") { inp.value = inp.dataset.saved || ""; inp.blur(); } });
      inp.addEventListener("blur", commit);
    }
  }
  const off = onData(draw);
  draw();
  return off;
}
