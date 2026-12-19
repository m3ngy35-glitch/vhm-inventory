// ============================================================================
// shop-config.js — every VHM Shop setting in one place.
// Change a value here; no other shop file needs editing.
// ============================================================================

export const SHOP = {
  // public website (its own GitHub repo + Pages site)
  siteUrl: "https://m3ngy35-glitch.github.io/vhm-shop/",

  // public catalog format (the website checks these two before using a catalog)
  schema: "vhm-shop-catalog",
  version: 1,

  // Firestore refuses a document over 1 MiB (1,048,576 bytes, counted with Firestore's own
  // size rules). Publish is blocked above this, leaving room for the doc's other fields.
  maxDocBytes: 1048576,
  blockAtBytes: 1000000,

  // Launch size (owner 18 Dec): keep the site light, about 50–100 codes, only what an admin
  // adds. Nothing is added automatically. Over this number Publish shows a warning (not a block).
  launchMaxCodes: 100,

  // Publish asks for an extra confirmation when it would take many codes off the site
  massRemovalMin: 10,          // at least this many codes removed…
  massRemovalShare: 0.3,       // …and at least this share of what is live now

  // only photos stored in VHM Inventory's own Firebase Storage bucket are published
  photoOrigin: "https://firebasestorage.googleapis.com",
  photoBucketPath: "/v0/b/vhm-data.firebasestorage.app/o/",

  // a price typed by hand for the website ("Price shown") can't be longer than this
  maxPriceText: 24,
  maxNameText: 80,
  maxPhotos: 8,

  // The website's stock file (shop_public/stock, kept up to date by any open VHM Inventory):
  // a code with this many pieces or fewer in total is marked "few left". No counts are published.
  fewLeft: 2,

  // link names (?cat=…): lowercase a-z, 0-9 and dashes
  slugMax: 40,
};
