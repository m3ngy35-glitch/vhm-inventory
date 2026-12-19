// ============================================================================
// shop-store.js — every VHM Shop read/write in Firestore (vhm-data).
//
// It does NOT import Firebase itself: db.js (still the only file that imports Firebase)
// hands it the Firestore functions. The emulator tests hand it the same functions from
// the npm package, so exactly this code is what gets tested.
//
// Safety rules kept here:
//  - every write is a transaction that re-reads the doc and bumps `rev` (the Firestore
//    rules refuse an update that doesn't), so two admins can't silently overwrite each other
//  - add / remove / undo apply a change to the CURRENT list, never write back an old copy
//  - reorder and edits carry the rev they were based on → ConflictError if it moved on
//  - a promise resolves only after the server accepted the write (transactions are online-only)
//  - nothing here ever deletes a document: categories are soft-deleted, products never touched
// ============================================================================

import { addIds, removeIds, undoRemove, encodeCatalog, decodeCatalog, cleanText, slugify, validSlug, slugTakenBy, SORTS } from "./shop-catalog.js";
import { SHOP } from "./shop-config.js";

export class ConflictError extends Error {
  constructor(message) { super(message); this.name = "ConflictError"; this.conflict = true; }
}
export const isPermissionError = e => /permission|PERMISSION_DENIED|insufficient/i.test(`${e?.code || ""} ${e?.message || ""}`);

const CATS = "shop_categories";
export const PATHS = { meta: ["shop_public", "catalog_meta"], catalog: ["shop_public", "catalog"], items: ["shop_admin", "items"], lastGood: ["shop_admin", "last_good"] };

