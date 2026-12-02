const express = require("express");
const jwt = require("jsonwebtoken");
const prisma = require("../db");
const { safeErrorMessage } = require("../utils/helpers");
const { SLIM_SELECT, PUBLIC_WHERE } = require("../utils/products");

const router = express.Router();

const ML_URL = process.env.ML_URL || "http://localhost:8000";
const ML_TIMEOUT_MS = Number(process.env.ML_TIMEOUT_MS || 1500);
const RRF_K = 60;
const KEYWORD_TAKE = 200;
const RELATED_TAKE = 200;
const DEFAULT_TOP = 100;
const MAX_TOP = 500;
const REC_MIN = 4; // below this the shelf falls back to popular products

/* Tiny in-memory response cache. Search is public, so identical queries can
   share a result for the same 60s window we already advertise to browsers. */
const SEARCH_CACHE = new Map();
const SEARCH_CACHE_TTL_MS = 60_000;
const SEARCH_CACHE_MAX = 200;

const SEARCH_SELECT = {
  ...SLIM_SELECT,
  description: true,
};

/* Collapse common spaced spellings before scoring. Without this, "i phone"
   splits into ["i", "phone"] and the one-letter "i" matches nearly every
   product by substring. */
function normalizeQuery(q) {
  return String(q || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\bi\s*phone\b/g, "iphone")
    .replace(/\bone\s*plus\b/g, "oneplus")
    .replace(/\bair\s*pods\b/g, "airpods")
    .replace(/\bt\s*shirt\b/g, "tshirt")
    .trim();
}

function tokenize(q) {
  const tokens = normalizeQuery(q).split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length <= 1) return tokens;
  /* A stray single letter ("i phone", "t shirt") adds noise, not relevance. */
  const filtered = tokens.filter((t) => t.length > 1 || /^\d+$/.test(t));
  return filtered.length > 0 ? filtered : tokens;
}

/* Small synonym table so natural-language queries still hit typed catalogue
   names ("mobile" → "phone", "fridge" → "refrigerator"). Applied with a lower
   weight than the literal token so exact matches always win. */
const SYNONYMS = {
  phone: ["mobile", "smartphone", "cellphone"],
  mobile: ["phone", "smartphone", "cellphone"],
  smartphone: ["phone", "mobile"],
  cellphone: ["phone", "mobile"],
  laptop: ["notebook", "computer"],
  computer: ["laptop", "pc"],
  pc: ["computer", "laptop"],
  tv: ["television"],
  television: ["tv"],
  fridge: ["refrigerator"],
  refrigerator: ["fridge"],
  shoes: ["footwear", "sneakers"],
  sneakers: ["shoes", "footwear"],
  footwear: ["shoes", "sneakers"],
  watch: ["watches", "wristwatch"],
  watches: ["watch", "wristwatch"],
  earphones: ["earbuds", "headphones"],
  earbuds: ["earphones", "headphones"],
  headphones: ["earphones", "headset"],
  shirt: ["tshirt", "t-shirt", "top"],
  tshirt: ["shirt", "t-shirt"],
  "t-shirt": ["tshirt", "shirt"],
  iphone: ["phone", "mobile", "smartphone", "cellphone"],
  bag: ["backpack", "handbag"],
  backpack: ["bag"],
  ac: ["airconditioner", "air-conditioner"],
  airconditioner: ["ac"],
};

/* Accessories and companion products that should appear after the exact
   product matches. These are scored separately and at a lower weight so a
   phone still ranks above its case, charger, or lens. */
const RELATED_TERMS = {
  iphone: ["case", "cover", "lens", "protector", "tempered", "glass", "charger", "cable", "adapter", "earbuds", "headphones", "powerbank", "holder", "stand", "tripod", "screen"],
  phone: ["case", "cover", "lens", "protector", "tempered", "glass", "charger", "cable", "adapter", "earbuds", "headphones", "powerbank", "holder", "stand", "tripod", "screen"],
  mobile: ["case", "cover", "lens", "protector", "tempered", "glass", "charger", "cable", "adapter", "earbuds", "headphones", "powerbank", "holder", "stand", "tripod", "screen"],
  smartphone: ["case", "cover", "lens", "protector", "tempered", "glass", "charger", "cable", "adapter", "earbuds", "headphones", "powerbank", "holder", "stand", "tripod", "screen"],
  cellphone: ["case", "cover", "lens", "protector", "tempered", "glass", "charger", "cable", "adapter", "earbuds", "headphones", "powerbank", "holder", "stand", "tripod", "screen"],
  laptop: ["sleeve", "bag", "charger", "adapter", "mouse", "keyboard", "stand", "dock", "hub", "cooling"],
  camera: ["lens", "tripod", "bag", "memory", "card", "battery", "strap", "flash"],
  watch: ["strap", "band", "charger", "case", "protector"],
  tv: ["mount", "stand", "remote", "cable", "hdmi"],
  headphones: ["case", "cover", "earpads", "cable", "adapter"],
  earbuds: ["case", "cover", "earpads", "cable", "adapter"],
  shoes: ["socks", "laces", "cleaner", "insoles"],
};

