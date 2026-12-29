// Public product status checks for GET /api/products.
// Fixed list only: never accepts caller-supplied URLs and never exports onRequest*.

const PRODUCT_TIMEOUT_MS = 6000;
const MAX_PARALLEL = 6;
const CACHE_TTL_MS = 15 * 60 * 1000;
const FAILURE_CACHE_TTL_MS = 60 * 1000;
const CACHE_PATH = "/__cache/products/v3";
const APIFY_STORE_URL = "https://api.apify.com/v2/store?username=vimplement&limit=100";
const PARTNER_CLICKS_URL = "https://vimplement-tools.pages.dev/api/partner-clicks";
const PRODUCT_UA = "aimoney-lab/0.2 status-check";

export const PRODUCTS = Object.freeze([
  { id: "apify", name: "Apify tools", url: "https://apify.com/vimplement", group: "self", text: "Small paid tools for checking companies, documents and public data.", price: "Per result" },
  { id: "csv-compare", name: "CSV Compare", url: "https://vimplement-csv-compare.pages.dev/", group: "self", text: "Finds the differences between two CSV or Excel files. Sold once, no subscription.", price: "NOK 799 or 1,999, once" },
  { id: "tender-radar", name: "Nordic Tender Radar", url: "https://nordic-tender-radar.levitinvlad.workers.dev/", group: "self", text: "Finds public tenders in the Nordics and checks Norwegian companies.", price: "USD 29 a month or per lookup" },
  { id: "global-data", name: "Company and health data, worldwide", url: "https://global-x402.vimplement.no/", group: "self", text: "Sanctions, company filings and medical trials, paid per lookup by other programs.", price: "Per lookup" },
  { id: "nordic-data", name: "Tenders and company accounts, Nordics", url: "https://nordic-x402.vimplement.no/", group: "self", text: "EU tenders and Norwegian accounts, paid per lookup by other programs.", price: "Per lookup" },
  { id: "ehf-kit", name: "E-invoice kit", url: "https://www.vimplement.no/ehf", group: "self", text: "A ready import file and guide for sending e-invoices. Sold once.", price: "NOK 790, once" },
  { id: "partner-links", name: "Affiliate links", url: "https://vimplement-tools.pages.dev/compliance-audit/", group: "self", text: "Links to other companies on the free checks. A sign-up through a link pays a share." },
  { id: "angle-lab", name: "Angle Lab", url: "https://specads.pages.dev/", group: "work", text: "Five short video ads for one product, delivered in 48 hours." },
  { id: "fakturaflyt", name: "Fakturaflyt", url: "https://fakturaflyt.pages.dev/", group: "work", text: "Gets a Norwegian company ready for electronic invoices, at a fixed price." },
  { id: "vimplement", name: "VImplement", url: "https://www.vimplement.no/", group: "work", text: "The company site, for automation and reports." },
  { id: "free-checks", name: "Free online checks", url: "https://vimplement-tools.pages.dev/", group: "demo", text: "22 free checks that lead to the paid tools." },
  { id: "storewatch", name: "StoreWatch", url: "https://storewatch-app.pages.dev/", group: "demo", text: "Tells a shop when a competitor on Shopify changes a price or runs out of stock. Free to try, no payment yet." },
  { id: "bookingflyt", name: "Bookingflyt", url: "https://bookingflyt.pages.dev/", group: "demo", text: "Online booking for service companies." },
  { id: "styringsdata", name: "Styringsdata", url: "https://styringsdata.pages.dev/", group: "demo", text: "Management reports in Power BI." },
  { id: "vinvest", name: "VInvest", url: "https://vlinvest.pages.dev/", group: "demo", text: "Portfolio planning for Norwegian investors." },
]);

function stateFromStatus(status) {
  if (status >= 200 && status <= 399) return "up";
  if (status === 404 || status === 410 || status >= 500) return "down";
  return "unknown";
}