// fs = { doc, collection, getDoc, getDocs, onSnapshot, runTransaction, serverTimestamp }
export function createShopStore(fs, db, { userEmail = () => null } = {}) {
  const ref = (...p) => fs.doc(db, ...p);
  const stamp = () => ({ updated_at: fs.serverTimestamp(), updated_by: userEmail() });
  const newId = () => fs.doc(fs.collection(db, CATS)).id;

  // Two admins writing the same doc at the same moment: the rules see the loser's rev+1 against
  // the winner's new rev and answer "permission denied" (seen in the emulator). So on a
  // permission error, look again: if the doc's rev moved, it was a race (→ retry a delta, or
  // Conflict for a rev-based edit); if it didn't move, it really is "not allowed".
  const revNow = async (...path) => { const s = await fs.getDoc(ref(...path)); return s.exists() ? Number(s.data().rev) || 0 : -1; };
  const RACE = "Someone else saved at the same moment. Reload and try again. · មានអ្នកផ្សេងកែពេលជាមួយគ្នា";
  const PUBLISHED = "Someone published after your preview. Open Publish again. · មានអ្នកផ្សាយរួចហើយ";

  async function txUpdate(id, expectedRev, change) {
    const retry = expectedRev == null;           // add/remove/undo work on the current list → safe to rerun
    for (let attempt = 0; ; attempt++) {
      let seenRev = null;
      try {
        return await fs.runTransaction(db, async tx => {
          const snap = await tx.get(ref(CATS, id));
          if (!snap.exists()) throw new ConflictError("This category no longer exists. Reload.");
          const cur = snap.data(), rev = Number(cur.rev) || 0;
          seenRev = rev;
          if (expectedRev != null && rev !== expectedRev) throw new ConflictError("Someone else changed this category. Reload and try again. · មានអ្នកផ្សេងកែរួច");
          const out = change(cur);
          if (!out) return { rev, changed: false };
          tx.update(ref(CATS, id), { ...out.patch, rev: rev + 1, ...stamp() });
          return { rev: rev + 1, changed: true, ...out.result };
        });
      } catch (e) {
        if (!isPermissionError(e) || seenRev == null) throw e;
        if (await revNow(CATS, id) === seenRev) throw e;          // nothing moved: really not allowed
        if (!retry || attempt >= 3) throw new ConflictError(RACE);
      }
    }
  }

  return {
    // ---------- reading ----------
    watchCategories(cb, onError) {
      return fs.onSnapshot(fs.collection(db, CATS), snap => cb(snap.docs.map(d => ({ ...d.data(), id: d.id }))), onError);
    },
    async listCategories() {
      const snap = await fs.getDocs(fs.collection(db, CATS));
      return snap.docs.map(d => ({ ...d.data(), id: d.id }));
    },
    // shop_admin is readable only by admins, so this is also the admin check (server-side, no email list in the app)
    async loadItems() {
      try {
        const s = await fs.getDoc(ref(...PATHS.items));
        return { admin: true, rev: s.exists() ? Number(s.data().rev) || 0 : 0, items: s.exists() ? s.data().items || {} : {} };
      } catch (e) {
        if (isPermissionError(e)) return { admin: false, rev: 0, items: {} };
        throw e;
      }
    },
    // same, kept live (1 doc): a second admin device sees hide / name / price changes at once.
    // A permission error = not an admin → read-only screens.
    watchItems(cb, onError) {
      return fs.onSnapshot(ref(...PATHS.items),
        s => cb({ admin: true, rev: s.exists() ? Number(s.data().rev) || 0 : 0, items: s.exists() ? s.data().items || {} : {} }),
        e => { if (isPermissionError(e)) cb({ admin: false, rev: 0, items: {} }); else onError?.(e); });
    },
    // the saved previous publish, for the Restore dialog (1 read)
    async lastGoodInfo() {
      const s = await fs.getDoc(ref(...PATHS.lastGood));
      if (!s.exists()) return null;
      const d = s.data();
      return { rev: d.rev, count: d.count, cats: d.cats, hash: d.hash, at: d.at || null, saved_at: d.saved_at || null };
    },
    // what is live now: meta (1 read) + catalog only when the hash differs from `cached`
    async readLive(cached) {
      const m = await fs.getDoc(ref(...PATHS.meta));
      if (!m.exists()) return { meta: null, catalog: null };
      const meta = m.data();
      if (cached?.hash === meta.hash && cached?.catalog) return { meta, catalog: cached.catalog, fromCache: true };
      const c = await fs.getDoc(ref(...PATHS.catalog));
      if (!c.exists()) throw new Error("catalog_meta exists but catalog is missing");
      return { meta, catalog: await decodeCatalog(c.data()) };
    },

    // ---------- categories ----------
    async createCategory({ km, en, slug, show = false, show_home = false, sort = "manual", order }, existing) {
      km = cleanText(km, 60); en = cleanText(en, 60);
      slug = slug ? slug : slugify(en);
      if (!km) throw new Error("Khmer name is required · ត្រូវមានឈ្មោះខ្មែរ");
      if (!validSlug(slug)) throw new Error("Link name: use a-z, 0-9 and dashes (e.g. polo)");
      if (slugTakenBy(existing, slug, null)) throw new Error(`Link name "${slug}" is already used`);
      const id = newId();
      await fs.runTransaction(db, async tx => {
        const s = await tx.get(ref(CATS, id));
        if (s.exists()) throw new ConflictError("Try again");
        tx.set(ref(CATS, id), {
          km, en, slug, old_slugs: [], cover: null, show: !!show, show_home: !!show_home,
          order: Number.isFinite(order) ? order : 999, sort: SORTS.includes(sort) ? sort : "manual",
          product_ids: [], rev: 1, deleted: false, created_at: fs.serverTimestamp(), created_by: userEmail(), ...stamp(),
        });
      });
      return id;
    },
    // name / link / cover / show / home / sort. A changed link name keeps the old one working.
    updateCategory(id, expectedRev, patch, existing) {
      return txUpdate(id, expectedRev, cur => {
        const p = {};
        if ("km" in patch) { p.km = cleanText(patch.km, 60); if (!p.km) throw new Error("Khmer name is required · ត្រូវមានឈ្មោះខ្មែរ"); }
        if ("en" in patch) p.en = cleanText(patch.en, 60);
        if ("show" in patch) p.show = !!patch.show;
        if ("show_home" in patch) p.show_home = !!patch.show_home;
        if ("sort" in patch) { if (!SORTS.includes(patch.sort)) throw new Error("bad sort"); p.sort = patch.sort; }
        if ("cover" in patch) p.cover = patch.cover ? { url: String(patch.cover.url || ""), source: patch.cover.source || "product" } : null;
        if ("slug" in patch && patch.slug !== cur.slug) {
          if (!validSlug(patch.slug)) throw new Error("Link name: use a-z, 0-9 and dashes (e.g. polo)");
          const other = slugTakenBy(existing, patch.slug, id);
          if (other) throw new Error(`Link name "${patch.slug}" is already used by ${other.km || other.id}`);
          p.slug = patch.slug;
          p.old_slugs = [...new Set([...(cur.old_slugs || []), cur.slug].filter(s => s && s !== patch.slug))];
        }
        return { patch: p };
      });
    },
    // soft delete / restore: products and memberships stay in the doc, so Restore is exact
    setCategoryDeleted(id, expectedRev, deleted) {
      return txUpdate(id, expectedRev, () => ({ patch: { deleted: !!deleted, deleted_at: deleted ? fs.serverTimestamp() : null, deleted_by: deleted ? userEmail() : null } }));
    },
    // category order on the website: every category's rev must still match
    async reorderCategories(ordered) {           // [{ id, rev }] in the new order
      try {
        return await fs.runTransaction(db, async tx => {
          const snaps = [];
          for (const c of ordered) snaps.push(await tx.get(ref(CATS, c.id)));
          snaps.forEach((s, i) => { if (!s.exists() || (Number(s.data().rev) || 0) !== ordered[i].rev) throw new ConflictError("Categories changed meanwhile. Reload. · មានការកែ"); });
          snaps.forEach((s, i) => tx.update(ref(CATS, ordered[i].id), { order: i + 1, rev: ordered[i].rev + 1, ...stamp() }));
          return true;
        });
      } catch (e) {
        if (!isPermissionError(e)) throw e;
        for (const c of ordered) if (await revNow(CATS, c.id) !== c.rev) throw new ConflictError(RACE);
        throw e;
      }
    },

    // ---------- membership ----------
    addToCategory(id, ids) {
      return txUpdate(id, null, cur => {
        const { list, added } = addIds(cur.product_ids, ids);
        return added.length ? { patch: { product_ids: list }, result: { added } } : null;
      }).then(r => ({ added: [], ...r }));
    },
    removeFromCategory(id, ids) {
      return txUpdate(id, null, cur => {
        const { list, removed } = removeIds(cur.product_ids, ids);
        return removed.length ? { patch: { product_ids: list }, result: { removed } } : null;
      }).then(r => ({ removed: [], ...r }));
    },
    undoRemove(id, removed) {
      return txUpdate(id, null, cur => ({ patch: { product_ids: undoRemove(cur.product_ids, removed) } }));
    },
    undoAdd(id, addedIds) {
      return txUpdate(id, null, cur => ({ patch: { product_ids: removeIds(cur.product_ids, addedIds).list } }));
    },
    // manual order: only if nobody changed the list since it was shown, and the same ids
    reorder(id, expectedRev, newList) {
      return txUpdate(id, expectedRev, cur => {
        const a = [...(cur.product_ids || [])].sort(), b = [...newList].sort();
        if (JSON.stringify(a) !== JSON.stringify(b)) throw new ConflictError("The list changed meanwhile. Reload.");
        return { patch: { product_ids: [...newList] } };
      });
    },

    // ---------- per-product shop settings (hide, Khmer name, price shown) ----------
    async setItem(productId, patch, expectedItemRev) {
      for (let attempt = 0; ; attempt++) {
        let seenRev = null;
        try { return await this._setItemOnce(productId, patch, expectedItemRev, r => { seenRev = r; }); }
        catch (e) {
          if (!isPermissionError(e) || seenRev == null) throw e;
          if (await revNow(...PATHS.items) === seenRev) throw e;
          if (expectedItemRev != null || attempt >= 3) throw new ConflictError(RACE);
        }
      }
    },
    _setItemOnce(productId, patch, expectedItemRev, saw) {
      return fs.runTransaction(db, async tx => {
        const s = await tx.get(ref(...PATHS.items));
        const cur = s.exists() ? s.data() : { items: {}, rev: 0 };
        saw(Number(cur.rev) || 0);
        const old = cur.items?.[productId] || {};
        if (expectedItemRev != null && (Number(old.rev) || 0) !== expectedItemRev) throw new ConflictError("Someone else changed this product's shop settings. Reload.");
        const next = { ...old };
        if ("hidden" in patch) next.hidden = !!patch.hidden;
        if ("km" in patch) next.km = cleanText(patch.km, SHOP.maxNameText);
        if ("price" in patch) next.price = cleanText(patch.price, SHOP.maxPriceText);
        next.rev = (Number(old.rev) || 0) + 1;
        next.at = Date.now();
        const docRev = (Number(cur.rev) || 0) + 1;
        if (s.exists()) tx.update(ref(...PATHS.items), { [`items.${productId}`]: next, rev: docRev, ...stamp() });
        else tx.set(ref(...PATHS.items), { items: { [productId]: next }, rev: docRev, ...stamp() });
        return { item: next, rev: docRev };
      });
    },

    // ---------- publish / restore ----------
    // basis = what the preview was built from: { metaRev, cats: { id: rev }, itemsRev }
    async publish(built, basis, publishId) {
      const nextRev = (basis.metaRev || 0) + 1;
      const enc = await encodeCatalog(built.catalog, { rev: nextRev, publishId });
      if (enc.bytes > SHOP.blockAtBytes) throw new Error(`Catalog too big (${enc.bytes} bytes)`);
      try { await fs.runTransaction(db, async tx => {
        const m = await tx.get(ref(...PATHS.meta));
        const curRev = m.exists() ? Number(m.data().rev) || 0 : 0;
        if (curRev !== (basis.metaRev || 0)) throw new ConflictError(PUBLISHED);
        for (const [id, rev] of Object.entries(basis.cats || {})) {
          const s = await tx.get(ref(CATS, id));
          if (!s.exists() || (Number(s.data().rev) || 0) !== rev) throw new ConflictError("A category changed after your preview. Open Publish again.");
        }
        const it = await tx.get(ref(...PATHS.items));
        if ((it.exists() ? Number(it.data().rev) || 0 : 0) !== (basis.itemsRev || 0)) throw new ConflictError("Shop settings changed after your preview. Open Publish again.");
        const cur = m.exists() ? await tx.get(ref(...PATHS.catalog)) : null;
        if (cur?.exists()) tx.set(ref(...PATHS.lastGood), { ...cur.data(), saved_at: fs.serverTimestamp(), saved_by: userEmail() });
        const at = fs.serverTimestamp();
        tx.set(ref(...PATHS.catalog), { ...enc.catalogDoc, cats: built.catalog.categories.length, bytes: enc.bytes, at });
        tx.set(ref(...PATHS.meta), { ...enc.metaDoc, at });
      }); } catch (e) {
        if (isPermissionError(e) && Math.max(0, await revNow(...PATHS.meta)) !== (basis.metaRev || 0)) throw new ConflictError(PUBLISHED);
        throw e;
      }
      return { rev: nextRev, hash: enc.hash, bytes: enc.bytes, count: enc.metaDoc.count };
    },
    // after a timeout / lost connection: did that publish land? (never just retry blind)
    async reconcile(publishId) {
      const m = await fs.getDoc(ref(...PATHS.meta));
      return { landed: m.exists() && m.data().publish_id === publishId, meta: m.exists() ? m.data() : null };
    },
    // put the previous publish back (it becomes a new rev; the replaced one becomes last_good)
    async restoreLastGood(expectedMetaRev, publishId) {
      try { return await this._restoreOnce(expectedMetaRev, publishId); }
      catch (e) {
        if (isPermissionError(e) && Math.max(0, await revNow(...PATHS.meta)) !== expectedMetaRev) throw new ConflictError(PUBLISHED);
        throw e;
      }
    },
    _restoreOnce(expectedMetaRev, publishId) {
      return fs.runTransaction(db, async tx => {
        const m = await tx.get(ref(...PATHS.meta)), lg = await tx.get(ref(...PATHS.lastGood)), c = await tx.get(ref(...PATHS.catalog));
        if (!lg.exists()) throw new Error("No earlier publish saved yet");
        const curRev = m.exists() ? Number(m.data().rev) || 0 : 0;
        if (curRev !== expectedMetaRev) throw new ConflictError(PUBLISHED);
        const { saved_at, saved_by, ...old } = lg.data();
        await decodeCatalog(old);                              // never restore something broken
        const rev = curRev + 1, at = fs.serverTimestamp();
        if (c.exists()) tx.set(ref(...PATHS.lastGood), { ...c.data(), saved_at: at, saved_by: userEmail() });
        tx.set(ref(...PATHS.catalog), { ...old, rev, publish_id: publishId, at });
        tx.set(ref(...PATHS.meta), { schema: old.schema, version: old.version, hash: old.hash, rev, count: old.count, cats: old.cats, bytes: old.bytes, publish_id: publishId, at });
        return { rev, hash: old.hash, count: old.count };
      });
    },
  };
}