const ACCESSORY_HINTS = /(case|cover|lens|protect|temper|glass|charger|cable|adapter|earbud|headphone|speaker|power.?bank|holder|stand|mount|tripod|strap|band|sleeve|bag|keyboard|mouse|dock|hub)/i;

/* Position-aware field relevance: exact word > word prefix > string prefix >
   compact substring > loose substring. Prefix matching is what makes live
   "op" → "open …" style queries feel instant. */
function fieldScore(field, tok) {
  if (!field) return 0;
  const f = String(field).toLowerCase();
  if (!f) return 0;
  const compact = f.replace(/[^a-z0-9]/g, "");
  const words = f.split(/[^a-z0-9]+/).filter(Boolean);
  if (f === tok) return 6;
  if (words.includes(tok)) return 5;
  if (words.some((w) => w.startsWith(tok))) return 4;
  if (f.startsWith(tok)) return 3;
  if (compact.includes(tok)) return 2;
  if (f.includes(tok)) return 1;
  return 0;
}

function expandTokens(toks) {
  const out = [];
  for (const t of toks) {
    out.push({ token: t, weight: 1 });
    const syn = SYNONYMS[t];
    if (syn) {
      for (const s of syn) {
        if (!toks.includes(s)) out.push({ token: s, weight: 0.45 });
      }
    }
  }
  return out;
}

/* Collect the words that describe companions/accessories of the query. The
   query's own tokens are expanded through the synonym table too, so "mobile"
   surfaces the same case/charger/lens set as "phone". */
function relatedTermsFor(toks) {
  const terms = new Set();
  for (const t of toks) {
    for (const term of RELATED_TERMS[t] || []) terms.add(term);
    for (const syn of SYNONYMS[t] || []) {
      for (const term of RELATED_TERMS[syn] || []) terms.add(term);
    }
  }
  return terms;
}

/* Related scoring is deliberately separate from keyword scoring: it only runs
   for products the exact query did not already match, and it rewards items in
   the same category/sub-category as the anchor (e.g. other tech when the query
   is a phone) plus explicit accessory words. This keeps exact products first
   while still filling the grid with covers, chargers, lenses and companions. */
function relatedScore(p, terms, anchorCats, anchorSubs) {
  const name = p.name || "";
  const brand = p.brand || "";
  const cat = String(p.category || "").toLowerCase();
  const sub = String(p.subCategory || "").toLowerCase();
  const desc = p.description || "";
  let score = 0;

  const sameSub = anchorSubs.has(sub);
  const sameCat = anchorCats.has(cat);
  for (const term of terms) {
    const hit =
      fieldScore(name, term) * 1.8 +
      fieldScore(sub, term) * 1.1 +
      fieldScore(brand, term) * 0.8 +
      fieldScore(desc, term) * 0.35;
    /* Generic words like "case" or "bag" should only attach to products in the
       same category/sub-category; otherwise a phone case shows up for a watch
       search. Specific terms (charger, protector, ...) may cross categories. */
    if (hit > 0 && (sameSub || sameCat || term.length >= 5)) score += hit;
  }

  if (sameSub) score += 7;
  else if (sameCat) score += 3.5;

  if (score > 0) {
    /* A little rating nudge keeps good accessories ahead of poor ones without
       ever letting them outrank the real keyword matches. */
    score += Math.min((Number(p.rating) || 0) * 0.15, 0.9);
  }
  return score;
}