async function withTimeout(fn, timeoutMs) {
  const ctrl = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { ctrl.abort(); } catch { /* already settled */ }
      reject(new Error("timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(ctrl.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function makePool(limit) {
  let active = 0;
  const waiting = [];
  const acquire = () => new Promise((resolve) => {
    if (active < limit) { active++; resolve(); }
    else waiting.push(resolve);
  });
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  return async (fn) => {
    await acquire();
    try { return await fn(); } finally { release(); }
  };
}

async function checkOneProduct(product, fetchImpl, checkedAt, timeoutMs) {
  let state = "down";
  try {
    const res = await withTimeout(
      (signal) => fetchImpl(product.url, { method: "GET", redirect: "follow", signal, headers: { "user-agent": PRODUCT_UA } }),
      timeoutMs
    );
    try { await res?.body?.cancel?.(); } catch { /* status is enough */ }
    state = stateFromStatus(Number(res && res.status));
  } catch {
    state = "down";
  }
  return {
    id: product.id,
    name: product.name,
    url: product.url,
    text: product.text,
    ...(product.price ? { price: product.price } : {}),
    group: product.group,
    state,
    checked_at: checkedAt,
  };
}

async function checkApify(fetchImpl, timeoutMs) {
  try {
    return await withTimeout(async (signal) => {
      const res = await fetchImpl(APIFY_STORE_URL, {
        method: "GET",
        redirect: "follow",
        signal,
        headers: { "user-agent": PRODUCT_UA, accept: "application/json" },
      });
      if (!res || !res.ok) {
        try { await res?.body?.cancel?.(); } catch { /* failed response */ }
        return null;
      }
      const body = await res.json();
      const data = body && body.data;
      const total = Number(data && data.total);
      if (!Number.isFinite(total) || total < 0 || !Array.isArray(data && data.items)) return null;
      const tools_used_30d = data.items.filter((it) => Number(it && it.stats && it.stats.totalUsers30Days) > 0).length;
      return { tools: total, tools_used_30d };
    }, timeoutMs);
  } catch {
    return null;
  }
}

async function checkPartnerClicks(fetchImpl, timeoutMs) {
  try {
    return await withTimeout(async (signal) => {
      const res = await fetchImpl(PARTNER_CLICKS_URL, {
        method: "GET",
        redirect: "follow",
        signal,
        headers: { "user-agent": PRODUCT_UA, accept: "application/json" },
      });
      if (!res || !res.ok) {
        try { await res?.body?.cancel?.(); } catch { /* failed response */ }
        return null;
      }
      const body = await res.json();
      if (!body || typeof body !== "object" || body.ok !== true) return null;
      const days = body.days;
      const clicks = body.clicks;
      if (typeof days !== "number" || !Number.isInteger(days) || days <= 0) return null;
      if (typeof clicks !== "number" || !Number.isInteger(clicks) || clicks < 0) return null;
      return { days, clicks };
    }, timeoutMs);
  } catch {
    return null;
  }
}

export async function checkProducts(products = PRODUCTS, fetchImpl = globalThis.fetch, now = Date.now(), opts = {}) {
  const list = Array.isArray(products) ? products : [];
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs) : PRODUCT_TIMEOUT_MS;
  const checkedAt = new Date(now).toISOString();
  const run = makePool(MAX_PARALLEL);
  const [checked, apify, partner_clicks] = await Promise.all([
    Promise.all(list.map((p) => run(() => checkOneProduct(p, fetchImpl, checkedAt, timeoutMs)))),
    run(() => checkApify(fetchImpl, timeoutMs)),
    run(() => checkPartnerClicks(fetchImpl, timeoutMs)),
  ]);
  return { products: checked, apify, partner_clicks, checked_at: checkedAt };
}

export function productsCacheTtlMs(result) {
  const list = result && Array.isArray(result.products) ? result.products : [];
  const anyUp = list.some((p) => p && p.state === "up");
  return anyUp ? CACHE_TTL_MS : FAILURE_CACHE_TTL_MS;
}

let memCache = null;

export function _resetProductsCacheForTests() {
  memCache = null;
}

const defaultCache = () => (typeof caches !== "undefined" && caches && caches.default ? caches.default : null);

export async function getProductsCached({ origin, fetchImpl, now, cache, timeoutMs, checkImpl } = {}) {
  const getNow = typeof now === "function" ? now : () => (now === undefined ? Date.now() : Number(now));
  const current = getNow();
  if (memCache && current < memCache.expiresAt) return memCache.data;

  const useFetch = fetchImpl || globalThis.fetch;
  const runCheck = checkImpl || checkProducts;
  const useCache = cache === undefined ? defaultCache() : cache;
  const cacheKey = useCache && origin ? new Request(new URL(CACHE_PATH, origin).toString(), { method: "GET" }) : null;

  if (cacheKey) {
    try {
      const hit = await useCache.match(cacheKey);
      if (hit) {
        const data = await hit.json();
        const checkedMs = Date.parse(String((data && data.checked_at) || ""));
        const ttlMs = productsCacheTtlMs(data);
        const expiresAt = checkedMs + ttlMs;
        if (Number.isFinite(checkedMs) && Array.isArray(data && data.products) && expiresAt > getNow()) {
          if (!memCache || expiresAt > memCache.expiresAt) memCache = { data, expiresAt };
          return data;
        }
      }
    } catch { /* fall through to a fresh check */ }
  }

  let ts;
  let data;
  try {
    ts = getNow();
    data = await runCheck(PRODUCTS, useFetch, ts, { timeoutMs });
  } catch (err) {
    if (memCache && memCache.data) return memCache.data;
    throw err;
  }
  const ttlMs = productsCacheTtlMs(data);
  const expiresAt = ts + ttlMs;
  if (!memCache || expiresAt > memCache.expiresAt) {
    memCache = { data, expiresAt };
    if (cacheKey) {
      try {
        await useCache.put(cacheKey, new Response(JSON.stringify(data), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${Math.floor(ttlMs / 1000)}`,
          },
        }));
      } catch { /* in-memory cache still holds this result */ }
    }
  }
  return data;
}