function keywordScore(p, expanded, phrase) {
  let score = 0;
  const name = p.name || "";
  const brand = p.brand || "";
  const cat = p.category || "";
  const sub = p.subCategory || "";
  const desc = p.description || "";
  for (const { token, weight } of expanded) {
    score +=
      weight *
      (fieldScore(name, token) * 3 +
        fieldScore(brand, token) * 2.2 +
        fieldScore(cat, token) * 1.4 +
        fieldScore(sub, token) * 1.6 +
        fieldScore(desc, token) * 0.5);
  }
  /* Whole-phrase bonus: "iphone 11" beats products that merely contain both
     words in different places. */
  if (phrase.length > 1) {
    const compactName = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    const compactPhrase = phrase.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (compactPhrase && compactName.includes(compactPhrase)) score += 8;
  }
  return score;
}

async function semanticSearch(query) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ML_TIMEOUT_MS);
  try {
    const res = await fetch(`${ML_URL}/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, top_k: RRF_K }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.results) ? data.results : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function searchCacheKey(q, top) {
  return `${q.trim().toLowerCase()}\u0000${top}`;
}

function readSearchCache(key) {
  const hit = SEARCH_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SEARCH_CACHE_TTL_MS) {
    SEARCH_CACHE.delete(key);
    return null;
  }
  return hit.payload;
}

function writeSearchCache(key, payload) {
  if (SEARCH_CACHE.size >= SEARCH_CACHE_MAX) {
    const oldest = SEARCH_CACHE.keys().next().value;
    if (oldest !== undefined) SEARCH_CACHE.delete(oldest);
  }
  SEARCH_CACHE.set(key, { at: Date.now(), payload });
}

router.get("/", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q) return res.json({ products: [], engine: "keyword", count: 0 });

    const toks = tokenize(q);
    const expanded = expandTokens(toks);
    const top = Math.min(Number(req.query.top) || DEFAULT_TOP, MAX_TOP);
    const cacheKey = searchCacheKey(q, top);
    const cached = readSearchCache(cacheKey);
    if (cached) {
      res.set("Cache-Control", "public, max-age=60");
      return res.json(cached);
    }

    const products = await prisma.product.findMany({
      where: { ...PUBLIC_WHERE, inStock: true },
      select: SEARCH_SELECT,
    });

    if (toks.length === 0) return res.json({ products: [], engine: "keyword", count: 0 });

    const keywordScored = products
      .map((p) => ({ item: p, score: keywordScore(p, expanded, q) }))
      .filter((r) => r.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          (b.item.rating || 0) - (a.item.rating || 0) ||
          (b.item.reviewCount || 0) - (a.item.reviewCount || 0)
      );

    const keyword = keywordScored.slice(0, KEYWORD_TAKE).map((r) => r.item);

    /* Anchors come from the strongest exact matches: their category and
       sub-category define what a "related" item is. */
    const anchorCats = new Set();
    const anchorSubs = new Set();
    for (const p of keywordScored.slice(0, 5)) {
      if (p.item.category) anchorCats.add(String(p.item.category).toLowerCase());
      if (p.item.subCategory) anchorSubs.add(String(p.item.subCategory).toLowerCase());
    }

    const relatedTerms = relatedTermsFor(toks);
    const keywordIds = new Set(keyword.map((p) => p.id));
    const related =
      relatedTerms.size > 0 || anchorCats.size > 0
        ? products
            .filter((p) => !keywordIds.has(p.id))
            .map((p) => ({ item: p, score: relatedScore(p, relatedTerms, anchorCats, anchorSubs) }))
            .filter((r) => r.score > 0)
            .sort(
              (a, b) =>
                b.score - a.score ||
                (b.item.rating || 0) - (a.item.rating || 0) ||
                (b.item.reviewCount || 0) - (a.item.reviewCount || 0)
            )
            .slice(0, RELATED_TAKE)
            .map((r) => r.item)
        : [];

    /* Exact matches always lead; related items extend the list behind them. */
    const merged = [...keyword, ...related];

    res.set("Cache-Control", "public, max-age=60");

    /* The ML step only adds neighbours when the merged list is sparse. */
    if (q.length < 3 || merged.length >= 8) {
      const payload = { products: merged.slice(0, top), engine: "keyword", count: merged.length };
      writeSearchCache(cacheKey, payload);
      return res.json(payload);
    }

    const semanticHits = await semanticSearch(q);
    let engine = "keyword";
    if (semanticHits && semanticHits.length > 0) {
      const byId = new Map(products.map((p) => [p.id, p]));
      /* Drop weak semantic neighbours: only keep hits close to the best score
         (and above a floor). Without this, short/unknown queries drag in
         half the catalogue because every product has *some* similarity. */
      const bestScore = Math.max(...semanticHits.map((h) => Number(h.score) || 0));
      const minScore = Math.max(0.3, bestScore - 0.07);
      const semantic = semanticHits
        .filter((h) => h && (h.score == null || Number(h.score) >= minScore))
        .map((h) => byId.get(h.product_id))
        .filter(Boolean)
        .slice(0, RRF_K);
      if (semantic.length > 0) {
        engine = "hybrid";
        const mergedIds = new Set(merged.map((k) => k.id));
        const semanticOnly = semantic.filter((s) => !mergedIds.has(s.id));
        /* Precision first: keyword + related hits always lead. Semantic
           neighbours only fill gaps up to a small cap. */
        const fillCap = Math.max(0, 8 - merged.length);
        const withSemantic = [...merged, ...semanticOnly.slice(0, fillCap)].slice(0, top);
        const payload = { products: withSemantic, engine, count: withSemantic.length };
        writeSearchCache(cacheKey, payload);
        return res.json(payload);
      }
    }

    const payload = { products: merged.slice(0, top), engine, count: merged.length };
    writeSearchCache(cacheKey, payload);
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

function parseIdList(raw, limit) {
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.map((v) => String(v).trim()).filter(Boolean).slice(0, limit);
  } catch {
    return [];
  }
}

/* Personalised "Recommended for you". Signals come from the client (recently
   viewed ids + past search terms + the live query) and, when the caller is
   signed in, their own order history. The ML service blends them into a single
   preference vector and returns nearest catalogue neighbours; if it's offline
   or the user is brand new we fall back to top-rated popular products so the
   shelf is never empty. */
router.get("/recommend", async (req, res) => {
  try {
    const viewed = parseIdList(req.query.viewed, 16);
    const terms = parseIdList(req.query.terms, 8);
    const q = String(req.query.q || "").trim().slice(0, 80);

    let orderedIds = [];
    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Bearer ")) {
      try {
        const payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
        if (payload && payload.userId && !payload.purpose) {
          const orders = await prisma.order.findMany({
            where: { userId: payload.userId },
            orderBy: { createdAt: "desc" },
            take: 30,
            select: { items: true },
          });
          const ids = [];
          for (const o of orders) {
            if (!Array.isArray(o.items)) continue;
            for (const it of o.items) {
              if (it && it.productId) ids.push(String(it.productId));
            }
          }
          orderedIds = [...new Set(ids)].slice(0, 40);
        }
      } catch {
        /* anonymous / bad token — just no order signal */
      }
    }

    const hasSignals = viewed.length > 0 || terms.length > 0 || q.length > 0 || orderedIds.length > 0;
    let rankedIds = [];

    if (hasSignals) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ML_TIMEOUT_MS + 700);
      try {
        const mlRes = await fetch(`${ML_URL}/recommend`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: q || null,
            search_terms: terms,
            viewed_ids: viewed,
            ordered_ids: orderedIds,
            top_k: 20,
          }),
          signal: ctrl.signal,
        });
        if (mlRes.ok) {
          const data = await mlRes.json();
          if (Array.isArray(data.results)) rankedIds = data.results.map((r) => String(r.product_id));
        }
      } catch {
        /* ML offline — fall through to popular */
      } finally {
        clearTimeout(timer);
      }
    }

    let products = [];
    if (rankedIds.length > 0) {
      const rows = await prisma.product.findMany({
        where: { id: { in: rankedIds }, ...PUBLIC_WHERE, inStock: true },
        select: SEARCH_SELECT,
      });
      const byId = new Map(rows.map((p) => [p.id, p]));
      products = rankedIds.map((id) => byId.get(id)).filter(Boolean);
    }

    if (products.length < REC_MIN) {
      const popular = await prisma.product.findMany({
        where: { ...PUBLIC_WHERE, inStock: true },
        select: SEARCH_SELECT,
        orderBy: [{ rating: "desc" }, { reviewCount: "desc" }],
        take: 20,
      });
      const skip = new Set([...products.map((p) => p.id), ...viewed, ...orderedIds]);
      for (const p of popular) {
        if (products.length >= 20) break;
        if (skip.has(p.id)) continue;
        products.push(p);
      }
    }

    res.set("Cache-Control", "public, max-age=300");
    res.json({ products, engine: rankedIds.length > 0 ? "ml" : "popular" });
  } catch (err) {
    res.status(500).json({ error: safeErrorMessage(err) });
  }
});

module.exports = router;