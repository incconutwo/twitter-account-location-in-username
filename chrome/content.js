// ─────────────────────────────────────────────────────────────
//  Config
// ─────────────────────────────────────────────────────────────
const API_ENDPOINT = 'https://twitter-countries-api.tnemoroccan.workers.dev';
const EXPIRY_DAYS       = 90;
const STALE_WINDOW_DAYS = 120;
const EXPIRY_EMPTY_DAYS = 14;
const STORE_LIMIT       = 10000;
const MEMORY_CACHE_LIMIT = 10000;
const CLOUD_BATCH_MAX   = 50;
const MISS_TTL          = 86_400_000;    // 24h cooldown for failed/not found users
const DRAIN_INTERVAL    = 60;            // ms – micro-batch MutationObserver events
const TWITTER_PARALLEL  = 3;
const TWITTER_STAGGER_MS = 1000; // Paced delay between Twitter lookup batches to prevent 429 rate limits
const LAZY_DELAY_MS     = 150;  // Debounce: ignore elements scrolled past quickly
const SUBMIT_FLUSH_MS   = 600_000;       // 10 min auto-flush cloud submissions
const CLOCK_TICK_MS     = 60_000;        // local-time refresh interval
const COUNTRY_TOTAL     = 195;
const NEGATIVE_MAP_CAP  = 10000;         // max negative cache entries
const CLOUD_BACKOFF_BASE = 1000;         // base backoff ms for cloud failures
const CLOUD_BACKOFF_MAX  = 60_000;       // max backoff ms
const CLOUD_INITIAL_BATCH_MS = 50;       // fast 50ms flush on initial load / after pause
const CLOUD_SCROLL_BATCH_MS  = 500;      // 500ms coalesced batch window during continuous scroll
const RATE_LIMIT_RETRY_MS    = 125_000;  // just past the 2 min negative-cache entry
const CLOUD_MISS_COOLDOWN_MS = 3 * 86_400_000; // 3-day cooldown before re-asking Cloudflare for a known D1 miss

// 2026 X UI: posts are bare <article> elements and user rows are div[role="link"][data-href].
// The data-testid selectors are kept for anyone still served the legacy UI.
const ELEMENT_SELECTORS =
  'article, div[role="link"][data-href], [data-testid="UserCell"], [data-testid="User-Names"], [data-testid="User-Name"]';
const USER_ROW_SELECTOR = '[data-testid="UserCell"], div[role="link"][data-href]';
const PRIMARY_SELECTOR  = '[data-testid="primaryColumn"], main';
const RESERVED_PATHS = new Set(['home','explore','notifications','messages','search','i','settings','compose','bookmarks','jobs']);

// ─────────────────────────────────────────────────────────────
//  State
// ─────────────────────────────────────────────────────────────
let enabled         = true;
let filteredRegions = [];
let blockedRegions  = [];
// TEMP hotfix: disable continent/region auto-hide until UI is finished
const ENABLE_REGION_BLOCKING = false;
let onlyVerified    = false;
let autoFilter      = false;
let discoveryOn     = true;
let devDataSource   = 'auto';
let devShowSourceBanner = false;
let alwaysLoadComments = false;
let blockVpnMode    = false;
let bypassFollowedMode = true;
let rateLimitUntil  = 0;
let isProUser       = false;

// Queues / flags
let cloudBusy       = false;
let twitterBusy     = false;
let cloudBatchTimer = null;
let cloudFailCount  = 0;               // consecutive cloud failures for backoff
let cloudBackoffUntil = 0;             // timestamp until which cloud requests are paused
let lastCloudFetchTime = 0;            // timestamp of last Cloudflare batch request

const dataMap          = new Map();  // screenName → { location, verified, timezone, expiry }
const negativeMap      = new Map();  // screenName → expiryTs
const flightMap        = new Map();  // screenName → Promise  (dedup concurrent fetches)
const cloudPending     = [];         // { screenName, resolve, reject }
const twitterPending   = [];         // { screenName, resolve, reject }
const submitBuffer     = [];
let   submitTimer      = null;
const submittedSession = new Set();
const blockedUsersSession = new Set();
const autoBlockedUsersSession = new Set();
let   submittedHistory = new Set();
let   watcherRef       = null;       // MutationObserver handle

// Pro users community tracking
const proUsersSet = new Set();
let lastProUsersFetchTime = 0;

async function fetchProUsers() {
  const now = Date.now();
  if (now - lastProUsersFetchTime < 1000 * 60 * 15 && proUsersSet.size > 0) return;
  try {
    const res = await fetchWithTimeout(`${API_ENDPOINT}/pro-users`, { timeout: 4000 });
    if (res.ok) {
      const data = await res.json();
      if (data && data.users) {
        proUsersSet.clear();
        for (const u of Object.keys(data.users)) {
          proUsersSet.add(u.toLowerCase());
        }
        lastProUsersFetchTime = now;
      }
    }
  } catch (_) {}
}

function getCurrentTwitterUsername() {
  if (cachedCurrentUser) return cachedCurrentUser.toLowerCase();
  checkIsOwnPost(document.body, '');
  return cachedCurrentUser ? cachedCurrentUser.toLowerCase() : null;
}

async function maybeSyncProUserHandle() {
  if (!isProUser) return;
  const username = getCurrentTwitterUsername();
  if (!username) return;

  const local = await disk.read(['pro_membership_data', 'pro_synced_handle']);
  if (local.pro_synced_handle === username) return;

  const key = local.pro_membership_data?.key;
  if (!key) return;

  try {
    const res = await fetch(`${API_ENDPOINT}/link-pro-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, twitter_username: username })
    });
    if (res.ok) {
      await disk.write({ pro_synced_handle: username });
      proUsersSet.add(username);
      reevaluateProcessedNodes();
    }
  } catch (_) {}
}

// Visibility queue
let   watched    = new WeakSet();
const lazyTimers = new WeakMap();  // element → setTimeout id (scroll debounce)
const viewport   = new IntersectionObserver(onVisible, { rootMargin: '50px 0px 200px 0px' });

// Toast
let toastCSSReady = false;
let toastQueue    = [];
let toastBusy     = false;

let milestoneToastQueue = [];
let milestoneToastBusy  = false;

// Tooltip
let tip = null;

// ─────────────────────────────────────────────────────────────
//  Storage adapter (Chrome / Firefox)
// ─────────────────────────────────────────────────────────────
function gone() { return !chrome.runtime?.id; }

async function fetchWithTimeout(resource, options = {}) {
  const { timeout = 8000, ...rest } = options;
  return fetch(resource, { ...rest, signal: AbortSignal.timeout(timeout) });
}

const storage = typeof browser !== 'undefined' ? browser.storage.local : chrome.storage.local;
const disk = {
  read: async (keys) => gone() ? {} : storage.get(keys),
  write: async (obj) => { if (!gone()) await storage.set(obj); }
};

// ─────────────────────────────────────────────────────────────
//  DataStore — cache, eviction, disk flush, cloud submit
// ─────────────────────────────────────────────────────────────
// IndexedDB Cache Wrapper
const DB_NAME = 'TwitterLocationCacheDB';
const STORE_NAME = 'locations';
const DB_VERSION = 1;

let dbInstance = null;

function getDB() {
  if (dbInstance) return Promise.resolve(dbInstance);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'username' });
      }
    };
    request.onsuccess = (e) => {
      dbInstance = e.target.result;
      resolve(dbInstance);
    };
    request.onerror = (e) => {
      reject(e.target.error);
    };
  });
}

async function dbGet(username) {
  try {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const txn = db.transaction(STORE_NAME, 'readonly');
      const store = txn.objectStore(STORE_NAME);
      const req = store.get(username.toLowerCase());
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch (_) {
    return null;
  }
}

async function dbSet(username, data) {
  try {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const txn = db.transaction(STORE_NAME, 'readwrite');
      const store = txn.objectStore(STORE_NAME);
      const req = store.put({ username: username.toLowerCase(), ...data });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (_) {}
}


async function dbDeleteBatch(usernames) {
  if (!usernames || usernames.length === 0) return;
  try {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const txn = db.transaction(STORE_NAME, 'readwrite');
      const store = txn.objectStore(STORE_NAME);
      for (const u of usernames) {
        store.delete(u.toLowerCase());
      }
      txn.oncomplete = () => resolve();
      txn.onerror = () => reject(txn.error);
    });
  } catch (_) {}
}

async function dbClear() {
  try {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const txn = db.transaction(STORE_NAME, 'readwrite');
      const store = txn.objectStore(STORE_NAME);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch (_) {}
}

async function hydrate() {
  try {
    const db = await getDB();
    const now = Date.now();
    const staleEdge = now - STALE_WINDOW_DAYS * 86_400_000;
    const toDelete = [];
    let needsOneTimeNullClean = false;
    try {
      if (!localStorage.getItem('_tf_null_cleaned_v1')) {
        needsOneTimeNullClean = true;
        localStorage.setItem('_tf_null_cleaned_v1', '1');
      }
    } catch (_) {}
    
    return new Promise((resolve) => {
      const txn = db.transaction(STORE_NAME, 'readonly');
      const store = txn.objectStore(STORE_NAME);
      const request = store.openCursor();
      
      request.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          const entry = cursor.value;
          const hasRecentCloudCheck = entry.cloudCheckedAt && (now - entry.cloudCheckedAt < CLOUD_MISS_COOLDOWN_MS);
          if (entry.expiry <= staleEdge || (needsOneTimeNullClean && !entry.location && !hasRecentCloudCheck)) {
            toDelete.push(entry.username);
          } else if (entry.expiry > now && dataMap.size < MEMORY_CACHE_LIMIT && entry.username && dataMap.get(entry.username)?.location === undefined) {
            // Pre-warm RAM cache on startup while preserving any passive metadata already captured
            const existing = dataMap.get(entry.username);
            dataMap.set(entry.username, {
              ...entry,
              following: (existing?.following || entry.following) ?? false,
              verified: (existing?.verified || entry.verified) ?? false
            });
          }
          cursor.continue();
        } else {
          if (toDelete.length > 0) {
            dbDeleteBatch(toDelete).then(() => resolve());
          } else {
            resolve();
          }
        }
      };
      request.onerror = () => resolve();
    });
  } catch (_) {}
}

function record(username, location, verified = false, apiTz = null, isRegion = false, following = false, cloudCheckedAt = undefined) {
  if (gone()) return;
  const userKey = username.toLowerCase();
  const existing = dataMap.get(userKey);

  // Sanitize: any non-empty location string that does not map to a country flag is treated as null
  let finalLocation = (location && !getCountryFlag(location)) ? null : location;
  let finalVerified = verified;
  let finalIsRegion = isRegion;
  let finalTz = apiTz;
  let finalFollowing = following;
  let finalCloudCheckedAt = cloudCheckedAt ?? existing?.cloudCheckedAt ?? null;

  if (existing) {
    const existingHasValidLoc = Boolean(existing.location && getCountryFlag(existing.location));
    if (!finalLocation && existingHasValidLoc) {
      // Never overwrite a known valid country with null/undefined
      finalLocation = existing.location;
      finalIsRegion = existing.isRegion;
      if (!finalTz) finalTz = existing.timezone;
    } else if (finalLocation === undefined && existing.location === null) {
      // Passive metadata update should not erase a confirmed active-lookup null
      finalLocation = null;
    }
    finalVerified = verified || existing.verified;
    finalIsRegion = isRegion || existing.isRegion;
    finalFollowing = following || existing.following;
  }

  // If location is still undefined (passive metadata or cloud-miss pending Twitter lookup)
  if (finalLocation === undefined) {
    const entry = {
      location: undefined,
      verified: finalVerified,
      timezone: finalTz || null,
      isRegion: finalIsRegion,
      following: finalFollowing,
      cloudCheckedAt: finalCloudCheckedAt,
      expiry: Date.now() + EXPIRY_EMPTY_DAYS * 86_400_000
    };
    dataMap.set(userKey, entry);
    // Persist if we have a confirmed Cloudflare miss timestamp so reloads don't re-query Cloudflare
    if (finalCloudCheckedAt) dbSet(userKey, entry);
    return;
  }

  const days = finalLocation === null ? EXPIRY_EMPTY_DAYS : EXPIRY_DAYS;
  const tz   = (finalLocation ? resolveTimezone(finalLocation) : null) || finalTz || null;
  const entry = {
    location: finalLocation,
    verified: finalVerified,
    timezone: tz,
    isRegion: finalIsRegion,
    following: finalFollowing,
    cloudCheckedAt: finalCloudCheckedAt,
    expiry: Date.now() + days * 86_400_000
  };
  
  dataMap.set(userKey, entry);
  dbSet(userKey, entry);
}

function evict() {
  // Prune the in-memory Map cache only (does not delete from persistent IndexedDB)
  const now = Date.now();
  for (const [k, v] of dataMap) {
    if (v.expiry <= now) {
      dataMap.delete(k);
    }
  }
  if (dataMap.size > MEMORY_CACHE_LIMIT) {
    let drop = dataMap.size - MEMORY_CACHE_LIMIT;
    for (const k of dataMap.keys()) {
      if (drop-- <= 0) break;
      dataMap.delete(k);
    }
  }
}
setInterval(evict, 300_000);

// Cloud submission batching
function enqueueSubmission(username, location, verified = false) {
  if (!location || !username) return;
  const user = username.toLowerCase().replace(/^@/, '');

  // 1. Strict validation: Only submit to Cloudflare if location maps to a valid country flag
  if (!getCountryFlag(location)) return;

  // 2. Prevent duplicate submissions in same session or history
  if (submittedSession.has(user) || submittedHistory.has(user)) return;

  submittedSession.add(user);
  submittedHistory.add(user);
  if (submittedHistory.size > 2000) {
    const it = submittedHistory.values();
    for (let i = 0; i < 500; i++) submittedHistory.delete(it.next().value);
  }
  disk.write({ submission_history: Array.from(submittedHistory) });
  submitBuffer.push({ username: user, location, verified });
  if (submitBuffer.length >= CLOUD_BATCH_MAX) drainSubmissions();
  else if (!submitTimer) submitTimer = setTimeout(drainSubmissions, SUBMIT_FLUSH_MS);
}

function drainSubmissions() {
  if (submitTimer) clearTimeout(submitTimer);
  submitTimer = null;
  if (submitBuffer.length === 0) return;
  const chunk = submitBuffer.splice(0);
  fetch(`${API_ENDPOINT}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(chunk),
    keepalive: true
  }).catch(() => {});
}

// ─────────────────────────────────────────────────────────────
//  FetchPipeline — cloud-first, Twitter fallback, promise-sharing
// ─────────────────────────────────────────────────────────────
async function fetchLocation(screenName, cacheOnly = false) {
  const userKey = screenName.toLowerCase();
  
  // Hot cache hit (skip if location === undefined, which means passive metadata only)
  const hot = dataMap.get(userKey);
  if (hot && Date.now() < hot.expiry && hot.location !== undefined) {
    if (hot.location && !getCountryFlag(hot.location)) {
      // Bypass legacy invalid manual location in hot cache
    } else {
      return { location: hot.location, verified: hot.verified ?? false, timezone: hot.timezone ?? null, isRegion: hot.isRegion ?? false, following: hot.following ?? false, source: 'cache' };
    }
  }
  if (hot && Date.now() >= hot.expiry) dataMap.delete(userKey);

  if (cacheOnly || devDataSource === 'cache_only') {
    const dbVal = await dbGet(userKey);
    if (dbVal && Date.now() < dbVal.expiry && dbVal.location !== undefined) {
      if (dbVal.location && !getCountryFlag(dbVal.location)) {
        // Bypass legacy invalid manual location in cold cache
      } else {
        if (!dbVal.timezone && dbVal.location) {
          dbVal.timezone = resolveTimezone(dbVal.location);
        }
        dataMap.set(userKey, dbVal);
        if (dataMap.size > MEMORY_CACHE_LIMIT) {
          dataMap.delete(dataMap.keys().next().value);
        }
        return { location: dbVal.location, verified: dbVal.verified ?? false, timezone: dbVal.timezone ?? null, isRegion: dbVal.isRegion ?? false, following: dbVal.following ?? false, source: 'cache' };
      }
    }
    return { location: null, verified: false, timezone: null };
  }

  // Cold IndexedDB cache hit
  const dbVal = await dbGet(userKey);
  if (dbVal && Date.now() < dbVal.expiry && dbVal.location !== undefined) {
    if (dbVal.location && !getCountryFlag(dbVal.location)) {
      // Bypass legacy invalid manual location in cold cache
    } else {
      if (!dbVal.timezone && dbVal.location) {
        dbVal.timezone = resolveTimezone(dbVal.location);
      }
      if (hot?.following && !dbVal.following) dbVal.following = true;
      dataMap.set(userKey, dbVal);
      if (dataMap.size > MEMORY_CACHE_LIMIT) {
        dataMap.delete(dataMap.keys().next().value);
      }
      return { location: dbVal.location, verified: dbVal.verified ?? false, timezone: dbVal.timezone ?? null, isRegion: dbVal.isRegion ?? false, following: dbVal.following ?? false, source: 'cache' };
    }
  }

  // Negative guard
  const neg = negativeMap.get(userKey);
  if (neg && Date.now() < neg) return { location: null, verified: false, timezone: null };

  // Dedup – piggyback on in-flight request
  if (flightMap.has(userKey)) return flightMap.get(userKey);

  // Check if Cloudflare D1 was already queried recently for this user and returned a miss
  const lastCloudCheck = hot?.cloudCheckedAt || dbVal?.cloudCheckedAt || 0;
  const skipCloud = devDataSource === 'twitter_only' || (lastCloudCheck > 0 && (Date.now() - lastCloudCheck) < CLOUD_MISS_COOLDOWN_MS);

  if (skipCloud) {
    if (devDataSource === 'cloudflare_only') {
      return { location: null, verified: false, timezone: null };
    }
    // If Twitter is currently rate-limited, fail fast without queuing or hitting Cloudflare again
    if (rateLimitUntil > Math.floor(Date.now() / 1000)) {
      negativeMap.set(userKey, Date.now() + 120_000);
      return { location: null, verified: false, timezone: null, isRateLimited: true };
    }
    const ticket = new Promise((resolve, reject) => {
      twitterPending.push({ screenName: userKey, resolve, reject });
      drainTwitter();
    }).then(result => {
      if (!result?.offscreen && (!result?.location || !getCountryFlag(result.location))) {
        negativeMap.set(userKey, Date.now() + (result?.isRateLimited ? 120_000 : MISS_TTL));
      }
      flightMap.delete(userKey);
      return result;
    });
    flightMap.set(userKey, ticket);
    return ticket;
  }

  const ticket = new Promise((resolve, reject) => {
    cloudPending.push({ screenName: userKey, resolve, reject });
    if (cloudPending.length >= CLOUD_BATCH_MAX && !cloudBusy) {
      if (cloudBatchTimer) { clearTimeout(cloudBatchTimer); cloudBatchTimer = null; }
      drainCloud();
    } else if (!cloudBusy && !cloudBatchTimer) {
      // Adaptive batch window: 300ms for initial load/pause, 2000ms during continuous scrolling
      const isInitialOrPaused = (Date.now() - lastCloudFetchTime) > 3000;
      const delay = isInitialOrPaused ? CLOUD_INITIAL_BATCH_MS : CLOUD_SCROLL_BATCH_MS;
      cloudBatchTimer = setTimeout(() => { cloudBatchTimer = null; drainCloud(); }, delay);
    }
  }).then(result => {
    if (!result?.offscreen && (!result?.location || !getCountryFlag(result.location))) {
      negativeMap.set(userKey, Date.now() + (result?.isRateLimited ? 120_000 : MISS_TTL));
    }
    flightMap.delete(userKey);
    return result;
  });

  flightMap.set(userKey, ticket);
  return ticket;
}

async function drainCloud() {
  if (cloudBusy || cloudPending.length === 0 || gone()) return;

  // Respect backoff timer
  const now = Date.now();
  if (cloudBackoffUntil > now) {
    setTimeout(drainCloud, Math.min(cloudBackoffUntil - now, CLOUD_BACKOFF_MAX));
    return;
  }

  cloudBusy = true;
  lastCloudFetchTime = now;
  
  const batch = [];
  while (cloudPending.length > 0 && batch.length < CLOUD_BATCH_MAX) {
    const req = cloudPending.shift();
    const fresh = dataMap.get(req.screenName);
    if (fresh && fresh.expiry > Date.now() && fresh.location !== undefined) {
      if (!(fresh.location && !getCountryFlag(fresh.location))) {
        req.resolve({ location: fresh.location, verified: fresh.verified, timezone: fresh.timezone, isRegion: fresh.isRegion, following: fresh.following, source: 'cache' });
        continue;
      }
    }
    batch.push(req);
  }

  if (batch.length === 0) {
    cloudBusy = false;
    if (cloudPending.length > 0) setTimeout(drainCloud, 10);
    return;
  }

  const names = batch.map(r => r.screenName).sort();
  let results = {};
  let cloudOk = false;

  try {
    const res = await fetchWithTimeout(`${API_ENDPOINT}/lookup?users=${encodeURIComponent(names.join(','))}`, {
      method: 'GET',
      timeout: 6000
    });
    if (res.ok) {
      results = await res.json();
      cloudOk = true;
      cloudFailCount = 0; // Reset backoff on success
    } else if (res.status === 429) {
      // Cloudflare rate limited — pause for Retry-After or 60s
      const retryAfter = parseInt(res.headers.get('Retry-After') || '60', 10);
      cloudBackoffUntil = Date.now() + retryAfter * 1000;
      cloudFailCount++;
    } else {
      cloudFailCount++;
    }
  } catch (_) {
    cloudFailCount++;
  }

  // If cloud failed entirely, apply exponential backoff and fall through to Twitter
  if (!cloudOk && cloudFailCount > 0) {
    const backoff = Math.min(CLOUD_BACKOFF_BASE * Math.pow(2, cloudFailCount - 1), CLOUD_BACKOFF_MAX);
    cloudBackoffUntil = Date.now() + backoff;
  }

  const checkedTs = Date.now();
  const retry = [];
  for (const req of batch) {
    const payload = results[req.screenName.toLowerCase()];
    if (payload !== undefined) {
      if (typeof payload === 'object' && payload.is_pro) {
        proUsersSet.add(req.screenName.toLowerCase());
      }
      const loc  = typeof payload === 'object' ? payload.location : payload;
      
      // Check if the location resolved from Cloud is invalid (cannot be mapped to a country flag)
      const isInvalidLoc = loc && !getCountryFlag(loc);

      if (isInvalidLoc) {
        if (cloudOk) record(req.screenName, undefined, false, null, false, false, checkedTs);
        if (devDataSource === 'cloudflare_only') {
          req.resolve({ location: null, verified: false });
        } else {
          retry.push(req);
        }
      } else {
        // Cloud D1 doesn't reliably store verified — preserve any true from passive snooping
        const cloudVer = typeof payload === 'object' ? payload.verified : false;
        const cachedEntry = dataMap.get(req.screenName);
        const cachedVer = cachedEntry?.verified ?? false;
        const ver  = cloudVer || cachedVer;
        const aTz  = typeof payload === 'object' ? payload.timezone : null;
        const isReg = (typeof payload === 'object' ? payload.is_region : false) || (cachedEntry?.isRegion ?? false);
        const isFollowing = cachedEntry?.following ?? false;
        if (onlyVerified && typeof payload !== 'object') {
          if (devDataSource === 'cloudflare_only') {
            const storedTz = cachedEntry?.timezone ?? null;
            req.resolve({ location: loc, verified: false, timezone: storedTz, isRegion: isReg, following: isFollowing, source: 'cloudflare' });
          } else {
            retry.push(req);
          }
        } else {
          record(req.screenName, loc, ver, aTz, isReg, isFollowing, checkedTs);
          const storedTz = dataMap.get(req.screenName)?.timezone ?? null;
          req.resolve({ location: loc, verified: ver, timezone: storedTz, isRegion: isReg, following: isFollowing, source: 'cloudflare' });
        }
      }
    } else {
      // Persist that Cloudflare D1 was checked and didn't have this user so we don't re-ask Cloudflare on reload/rate-limit
      if (cloudOk) record(req.screenName, undefined, false, null, false, false, checkedTs);
      if (devDataSource === 'cloudflare_only') {
        req.resolve({ location: null, verified: false });
      } else {
        retry.push(req);
      }
    }
  }

  if (retry.length > 0) {
    for (const r of retry) twitterPending.push(r);
    drainTwitter();
  }
  cloudBusy = false;
  if (cloudPending.length > 0 && !cloudBatchTimer) {
    cloudBatchTimer = setTimeout(() => { cloudBatchTimer = null; drainCloud(); }, CLOUD_SCROLL_BATCH_MS);
  }
}

// Margins are wider than the visibility observer's, so a post it reports always counts as on screen
function isOnScreen(screenName) {
  return [...document.querySelectorAll(`[data-tf-handle="${screenName}" i]`)].some(el => {
    const r = el.getBoundingClientRect();
    return r.bottom > -100 && r.top < window.innerHeight + 250;
  });
}

let twitterRetryTimer = null;
async function drainTwitter() {
  if (twitterBusy || twitterPending.length === 0 || gone()) return;
  const now = Math.floor(Date.now() / 1000);
  if (rateLimitUntil > now) {
    twitterRetryTimer ??= setTimeout(() => { twitterRetryTimer = null; drainTwitter(); }, Math.min((rateLimitUntil - now) * 1000, 30_000));
    return;
  }
  twitterBusy = true;
  // Newest first, and skip posts already scrolled past: X only allows a limited number of lookups
  const batch = [];
  while (twitterPending.length > 0 && batch.length < TWITTER_PARALLEL) {
    const req = twitterPending.pop();
    if (isOnScreen(req.screenName)) batch.push(req);
    else req.resolve({ location: null, verified: false, offscreen: true });
  }
  if (batch.length === 0) { twitterBusy = false; return; }

  const fetchOne = (req) => new Promise(done => {
    // Re-check cache (passive data may have arrived while queued)
    const fresh = dataMap.get(req.screenName);
    if (fresh && fresh.expiry > Date.now() && fresh.location !== undefined) {
      if (fresh.location && !getCountryFlag(fresh.location)) {
        // Bypass invalid manual location in re-check
      } else {
        req.resolve({ location: fresh.location, verified: fresh.verified, timezone: fresh.timezone ?? null, isRegion: fresh.isRegion ?? false, source: 'cache' });
        flightMap.delete(req.screenName);
        return done();
      }
    }
    const rid = Date.now() + Math.random();
    let settled = false;
    const onReply = (e) => {
      if (e.source !== window || e.data?.type !== '__userDataResponse' || e.data.requestId !== rid) return;
      window.removeEventListener('message', onReply);
      if (settled) return;
      const validLoc = (e.data.location && getCountryFlag(e.data.location)) ? e.data.location : null;
      if (validLoc) {
        record(req.screenName, validLoc, e.data.verified, null, e.data.is_region, e.data.following);
      } else if (e.data.confirmedProfile && !e.data.isRateLimited) {
        // Only record confirmed null if Twitter returned an actual HTTP 200 user profile that genuinely has no country
        record(req.screenName, null, e.data.verified, null, e.data.is_region, e.data.following);
      }
      const tz = dataMap.get(req.screenName)?.timezone ?? null;
      const result = { location: validLoc, verified: e.data.verified ?? false, timezone: tz, isRegion: e.data.is_region, following: e.data.following, isRateLimited: !!e.data.isRateLimited, source: 'twitter' };
      req.resolve(result);
      flightMap.delete(req.screenName);
      if (validLoc) enqueueSubmission(req.screenName, validLoc, result.verified);
      done();
    };
    window.addEventListener('message', onReply);
    window.postMessage({ type: '__fetchUserData', screenName: req.screenName, requestId: rid, target: 'pageScript' }, window.location.origin);
    setTimeout(() => {
      if (settled) return;
      settled = true;
      setTimeout(() => { window.removeEventListener('message', onReply); flightMap.delete(req.screenName); }, 5000);
      req.resolve({ location: null, verified: false, isRateLimited: true });
      done();
    }, 4000);
  });

  try {
    await Promise.all(batch.map(fetchOne));
    // 300ms gap between batches to prevent hammering the local twitter API
    setTimeout(() => { twitterBusy = false; drainTwitter(); }, TWITTER_STAGGER_MS);
  } catch (_) {
    twitterBusy = false;
    setTimeout(drainTwitter, TWITTER_STAGGER_MS);
  }
}

// ─────────────────────────────────────────────────────────────
//  Renderer — flag injection, sync path, pending queue
// ─────────────────────────────────────────────────────────────
function profileHandleFromHref(href) {
  const m = (href || '').split(/[?#]/)[0].match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
  return m && !RESERVED_PATHS.has(m[1].toLowerCase()) ? m[1] : null;
}

function isUserRow(el) {
  if (el.matches('[data-testid="UserCell"]')) return true;
  return el.matches('div[role="link"][data-href]') &&
         Boolean(profileHandleFromHref(el.getAttribute('data-href'))) &&
         !el.querySelector('article');
}

// Filters the broad ELEMENT_SELECTORS matches down to real posts and user rows
function isTrackable(el) {
  if (el.matches('[data-testid="UserCell"], [data-testid="User-Names"], [data-testid="User-Name"]')) return true;
  if (el.tagName === 'ARTICLE') {
    if (el.matches('[data-testid="tweet"]')) return true;
    // Quoted posts are nested articles: only the outer author counts.
    // The avatar check skips long-form <article> content.
    return !el.parentElement?.closest('article') && Boolean(el.querySelector('[data-post-avatar]'));
  }
  return isUserRow(el);
}

// The "@handle" link in a post header or user row (2026 UI)
function findHandleLink(container) {
  const isPost = container.tagName === 'ARTICLE';
  const expected = isPost ? null : profileHandleFromHref(container.getAttribute('data-href'));
  for (const a of container.querySelectorAll('a[href^="/"]')) {
    if (isPost && a.closest('article') !== container) continue; // skip quoted post
    const handle = profileHandleFromHref(a.getAttribute('href'));
    if (!handle || a.textContent.trim().toLowerCase() !== `@${handle.toLowerCase()}`) continue;
    if (expected && expected.toLowerCase() !== handle.toLowerCase()) continue;
    return { link: a, handle };
  }
  return null;
}

// Element wrapping both the display name and the @handle
function getNameWrap(container) {
  // The name row is tracked on its own too; use it as-is so the duplicate-flag check sees the post's flag
  if (container.matches('[data-testid="User-Name"]')) return container;
  const legacy = container.querySelector('[data-testid="User-Name"]');
  if (legacy) return legacy;
  return findHandleLink(container)?.link.parentElement?.parentElement || null;
}

function findHandle(container) {
  const nameWrap = container.querySelector('[data-testid="User-Name"]');
  if (!nameWrap) return findHandleLink(container)?.handle || null;
  for (const a of nameWrap.querySelectorAll('a[href^="/"]')) {
    const m = a.getAttribute('href').match(/^\/([^\/\?]+)$/);
    if (m && !RESERVED_PATHS.has(m[1])) return m[1];
  }
  // Fallback: search for text containing "@username"
  const text = nameWrap.textContent;
  const match = text.match(/@([a-zA-Z0-9_]{1,15})/);
  if (match) return match[1];
  return null;
}

// X virtualizes its timeline and keeps the previous row height when a row reports 0px,
// so display:none leaves a blank gap. Collapsing to 1px reflows the list correctly.
function ensureHideStyle() {
  if (document.getElementById('tf-hide-style')) return;
  const s = document.createElement('style');
  s.id = 'tf-hide-style';
  s.textContent = '[data-location-hidden="true"] { height: 1px !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; border: 0 !important; overflow: hidden !important; visibility: hidden !important; pointer-events: none !important; }';
  (document.head || document.documentElement).appendChild(s);
}

function hidePost(article) {
  ensureHideStyle();
  // Hide the clickable wrapper (it carries the padding and focus outline) when there is one
  const parent = article.parentElement;
  const target = parent?.matches('div[role="link"][data-href]') ? parent : article;
  target.dataset.locationHidden = 'true';
}

function unhidePost(article) {
  const target = article?.closest('[data-location-hidden]');
  if (!target) return false;
  delete target.dataset.locationHidden;
  return true;
}

function hasUnfollowButton(scope, handle) {
  return Boolean(scope.querySelector(`[data-testid$="-unfollow"], button[aria-label="Unfollow @${handle}" i]`));
}

// Profile-header "Following" button: ignore buttons belonging to posts, user rows and the sidebar
function profileHeaderIsFollowed(handle) {
  const primaryCol = document.querySelector(PRIMARY_SELECTOR);
  if (!primaryCol) return false;
  if (primaryCol.querySelector('[data-testid="placementTracking"] [data-testid$="-unfollow"], [data-testid="userActions"] ~ div [data-testid$="-unfollow"]')) return true;
  return [...primaryCol.querySelectorAll(`button[aria-label="Unfollow @${handle}" i]`)]
    .some(btn => !btn.closest('article, aside, ' + USER_ROW_SELECTOR));
}

let cachedCurrentUser = null;

function checkIsOwnPost(container, screenName) {
  const handle = screenName.toLowerCase();

  // 1. Resolve current logged-in user from sidebar/navigation if not yet cached
  if (!cachedCurrentUser) {
    // Check AppTabBar profile link
    const profileLink = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (profileLink && profileLink.href) {
      try {
        const u = new URL(profileLink.href).pathname.replace(/^\/+/, '').split('/')[0].toLowerCase();
        if (u && !['home','explore','notifications','messages','search','i','settings'].includes(u)) {
          cachedCurrentUser = u;
        }
      } catch(_) {}
    }

    // 2026 UI: the only single-segment, non-reserved link in the left sidebar is the own profile
    if (!cachedCurrentUser) {
      const sidebarNav = document.querySelector('nav a[href="/home"]')?.closest('nav');
      for (const a of sidebarNav?.querySelectorAll('a[href^="/"]') || []) {
        const u = profileHandleFromHref(a.getAttribute('href'));
        if (u) { cachedCurrentUser = u.toLowerCase(); break; }
      }
    }

    // Check Account Switcher button in side navigation
    if (!cachedCurrentUser) {
      const accountBtn = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
      if (accountBtn) {
        const match = accountBtn.textContent.match(/@([a-zA-Z0-9_]{1,15})/);
        if (match) {
          cachedCurrentUser = match[1].toLowerCase();
        }
      }
    }

    // Check nav profile links with aria-label containing "Profile"
    if (!cachedCurrentUser) {
      const navProfile = document.querySelector('nav a[href^="/"][aria-label*="Profile" i]');
      if (navProfile && navProfile.href) {
        try {
          const u = new URL(navProfile.href).pathname.replace(/^\/+/, '').split('/')[0].toLowerCase();
          if (u && !['home','explore','notifications','messages','search','i','settings'].includes(u)) {
            cachedCurrentUser = u;
          }
        } catch(_) {}
      }
    }
  }

  // 2. Check against cached current user
  if (cachedCurrentUser && cachedCurrentUser === handle) {
    return true;
  }

  // 3. Edit Profile button: Present if currently on the logged-in user's own profile page
  if (document.querySelector('[data-testid="editProfileButton"]')) {
    const pathFirst = window.location.pathname.toLowerCase().replace(/^\/+/, '').split('/')[0];
    if (pathFirst === handle) {
      cachedCurrentUser = handle;
      return true;
    }
  }

  return false;
}

async function processNode(container, screenName) {
  if (!enabled) return;
  const currentHandle = container.dataset.tfHandle;
  if (currentHandle && currentHandle !== screenName) {
    // DOM Node Recycled! Clean up previous state to prevent visual leaks
    container.querySelectorAll('.tf-flag').forEach(el => el.remove());
    unhidePost(container.closest('article'));
    delete container.dataset.tfDone;
  }
  
  container.dataset.tfHandle = screenName;

  if (container.dataset.tfDone === '1') return;
  container.dataset.tfDone = 'working';

  try {
    const isStatusPage = window.location.pathname.includes('/status/');
    const isMainAuthor = isStatusPage && window.location.pathname.toLowerCase().startsWith('/' + screenName.toLowerCase() + '/status/');
    const cacheOnly = isStatusPage && !isMainAuthor && !alwaysLoadComments;

    const data = await fetchLocation(screenName, cacheOnly);
    
    // Ensure the node hasn't been recycled while fetch was in-flight
    if (container.dataset.tfHandle !== screenName) return;

    if (data?.offscreen) { retrack(container); return; }
    if (data?.isRateLimited) {
      const wait = Math.max(RATE_LIMIT_RETRY_MS, rateLimitUntil * 1000 - Date.now());
      setTimeout(() => { if (container.dataset.tfDone === 'miss') retrack(container); }, wait);
    }

    const loc  = data?.location;
    const ver  = data?.verified ?? false;
    const tz   = data?.timezone ?? null;
    const reg  = data?.isRegion ?? false;
    const following = data?.following ?? false;

    // Blocked-region filter
    const doVpnBlock = blockVpnMode && reg;
    
    let doCountryBlock = false;
    if (loc && isLocationBlocked(loc)) {
      doCountryBlock = (!onlyVerified || ver);
    }
    
    const doFilter = doCountryBlock || doVpnBlock;
      
    const isOwnPost = checkIsOwnPost(container, screenName);
    if (isOwnPost) {
      unhidePost(container.closest('article'));
    }

    let isFollowing = following;
    const pathFirst = window.location.pathname.toLowerCase().replace(/^\/+/, '').split('/')[0];
    const isProfileOfUser = pathFirst === screenName.toLowerCase() && !['home','explore','notifications','messages','search','i','settings'].includes(pathFirst);

    if (!isFollowing && isProfileOfUser) {
      if (profileHeaderIsFollowed(screenName)) {
        isFollowing = true;
        record(screenName, loc || undefined, ver, tz, reg, true);
      }
    }

    if (!isFollowing && pathFirst === 'home') {
      const activeTab = document.querySelector('[role="tab"][aria-selected="true"]');
      if (activeTab && /^(following)+$/i.test(activeTab.textContent?.trim() || '')) {
        isFollowing = true;
        record(screenName, loc || undefined, ver, tz, reg, true);
      }
    }

    if (!isFollowing && container.matches?.(USER_ROW_SELECTOR)) {
      if (hasUnfollowButton(container, screenName)) {
        isFollowing = true;
        record(screenName, loc || undefined, ver, tz, reg, true);
      }
    }

    const shouldBypass = isOwnPost || (bypassFollowedMode && isFollowing);

    if (doFilter && !shouldBypass) {
      const article = container.closest('article');
      if (article) {
        hidePost(article);
        container.dataset.tfDone = '1';
        const lowerHandle = screenName.toLowerCase();
        if (article.dataset.tfCountedHidden !== lowerHandle) {
          article.dataset.tfCountedHidden = lowerHandle;
          bumpStat('hidden');
        }
        if (!blockedUsersSession.has(lowerHandle)) {
          blockedUsersSession.add(lowerHandle);
          bumpStat('blocked');
        }
        if (autoFilter && !autoBlockedUsersSession.has(lowerHandle)) {
          autoBlockedUsersSession.add(lowerHandle);
          window.postMessage({ type: '__blockUser', screenName, target: 'pageScript' }, window.location.origin);
        }
        return;
      }
    }

    const isPro = proUsersSet.has(screenName.toLowerCase()) || (data?.is_pro === true);
    const emoji = getCountryFlag(loc);

    if (!emoji && !isPro) { container.dataset.tfDone = 'miss'; return; }

    const nameWrap = getNameWrap(container);
    if (!nameWrap || nameWrap.querySelector('.tf-flag')) { container.dataset.tfDone = '1'; return; }

    // Track country for dashboard
    if (emoji) {
      try {
        const cName = resolveCountryName(loc);
        if (cName) spotCountry(cName, COUNTRY_FLAGS[cName]);
      } catch (_) {}
    }

    // Highlight Pro Supporter username in gold
    if (isPro) {
      const nameAnchor = nameWrap.querySelector('a');
      if (nameAnchor) {
        nameAnchor.classList.add('tf-pro-username');
      }
    }

    const badge = document.createElement('span');
    badge.className = 'tf-flag';
    if (loc) badge.setAttribute('data-tf-tip', loc);

    if (emoji) {
      const img = document.createElement('img');
      img.src = getTwemojiUrl(emoji);
      img.alt = emoji;
      badge.appendChild(img);
    }

    if (isPro) {
      const proIcon = document.createElement('span');
      proIcon.className = 'tf-pro-user-badge';
      proIcon.setAttribute('data-tf-tip', '★ Supporter Pro — Location Flag & Blocker');
      proIcon.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="#f59e0b" stroke="#d97706" stroke-width="1.2" style="vertical-align:-1.5px;"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
      badge.appendChild(proIcon);
    }

    if (tz) {
      const ts = getLocalTimeString(tz);
      if (ts) {
        const clock = document.createElement('span');
        clock.className = 'tf-time';
        clock.dataset.tz = tz;
        const h = getLocalHour(tz);
        const isNight = h !== null && (h >= 22 || h < 6);
        clock.innerHTML = (isNight ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="#fbbf24" stroke="#f59e0b" stroke-width="1.5" style="vertical-align:-1px;margin-right:3px;"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>' : '') + ts;
        badge.appendChild(clock);
        badge.setAttribute('data-tf-tip', `${loc} (${tz} • ${ts})`);
      }
    }

    if (reg) {
      const warn = document.createElement('span');
      warn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" style="vertical-align:-1.5px;margin-left:3px;"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" fill="#f59e0b" fill-opacity="0.22" stroke="#f59e0b" stroke-width="2" stroke-linejoin="round"/><line x1="12" y1="9" x2="12" y2="13" stroke="#f59e0b" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="17" r="1" fill="#f59e0b"/></svg>';
      warn.style.cursor = 'help';
      badge.appendChild(warn);
      const currentTip = badge.getAttribute('data-tf-tip');
      badge.setAttribute('data-tf-tip', `${currentTip} (Approximate)`);
    }

    if (devShowSourceBanner && data?.source) {
      const srcTag = document.createElement('span');
      srcTag.className = 'tf-source-tag';
      srcTag.textContent = data.source;
      if (data.source === 'cache') srcTag.style.background = '#666';
      else if (data.source === 'cloudflare') srcTag.style.background = '#f6821f';
      else if (data.source === 'twitter') srcTag.style.background = '#1d9bf0';
      badge.appendChild(srcTag);
    }

    // Find insertion point — next to the @handle
    let anchor = null;
    let handleContainer = null;
    const handle = `@${screenName.toLowerCase()}`;
    for (const leaf of nameWrap.querySelectorAll('*')) {
      if (leaf.children.length === 0 && leaf.textContent.toLowerCase().includes(handle)) {
        anchor = leaf;
        let curr = leaf;
        while (curr && curr.parentElement && curr.parentElement !== nameWrap) {
          curr = curr.parentElement;
        }
        if (curr && curr.parentElement === nameWrap) {
          handleContainer = curr;
        } else {
          handleContainer = leaf.parentElement || nameWrap;
        }
        break;
      }
    }

    const isVertical = nameWrap && window.getComputedStyle(nameWrap).flexDirection === 'column';
    // 2026 UI: the flex row holding the @handle link keeps the badge on the same line in every layout
    const modernHandle = nameWrap.matches('[data-testid="User-Name"]') ? null : findHandleLink(container)?.link;
    if (modernHandle) {
      modernHandle.insertAdjacentElement('afterend', badge);
    } else if (isVertical && anchor) {
      anchor.insertAdjacentElement('afterend', badge);
    } else if (handleContainer && handleContainer !== nameWrap) {
      handleContainer.insertAdjacentElement('afterend', badge);
    } else {
      (anchor || nameWrap).appendChild(badge);
    }
    container.dataset.tfDone = '1';
  } catch (_) {
    container.dataset.tfDone = 'miss';
  }
}

// ─────────────────────────────────────────────────────────────
//  Tooltip — single delegated listener
// ─────────────────────────────────────────────────────────────
function attachTooltip() {
  document.body.addEventListener('mouseover', (e) => {
    const proBadge = e.target.closest?.('.tf-pro-user-badge');
    const flag = e.target.closest?.('.tf-flag');
    if (!proBadge && !flag) return;

    let targetEl = flag;
    let text = '';
    let isProTip = false;

    if (proBadge) {
      targetEl = proBadge;
      text = proBadge.getAttribute('data-tf-tip') || '★ Supporter Pro — Location Flag & Blocker';
      isProTip = true;
    } else if (flag) {
      targetEl = flag;
      text = (flag.getAttribute('data-tf-tip') || '').trim();
    }

    if (!text) return;
    if (!tip) { tip = document.createElement('div'); tip.id = 'tf-tooltip'; document.body.appendChild(tip); }
    tip.textContent = text;
    if (isProTip) {
      tip.classList.add('tf-pro-tip');
    } else {
      tip.classList.remove('tf-pro-tip');
    }
    tip.style.opacity = '0';
    tip.style.display = 'block';
    const fr = targetEl.getBoundingClientRect();
    const tr = tip.getBoundingClientRect();
    let left = fr.left + fr.width / 2 - tr.width / 2;
    let top  = fr.top - tr.height - 8;
    if (left < 10) left = 10;
    if (left + tr.width > window.innerWidth - 10) left = window.innerWidth - tr.width - 10;
    if (top < 10) top = fr.bottom + 8;
    tip.style.left = `${left}px`;
    tip.style.top  = `${top}px`;
    tip.style.opacity = '1';
  });
  document.body.addEventListener('mouseout', (e) => {
    if ((e.target.closest?.('.tf-flag') || e.target.closest?.('.tf-pro-user-badge')) && tip) tip.style.opacity = '0';
  });
  document.body.addEventListener('click', () => {
    if (tip) tip.style.opacity = '0';
  });
}

// ─────────────────────────────────────────────────────────────
//  Toasts — discovery notifications
// ─────────────────────────────────────────────────────────────
function ensureToastCSS() {
  if (toastCSSReady) return;
  toastCSSReady = true;
  const s = document.createElement('style');
  s.textContent = `
    @keyframes tf-toast-slide-in {
      from { transform: translateY(-120%); opacity: 0; }
      to   { transform: translateY(0);    opacity: 1; }
    }
    @keyframes tf-toast-slide-out {
      from { transform: translateY(0);    opacity: 1; }
      to   { transform: translateY(-120%); opacity: 0; }
    }
    .tf-discovery-toast {
      position: fixed; top: 24px; right: 24px;
      background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
      border: 1px solid rgba(29,155,240,0.3);
      border-radius: 16px; padding: 16px 20px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.4), 0 0 0 1px rgba(255,255,255,0.05);
      z-index: 9999999;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      animation: tf-toast-slide-in 0.4s cubic-bezier(0.34,1.56,0.64,1) forwards;
      backdrop-filter: blur(12px); min-width: 280px;
    }
    .tf-discovery-toast.tf-toast-exit { animation: tf-toast-slide-out 0.3s ease-in forwards; }
    .tf-toast-header { display:flex; align-items:center; gap:8px; margin-bottom:8px; color:#1d9bf0; font-size:12px; font-weight:600; text-transform:uppercase; letter-spacing:0.5px; }
    .tf-toast-sparkle { font-size: 14px; }
    .tf-toast-country { display:flex; align-items:center; gap:12px; margin-bottom:10px; }
    .tf-toast-flag { font-size:36px; line-height:1; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.3)); }
    .tf-toast-name { color:#e7e9ea; font-size:18px; font-weight:700; letter-spacing:-0.2px; }
    .tf-toast-progress { display:flex; align-items:center; gap:8px; }
    .tf-toast-progress-bar { flex:1; height:6px; background:rgba(255,255,255,0.1); border-radius:3px; overflow:hidden; }
    .tf-toast-progress-fill { height:100%; background:linear-gradient(90deg,#1d9bf0,#1da1f2); border-radius:3px; transition:width 0.3s ease; }
    .tf-toast-progress-text { color:#71767b; font-size:13px; font-weight:500; min-width:55px; text-align:right; }
    
    .tf-milestone-toast {
      position: fixed; top: 32px; left: 50%; transform: translateX(-50%) translateY(-150%);
      background: rgba(255, 255, 255, 0.85);
      border: 1px solid rgba(207, 217, 222, 0.5);
      border-radius: 16px; padding: 20px 24px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.1);
      z-index: 9999999;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      animation: tf-milestone-slide-in 0.5s cubic-bezier(0.34,1.56,0.64,1) forwards;
      min-width: 320px; text-align: center;
      color: #0f1419;
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
    }
    @media (prefers-color-scheme: dark) {
      .tf-milestone-toast {
        background: rgba(21, 32, 43, 0.85);
        border-color: rgba(56, 68, 77, 0.5);
        color: #f7f9f9;
        box-shadow: 0 8px 32px rgba(0,0,0,0.3);
      }
    }
    @keyframes tf-milestone-slide-in {
      0% { transform: translateX(-50%) translateY(-150%) scale(0.95); opacity: 0; }
      70% { transform: translateX(-50%) translateY(8px) scale(1.01); opacity: 1; }
      100% { transform: translateX(-50%) translateY(0) scale(1); opacity: 1; }
    }
    @keyframes tf-milestone-slide-out {
      from { transform: translateX(-50%) translateY(0) scale(1); opacity: 1; }
      to   { transform: translateX(-50%) translateY(-150%) scale(0.95); opacity: 0; }
    }
    .tf-milestone-toast.tf-toast-exit { animation: tf-milestone-slide-out 0.4s ease-in forwards; }
    .tf-source-brand {
      font-size: 11px; font-weight: 700; color: #536471; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px;
    }
    @media (prefers-color-scheme: dark) { .tf-source-brand { color: #8b98a5; } }
    .tf-toast-header { display:flex; align-items:center; gap:8px; margin-bottom:10px; color:#1d9bf0; font-size:15px; font-weight:800; text-transform:uppercase; letter-spacing:0.5px; }
    .tf-milestone-message { color:inherit; font-size:15px; font-weight:500; line-height: 1.4; margin-bottom: 20px; margin-top: 4px; white-space: pre-wrap; }
    .tf-milestone-btn { 
      display: inline-block; background: #0f1419; color: #fff; text-decoration: none; 
      padding: 10px 24px; border-radius: 9999px; font-weight: 700; font-size: 14px; 
      transition: all 0.2s; border: none; cursor: pointer;
    }
    .tf-milestone-btn:hover { background: #272c30; }
    @media (prefers-color-scheme: dark) {
      .tf-milestone-btn { background: #eff3f4; color: #0f1419; }
      .tf-milestone-btn:hover { background: #d7dbdc; }
    }
    .tf-confetti-piece {
      position: absolute;
      width: 8px; height: 16px;
      top: 50%; left: 50%;
      pointer-events: none;
      opacity: 0;
      animation: tf-confetti-burst 2s ease-out forwards;
      z-index: 10;
    }
    @keyframes tf-confetti-burst {
      0% { transform: translate(-50%, -50%) rotate(0deg) scale(0); opacity: 1; }
      20% { opacity: 1; }
      100% { transform: translate(var(--tx), var(--ty)) rotate(var(--rot)) scale(1.2); opacity: 0; }
    }
  `;
  document.head.appendChild(s);
}

function pumpToast() {
  if (toastBusy || toastQueue.length === 0) return;
  toastBusy = true;
  const { countryName, flag, discoveredCount, total } = toastQueue.shift();
  ensureToastCSS();
  const old = document.querySelector('.tf-discovery-toast');
  if (old) old.remove();
  const pct = Math.round((discoveredCount / total) * 100);
  const flagUrl = typeof getTwemojiUrl === 'function' ? getTwemojiUrl(flag) : null;
  const el = document.createElement('div');
  el.className = 'tf-discovery-toast';
  el.innerHTML = `
    <div class="tf-toast-header"><span class="tf-toast-sparkle"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ffd400" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" fill="rgba(255,212,0,0.2)"/></svg></span><span>New Country Discovered!</span></div>
    <div class="tf-toast-country">
      <div class="tf-toast-flag">${flagUrl ? `<img src="${flagUrl}" alt="${flag}" style="width:1em;height:1em;display:block;">` : flag}</div>
      <span class="tf-toast-name">${countryName}</span>
    </div>
    <div class="tf-toast-progress">
      <div class="tf-toast-progress-bar"><div class="tf-toast-progress-fill" style="width:${pct}%"></div></div>
      <span class="tf-toast-progress-text">${discoveredCount}/${total}</span>
    </div>`;
  document.body.appendChild(el);
  setTimeout(() => {
    el.classList.add('tf-toast-exit');
    setTimeout(() => { el.remove(); toastBusy = false; setTimeout(pumpToast, 1000); }, 300);
  }, 4000);
}

function showMilestoneToast(data) {
  milestoneToastQueue.push(data);
  pumpMilestoneToast();
}

function pumpMilestoneToast() {
  if (milestoneToastBusy || milestoneToastQueue.length === 0) return;
  milestoneToastBusy = true;
  const { count, message, buttonText, url } = milestoneToastQueue.shift();
  ensureToastCSS();
  const old = document.querySelector('.tf-milestone-toast');
  if (old) old.remove();
  let confettiHTML = '';
  if (count >= 500) {
    const colors = ['#1d9bf0', '#00ba7c', '#f91880', '#ffd400', '#ff7a00'];
    for(let i=0; i<40; i++) {
      const color = colors[Math.floor(Math.random() * colors.length)];
      const tx = (Math.random() - 0.5) * 400 + 'px';
      const ty = (Math.random() - 0.5) * 300 + 'px';
      const rot = Math.random() * 720 + 'deg';
      const delay = Math.random() * 0.2 + 's';
      confettiHTML += `<div class="tf-confetti-piece" style="background:${color}; --tx:${tx}; --ty:${ty}; --rot:${rot}; animation-delay:${delay};"></div>`;
    }
  }

  const isKofiBtn = String(url).includes('ko-fi.com');
  const btnIconSvg = isKofiBtn
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:5px;"><path d="M17 8h1a4 4 0 1 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" fill="rgba(255,255,255,0.2)"/></svg>`
    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="rgba(255,212,0,0.3)" stroke="#ffd400" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:5px;"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;

  const el = document.createElement('div');
  el.className = 'tf-milestone-toast';
  el.innerHTML = `
    ${confettiHTML}
    <div class="tf-source-brand" style="position:relative; z-index:1;">Location Flag & Blocker</div>
    <div class="tf-toast-header" style="justify-content: center; position:relative; z-index:1;"><span class="tf-toast-sparkle"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ffd400" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z" fill="rgba(255,212,0,0.2)"/></svg></span><span>Milestone Reached!</span></div>
    <div class="tf-milestone-message" style="position:relative; z-index:1;">${message}</div>
    <a href="${url}" target="_blank" class="tf-milestone-btn" style="position:relative; z-index:1;">${btnIconSvg}${buttonText}</a>`;
  document.body.appendChild(el);

  try {
    const isKofi = String(url).includes('ko-fi.com');
    chrome.runtime.sendMessage({
      type: 'sendTelemetry',
      url: '/timeline-toast',
      eventName: 'milestone_toast_shown',
      data: { count, target: isKofi ? 'kofi' : 'review' }
    }).catch(() => {});

    const btn = el.querySelector('.tf-milestone-btn');
    if (btn) {
      btn.addEventListener('click', () => {
        chrome.runtime.sendMessage({
          type: 'sendTelemetry',
          url: '/timeline-toast',
          eventName: isKofi ? 'kofi_clicked' : 'review_clicked',
          data: { source: `milestone_toast_${count}`, count }
        }).catch(() => {});
      });
    }
  } catch (_) {}

  setTimeout(() => {
    el.classList.add('tf-toast-exit');
    setTimeout(() => { el.remove(); milestoneToastBusy = false; setTimeout(pumpMilestoneToast, 1000); }, 400);
  }, 10000);
}

// ─────────────────────────────────────────────────────────────
//  Lifecycle — MutationObserver, IntersectionObserver, messages
// ─────────────────────────────────────────────────────────────
function onVisible(entries) {
  for (const e of entries) {
    if (e.isIntersecting) {
      // Schedule a lazy fetch — if the user scrolls past within LAZY_DELAY_MS, it's cancelled
      if (!lazyTimers.has(e.target)) {
        const el = e.target;
        // Known users cost no request, so they skip the scroll debounce
        const known = dataMap.get(findHandle(el)?.toLowerCase());
        const delay = known?.location && known.expiry > Date.now() ? 0 : LAZY_DELAY_MS;
        const tid = setTimeout(() => {
          lazyTimers.delete(el);
          viewport.unobserve(el);
          watched.delete(el);
          const user = findHandle(el);
          if (user) processNode(el, user);
        }, delay);
        lazyTimers.set(el, tid);
      }
    } else {
      // Element left the viewport before the lazy timer fired — cancel
      const tid = lazyTimers.get(e.target);
      if (tid) { clearTimeout(tid); lazyTimers.delete(e.target); }
    }
  }
}

function trackElement(el) {
  if (el.dataset.tfWatch || !isTrackable(el)) return;
  el.dataset.tfWatch = '1';
  watched.add(el);
  viewport.observe(el);
}

// Forget every processed element so the next sweep handles it from scratch
function resetTracked() {
  document.querySelectorAll('.tf-flag').forEach(f => f.remove());
  document.querySelectorAll('[data-location-hidden]').forEach(el => { delete el.dataset.locationHidden; });
  document.querySelectorAll('[data-tf-watch]').forEach(el => {
    delete el.dataset.tfWatch;
    delete el.dataset.tfDone;
    delete el.dataset.tfHandle;
  });
  viewport.disconnect();
  watched = new WeakSet();
}

function setEnabled(on) {
  if (on === enabled) return;
  enabled = on;
  resetTracked();
  if (on) {
    initialSweep();
    watcherRef?.observe(document.body, { childList: true, subtree: true });
  } else {
    watcherRef?.disconnect();
  }
}

// Queue an element again, e.g. after its lookup was skipped or rate limited
function retrack(el) {
  if (!enabled || !el.isConnected) return;
  delete el.dataset.tfWatch;
  delete el.dataset.tfDone;
  trackElement(el);
}

function reevaluateProcessedNodes() {
  if (!enabled) return;
  document.querySelectorAll('[data-tf-handle]').forEach(el => {
    const handle = el.dataset.tfHandle;
    if (!handle) return;
    unhidePost(el.closest('article'));
    delete el.dataset.tfDone;
    processNode(el, handle);
  });
}

function initialSweep() {
  if (!enabled || gone()) return;
  for (const el of document.querySelectorAll(ELEMENT_SELECTORS)) {
    if (!el.dataset.tfWatch) trackElement(el);
  }
}

function parseRegions(input) {
  if (!input) filteredRegions = [];
  else if (Array.isArray(input)) filteredRegions = input.map(s => s.toLowerCase());
  else filteredRegions = input.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function parseBlockedRegions(input) {
  if (!input) blockedRegions = [];
  else if (Array.isArray(input)) blockedRegions = input.map(s => s.toLowerCase());
  else blockedRegions = input.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function isLocationBlocked(loc) {
  if (!loc) return false;
  const lc = loc.trim().toLowerCase();

  // 1. Direct country blocks. Compare whole names: "oman" must not match "romania"
  if (filteredRegions.length) {
    const country = resolveCountryName(loc);
    if (filteredRegions.some(r => r === lc || (country && resolveCountryName(r) === country))) return true;
  }

  // 2. Region / Continent blocks
  if (ENABLE_REGION_BLOCKING && blockedRegions.length && typeof WORLD_REGIONS !== 'undefined') {
    const canonical = (typeof resolveCountryName === 'function') ? resolveCountryName(loc)?.toLowerCase() : null;
    for (const regId of blockedRegions) {
      const reg = WORLD_REGIONS[regId];
      if (!reg) continue;
      // Match broad region alias (e.g. location = "Africa" or "Middle East")
      if (reg.aliases && reg.aliases.some(a => lc.includes(a))) {
        return true;
      }
      // Match country inside region
      if (canonical && reg.countrySet && reg.countrySet.has(canonical)) {
        return true;
      }
      // Direct raw text match against region's countrySet
      if (reg.countrySet && reg.countrySet.has(lc)) {
        return true;
      }
    }
  }

  return false;
}

// Stats / tracking helpers
function bumpStat(kind) { if (!gone()) chrome.runtime.sendMessage({ type: 'incrementStat', statType: kind }); }
function spotCountry(name, flag) { if (!name || !flag || gone()) return; chrome.runtime.sendMessage({ type: 'countrySpotted', country: name, flag }); }

// ─────────────────────────────────────────────────────────────
//  Boot
// ─────────────────────────────────────────────────────────────
async function boot() {
  let cachedQueryId = '';
  // 1. Settings
  try {
    const cfg = await new Promise(r => {
      if (gone()) return r({});
      chrome.runtime.sendMessage({ type: 'getSettings' }, resp => {
        if (chrome.runtime.lastError) r({}); else r(resp || {});
      });
    });
    enabled      = cfg.extension_enabled ?? true;
    onlyVerified = cfg.verified_only_mode ?? false;
    autoFilter   = cfg.auto_block_mode ?? false;
    discoveryOn  = cfg.passport_mode ?? true;
    devDataSource = cfg.dev_data_source || 'auto';
    alwaysLoadComments = cfg.always_load_comments ?? false;
    blockVpnMode = cfg.block_vpn_mode ?? false;
    bypassFollowedMode = cfg.bypass_followed_mode ?? true;
    if (cfg.blocked_countries) parseRegions(cfg.blocked_countries);
    if (cfg.blocked_regions) parseBlockedRegions(cfg.blocked_regions);
    if (cfg.is_pro_member) isProUser = true;
    const local = await disk.read(['submission_history', 'dev_show_source_banner', '_tf_query_id', 'blocked_regions', 'blocked_countries', 'is_pro_member', 'x_accent_rgb']);
    if (local.x_accent_rgb) {
      cachedTwitterAccentRgb = local.x_accent_rgb;
      updateThemeVars();
    }
    if (local.blocked_regions && !blockedRegions.length) parseBlockedRegions(local.blocked_regions);
    if (local.blocked_countries && !filteredRegions.length) parseRegions(local.blocked_countries);
    if (local.is_pro_member) isProUser = true;
    submittedHistory = new Set(local.submission_history || []);
    devShowSourceBanner = local.dev_show_source_banner ?? false;
    cachedQueryId = local._tf_query_id || '';
    if (cachedQueryId) {
      window.postMessage({ target: 'pageScript', type: '__setCachedQueryId', queryId: cachedQueryId }, window.location.origin);
    }
  } catch (_) {}

  // 2. Cache
  hydrate(); // runs in the background: lookups read the database directly until it is done
  fetchProUsers();
  setTimeout(maybeSyncProUserHandle, 2000);
  if (!enabled) {
    // Start up once the extension is switched on, without needing a page reload
    const wake = (msg) => {
      if (msg.type !== 'settingsUpdate' || !msg.settings?.extension_enabled) return;
      chrome.runtime.onMessage.removeListener(wake);
      boot();
    };
    chrome.runtime.onMessage.addListener(wake);
    return;
  }

  // 3. Styles
  if (!document.getElementById('tf-style')) {
    const s = document.createElement('style');
    s.id = 'tf-style';
    s.textContent = `
      .tf-flag { contain: layout style; margin: 0 4px; display: inline-flex; align-items: center; vertical-align: middle; height: 1.2em; gap: 3px; cursor: help; flex-shrink: 0; }
      .tf-flag img { height: 1.2em; width: auto; display: block; pointer-events: none; }
      .tf-time { font-size: 11px; color: #71767b; font-variant-numeric: tabular-nums; white-space: nowrap; line-height: 1.2em; pointer-events: none; }
      #tf-tooltip {
        position: fixed; z-index: 100000;
        background: #1d9bf0; color: #fff;
        padding: 4px 8px; border-radius: 4px;
        font-size: 12px; font-weight: 600;
        pointer-events: none;
        box-shadow: 0 4px 12px rgba(0,0,0,0.15);
        opacity: 0; transition: opacity 0.15s;
        white-space: nowrap;
      }
      .tf-source-tag { font-size: 9px; padding: 2px 4px; border-radius: 4px; background: #333; color: #fff; line-height: 1; vertical-align: middle; margin-left: 4px; text-transform: uppercase; font-weight: bold; pointer-events: none; }
      .tf-pro-username, .tf-pro-username * {
        background: linear-gradient(135deg, #ffd700 0%, #f59e0b 50%, #d97706 100%) !important;
        -webkit-background-clip: text !important;
        -webkit-text-fill-color: transparent !important;
        font-weight: 700 !important;
      }
      .tf-pro-user-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        margin: 0 3px;
        vertical-align: middle;
        cursor: help;
        filter: drop-shadow(0 0 3px rgba(245, 158, 11, 0.4));
        transition: transform 0.15s;
      }
      .tf-pro-user-badge:hover {
        transform: scale(1.15);
      }
      #tf-tooltip.tf-pro-tip {
        background: #0f1419 !important;
        color: #f59e0b !important;
        border: 1px solid rgba(245, 158, 11, 0.5) !important;
        box-shadow: 0 4px 14px rgba(245, 158, 11, 0.3) !important;
        font-weight: 700 !important;
      }
      @media (prefers-color-scheme: dark) { #tf-tooltip { background: #fff; color: #000; } }
      [data-tw-theme="dark"] #tf-tooltip { background: #fff; color: #000; }
    `;
    (document.head || document.documentElement).appendChild(s);
  }

  // 4. Clock — refresh .tf-time elements + sweep expired negatives
  setInterval(() => {
    // Skip clock updates when tab is not visible to save CPU
    if (document.hidden) return;
    for (const el of document.getElementsByClassName('tf-time')) {
      const tz = el.dataset.tz;
      if (!tz) continue;
      const ts = getLocalTimeString(tz);
      if (ts) {
        const h = getLocalHour(tz);
        const nightIcon = (h !== null && (h >= 22 || h < 6))
          ? `<svg width="10" height="10" viewBox="0 0 24 24" fill="rgba(120,86,255,0.25)" stroke="#9d85ff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-right:2px;"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`
          : '';
        el.innerHTML = nightIcon + ts;
      }
    }
    // Sweep expired negative-cache entries and enforce cap
    const now = Date.now();
    for (const [k, exp] of negativeMap) { if (exp <= now) negativeMap.delete(k); }
    if (negativeMap.size > NEGATIVE_MAP_CAP) {
      let drop = negativeMap.size - Math.floor(NEGATIVE_MAP_CAP / 2);
      for (const k of negativeMap.keys()) { if (drop-- <= 0) break; negativeMap.delete(k); }
    }
  }, CLOCK_TICK_MS);

  // 5. Preconnect
  for (const [href, co] of [[API_ENDPOINT, false], ['https://abs-0.twimg.com', true]]) {
    const link = document.createElement('link');
    link.rel = 'preconnect'; link.href = href;
    if (co) link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
  }

  // 6. Inject pageScript (Now handled via manifest.json MAIN world content_scripts)

  // 7. Delegated tooltip
  attachTooltip();

  // 8. Targeted MutationObserver — addedNodes only, micro-batched
  let pending = new Set();
  let drainTimer = null;
  const IGNORED_TAGS = new Set(['IMG', 'SPAN', 'SVG', 'PATH', 'BUTTON', 'CANVAS', 'STYLE', 'SCRIPT', 'LINK', 'BR', 'HR', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'A', 'I', 'B', 'EM', 'STRONG', 'LABEL']);
  const flush = () => {
    if (pending.size === 0) return;
    const nodes = Array.from(pending);
    pending = new Set();
    for (const n of nodes) trackElement(n);
  };
  const scheduleFlush = () => { if (!drainTimer) drainTimer = setTimeout(() => { drainTimer = null; flush(); }, DRAIN_INTERVAL); };

  watcherRef = new MutationObserver(mutations => {
    if (!enabled) return;
    for (const mu of mutations) {
      for (const node of mu.addedNodes) {
        if (node.nodeType !== 1) continue;
        
        // Check if an unfollow button was just mounted in the main profile header
        const currentPath = window.location.pathname.toLowerCase().replace(/^\/+/, '').split('/')[0];
        if (/^[a-z0-9_]{1,15}$/.test(currentPath) && !RESERVED_PATHS.has(currentPath)) {
          const unfollowSel = '[data-testid$="-unfollow"], button[aria-label^="Unfollow @"]';
          const hasUnfollow = node.matches?.(unfollowSel) || node.querySelector?.(unfollowSel);
          if (hasUnfollow && profileHeaderIsFollowed(currentPath)) {
            const cached = dataMap.get(currentPath);
            if (!cached || !cached.following) {
              record(currentPath, cached?.location || undefined, cached?.verified || false, cached?.timezone || null, cached?.isRegion || false, true);
              reevaluateProcessedNodes();
            }
          }
        }

        if (node.matches?.(ELEMENT_SELECTORS) && !node.dataset.tfWatch) pending.add(node);
        const host = node.parentElement?.closest(ELEMENT_SELECTORS);
        if (host && !host.dataset.tfWatch) pending.add(host);
        if (!IGNORED_TAGS.has(node.tagName) && node.querySelectorAll) {
          for (const c of node.querySelectorAll(ELEMENT_SELECTORS)) {
            if (!c.dataset.tfWatch) pending.add(c);
          }
        }
      }
    }
    if (pending.size > 0) scheduleFlush();
  });
  watcherRef.observe(document.body, { childList: true, subtree: true });

  // 9. Passive data from pageScript.js
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    if (e.data?.type === '__passiveData' && Array.isArray(e.data.users)) {
      for (const u of e.data.users) {
        if (u?.screen_name && (u.location || u.verified || u.is_region || u.following !== undefined)) {
          const validPassiveLoc = (u.location && getCountryFlag(u.location)) ? u.location : undefined;
          record(u.screen_name, validPassiveLoc, u.verified, null, u.is_region, u.following);
          if (u.following) {
            document.querySelectorAll(`[data-tf-handle="${u.screen_name}" i]`).forEach(el => {
              if (unhidePost(el.closest('article'))) {
                delete el.dataset.tfDone;
                processNode(el, u.screen_name);
              }
            });
          }
          // Only submit to Cloudflare if it was an official verified "Account based in" location
          if (validPassiveLoc && u.is_account_based_in) enqueueSubmission(u.screen_name, validPassiveLoc, u.verified);
        }
      }
      return;
    }
    if (e.data?.type === '__rateLimitInfo') rateLimitUntil = e.data.resetTime;
    // Persist discovered query ID for faster subsequent page loads
    if (e.data?.type === '__queryIdDiscovered' && e.data.queryId) {
      disk.write({ _tf_query_id: e.data.queryId });
    }
  });

  // SPA navigation watcher to re-evaluate on profile/page switches
  let lastObservedUrl = window.location.pathname;
  setInterval(() => {
    if (window.location.pathname !== lastObservedUrl) {
      lastObservedUrl = window.location.pathname;
      setTimeout(reevaluateProcessedNodes, 200);
    }
  }, 500);

  // 10. Chrome runtime messages
  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg.type === 'extensionToggle') {
      setEnabled(msg.enabled);
    } else if (msg.type === 'settingsUpdate') {
      const s = msg.settings;
      setEnabled(s.extension_enabled ?? enabled);
      onlyVerified = s.verified_only_mode ?? onlyVerified;
      autoFilter   = s.auto_block_mode ?? autoFilter;
      discoveryOn  = s.passport_mode ?? discoveryOn;
      devDataSource = s.dev_data_source || devDataSource;
      alwaysLoadComments = s.always_load_comments ?? alwaysLoadComments;
      blockVpnMode = s.block_vpn_mode ?? blockVpnMode;
      bypassFollowedMode = s.bypass_followed_mode ?? bypassFollowedMode;
      if (s.blocked_countries) parseRegions(s.blocked_countries);
      if (s.blocked_regions) parseBlockedRegions(s.blocked_regions);
      reevaluateProcessedNodes();
      updateInPageToggleStates();
    } else if (msg.type === 'alwaysLoadCommentsUpdate') {
      alwaysLoadComments = msg.enabled;
    } else if (msg.type === 'blockVpnUpdate') {
      blockVpnMode = msg.enabled;
      reevaluateProcessedNodes();
    } else if (msg.type === 'bypassFollowedUpdate') {
      bypassFollowedMode = msg.enabled;
      reevaluateProcessedNodes();
    } else if (msg.type === 'devDataSourceUpdate') {
      devDataSource = msg.source;
    } else if (msg.type === 'devBannerUpdate') {
      devShowSourceBanner = msg.enabled;
    } else if (msg.type === 'showDiscoveryToast' && discoveryOn) {
      toastQueue.push({ countryName: msg.countryName, flag: msg.flag, discoveredCount: msg.discoveredCount, total: msg.total });
      pumpToast();
    } else if (msg.type === 'showMilestoneToast') {
      showMilestoneToast({ count: msg.count, message: msg.message, buttonText: msg.buttonText, url: msg.url });
    } else if (msg.type === 'showChangelogModal') {
      showInPageChangelogModal(msg.version);
      respond({ ok: true });
    } else if (msg.type === 'blockedCountriesUpdate') {
      parseRegions(msg.countries);
      renderChips();
      reevaluateProcessedNodes();
    } else if (msg.type === 'blockedRegionsUpdate') {
      parseBlockedRegions(msg.regions);
      renderChips();
      reevaluateProcessedNodes();
    } else if (msg.type === 'proStatusUpdated') {
      isProUser = !!msg.isPro;
      updateInPageProUI();
      setTimeout(maybeSyncProUserHandle, 1000);
    } else if (msg.type === 'getCurrentTwitterUsername') {
      respond({ username: getCurrentTwitterUsername() });
    } else if (msg.type === 'verifiedOnlyUpdate') {
      onlyVerified = msg.enabled;
      reevaluateProcessedNodes();
    } else if (msg.type === 'autoBlockUpdate') {
      autoFilter = msg.enabled;
      reevaluateProcessedNodes();
      updateInPageToggleStates();
    } else if (msg.type === 'getStatus') {
      const now = Math.floor(Date.now() / 1000);
      respond({ rateLimited: rateLimitUntil > now, resetTime: rateLimitUntil, queueLength: cloudPending.length + twitterPending.length });
    } else if (msg.type === 'cacheCleared') {
      dataMap.clear();
      negativeMap.clear();
      dbClear();
      resetTracked();
      initialSweep();
    }
  });

  // 11. Initial sweep
  initialSweep();

  // 12. In-Page Settings Manager (Native X/Twitter UI Mirror)
  initInPageSettings();
}

// ─────────────────────────────────────────────────────────────
//  In-Page Settings Manager (Native X/Twitter UI Mirror)
// ─────────────────────────────────────────────────────────────
function ensureInPageSettingsStyles() {
  if (document.getElementById('tf-inpage-settings-style')) return;
  const s = document.createElement('style');
  s.id = 'tf-inpage-settings-style';
  s.textContent = `
    :root {
      --tf-bg: #000000;
      --tf-border: rgb(47, 51, 54);
      --tf-text: rgb(231, 233, 234);
      --tf-muted: rgb(113, 118, 123);
      --tf-hover: rgb(22, 24, 28);
      --tf-input-border: rgb(51, 54, 57);
      --tf-active-bg: rgba(239, 243, 244, 0.1);
      --tf-accent-rgb: 29, 155, 240;
      --tf-accent: rgb(var(--tf-accent-rgb));
      --tf-map-land: rgb(38, 44, 48);
      --tf-map-stroke: var(--tf-bg);
      --tf-map-hover-fill: #ffffff;
      --tf-map-hover-stroke: var(--tf-accent);
      --tf-map-hover-shadow: 0 0 6px rgba(var(--tf-accent-rgb), 0.8);
      --tf-map-legend-bg: rgba(0, 0, 0, 0.75);
      --tf-map-legend-text: rgb(113, 118, 123);
      --tf-map-legend-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
      --tf-tooltip-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    }

    /* Clean Focus Stealing from Native Tabs */
    body.tf-custom-route-active [aria-label="Section navigation"] [data-testid="activeRoute"]:not(#tf-settings-nav-wrapper) {
      background-color: transparent !important;
    }
    body.tf-custom-route-active [aria-label="Section navigation"] [data-testid="activeRoute"]:not(#tf-settings-nav-wrapper) > div:not(a) {
      display: none !important;
    }

    /* Mobile & Desktop Settings Isolation */
    .tf-settings-header .tf-back-btn {
      display: none;
    }
    body.tf-custom-route-active [aria-label="Section details"] > div:not(#tf-settings-details-container),
    body.tf-custom-route-active [aria-label="Section details"] > section:not(#tf-settings-details-container) {
      display: none !important;
    }
    @media (max-width: 999px) {
      body.tf-custom-route-active main[role="main"] > div:not(#tf-settings-details-container),
      body.tf-custom-route-active [data-testid="primaryColumn"] > div:not(#tf-settings-details-container) {
        display: none !important;
      }
      .tf-settings-header .tf-back-btn {
        display: flex !important;
      }
    }

    /* Custom Nav Item Wrapper */
    #tf-settings-nav-wrapper {
      position: relative;
      transition: background-color 0.2s;
    }
    #tf-settings-nav-wrapper:hover {
      background-color: var(--tf-hover) !important;
    }
    #tf-settings-nav-wrapper.r-g2wdr4 {
      background-color: var(--tf-hover) !important;
    }

    /* Feed Geography Primary Sidebar Nav Item */
    #tf-feed-geography-nav-item {
      color: inherit !important;
      text-decoration: none !important;
      user-select: none;
      cursor: pointer !important;
    }
    #tf-feed-geography-nav-item > div {
      transition: background-color 0.2s ease, box-shadow 0.2s ease;
      border-radius: 9999px;
    }
    #tf-feed-geography-nav-item:hover > div {
      background-color: var(--tf-active-bg, rgba(239, 243, 244, 0.1)) !important;
    }
    body.tf-feed-geography-active #tf-feed-geography-nav-item span {
      font-weight: 700 !important;
    }
    #tf-feed-geography-drawer-item a:hover {
      background-color: var(--tf-active-bg, rgba(239, 243, 244, 0.1)) !important;
    }

    /* Clean Focus Stealing from Native Primary Nav Tabs on /i/feed_geography */
    body.tf-feed-geography-active header[role="banner"] nav[aria-label="Primary"] a:not(#tf-feed-geography-nav-item) .r-b88u0q,
    body.tf-feed-geography-active header[role="banner"] nav[aria-label="Primary"] a:not(#tf-feed-geography-nav-item) div[dir],
    body.tf-feed-geography-active header[role="banner"] nav[aria-label="Primary"] a:not(#tf-feed-geography-nav-item) span {
      font-weight: 400 !important;
    }

    body.tf-feed-geography-active header[role="banner"] nav[aria-label="Primary"] a[data-testid="AppTabBar_Home_Link"] svg path {
      d: path("M20 9.838c0-.502-.25-.97-.668-1.248l-6.5-4.333c-.504-.336-1.16-.336-1.664 0l-6.5 4.333C4.251 8.868 4 9.336 4 9.838V18.5c0 .828.672 1.5 1.5 1.5h3v-3.5c0-1.933 1.567-3.5 3.5-3.5s3.5 1.567 3.5 3.5V20h3c.828 0 1.5-.672 1.5-1.5V9.838zm2 8.662c0 1.933-1.567 3.5-3.5 3.5h-5v-5.5c0-.829-.672-1.5-1.5-1.5s-1.5.671-1.5 1.5V22h-5C3.567 22 2 20.433 2 18.5V9.838c0-1.17.585-2.263 1.559-2.912l6.5-4.333c1.175-.784 2.707-.784 3.882 0l6.5 4.333C21.415 7.575 22 8.668 22 9.838V18.5z") !important;
    }

    body.tf-feed-geography-active header[role="banner"] nav[aria-label="Primary"] a[data-testid="AppTabBar_Explore_Link"] svg path {
      d: path("M10.25 3.75c-3.59 0-6.5 2.91-6.5 6.5s2.91 6.5 6.5 6.5c1.795 0 3.419-.726 4.596-1.904 1.178-1.177 1.904-2.801 1.904-4.596 0-3.59-2.91-6.5-6.5-6.5zm-8.5 6.5c0-4.694 3.806-8.5 8.5-8.5s8.5 3.806 8.5 8.5c0 1.986-.682 3.815-1.824 5.262l4.781 4.781-1.414 1.414-4.781-4.781c-1.447 1.142-3.276 1.824-5.262 1.824-4.694 0-8.5-3.806-8.5-8.5z") !important;
    }
    header[role="banner"] #tf-feed-geography-nav-item svg {
      color: var(--tf-text, currentColor) !important;
      fill: currentColor !important;
      width: 26.25px !important;
      height: 26.25px !important;
      display: block !important;
    }

    /* Never display in mobile BottomBar */
    [data-testid="BottomBar"] #tf-feed-geography-nav-item,
    nav[aria-label="Primary"]:not(header[role="banner"] nav) #tf-feed-geography-nav-item {
      display: none !important;
    }
    @media (max-width: 499px) {
      #tf-feed-geography-nav-item {
        display: none !important;
      }
    }

    /* Minimal Twitter Extension & Collapsed Sidebar Compatibility */
    html:has(#mt-style-removeLabels) #tf-feed-geography-nav-item div[dir],
    body:has(#mt-style-removeLabels) #tf-feed-geography-nav-item div[dir],
    html.tf-sidebar-collapsed #tf-feed-geography-nav-item div[dir],
    body.tf-sidebar-collapsed #tf-feed-geography-nav-item div[dir] {
      display: none !important;
    }

    html:has(#mt-style-hideLabels) #tf-feed-geography-nav-item div[dir] {
      display: inline-block !important;
      opacity: 0 !important;
      transition: 0.4s cubic-bezier(0.2, 0.8, 0.2, 1) !important;
    }
    html:has(#mt-style-hideLabels) header[role="banner"] nav:hover #tf-feed-geography-nav-item div[dir],
    html:has(#mt-style-showLabelsOnHover) header[role="banner"] nav:hover #tf-feed-geography-nav-item div[dir] {
      opacity: 1 !important;
    }

    /* ==========================================================================
       In-Page Feed Geography Dashboard (/i/feed_geography)
       ========================================================================== */
    body.tf-feed-geography-active [data-testid="sidebarColumn"] {
      display: none !important;
    }
    body.tf-feed-geography-active [data-testid="primaryColumn"] {
      max-width: 1040px !important;
      width: 100% !important;
      border-right: none !important;
      margin-left: auto !important;
      margin-right: auto !important;
    }
    body.tf-feed-geography-active [data-testid="primaryColumn"] > div:not(#tf-feed-geography-page-container) {
      display: none !important;
    }

    /* Minimal Twitter & /settings/* Route Compatibility */
    body.tf-feed-geography-active main[role="main"] {
      align-items: center !important;
      justify-content: flex-start !important;
      width: 100% !important;
      max-width: 100% !important;
      display: flex !important;
      flex-direction: column !important;
    }
    body.tf-feed-geography-active main[role="main"] > div:not(#tf-feed-geography-page-container):not([data-testid="primaryColumn"]) {
      display: none !important;
    }

    #tf-feed-geography-page-container {
      width: 100% !important;
      max-width: 1040px !important;
      min-height: 100vh;
      margin-left: auto !important;
      margin-right: auto !important;
      background-color: var(--tf-bg);
      color: var(--tf-text);
      font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      box-sizing: border-box;
      position: relative;
    }

    .x-fg-header {
      position: sticky;
      top: 0;
      z-index: 50;
      height: 53px;
      background-color: var(--tf-bg);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--tf-border);
      padding: 0 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .x-fg-header-left {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .x-fg-back-btn {
      background: transparent;
      border: none;
      color: var(--tf-text);
      width: 36px;
      height: 36px;
      border-radius: 9999px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      margin-left: -8px;
      transition: background-color 0.2s;
    }
    .x-fg-back-btn:hover {
      background-color: var(--tf-active-bg);
    }

    .x-fg-header-titles {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .x-fg-header-title {
      font-size: 20px;
      font-weight: 700;
      color: var(--tf-text);
      margin: 0;
      line-height: 24px;
      white-space: nowrap;
    }

    .x-fg-header-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .x-fg-btn-kofi {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 14px;
      border-radius: 9999px;
      border: 1px solid var(--tf-border);
      color: var(--tf-text);
      text-decoration: none;
      font-size: 13px;
      font-weight: 700;
      background: transparent;
      transition: background-color 0.2s;
      white-space: nowrap;
    }
    .x-fg-btn-kofi:hover {
      background-color: var(--tf-active-bg);
    }

    .x-fg-btn-post {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background-color: var(--tf-text);
      color: var(--tf-bg);
      border: none;
      padding: 6px 16px;
      border-radius: 9999px;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      transition: opacity 0.2s;
      white-space: nowrap;
    }
    .x-fg-btn-post:hover {
      opacity: 0.9;
    }

    .x-fg-label-short {
      display: none;
    }

    @media (max-width: 600px) {
      .x-fg-header {
        padding: 0 12px;
      }
      .x-fg-header-title {
        font-size: 17px;
      }
      .x-fg-header-actions {
        gap: 6px;
      }
      .x-fg-btn-kofi {
        padding: 5px 10px;
        font-size: 12px;
      }
      .x-fg-btn-post {
        padding: 5px 12px;
        font-size: 12px;
      }
    }

    @media (max-width: 480px) {
      .x-fg-label-full {
        display: none;
      }
      .x-fg-label-short {
        display: inline;
      }
    }

    @media (max-width: 380px) {
      .x-fg-btn-kofi span {
        display: none;
      }
      .x-fg-btn-kofi {
        padding: 5px 8px;
      }
    }

    .x-fg-layout {
      display: grid;
      grid-template-columns: 1fr 340px;
      gap: 20px;
      padding: 16px;
      align-items: start;
    }

    @media (max-width: 1024px) {
      .x-fg-layout {
        grid-template-columns: 1fr;
        padding: 12px;
      }
    }

    .x-fg-col-primary, .x-fg-col-sidebar {
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .x-metrics-deck {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
    }
    @media (max-width: 640px) {
      .x-metrics-deck {
        grid-template-columns: 1fr;
      }
    }

    .x-card {
      background-color: var(--tf-bg);
      border: 1px solid var(--tf-border);
      border-radius: 16px;
      padding: 16px;
      transition: border-color 0.2s;
    }

    .x-metric-card {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .x-metric-label {
      font-size: 13px;
      font-weight: 600;
      color: var(--tf-muted);
    }
    .x-metric-val-wrap {
      display: flex;
      align-items: baseline;
      gap: 6px;
    }
    .x-metric-value {
      font-size: 26px;
      font-weight: 800;
      color: var(--tf-text);
      line-height: 1.1;
    }
    .x-metric-sub {
      font-size: 13px;
      color: var(--tf-muted);
    }
    .x-card-top-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .x-metric-badge {
      font-size: 11px;
      font-weight: 700;
      color: rgb(0, 186, 124);
      background: rgba(0, 186, 124, 0.12);
      padding: 2px 6px;
      border-radius: 6px;
    }
    .x-progress-track {
      width: 100%;
      height: 4px;
      background: var(--tf-border);
      border-radius: 9999px;
      overflow: hidden;
      margin-top: 6px;
    }
    .x-progress-fill {
      height: 100%;
      background: var(--tf-accent);
      border-radius: 9999px;
      transition: width 0.6s cubic-bezier(0.16, 1, 0.3, 1);
    }

    .x-top-val-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .x-top-flag {
      display: inline-flex;
      align-items: center;
    }
    .x-top-name {
      font-size: 18px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .x-map-card {
      position: relative;
      overflow: hidden;
      padding: 0;
    }
    .x-map-header {
      padding: 16px 16px 12px;
      border-bottom: 1px solid var(--tf-border);
    }
    .x-card-title {
      font-size: 17px;
      font-weight: 800;
      color: var(--tf-text);
      margin: 0;
    }
    .x-card-subtitle {
      font-size: 13px;
      color: var(--tf-muted);
      margin-top: 2px;
      display: block;
    }

    .x-map-canvas-container {
      position: relative;
      width: 100%;
      min-height: 400px;
      background-color: var(--tf-bg);
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .x-map-canvas-container svg {
      width: 100%;
      height: 100%;
      max-height: 480px;
      display: block;
    }
    .x-map-canvas-container path {
      fill: var(--tf-map-land, rgb(38, 44, 48));
      stroke: var(--tf-map-stroke, var(--tf-bg));
      stroke-width: 0.6;
      transition: fill 0.15s ease, opacity 0.15s ease;
      cursor: pointer;
    }
    .x-map-canvas-container path.hovered,
    .x-map-canvas-container g.hovered path {
      fill: var(--tf-map-hover-fill, #ffffff) !important;
      stroke: var(--tf-accent) !important;
      stroke-width: 1.2 !important;
      opacity: 1 !important;
      filter: drop-shadow(var(--tf-map-hover-shadow, 0 0 6px rgba(var(--tf-accent-rgb), 0.8)));
    }

    .x-map-canvas-container .heat-1, .x-map-canvas-container g.heat-1 path, .x-map-canvas-container path.heat-1 { fill: rgba(var(--tf-accent-rgb), 0.28) !important; }
    .x-map-canvas-container .heat-2, .x-map-canvas-container g.heat-2 path, .x-map-canvas-container path.heat-2 { fill: rgba(var(--tf-accent-rgb), 0.40) !important; }
    .x-map-canvas-container .heat-3, .x-map-canvas-container g.heat-3 path, .x-map-canvas-container path.heat-3 { fill: rgba(var(--tf-accent-rgb), 0.52) !important; }
    .x-map-canvas-container .heat-4, .x-map-canvas-container g.heat-4 path, .x-map-canvas-container path.heat-4 { fill: rgba(var(--tf-accent-rgb), 0.64) !important; }
    .x-map-canvas-container .heat-5, .x-map-canvas-container g.heat-5 path, .x-map-canvas-container path.heat-5 { fill: rgba(var(--tf-accent-rgb), 0.76) !important; }
    .x-map-canvas-container .heat-6, .x-map-canvas-container g.heat-6 path, .x-map-canvas-container path.heat-6 { fill: rgba(var(--tf-accent-rgb), 0.86) !important; }
    .x-map-canvas-container .heat-7, .x-map-canvas-container g.heat-7 path, .x-map-canvas-container path.heat-7 { fill: rgba(var(--tf-accent-rgb), 0.94) !important; }
    .x-map-canvas-container .heat-8, .x-map-canvas-container g.heat-8 path, .x-map-canvas-container path.heat-8 { fill: rgb(var(--tf-accent-rgb)) !important; }

    /* Map Tooltip */
    .map-tooltip {
      position: fixed;
      z-index: 999999;
      pointer-events: none;
      background: var(--tf-bg);
      border: 1px solid var(--tf-border);
      border-radius: 10px;
      padding: 8px 12px;
      box-shadow: var(--tf-tooltip-shadow, 0 8px 24px rgba(0, 0, 0, 0.5));
      font-size: 13px;
      color: var(--tf-text);
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .map-tooltip .tooltip-country {
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .map-tooltip .tooltip-count {
      color: var(--tf-muted);
      font-size: 12px;
    }

    /* Map Legend Pill */
    .x-map-legend-pill {
      position: absolute;
      bottom: 12px;
      left: 50%;
      transform: translateX(-50%);
      background-color: var(--tf-map-legend-bg, rgba(0, 0, 0, 0.75));
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      border: 1px solid var(--tf-border);
      border-radius: 9999px;
      padding: 4px 14px;
      display: flex;
      align-items: center;
      gap: 8px;
      box-shadow: var(--tf-map-legend-shadow, 0 4px 12px rgba(0, 0, 0, 0.4));
      font-size: 11px;
      color: var(--tf-map-legend-text, var(--tf-muted));
    }
    .legend-gradient {
      width: 70px;
      height: 5px;
      border-radius: 3px;
      background: linear-gradient(90deg, rgba(var(--tf-accent-rgb), 0.28) 0%, rgb(var(--tf-accent-rgb)) 100%);
    }

    /* Privacy Card */
    .x-privacy-card {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 14px;
      background: var(--tf-active-bg);
    }
    .x-privacy-text strong {
      display: block;
      font-size: 13px;
      color: var(--tf-text);
    }
    .x-privacy-text span {
      font-size: 12px;
      color: var(--tf-muted);
      line-height: 16px;
    }

    /* Top Countries Sidebar */
    .x-search-box {
      height: 40px;
      background-color: var(--tf-hover);
      border-radius: 9999px;
      display: flex;
      align-items: center;
      padding: 0 14px;
      gap: 10px;
      border: 1px solid var(--tf-border);
    }
    .x-search-input {
      background: transparent;
      border: none;
      outline: none;
      color: var(--tf-text);
      font-family: inherit;
      font-size: 14px;
      width: 100%;
    }
    .x-search-input::placeholder {
      color: var(--tf-muted);
    }

    .x-card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    .x-reset-btn {
      background: transparent;
      border: none;
      color: var(--tf-muted);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      padding: 3px 8px;
      border-radius: 9999px;
      transition: color 0.2s, background-color 0.2s;
    }
    .x-reset-btn:hover {
      color: rgb(244, 33, 46);
      background-color: rgba(244, 33, 46, 0.1);
    }

    .country-list {
      display: flex;
      flex-direction: column;
      max-height: 480px;
      overflow-y: auto;
      gap: 6px;
    }
    .country-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 6px 8px;
      border-radius: 8px;
      transition: background-color 0.15s;
    }
    .country-item:hover {
      background-color: var(--tf-hover);
    }
    .country-rank {
      font-size: 12px;
      font-weight: 700;
      color: var(--tf-muted);
      width: 22px;
      text-align: right;
    }
    .country-rank.top-3 {
      color: var(--tf-accent);
    }
    .country-flag img {
      width: 20px;
      height: 20px;
      display: block;
    }
    .country-info {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    }
    .country-name {
      font-size: 13px;
      font-weight: 700;
      color: var(--tf-text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .country-count {
      font-size: 12px;
      color: var(--tf-muted);
    }
    .country-bar {
      width: 100%;
      height: 3px;
      background-color: var(--tf-border);
      border-radius: 9999px;
      overflow: hidden;
    }
    .country-bar-fill {
      height: 100%;
      background-color: var(--tf-accent);
      border-radius: 9999px;
    }

    .country-block-btn {
      background-color: var(--tf-text);
      color: var(--tf-bg);
      font-family: inherit;
      font-size: 12px;
      font-weight: 700;
      padding: 4px 10px;
      border-radius: 9999px;
      border: 1px solid transparent;
      cursor: pointer;
      transition: background-color 0.2s;
    }
    .country-block-btn.is-blocked {
      background-color: transparent;
      border-color: rgba(244, 33, 46, 0.5);
      color: rgb(244, 33, 46);
    }

    /* Reset Modal */
    .modal-overlay {
      position: fixed;
      inset: 0;
      z-index: 9999999;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(0, 0, 0, 0.6);
      backdrop-filter: blur(4px);
    }
    .modal-overlay[hidden] {
      display: none !important;
    }
    .x-dialog-container {
      background: var(--tf-bg);
      border: 1px solid var(--tf-border);
      border-radius: 16px;
      padding: 24px;
      max-width: 360px;
      width: 90%;
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.6);
    }
    .x-dialog-title {
      font-size: 18px;
      font-weight: 800;
      color: var(--tf-text);
      margin: 0 0 10px;
    }
    .x-dialog-text {
      font-size: 14px;
      color: var(--tf-muted);
      line-height: 20px;
      margin: 0 0 20px;
    }
    .x-dialog-footer {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .x-btn-danger {
      background: rgb(244, 33, 46);
      color: #fff;
      border: none;
      padding: 10px;
      border-radius: 9999px;
      font-weight: 700;
      font-size: 14px;
      cursor: pointer;
    }
    .x-btn-secondary {
      background: transparent;
      border: 1px solid var(--tf-border);
      color: var(--tf-text);
      padding: 10px;
      border-radius: 9999px;
      font-weight: 700;
      font-size: 14px;
      cursor: pointer;
    }

    /* In-Page Update Changelog Modal */
    #tf-changelog-modal {
      position: fixed;
      inset: 0;
      z-index: 999999;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    #tf-changelog-modal .tf-modal-backdrop {
      position: absolute;
      inset: 0;
      background-color: rgba(91, 112, 131, 0.4);
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
    }
    #tf-changelog-modal .tf-modal-card {
      position: relative;
      background-color: var(--tf-bg, #000000);
      border: 1px solid var(--tf-border, rgb(47, 51, 54));
      border-radius: 16px;
      width: 100%;
      max-width: 600px;
      max-height: 85vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.7);
      animation: tfPop 0.2s ease-out;
    }
    @keyframes tfPop {
      from { transform: scale(0.95); opacity: 0; }
      to { transform: scale(1); opacity: 1; }
    }
    #tf-changelog-modal .tf-modal-header {
      height: 53px;
      padding: 0 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--tf-border);
      flex-shrink: 0;
      background-color: var(--tf-bg);
    }
    #tf-changelog-modal .tf-modal-header-left {
      display: flex;
      align-items: center;
      gap: 16px;
    }
    #tf-changelog-modal .tf-modal-close-btn {
      width: 36px;
      height: 36px;
      border-radius: 9999px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      border: none;
      color: var(--tf-text);
      cursor: pointer;
      transition: background-color 0.2s;
    }
    #tf-changelog-modal .tf-modal-close-btn:hover {
      background-color: var(--tf-active-bg);
    }
    #tf-changelog-modal .tf-modal-title {
      font-size: 18px;
      font-weight: 700;
      color: var(--tf-text);
      margin: 0;
    }
    #tf-changelog-modal .tf-modal-body {
      padding: 20px 24px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    #tf-changelog-modal .tf-founder-card {
      border: 1px solid var(--tf-border);
      background-color: var(--tf-hover);
      border-radius: 12px;
      padding: 16px;
      color: var(--tf-text);
    }
    #tf-changelog-modal .tf-founder-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 15px;
      font-weight: 700;
      color: var(--tf-text);
      margin-bottom: 8px;
    }
    #tf-changelog-modal .tf-founder-text {
      font-size: 13.5px;
      color: var(--tf-muted);
      line-height: 19px;
      margin-bottom: 8px;
    }
    #tf-changelog-modal .tf-founder-text strong {
      color: var(--tf-text);
    }
    #tf-changelog-modal .tf-founder-highlight {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      background-color: rgba(0, 186, 124, 0.1);
      border: 1px solid rgba(0, 186, 124, 0.3);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
      color: var(--tf-text);
      line-height: 18px;
    }
    #tf-changelog-modal .tf-features-grid {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    #tf-changelog-modal .tf-feature-card {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 12px 14px;
      border-radius: 12px;
      border: 1px solid var(--tf-border);
      background-color: var(--tf-hover);
    }
    #tf-changelog-modal .tf-feature-icon {
      margin-top: 2px;
      flex-shrink: 0;
    }
    #tf-changelog-modal .tf-feature-content strong {
      display: block;
      font-size: 14px;
      color: var(--tf-text);
      margin-bottom: 2px;
    }
    #tf-changelog-modal .tf-feature-content span {
      font-size: 13px;
      color: var(--tf-muted);
      line-height: 18px;
    }
    #tf-changelog-modal .tf-modal-footer {
      padding: 14px 20px;
      border-top: 1px solid var(--tf-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background-color: var(--tf-bg);
      flex-shrink: 0;
    }
    #tf-changelog-modal .tf-btn-link {
      font-size: 13px;
      font-weight: 600;
      color: var(--tf-accent);
      text-decoration: none;
      cursor: pointer;
    }
    #tf-changelog-modal .tf-btn-link:hover {
      text-decoration: underline;
    }
    #tf-changelog-modal .tf-footer-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    #tf-changelog-modal .tf-btn-dismiss {
      background: transparent;
      border: 1px solid rgb(83, 100, 113);
      color: var(--tf-text);
      font-family: inherit;
      font-size: 14px;
      font-weight: 700;
      height: 36px;
      padding: 0 16px;
      border-radius: 9999px;
      cursor: pointer;
      transition: background-color 0.2s;
    }
    #tf-changelog-modal .tf-btn-dismiss:hover {
      background-color: var(--tf-active-bg);
    }
    #tf-changelog-modal .tf-btn-kofi {
      background-color: rgb(239, 243, 244);
      color: rgb(15, 20, 25);
      border: none;
      font-family: inherit;
      font-size: 14px;
      font-weight: 700;
      height: 36px;
      padding: 0 18px;
      border-radius: 9999px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: background-color 0.2s;
    }
    #tf-changelog-modal .tf-btn-kofi:hover {
      background-color: rgba(239, 243, 244, 0.9);
    }

    #tf-settings-details-container.tf-in-dialog {
      position: absolute;
      inset: 0;
      z-index: 30;
      min-height: 0;
      overflow-y: auto;
      display: block;
    }
    body.tf-custom-route-active [role="dialog"] nav a[aria-current]:not(#tf-settings-nav-item) {
      background-color: transparent !important;
    }

    /* 2026 UI: widen <main> over the right sidebar on the Feed Geography page */
    body.tf-feed-geography-active main:not([role="main"]) {
      max-width: 100% !important;
      width: 100% !important;
      border: 0 !important;
    }
    body.tf-feed-geography-active main:not([role="main"]) > :not(#tf-feed-geography-page-container) {
      display: none !important;
    }
    body.tf-feed-geography-active div:has(> main:not([role="main"])) {
      grid-template-columns: minmax(0, 1fr) !important;
    }
    body.tf-feed-geography-active div:has(> main:not([role="main"])) > aside {
      display: none !important;
    }
    body.tf-feed-geography-active div:has(> div > div > main:not([role="main"])) {
      max-width: 1320px !important;
    }

    #tf-settings-details-container {
      display: flex;
      flex-direction: column;
      width: 100%;
      min-height: 100%;
      background-color: var(--tf-bg);
      color: var(--tf-text);
      font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    .tf-settings-header {
      height: 53px;
      min-height: 53px;
      position: sticky;
      top: 0;
      z-index: 2;
      display: flex;
      align-items: center;
      padding: 0 16px;
      background-color: var(--tf-bg);
      border-bottom: 1px solid var(--tf-border);
      backdrop-filter: blur(12px);
    }
    .tf-back-btn {
      width: 36px;
      height: 36px;
      min-width: 36px;
      min-height: 36px;
      border-radius: 9999px;
      margin-left: -8px;
      margin-right: 20px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      border: none;
      cursor: pointer;
      transition: background-color 0.2s;
      color: var(--tf-text);
    }
    .tf-back-btn:hover {
      background-color: var(--tf-active-bg);
    }
    .tf-header-title {
      font-size: 20px;
      font-weight: 700;
      line-height: 24px;
      color: var(--tf-text);
      margin: 0;
    }
    .tf-section-heading {
      font-size: 15px;
      font-weight: 700;
      color: var(--tf-text);
      padding: 16px 16px 4px;
      margin: 0;
    }
    .tf-section-desc {
      font-size: 13px;
      color: var(--tf-muted);
      padding: 0 16px 12px;
      line-height: 16px;
      border-bottom: 1px solid var(--tf-border);
      margin: 0;
    }
    .tf-settings-row {
      padding: 12px 16px;
      min-height: 48px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--tf-border);
      cursor: pointer;
      transition: background-color 0.2s;
      box-sizing: border-box;
    }
    .tf-settings-row:hover {
      background-color: var(--tf-hover);
    }
    .tf-settings-text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      flex: 1;
      padding-right: 16px;
    }
    .tf-settings-title {
      font-size: 15px;
      font-weight: 500;
      color: var(--tf-text);
      line-height: 20px;
    }
    .tf-settings-subtitle {
      font-size: 13px;
      color: var(--tf-muted);
      line-height: 16px;
    }
    .tf-toggle-wrap {
      width: 40px;
      height: 20px;
      position: relative;
      display: inline-flex;
      align-items: center;
      cursor: pointer;
      flex-shrink: 0;
    }
    .tf-toggle-track {
      width: 40px;
      height: 14px;
      border-radius: 10px;
      background-color: var(--tf-muted);
      transition: background-color 0.2s;
    }
    .tf-toggle-thumb {
      width: 20px;
      height: 20px;
      border-radius: 50%;
      background-color: #eff3f4;
      position: absolute;
      left: 0;
      top: 0;
      transition: transform 0.2s, background-color 0.2s;
      box-shadow: 0 1px 3px rgba(0,0,0,0.3);
    }
    .tf-toggle-wrap.checked .tf-toggle-track {
      background-color: rgba(var(--tf-accent-rgb, 29, 155, 240), 0.5);
    }
    .tf-toggle-wrap.checked .tf-toggle-thumb {
      transform: translateX(20px);
      background-color: var(--tf-accent);
    }
    .tf-pill-btn {
      background-color: var(--tf-text);
      color: var(--tf-bg);
      border-radius: 9999px;
      font-weight: 700;
      font-size: 14px;
      min-height: 36px;
      padding: 0 16px;
      border: none;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: opacity 0.2s;
      text-decoration: none;
      white-space: nowrap;
    }
    .tf-pill-btn:hover {
      opacity: 0.9;
    }
    .tf-pill-btn-outline {
      background-color: transparent;
      border: 1px solid var(--tf-border);
      color: var(--tf-text);
      border-radius: 9999px;
      font-weight: 700;
      font-size: 14px;
      min-height: 36px;
      padding: 0 16px;
      cursor: pointer;
      transition: background-color 0.2s;
      white-space: nowrap;
    }
    .tf-pill-btn-outline:hover {
      background-color: var(--tf-hover);
    }
    .tf-search-pill {
      height: 40px;
      border-radius: 9999px;
      border: 1px solid var(--tf-input-border);
      background-color: var(--tf-bg);
      padding: 0 16px;
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 12px 16px 8px;
      transition: border-color 0.2s;
    }
    .tf-search-pill:focus-within {
      border-color: var(--tf-accent);
    }
    .tf-search-input {
      border: none;
      outline: none;
      background: transparent;
      font-size: 14px;
      color: var(--tf-text);
      width: 100%;
      font-family: inherit;
    }
    .tf-chips-container {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      padding: 8px 16px 6px;
    }
    .tf-chips-container:empty {
      display: none !important;
    }
    .tf-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 9999px;
      background-color: var(--tf-hover);
      border: 1px solid var(--tf-border);
      font-size: 13px;
      color: var(--tf-text);
    }
    .tf-chip.tf-chip-region {
      background-color: var(--tf-active-bg, rgba(var(--tf-accent-rgb), 0.1));
      border-color: rgba(var(--tf-accent-rgb), 0.4);
    }
    .tf-dropdown-item-desc {
      font-size: 12px;
      color: var(--tf-muted);
      margin-top: 2px;
      line-height: 14px;
    }
    .tf-view-countries-btn {
      background: transparent;
      border: 1px solid var(--tf-border);
      color: var(--tf-accent);
      border-radius: 9999px;
      font-size: 11px;
      font-weight: 700;
      padding: 4px 10px;
      cursor: pointer;
      margin-left: 8px;
      flex-shrink: 0;
      transition: background-color 0.2s, border-color 0.2s;
    }
    .tf-view-countries-btn:hover {
      background-color: var(--tf-active-bg);
      border-color: var(--tf-accent);
    }
    .tf-chip-count-link {
      cursor: pointer;
      text-decoration: underline;
      text-underline-offset: 2px;
      transition: color 0.15s;
    }
    .tf-chip-count-link:hover {
      color: var(--tf-accent) !important;
    }

    /* Region Countries Modal */
    #tf-region-modal {
      position: fixed;
      inset: 0;
      z-index: 9999999;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    #tf-region-modal .tf-modal-backdrop {
      position: absolute;
      inset: 0;
      background-color: rgba(0, 0, 0, 0.7);
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
    }
    #tf-region-modal .tf-modal-card {
      position: relative;
      background-color: var(--tf-bg, #000000);
      border: 1px solid var(--tf-border, rgb(47, 51, 54));
      border-radius: 16px;
      width: 100%;
      max-width: 520px;
      max-height: 80vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.7);
      animation: tfPop 0.2s ease-out;
    }
    #tf-region-modal .tf-modal-header {
      height: 56px;
      padding: 0 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--tf-border);
      flex-shrink: 0;
      background-color: var(--tf-bg);
    }
    #tf-region-modal .tf-modal-title {
      font-size: 17px;
      font-weight: 700;
      color: var(--tf-text);
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    #tf-region-modal .tf-modal-close-btn {
      width: 32px;
      height: 32px;
      border-radius: 9999px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      border: none;
      color: var(--tf-text);
      cursor: pointer;
      font-size: 16px;
      transition: background-color 0.2s;
    }
    #tf-region-modal .tf-modal-close-btn:hover {
      background-color: var(--tf-active-bg);
    }
    #tf-region-modal .tf-modal-search {
      padding: 10px 16px;
      border-bottom: 1px solid var(--tf-border);
      background-color: var(--tf-bg);
      flex-shrink: 0;
    }
    #tf-region-modal .tf-modal-search input {
      width: 100%;
      height: 36px;
      background: var(--tf-hover);
      border: 1px solid var(--tf-border);
      border-radius: 9999px;
      padding: 0 14px;
      color: var(--tf-text);
      font-size: 13px;
      outline: none;
      box-sizing: border-box;
    }
    #tf-region-modal .tf-modal-search input:focus {
      border-color: var(--tf-accent);
    }
    #tf-region-modal .tf-countries-grid {
      padding: 12px 16px;
      overflow-y: auto;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
      gap: 8px;
      max-height: 48vh;
    }
    #tf-region-modal .tf-country-entry {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 8px;
      background: var(--tf-hover);
      border: 1px solid var(--tf-border);
      font-size: 13px;
      color: var(--tf-text);
    }
    #tf-region-modal .tf-country-entry img {
      width: 18px;
      height: 18px;
      object-fit: contain;
      flex-shrink: 0;
    }
    #tf-region-modal .tf-country-name {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #tf-region-modal .tf-modal-footer {
      padding: 12px 16px;
      border-top: 1px solid var(--tf-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      background-color: var(--tf-bg);
      flex-shrink: 0;
    }
    .tf-chip img {
      width: 16px;
      height: 16px;
      object-fit: contain;
      vertical-align: middle;
    }
    .tf-chip-remove {
      cursor: pointer;
      opacity: 0.7;
      font-weight: bold;
      font-size: 14px;
      margin-left: 2px;
    }
    .tf-chip-remove:hover {
      opacity: 1;
      color: #f4212e;
    }
    .tf-dropdown {
      position: absolute;
      top: 56px;
      left: 16px;
      right: 16px;
      z-index: 1000;
      background: var(--tf-bg);
      border: 1px solid var(--tf-border);
      border-radius: 16px;
      max-height: 260px;
      overflow-y: auto;
      box-shadow: 0 8px 24px rgba(0,0,0,0.5);
    }
    .tf-dropdown-item {
      padding: 10px 16px;
      font-size: 14px;
      color: var(--tf-text);
      cursor: pointer;
      display: flex;
      align-items: center;
      transition: background 0.15s;
    }
    .tf-dropdown-item:hover {
      background-color: var(--tf-hover);
    }
    .tf-dropdown-item-left {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .tf-dropdown-item-left img {
      width: 18px;
      height: 18px;
      object-fit: contain;
      flex-shrink: 0;
    }

    /* Pro Badge & Pill */
    .tf-pro-badge-pill {
      margin-left: 8px;
      padding: 3px 8px;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.6px;
      border-radius: 9999px;
      background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
      color: #ffffff;
      cursor: pointer;
      user-select: none;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      box-shadow: 0 2px 6px rgba(217, 119, 6, 0.3);
      transition: transform 0.15s, box-shadow 0.15s;
    }
    .tf-pro-badge-pill:hover {
      transform: scale(1.05);
      box-shadow: 0 3px 10px rgba(217, 119, 6, 0.5);
    }
    .tf-pro-badge-pill.active {
      background: linear-gradient(135deg, #10b981 0%, #059669 100%);
      box-shadow: 0 2px 6px rgba(5, 150, 105, 0.3);
    }

    /* Pro Paywall Modal */
    #tf-pro-modal {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 1000000;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .tf-pro-modal-backdrop {
      position: absolute;
      inset: 0;
      background: rgba(0, 0, 0, 0.7);
      backdrop-filter: blur(4px);
    }
    .tf-pro-modal-card {
      position: relative;
      background: var(--tf-bg, #000000);
      border: 1px solid var(--tf-border, rgb(47, 51, 54));
      border-radius: 18px;
      width: 100%;
      max-width: 480px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.6);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      color: var(--tf-text, #ffffff);
      animation: tfModalFadeIn 0.18s ease-out;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    .tf-pro-modal-header {
      padding: 24px 24px 14px;
      text-align: center;
      position: relative;
    }
    .tf-pro-crown-icon {
      width: 46px;
      height: 46px;
      margin: 0 auto 12px;
      border-radius: 50%;
      background: rgba(245, 158, 11, 0.15);
      border: 1px solid rgba(245, 158, 11, 0.3);
      display: flex;
      align-items: center;
      justify-content: center;
      color: #f59e0b;
    }
    .tf-pro-modal-title {
      font-size: 20px;
      font-weight: 800;
      margin: 0 0 6px;
      color: var(--tf-text, #ffffff);
    }
    .tf-pro-modal-subtitle {
      font-size: 13px;
      color: var(--tf-muted, #71767b);
      line-height: 1.4;
      margin: 0;
    }
    .tf-pro-tiers-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      padding: 12px 20px;
    }
    .tf-pro-tier-card {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--tf-border, rgb(47, 51, 54));
      border-radius: 12px;
      padding: 12px 8px;
      text-align: center;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      transition: border-color 0.15s, transform 0.15s;
    }
    .tf-pro-tier-card:hover {
      border-color: rgba(245, 158, 11, 0.5);
      transform: translateY(-2px);
    }
    .tf-pro-tier-card.featured {
      border-color: #f59e0b;
      background: rgba(245, 158, 11, 0.08);
      box-shadow: 0 4px 14px rgba(245, 158, 11, 0.15);
    }
    .tf-pro-tier-badge {
      font-size: 9.5px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: #f59e0b;
      margin-bottom: 4px;
    }
    .tf-pro-tier-name {
      font-size: 13px;
      font-weight: 700;
      color: var(--tf-text, #ffffff);
    }
    .tf-pro-tier-price {
      font-size: 17px;
      font-weight: 800;
      color: #f59e0b;
      margin: 6px 0 2px;
    }
    .tf-pro-tier-period {
      font-size: 10.5px;
      color: var(--tf-muted, #71767b);
    }
    .tf-pro-cta-wrap {
      padding: 4px 20px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .tf-pro-kofi-cta {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      background: #ff5e5b;
      color: #ffffff !important;
      font-weight: 700;
      font-size: 14px;
      padding: 12px 18px;
      border-radius: 9999px;
      text-decoration: none !important;
      transition: background 0.15s, transform 0.15s, box-shadow 0.15s;
      box-shadow: 0 4px 12px rgba(255, 94, 91, 0.3);
    }
    .tf-pro-kofi-cta:hover {
      background: #e04b48;
      transform: translateY(-1px);
      box-shadow: 0 6px 16px rgba(255, 94, 91, 0.4);
    }
    .tf-pro-activate-box {
      background: rgba(255, 255, 255, 0.02);
      border-top: 1px solid var(--tf-border, rgb(47, 51, 54));
      padding: 14px 20px 18px;
    }
    .tf-pro-activate-label {
      font-size: 12px;
      font-weight: 700;
      color: var(--tf-muted, #71767b);
      margin-bottom: 8px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .tf-pro-input-row {
      display: flex;
      gap: 8px;
    }
    .tf-pro-key-input {
      flex: 1;
      background: var(--tf-bg, #000000);
      border: 1px solid var(--tf-border, rgb(47, 51, 54));
      color: var(--tf-text, #ffffff);
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 12px;
      outline: none;
      transition: border-color 0.15s;
    }
    .tf-pro-key-input:focus {
      border-color: #1d9bf0;
    }
    .tf-pro-submit-btn {
      background: var(--tf-text, #ffffff);
      color: var(--tf-bg, #000000);
      border: none;
      padding: 8px 16px;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      transition: opacity 0.15s;
    }
    .tf-pro-submit-btn:hover {
      opacity: 0.9;
    }
    .tf-pro-status {
      font-size: 12px;
      margin-top: 8px;
      line-height: 1.35;
      padding: 8px 12px;
      border-radius: 8px;
      display: none;
    }
    .tf-pro-status.success {
      background: rgba(16, 185, 129, 0.15);
      color: #10b981;
      border: 1px solid rgba(16, 185, 129, 0.3);
      display: block;
    }
    .tf-pro-status.error {
      background: rgba(239, 68, 68, 0.15);
      color: #ef4444;
      border: 1px solid rgba(239, 68, 68, 0.3);
      display: block;
    }
  `;
  (document.head || document.documentElement).appendChild(s);
}

const TWITTER_ACCENT_PALETTE = [
  { name: 'blue', rgb: '29, 155, 240', hex: '#1d9bf0' },
  { name: 'yellow', rgb: '255, 212, 0', hex: '#ffd400' },
  { name: 'pink', rgb: '249, 24, 128', hex: '#f91880' },
  { name: 'purple', rgb: '120, 86, 255', hex: '#7856ff' },
  { name: 'orange', rgb: '255, 122, 0', hex: '#ff7a00' },
  { name: 'green', rgb: '0, 186, 124', hex: '#00ba7c' }
];

let cachedTwitterAccentRgb = '29, 155, 240';

function extractRgbValues(str) {
  if (!str) return null;
  const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (!m) return null;
  const r = parseInt(m[1], 10);
  const g = parseInt(m[2], 10);
  const b = parseInt(m[3], 10);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 20) return null; // Exclude neutral grays/whites/blacks
  // Exclude red danger/block buttons e.g. rgb(244, 33, 46) or rgb(220, 38, 38)
  if (r > 200 && g < 70 && b < 70) return null;
  return `${r}, ${g}, ${b}`;
}

function matchKnownAccent(rgbStr) {
  if (!rgbStr) return null;
  const parts = rgbStr.split(',').map(n => parseInt(n.trim(), 10));
  if (parts.length < 3) return null;
  const [r, g, b] = parts;
  let closest = null;
  let minDiff = Infinity;
  for (const item of TWITTER_ACCENT_PALETTE) {
    const [cr, cg, cb] = item.rgb.split(',').map(n => parseInt(n.trim(), 10));
    const diff = Math.abs(r - cr) + Math.abs(g - cg) + Math.abs(b - cb);
    if (diff < minDiff) {
      minDiff = diff;
      closest = item;
    }
  }
  if (minDiff <= 35) {
    return closest.rgb;
  }
  return `${r}, ${g}, ${b}`;
}

function detectTwitterAccentColor() {
  try {
    // 1. Check active tab underline bar in X (For you / Following or sub-tabs)
    const activeTabIndicator = document.querySelector('[role="tab"][aria-selected="true"] div[style*="background-color"]');
    if (activeTabIndicator) {
      const rgb = extractRgbValues(activeTabIndicator.style.backgroundColor);
      if (rgb) return matchKnownAccent(rgb);
    }

    // 2. Check colored links in tweets or mentions/hashtags
    const tweetLinks = document.querySelectorAll('article[data-testid="tweet"] a[role="link"][style*="color"], [data-testid="primaryColumn"] a[role="link"][style*="color"]');
    for (const link of tweetLinks) {
      const rgb = extractRgbValues(link.style.color);
      if (rgb) return matchKnownAccent(rgb);
    }

    // 3. Check Post / Tweet button
    const postBtn = document.querySelector('[data-testid="SideNav_NewTweet_Button"], [data-testid="tweetButtonInline"], [data-testid="tweetButton"]');
    if (postBtn) {
      const cs = window.getComputedStyle(postBtn);
      const rgb = extractRgbValues(cs.backgroundColor);
      if (rgb) return matchKnownAccent(rgb);
    }

    // 4. Check display settings radio buttons if rendered
    const radioSelected = document.querySelector('[role="radiogroup"] [aria-checked="true"] [style*="background-color"]');
    if (radioSelected) {
      const rgb = extractRgbValues(radioSelected.style.backgroundColor);
      if (rgb) return matchKnownAccent(rgb);
    }

    // 5. Check notification badge
    const badge = document.querySelector('[data-testid="app-bar-notifications"] [style*="background-color"]');
    if (badge) {
      const rgb = extractRgbValues(badge.style.backgroundColor);
      if (rgb) return matchKnownAccent(rgb);
    }
  } catch (e) {
    // Fallback gracefully
  }
  return cachedTwitterAccentRgb || '29, 155, 240';
}

function updateThemeVars() {
  let bg = window.getComputedStyle(document.body).backgroundColor;
  if (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') {
    bg = window.getComputedStyle(document.documentElement).backgroundColor;
  }
  const root = document.documentElement;

  const accentRgb = detectTwitterAccentColor();
  if (accentRgb) {
    cachedTwitterAccentRgb = accentRgb;
    root.style.setProperty('--tf-accent-rgb', accentRgb);
    root.style.setProperty('--tf-accent', `rgb(${accentRgb})`);
    root.style.setProperty('--tf-map-hover-stroke', `rgb(${accentRgb})`);
    root.style.setProperty('--tf-map-hover-shadow', `0 0 6px rgba(${accentRgb}, 0.8)`);
    if (typeof disk !== 'undefined' && disk.write) {
      disk.write({ x_accent_rgb: accentRgb });
    }
  }

  if (bg === 'rgb(0, 0, 0)' || bg === '#000000' || bg === 'black') {
    root.style.setProperty('--tf-bg', '#000000');
    root.style.setProperty('--tf-border', 'rgb(47, 51, 54)');
    root.style.setProperty('--tf-text', 'rgb(231, 233, 234)');
    root.style.setProperty('--tf-muted', 'rgb(113, 118, 123)');
    root.style.setProperty('--tf-hover', 'rgb(22, 24, 28)');
    root.style.setProperty('--tf-input-border', 'rgb(51, 54, 57)');
    root.style.setProperty('--tf-active-bg', 'rgba(239, 243, 244, 0.1)');
    root.style.setProperty('--tf-map-land', 'rgb(38, 44, 48)');
    root.style.setProperty('--tf-map-stroke', '#000000');
    root.style.setProperty('--tf-map-hover-fill', '#ffffff');
    root.style.setProperty('--tf-map-hover-stroke', `rgb(${cachedTwitterAccentRgb})`);
    root.style.setProperty('--tf-map-hover-shadow', `0 0 6px rgba(${cachedTwitterAccentRgb}, 0.8)`);
    root.style.setProperty('--tf-map-legend-bg', 'rgba(0, 0, 0, 0.75)');
    root.style.setProperty('--tf-map-legend-text', 'rgb(113, 118, 123)');
    root.style.setProperty('--tf-map-legend-shadow', '0 4px 12px rgba(0, 0, 0, 0.4)');
    root.style.setProperty('--tf-tooltip-shadow', '0 8px 24px rgba(0, 0, 0, 0.5)');
  } else if (bg === 'rgb(21, 32, 43)' || bg === '#15202b') {
    root.style.setProperty('--tf-bg', '#15202b');
    root.style.setProperty('--tf-border', 'rgb(56, 68, 77)');
    root.style.setProperty('--tf-text', 'rgb(247, 249, 249)');
    root.style.setProperty('--tf-muted', 'rgb(139, 152, 165)');
    root.style.setProperty('--tf-hover', 'rgb(30, 39, 50)');
    root.style.setProperty('--tf-input-border', 'rgb(56, 68, 77)');
    root.style.setProperty('--tf-active-bg', 'rgba(239, 243, 244, 0.1)');
    root.style.setProperty('--tf-map-land', 'rgb(39, 51, 64)');
    root.style.setProperty('--tf-map-stroke', '#15202b');
    root.style.setProperty('--tf-map-hover-fill', '#ffffff');
    root.style.setProperty('--tf-map-hover-stroke', `rgb(${cachedTwitterAccentRgb})`);
    root.style.setProperty('--tf-map-hover-shadow', `0 0 6px rgba(${cachedTwitterAccentRgb}, 0.8)`);
    root.style.setProperty('--tf-map-legend-bg', 'rgba(0, 0, 0, 0.75)');
    root.style.setProperty('--tf-map-legend-text', 'rgb(139, 152, 165)');
    root.style.setProperty('--tf-map-legend-shadow', '0 4px 12px rgba(0, 0, 0, 0.4)');
    root.style.setProperty('--tf-tooltip-shadow', '0 8px 24px rgba(0, 0, 0, 0.5)');
  } else {
    root.style.setProperty('--tf-bg', '#ffffff');
    root.style.setProperty('--tf-border', 'rgb(239, 243, 244)');
    root.style.setProperty('--tf-text', 'rgb(15, 20, 25)');
    root.style.setProperty('--tf-muted', 'rgb(83, 100, 113)');
    root.style.setProperty('--tf-hover', 'rgba(15, 20, 25, 0.05)');
    root.style.setProperty('--tf-input-border', 'rgb(207, 217, 222)');
    root.style.setProperty('--tf-active-bg', 'rgba(15, 20, 25, 0.1)');
    root.style.setProperty('--tf-map-land', 'rgb(230, 236, 240)');
    root.style.setProperty('--tf-map-stroke', '#ffffff');
    root.style.setProperty('--tf-map-hover-fill', '#0f1419');
    root.style.setProperty('--tf-map-hover-stroke', `rgb(${cachedTwitterAccentRgb})`);
    root.style.setProperty('--tf-map-hover-shadow', `0 0 8px rgba(${cachedTwitterAccentRgb}, 0.5)`);
    root.style.setProperty('--tf-map-legend-bg', 'rgba(255, 255, 255, 0.9)');
    root.style.setProperty('--tf-map-legend-text', 'rgb(83, 100, 113)');
    root.style.setProperty('--tf-map-legend-shadow', '0 4px 12px rgba(0, 0, 0, 0.08)');
    root.style.setProperty('--tf-tooltip-shadow', '0 8px 24px rgba(0, 0, 0, 0.12)');
  }
}

function renderFlagElement(flag) {
  if (!flag) return '';
  const url = typeof getTwemojiUrl === 'function' ? getTwemojiUrl(flag) : '';
  if (url) {
    return `<img src="${url}" alt="${flag}" loading="lazy">`;
  }
  return `<span>${flag}</span>`;
}

function showInPageChangelogModal(version) {
  ensureInPageSettingsStyles();
  if (document.getElementById('tf-changelog-modal')) return;

  const modal = document.createElement('div');
  modal.id = 'tf-changelog-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  modal.innerHTML = `
    <div class="tf-modal-backdrop"></div>
    <div class="tf-modal-card">
      <div class="tf-modal-header">
        <div class="tf-modal-header-left">
          <button class="tf-modal-close-btn" id="tfChangelogClose" aria-label="Close">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
              <path d="M10.59 12L4.54 5.96l1.42-1.42L12 10.59l6.04-6.05 1.42 1.42L13.41 12l6.05 6.04-1.42 1.42L12 13.41l-6.04 6.05-1.42-1.42L10.59 12z"></path>
            </svg>
          </button>
          <h2 class="tf-modal-title">What's New in Location Flags (v${version || '1.2.3'})</h2>
        </div>
      </div>
      <div class="tf-modal-body">
        <div class="tf-founder-card">
          <div class="tf-founder-title">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="2" y="4" width="20" height="16" rx="3"/>
              <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>
            </svg>
            <span>A Quick Note from the Creator</span>
          </div>
          <p class="tf-founder-text">
            First, <strong>I'm really sorry for the long delay</strong>—studies kept me completely tied up. The extension is now <strong>back up and working again</strong> with X’s latest 2026 UI and API changes. Thank you so much for your patience!
          </p>
        </div>

        <div class="tf-features-grid">
          <div class="tf-feature-card">
            <div class="tf-feature-icon" style="color: #1d9bf0;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="3"/>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.26 1.3.73 1.77.47.47 1.11.73 1.77.73H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
              </svg>
            </div>
            <div class="tf-feature-content">
              <strong>Native Settings Directly in X</strong>
              <span>Manage flags, country blocking, and filter toggles right inside X’s own Settings UI—matching your theme and accent color.</span>
            </div>
          </div>

          <div class="tf-feature-card">
            <div class="tf-feature-icon" style="color: #8b5cf6;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
              </svg>
            </div>
            <div class="tf-feature-content">
              <strong>2026 X UI & API Compatibility</strong>
              <span>Supports X’s latest web client endpoints, auto-discovers and caches GraphQL query IDs, and prevents rate-limit spam.</span>
            </div>
          </div>

          <div class="tf-feature-card">
            <div class="tf-feature-icon" style="color: #f59e0b;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                <path d="M12 8v4m0 4h.01"/>
              </svg>
            </div>
            <div class="tf-feature-content">
              <strong>Block Inaccurate Region (VPN)</strong>
              <span>Automatically hide or block accounts whose location is flagged by X as inaccurate, broad-region, or masked via VPN.</span>
            </div>
          </div>

          <div class="tf-feature-card">
            <div class="tf-feature-icon" style="color: #00ba7c;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>
                <circle cx="9" cy="7" r="4"/>
                <path d="m16 11 2 2 4-4"/>
              </svg>
            </div>
            <div class="tf-feature-content">
              <strong>Bypass Followed Accounts</strong>
              <span>Accounts you actively follow are protected and will never be hidden or auto-blocked, even if they match a blocked country.</span>
            </div>
          </div>

          <div class="tf-feature-card">
            <div class="tf-feature-icon" style="color: #1d9bf0;">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/>
                <line x1="9" y1="3" x2="9" y2="18"/>
                <line x1="15" y1="6" x2="15" y2="21"/>
              </svg>
            </div>
            <div class="tf-feature-content">
              <strong>In-Page Feed Geography Dashboard</strong>
              <span>Interactive world map and ranked timeline countries with 1-click blocking, right from X’s left navigation bar.</span>
            </div>
          </div>
        </div>
      </div>
      <div class="tf-modal-footer">
        <a href="#" class="tf-btn-link" id="tfChangelogOpenDashboard">Open Full Dashboard ↗</a>
        <div class="tf-footer-actions">
          <a href="https://ko-fi.com/incconutwo?ref=inpage_update" target="_blank" class="tf-btn-kofi">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="#ff5e5b"><path d="M23.881 8.948c-.773-4.085-4.859-4.593-4.859-4.593H.723c-.604 0-.679.798-.679.798s-.082 7.324-.022 11.822c.164 2.424 2.586 2.672 2.586 2.672s8.267-.023 11.966-.049c2.438-.426 2.683-2.566 2.658-3.734 4.352.24 7.422-2.831 6.649-6.916zm-11.062 3.511c-1.246 1.453-4.011 3.976-4.011 3.976s-.121.119-.31.023c-.076-.057-.108-.09-.108-.09-.443-.441-3.368-3.049-4.034-3.954-.709-.965-1.041-2.7-.091-3.71.951-1.01 3.005-1.086 4.363.407 0 0 1.565-1.782 3.468-.963 1.904.82 1.832 3.011.723 4.311zm6.173.478c-.928.116-1.682.028-1.682.028V7.284h1.77s1.971.551 1.971 2.638c0 1.913-.985 2.667-2.059 3.015z"/></svg>
            Support on Ko-fi
          </a>
          <button class="tf-btn-dismiss" id="tfChangelogDismiss">Dismiss</button>
        </div>
      </div>
    </div>
  `;

  const dismiss = () => {
    modal.remove();
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      chrome.storage.local.set({
        last_seen_changelog_version: version || '1.2.3',
        pending_changelog_version: null
      });
    }
  };

  modal.querySelector('#tfChangelogClose')?.addEventListener('click', dismiss);
  modal.querySelector('#tfChangelogDismiss')?.addEventListener('click', dismiss);
  modal.querySelector('.tf-modal-backdrop')?.addEventListener('click', dismiss);

  modal.querySelector('#tfChangelogOpenDashboard')?.addEventListener('click', (e) => {
    e.preventDefault();
    dismiss();
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: 'openDashboard' }).catch(() => {
        window.open(chrome.runtime.getURL('dashboard.html'), '_blank');
      });
    } else {
      window.open(chrome.runtime.getURL('dashboard.html'), '_blank');
    }
  });

  document.body.appendChild(modal);
}

function checkAndShowUpdateChangelog() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  chrome.storage.local.get(['pending_changelog_version', 'last_seen_changelog_version'], (res) => {
    const version = res.pending_changelog_version;
    const lastSeen = res.last_seen_changelog_version;
    if (version && version !== lastSeen) {
      showInPageChangelogModal(version);
    }
  });
}

// 2026 X UI: the left sidebar is a plain <nav>, and settings is a modal dialog
function getModernSidebarNav() {
  return document.querySelector('nav a[href="/home"]')?.closest('nav') || null;
}

function getSettingsDialog() {
  return document.querySelector('[role="dialog"] nav a[href$="/settings/accessibility"]')?.closest('[role="dialog"]') || null;
}

// Replace the text of the deepest element holding a label, keeping icons and layout intact
function setLeafLabel(root, text) {
  const leaves = [...root.querySelectorAll('*')]
    .filter(el => !el.closest('svg') && el.children.length === 0 && el.textContent.trim());
  const label = leaves.filter(el => !/^\d+\+?$/.test(el.textContent.trim()));
  label.forEach(el => { el.textContent = text; });
  return label.length > 0;
}

const TF_GLOBE_PATH = 'M12 1.75C6.34 1.75 1.75 6.34 1.75 12S6.34 22.25 12 22.25 22.25 17.66 22.25 12 17.66 1.75 12 1.75zm-.25 10.48L10.5 17.5l-2-1.5v-3.5L7.5 9 5.03 7.59c1.42-2.24 3.89-3.75 6.72-3.84L11 6l-2 .5L8.5 9l5 1.5-1.75 1.73zM17 14v-3l-1.5-3 2.88-1.23c1.17 1.42 1.87 3.24 1.87 5.23 0 1.3-.3 2.52-.83 3.61L17 14z';

function setGlobeIcon(root) {
  const svg = root.querySelector('svg');
  if (!svg) return;
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'currentColor');
  svg.removeAttribute('data-icon');
  svg.innerHTML = `<path d="${TF_GLOBE_PATH}"></path>`;
}

function injectModernFeedGeographyNavItem(nav) {
  const profileLink = [...nav.querySelectorAll(':scope > a[href^="/"]')]
    .find(a => profileHandleFromHref(a.getAttribute('href')));

  let item = document.getElementById('tf-feed-geography-nav-item');
  if (!item) {
    // Explore is the safest template: it never carries a badge, and Home carries active styles
    const baseNode = nav.querySelector(':scope > a[href="/explore"]') || profileLink;
    if (!baseNode) return;

    item = baseNode.cloneNode(true);
    item.id = 'tf-feed-geography-nav-item';
    item.setAttribute('href', '#');
    item.setAttribute('aria-label', 'Feed Geography');
    item.removeAttribute('aria-current');
    item.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    setGlobeIcon(item);
    setLeafLabel(item, 'Feed Geography');

    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (window.location.pathname !== '/i/feed_geography') {
        window.history.pushState(null, '', '/i/feed_geography');
        handleFeedGeographyRoute();
      }
    });
  }

  if (profileLink) {
    if (profileLink.previousElementSibling !== item) nav.insertBefore(item, profileLink);
  } else if (item.parentElement !== nav) {
    nav.appendChild(item);
  }

  // Leaving our page through the native sidebar must restore the hidden content
  nav.querySelectorAll(':scope > a').forEach(link => {
    if (link !== item && !link.dataset.tfGeoListener) {
      link.dataset.tfGeoListener = '1';
      link.addEventListener('click', () => setTimeout(handleFeedGeographyRoute, 50));
    }
  });
}

function isSidebarLabelsHidden() {
  // 1. Direct Minimal Twitter style detection
  if (document.getElementById('mt-style-removeLabels')) return true;

  // 2. Sibling text visibility check: look at Home, Profile, or Notifications links
  const nav = document.querySelector('header[role="banner"] nav[aria-label="Primary"]');
  if (!nav) return false;

  const nativeLink = nav.querySelector('a[data-testid="AppTabBar_Home_Link"]') ||
                     nav.querySelector('a[data-testid="AppTabBar_Profile_Link"]') ||
                     nav.querySelector('a[data-testid="AppTabBar_Notifications_Link"]');
  if (nativeLink) {
    const textDiv = nativeLink.querySelector('div + div:last-child, span');
    if (textDiv) {
      const style = window.getComputedStyle(textDiv);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0' || textDiv.offsetWidth === 0) {
        return true;
      }
    }
  }

  // 3. Narrow sidebar detection (< 150px indicates collapsed/icon-only layout)
  const header = document.querySelector('header[role="banner"]');
  if (header && header.offsetWidth > 0 && header.offsetWidth < 150) {
    return true;
  }

  return false;
}

function updateSidebarCollapsedState() {
  const isCollapsed = isSidebarLabelsHidden();
  document.documentElement.classList.toggle('tf-sidebar-collapsed', isCollapsed);
}

function injectFeedGeographyNavItem() {
  ensureInPageSettingsStyles();
  updateSidebarCollapsedState();
  const nav = document.querySelector('header[role="banner"] nav[aria-label="Primary"]');
  if (!nav) {
    const modernNav = getModernSidebarNav();
    if (modernNav && !modernNav.closest('[data-bottom-bar]')) injectModernFeedGeographyNavItem(modernNav);
    return;
  }
  // Never inject into mobile bottom bar
  if (nav.closest('[data-testid="BottomBar"]')) return;

  const profileLink = nav.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
  const moreMenu = nav.querySelector('[data-testid="AppTabBar_More_Menu"]');
  const targetAnchor = profileLink || moreMenu;

  let item = document.getElementById('tf-feed-geography-nav-item');

  if (!item) {
    const baseNode = nav.querySelector('a[data-testid="AppTabBar_Home_Link"]') ||
                     nav.querySelector('a[data-testid="AppTabBar_Notifications_Link"]') ||
                     nav.querySelector('a[role="link"]');
    if (!baseNode) return;

    item = baseNode.cloneNode(true);
    item.id = 'tf-feed-geography-nav-item';
    item.classList.add('mt-sidebar-button');
    item.setAttribute('href', '#');
    item.setAttribute('role', 'link');
    item.setAttribute('aria-label', 'Feed Geography');
    item.setAttribute('data-testid', 'AppTabBar_FeedGeography_Link');

    // Remove any cloned badges/counters (e.g. unread count badges on notifications/messages)
    item.querySelectorAll('svg + div, [aria-label*="unread" i], [aria-label*="notification" i]').forEach(el => el.remove());

    const svg = item.querySelector('svg');
    if (svg) {
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.innerHTML = `
        <g>
          <path d="M12 1.75C6.34 1.75 1.75 6.34 1.75 12S6.34 22.25 12 22.25 22.25 17.66 22.25 12 17.66 1.75 12 1.75zm-.25 10.48L10.5 17.5l-2-1.5v-3.5L7.5 9 5.03 7.59c1.42-2.24 3.89-3.75 6.72-3.84L11 6l-2 .5L8.5 9l5 1.5-1.75 1.73zM17 14v-3l-1.5-3 2.88-1.23c1.17 1.42 1.87 3.24 1.87 5.23 0 1.3-.3 2.52-.83 3.61L17 14z"></path>
        </g>
      `;
    }

    const span = item.querySelector('span');
    if (span) {
      span.textContent = 'Feed Geography';
    }

    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (window.location.pathname !== '/i/feed_geography') {
        window.history.pushState(null, '', '/i/feed_geography');
        handleFeedGeographyRoute();
      }
    });

    if (targetAnchor) {
      nav.insertBefore(item, targetAnchor);
    } else {
      nav.appendChild(item);
    }
  } else {
    if (targetAnchor && targetAnchor.previousElementSibling !== item) {
      nav.insertBefore(item, targetAnchor);
    }
  }
}

function injectFeedGeographyDrawerItem() {
  const dialog = document.querySelector('#layers div[role="dialog"]');
  if (!dialog || document.getElementById('tf-feed-geography-drawer-item')) return;

  const anchorLink = dialog.querySelector('a[href$="/communities"]') ||
                     dialog.querySelector('a[href$="/lists"]') ||
                     dialog.querySelector('a[data-testid="settings"]');
  if (!anchorLink || !anchorLink.parentElement) return;

  const itemWrapper = anchorLink.parentElement;
  const clone = itemWrapper.cloneNode(true);
  clone.id = 'tf-feed-geography-drawer-item';

  const a = clone.querySelector('a');
  if (!a) return;
  a.setAttribute('href', '#');
  a.setAttribute('data-testid', 'Drawer_FeedGeography_Link');
  a.removeAttribute('aria-label');

  const span = a.querySelector('span');
  if (span) span.textContent = 'Feed Geography';

  const svg = a.querySelector('svg');
  if (svg) {
    svg.innerHTML = `
      <g>
        <path d="M12 1.75C6.34 1.75 1.75 6.34 1.75 12S6.34 22.25 12 22.25 22.25 17.66 22.25 12 17.66 1.75 12 1.75zm-.25 10.48L10.5 17.5l-2-1.5v-3.5L7.5 9 5.03 7.59c1.42-2.24 3.89-3.75 6.72-3.84L11 6l-2 .5L8.5 9l5 1.5-1.75 1.73zM17 14v-3l-1.5-3 2.88-1.23c1.17 1.42 1.87 3.24 1.87 5.23 0 1.3-.3 2.52-.83 3.61L17 14z"></path>
      </g>
    `;
  }

  a.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const closeBtn = dialog.querySelector('[aria-label="Close"]') || dialog.querySelector('button');
    if (closeBtn) closeBtn.click();
    if (window.location.pathname !== '/i/feed_geography') {
      window.history.pushState(null, '', '/i/feed_geography');
      handleFeedGeographyRoute();
    }
  });

  if (itemWrapper.nextSibling) {
    itemWrapper.parentElement.insertBefore(clone, itemWrapper.nextSibling);
  } else {
    itemWrapper.parentElement.appendChild(clone);
  }
}

function injectSettingsNavItem() {
  if (!window.location.pathname.startsWith('/settings')) return;

  const dialog = getSettingsDialog();
  const accessibilityLink = dialog?.querySelector('nav a[href$="/settings/accessibility"]') ||
    document.querySelector('[data-testid="accessibilityLink"]') ||
    Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.innerText && t.innerText.includes('Accessibility')) ||
    Array.from(document.querySelectorAll('a[href*="/settings/"]')).find(t => t.innerText && t.innerText.includes('Accessibility'));
  if (!accessibilityLink) return;

  const accessibilityWrapper = (dialog && accessibilityLink.closest('li')) ||
                               accessibilityLink.closest('[data-testid="activeRoute"]') ||
                               (accessibilityLink.getAttribute('role') === 'tab' ? accessibilityLink : accessibilityLink.closest('[role="tab"]') || accessibilityLink.parentElement);
  const listContainer = accessibilityWrapper ? accessibilityWrapper.parentElement : null;
  if (!accessibilityWrapper || !listContainer) return;

  let wrapper = document.getElementById('tf-settings-nav-wrapper');
  if (!wrapper) {
    // Clone the authentic native X tab wrapper for 100% pixel-perfect styling & alignment
    wrapper = accessibilityWrapper.cloneNode(true);
    wrapper.id = 'tf-settings-nav-wrapper';
    wrapper.classList.remove('r-g2wdr4');

    // Remove any cloned indicator
    if (wrapper.tagName !== 'A') {
      Array.from(wrapper.children).forEach(c => {
        if (c.tagName !== 'A') c.remove();
      });
    } else {
      const clonedIndicator = wrapper.querySelector('#tf-settings-active-indicator');
      if (clonedIndicator) clonedIndicator.remove();
    }

    const link = wrapper.tagName === 'A' ? wrapper : wrapper.querySelector('a');
    if (!link) return;

    link.id = 'tf-settings-nav-item';
    link.setAttribute('href', '/settings/location_flags');
    link.removeAttribute('aria-current');
    if (!dialog) link.setAttribute('role', 'tab');
    link.setAttribute('aria-selected', 'false');
    link.setAttribute('data-testid', 'locationFlagsLink');
    delete link.dataset.tfListener;

    // Set tab title text
    if (dialog) {
      setGlobeIcon(link);
      setLeafLabel(link, 'Location Flags & Blocker');
    } else {
      const textSpan = link.querySelector('span');
      if (textSpan) textSpan.textContent = 'Location Flags & Blocker';
    }

    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (window.location.pathname !== '/settings/location_flags') {
        window.history.pushState(null, '', '/settings/location_flags');
        handleSettingsRoute();
      }
    });

    // Anchor directly after accessibilityWrapper
    if (accessibilityWrapper.nextSibling) {
      listContainer.insertBefore(wrapper, accessibilityWrapper.nextSibling);
    } else {
      listContainer.appendChild(wrapper);
    }
  } else {
    // Ensure anchored directly after accessibilityWrapper
    if (accessibilityWrapper.nextSibling !== wrapper) {
      if (accessibilityWrapper.nextSibling) {
        listContainer.insertBefore(wrapper, accessibilityWrapper.nextSibling);
      } else {
        listContainer.appendChild(wrapper);
      }
    }
  }

  updateNavSelection();
}

function updateNavSelection() {
  const isOurRoute = window.location.pathname === '/settings/location_flags';
  const wrapper = document.getElementById('tf-settings-nav-wrapper');
  if (!wrapper) return;

  const item = wrapper.querySelector('#tf-settings-nav-item');
  if (item) {
    item.setAttribute('aria-selected', isOurRoute ? 'true' : 'false');
    // The 2026 UI styles the selected entry through aria-current
    if (getSettingsDialog()) {
      if (isOurRoute) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }

  let indicator = wrapper.querySelector('#tf-settings-active-indicator');
  if (isOurRoute) {
    document.body.classList.add('tf-custom-route-active');
    wrapper.classList.add('r-g2wdr4');
    if (!indicator) {
      indicator = document.createElement('div');
      indicator.id = 'tf-settings-active-indicator';
      indicator.className = 'css-g5y9jx r-6gje65 r-lgn6uo r-1g4y1jt r-1p0dtai r-1d2f490 r-u8s1d r-zchlnj r-ipm5af r-184en5c r-633pao';
      wrapper.appendChild(indicator);
    }
  } else {
    document.body.classList.remove('tf-custom-route-active');
    wrapper.classList.remove('r-g2wdr4');
    if (indicator) indicator.remove();
  }

  // Hook click on native tabs so clicking any native tab instantly clears custom route state
  document.querySelectorAll('[role="tab"]').forEach(tab => {
    if (tab.id !== 'tf-settings-nav-item' && !tab.dataset.tfListener) {
      tab.dataset.tfListener = '1';
      tab.addEventListener('click', () => {
        setTimeout(handleSettingsRoute, 50);
      });
    }
  });
}

function handleSettingsRoute() {
  updateThemeVars();
  if (!window.location.pathname.startsWith('/settings')) {
    const existing = document.getElementById('tf-settings-details-container');
    if (existing) existing.remove();
    document.body.classList.remove('tf-custom-route-active');
    return;
  }

  injectSettingsNavItem();

  if (window.location.pathname === '/settings/location_flags') {
    document.body.classList.add('tf-custom-route-active');
    renderSettingsDetails();
  } else {
    document.body.classList.remove('tf-custom-route-active');
    const customDetails = document.getElementById('tf-settings-details-container');
    if (customDetails) {
      customDetails.remove();
      const detailsSection = document.querySelector('[aria-label="Section details"]') ||
                             document.querySelector('[data-testid="primaryColumn"]') ||
                             document.querySelector('main[role="main"]');
      if (detailsSection) {
        Array.from(detailsSection.children).forEach(c => {
          if (c.id !== 'tf-settings-details-container') c.style.display = '';
        });
      }
    }
  }
}


function formatCount(num) {
  return new Intl.NumberFormat().format(num || 0);
}

function handleFeedGeographyRoute() {
  updateThemeVars();
  const isOurRoute = window.location.pathname === '/i/feed_geography' || window.location.pathname === '/feed_geography';

  if (!isOurRoute) {
    const existing = document.getElementById('tf-feed-geography-page-container');
    if (existing || document.body.classList.contains('tf-feed-geography-active')) {
      if (existing) existing.remove();
      document.body.classList.remove('tf-feed-geography-active');
      window.removeEventListener('resize', adjustFeedGeographyLayout);
      const primaryCol = document.querySelector('[data-testid="primaryColumn"]') ||
                         document.querySelector('main');
      if (primaryCol && !window.location.pathname.startsWith('/settings')) {
        Array.from(primaryCol.children).forEach(c => {
          if (c.id !== 'tf-feed-geography-page-container') c.style.display = '';
        });
      }
      const sidebarCol = document.querySelector('[data-testid="sidebarColumn"]');
      if (sidebarCol) sidebarCol.style.display = '';
    }
    return;
  }

  renderFeedGeographyPage();
}

function exitFeedGeography() {
  const container = document.getElementById('tf-feed-geography-page-container');
  if (container) container.remove();
  document.body.classList.remove('tf-feed-geography-active');
  window.removeEventListener('resize', adjustFeedGeographyLayout);

  const primaryCol = document.querySelector('[data-testid="primaryColumn"]') ||
                     document.querySelector('main');
  if (primaryCol) {
    Array.from(primaryCol.children).forEach(c => {
      c.style.display = '';
    });
  }

  const sidebarCol = document.querySelector('[data-testid="sidebarColumn"]');
  if (sidebarCol) sidebarCol.style.display = '';

  const homeLink = document.querySelector('header[role="banner"] nav a[data-testid="AppTabBar_Home_Link"]') ||
                   document.querySelector('a[data-testid="AppTabBar_Home_Link"]') ||
                   getModernSidebarNav()?.querySelector('a[href="/home"]');
  if (homeLink) {
    window.history.pushState(null, '', '/home');
    homeLink.click();
  } else {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = '/home';
    }
  }
}

function adjustFeedGeographyLayout() {
  const container = document.getElementById('tf-feed-geography-page-container');
  if (!container) return;

  const header = document.querySelector('header[role="banner"]');
  if (!header) return;

  const headerStyle = window.getComputedStyle(header);
  const isFixed = headerStyle.position === 'fixed' || headerStyle.position === 'absolute';

  if (isFixed) {
    const headerRect = header.getBoundingClientRect();
    const headerRight = headerRect.right;
    const availableWidth = window.innerWidth - headerRight;
    const containerMaxWidth = 1040;
    const idealLeft = (window.innerWidth - containerMaxWidth) / 2;

    if (idealLeft < headerRight + 16) {
      // Offset to clear floating sidebar on narrow screens or wide collapsed menus
      container.style.marginLeft = `${Math.max(headerRight + 16, 16)}px`;
      container.style.marginRight = 'auto';
      container.style.maxWidth = `${Math.min(containerMaxWidth, availableWidth - 32)}px`;
    } else {
      container.style.marginLeft = 'auto';
      container.style.marginRight = 'auto';
      container.style.maxWidth = `${containerMaxWidth}px`;
    }
  } else {
    container.style.marginLeft = 'auto';
    container.style.marginRight = 'auto';
    container.style.maxWidth = '1040px';
  }
}

function renderFeedGeographyPage() {
  const primaryCol = document.querySelector('[data-testid="primaryColumn"]') ||
                     document.querySelector('main');
  if (!primaryCol) return;

  document.body.classList.add('tf-feed-geography-active');

  // Hide timeline feed content or settings content
  Array.from(primaryCol.children).forEach(c => {
    if (c.id !== 'tf-feed-geography-page-container') c.style.display = 'none';
  });

  let container = document.getElementById('tf-feed-geography-page-container');
  if (container) {
    adjustFeedGeographyLayout();
    return;
  }

  container = document.createElement('div');
  container.id = 'tf-feed-geography-page-container';
  primaryCol.appendChild(container);

  adjustFeedGeographyLayout();
  window.addEventListener('resize', adjustFeedGeographyLayout);

  initInPageFeedGeographyDashboard(container);
}

async function initInPageFeedGeographyDashboard(container) {
  container.innerHTML = `
    <!-- Top Sticky Header -->
    <header class="x-fg-header">
      <div class="x-fg-header-left">
        <button id="xFgBackBtn" class="x-fg-back-btn" aria-label="Back" title="Back">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
            <path d="M7.414 13l5.043 5.04-1.414 1.42L3.586 12l7.457-7.46 1.414 1.42L7.414 11H21v2H7.414z"/>
          </svg>
        </button>
        <div class="x-fg-header-titles">
          <h1 class="x-fg-header-title">Feed Geography</h1>
        </div>
      </div>
      <div class="x-fg-header-actions">
        <a href="https://ko-fi.com/incconutwo?ref=feed_geography" target="_blank" rel="noopener noreferrer" class="x-fg-btn-kofi" title="Support development on Ko-fi">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="#ff5e5b"><path d="M23.881 8.948c-.773-4.085-4.859-4.593-4.859-4.593H.723c-.604 0-.679.798-.679.798s-.082 7.324-.022 11.822c.164 2.424 2.586 2.672 2.586 2.672s8.267-.023 11.966-.049c2.438-.426 2.683-2.566 2.658-3.734 4.352.24 7.422-2.831 6.649-6.916zm-11.062 3.511c-1.246 1.453-4.011 3.976-4.011 3.976s-.121.119-.31.023c-.076-.057-.108-.09-.108-.09-.443-.441-3.368-3.049-4.034-3.954-.709-.965-1.041-2.7-.091-3.71.951-1.01 3.005-1.086 4.363.407 0 0 1.565-1.782 3.468-.963 1.904.82 1.832 3.011.723 4.311zm6.173.478c-.928.116-1.682.028-1.682.028V7.284h1.77s1.971.551 1.971 2.638c0 1.913-.985 2.667-2.059 3.015z"/></svg>
          <span>Support</span>
        </a>
        <button id="xFgShareBtn" class="x-fg-btn-post" title="Share timeline analytics on X">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"></path></svg>
          <span class="x-fg-label-full">Share</span>
          <span class="x-fg-label-short">Share</span>
        </button>
      </div>
    </header>

    <!-- Main Canvas -->
    <div class="x-fg-layout">
      <!-- Primary Column -->
      <section class="x-fg-col-primary">
        <div class="x-metrics-deck">
          <div class="x-card x-metric-card">
            <span class="x-metric-label">Accounts Analyzed</span>
            <div class="x-metric-val-wrap">
              <span class="x-metric-value" id="xFgTotalUsers">0</span>
              <span class="x-metric-sub">accounts</span>
            </div>
          </div>

          <div class="x-card x-metric-card">
            <div class="x-card-top-row">
              <span class="x-metric-label">Locations Reached</span>
              <span class="x-metric-badge" id="xFgGoalPercentage">0%</span>
            </div>
            <div class="x-metric-val-wrap">
              <span class="x-metric-value" id="xFgTotalCountries"><span id="xFgTotalCountriesCount">0</span><span class="x-metric-sub">/195</span></span>
            </div>
            <div class="x-progress-track">
              <div class="x-progress-fill" id="xFgGoalProgressFill" style="width: 0%;"></div>
            </div>
          </div>

          <div class="x-card x-metric-card">
            <span class="x-metric-label">Top Location</span>
            <div class="x-metric-val-wrap x-top-val-wrap">
              <span class="x-top-flag" id="xFgTopCountryFlag"></span>
              <span class="x-metric-value x-top-name" id="xFgTopCountryName">-</span>
            </div>
            <span class="x-metric-sub" id="xFgTopCountryCount"></span>
          </div>
        </div>

        <div class="x-card x-map-card">
          <div class="x-map-header">
            <h2 class="x-card-title">Timeline Geography Map</h2>
            <span class="x-card-subtitle">Density of accounts appearing across your timeline</span>
          </div>
          <div class="x-map-canvas-container" id="xFgMapContainer">
            <div style="display:flex;align-items:center;gap:8px;color:var(--tf-muted);padding:30px;">
              <span>Loading timeline geography...</span>
            </div>
          </div>
          <div class="map-tooltip" id="xFgMapTooltip" style="display: none;">
            <div class="tooltip-country">
              <span id="xFgTooltipFlag"></span>
              <span id="xFgTooltipCountry"></span>
            </div>
            <span class="tooltip-count" id="xFgTooltipCount"></span>
          </div>
          <div class="x-map-legend-pill">
            <span>Fewer</span>
            <div class="legend-gradient"></div>
            <span>More</span>
          </div>
        </div>

        <div class="x-card x-privacy-card">
          <div class="x-privacy-text">
            <strong>Timeline Privacy & Data Processing</strong>
            <span>Location estimates are derived locally from public profile information of accounts in your timeline. Your browsing data remains on your device and is never tracked, stored externally, or shared.</span>
          </div>
        </div>
      </section>

      <!-- Sidebar Column -->
      <aside class="x-fg-col-sidebar">
        <div class="x-search-box">
          <input type="text" id="xFgCountrySearchInput" class="x-search-input" placeholder="Search locations..." autocomplete="off">
        </div>

        <div class="x-card">
          <div class="x-card-header">
            <div>
              <h2 class="x-card-title">Top Locations</h2>
              <span class="x-card-subtitle">Ranked by timeline appearances</span>
            </div>
            <button id="xFgResetBtn" class="x-reset-btn" title="Reset timeline analytics">Reset Data</button>
          </div>
          <div class="country-list" id="xFgCountryList"></div>
          <div class="empty-state" id="xFgEmptyState" style="display: none; padding: 24px; text-align: center; color: var(--tf-muted);">
            No timeline data yet. Browse your timeline to populate geographic analytics automatically.
          </div>
        </div>
      </aside>
    </div>

    <!-- Reset Confirmation Modal -->
    <div id="xFgResetModal" class="modal-overlay" style="display: none;">
      <div class="x-dialog-container">
        <h2 class="x-dialog-title">Reset Timeline Analytics?</h2>
        <p class="x-dialog-text">This will permanently clear all location metrics, account counts, and geographic map data. This action cannot be undone.</p>
        <div class="x-dialog-footer">
          <button id="xFgConfirmReset" class="x-btn-danger">Reset All</button>
          <button id="xFgCancelReset" class="x-btn-secondary">Cancel</button>
        </div>
      </div>
    </div>
  `;

  // Back button returns cleanly to main timeline
  document.getElementById('xFgBackBtn')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    exitFeedGeography();
  });

  // Ensure clicking any native left navigation tab cleanly leaves Feed Geography
  document.querySelectorAll('header[role="banner"] nav a[role="link"]').forEach(link => {
    if (link.id !== 'tf-feed-geography-nav-item' && !link.dataset.tfGeoListener) {
      link.dataset.tfGeoListener = '1';
      link.addEventListener('click', () => {
        exitFeedGeography();
      });
    }
  });

  // Load stats from chrome.storage.local
  const res = await new Promise((resolve) => {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(['extension_stats', 'blocked_countries'], resolve);
    } else {
      resolve({});
    }
  });

  const stats = res?.extension_stats || { seenCountries: {}, totalScanned: 0 };
  let blocked = Array.isArray(res?.blocked_countries) ? res.blocked_countries : filteredRegions;
  const seenCountries = stats.seenCountries || {};
  const totalScanned = stats.totalScanned || 0;

  // Render KPIs
  const totalUsersEl = document.getElementById('xFgTotalUsers');
  if (totalUsersEl) totalUsersEl.textContent = formatCount(totalScanned);

  // Normalize seen countries to canonical names (e.g. USA -> United States) to prevent split/overwritten counts
  const aggregatedSeenCountries = {};
  for (const [country, count] of Object.entries(seenCountries)) {
    if (!count || count <= 0) continue;
    const canonical = typeof getCanonicalCountryName === 'function' ? getCanonicalCountryName(country) : country;
    aggregatedSeenCountries[canonical] = (aggregatedSeenCountries[canonical] || 0) + count;
  }

  const countryArray = Object.entries(aggregatedSeenCountries).map(([country, count]) => ({
    country,
    count,
    flag: (typeof COUNTRY_FLAGS !== 'undefined' && COUNTRY_FLAGS[country]) || '🏳️'
  })).sort((a, b) => b.count - a.count);

  const totalCountriesCountEl = document.getElementById('xFgTotalCountriesCount');
  if (totalCountriesCountEl) totalCountriesCountEl.textContent = countryArray.length;

  const pct = Math.min(100, Math.round((countryArray.length / 195) * 100));
  const goalPctEl = document.getElementById('xFgGoalPercentage');
  if (goalPctEl) goalPctEl.textContent = `${pct}%`;

  const fillEl = document.getElementById('xFgGoalProgressFill');
  if (fillEl) setTimeout(() => { fillEl.style.width = `${pct}%`; }, 100);

  // Top Location Card
  if (countryArray.length > 0) {
    const top = countryArray[0];
    const topNameEl = document.getElementById('xFgTopCountryName');
    const topFlagEl = document.getElementById('xFgTopCountryFlag');
    const topCountEl = document.getElementById('xFgTopCountryCount');
    if (topNameEl) topNameEl.textContent = top.country;
    if (topFlagEl) topFlagEl.innerHTML = `<img src="${getTwemojiUrl(top.flag)}" alt="${top.flag}" style="width:22px;height:auto;display:block;">`;
    if (topCountEl) topCountEl.textContent = `${formatCount(top.count)} accounts`;
  }

  // Render Top Countries List
  renderInPageCountryList(countryArray, blocked);

  // Search Filter
  document.getElementById('xFgCountrySearchInput')?.addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase().trim();
    document.querySelectorAll('#xFgCountryList .country-item').forEach(item => {
      const name = item.querySelector('.country-name')?.textContent?.toLowerCase() || '';
      item.style.display = name.includes(q) ? 'flex' : 'none';
    });
  });

  // Share Button
  document.getElementById('xFgShareBtn')?.addEventListener('click', () => {
    const top3 = countryArray.slice(0, 3).map((c, i) => `${i + 1}. ${c.flag} ${c.country} (${formatCount(c.count)} accounts)`).join('\n');
    const text = `Timeline Geography breakdown on X:\n${countryArray.length}/195 countries & regions represented.\n\nTop locations:\n${top3}\n\nhttps://chromewebstore.google.com/detail/xtwitter-country-flags-bl/dgodabjkaifjlhpcapiohikkklnailla\n\n#Analytics #DataViz`;
    const url = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(text);
    window.open(url, '_blank', 'width=600,height=550');
  });

  // Reset Modal
  const modal = document.getElementById('xFgResetModal');
  document.getElementById('xFgResetBtn')?.addEventListener('click', () => {
    if (modal) modal.style.display = 'flex';
  });
  document.getElementById('xFgCancelReset')?.addEventListener('click', () => {
    if (modal) modal.style.display = 'none';
  });
  document.getElementById('xFgConfirmReset')?.addEventListener('click', () => {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ extension_stats: { hiddenPosts: 0, blockedAccounts: 0, seenCountries: {}, totalScanned: 0, shownMilestones: [] } }, () => {
        if (modal) modal.style.display = 'none';
        container.remove();
        renderFeedGeographyPage();
      });
    }
  });

  // Load and Render World Map SVG
  loadAndRenderInPageMap(aggregatedSeenCountries);
}

async function loadAndRenderInPageMap(countryCounts) {
  const container = document.getElementById('xFgMapContainer');
  if (!container) return;

  try {
    const mapUrl = chrome.runtime.getURL('world-map.svg');
    const res = await fetch(mapUrl);
    if (!res.ok) throw new Error('Failed to load map');
    const svgText = await res.text();
    container.innerHTML = svgText;

    const svg = container.querySelector('svg');
    if (!svg) return;

    // Aggregate counts by ISO code so each SVG territory receives its true, full count exactly once without alias collisions
    const isoData = {};
    for (const [countryName, count] of Object.entries(countryCounts || {})) {
      if (!count || count <= 0) continue;
      const flag = (typeof COUNTRY_FLAGS !== 'undefined' && COUNTRY_FLAGS[countryName]);
      if (!flag) continue;
      const iso = getIsoCodeFromEmoji(flag);
      if (!iso) continue;

      if (!isoData[iso]) {
        const canonical = (typeof ISO_TO_CANONICAL !== 'undefined' && ISO_TO_CANONICAL[iso]) || { name: countryName, flag };
        isoData[iso] = {
          countryName: canonical.name,
          flag: canonical.flag,
          count: 0
        };
      }
      isoData[iso].count += count;
    }

    const countsList = Object.values(isoData).map(d => d.count);
    const maxCount = countsList.length > 0 ? Math.max(...countsList, 1) : 1;

    Object.entries(isoData).forEach(([iso, data]) => {
      const element = svg.getElementById(iso.toLowerCase());
      if (element) {
        const intensity = Math.ceil((Math.log(data.count + 1) / Math.log(maxCount + 1)) * 8);
        const heatClass = `heat-${Math.max(1, Math.min(8, intensity))}`;
        element.classList.add(heatClass);
        element.dataset.country = data.countryName;
        element.dataset.count = data.count;
        element.dataset.flag = data.flag;

        if (element.tagName.toLowerCase() === 'g') {
          element.querySelectorAll('path').forEach(p => {
            p.classList.add(heatClass);
            p.dataset.country = data.countryName;
            p.dataset.count = data.count;
            p.dataset.flag = data.flag;
          });
        }
      }
    });

    const tooltip = document.getElementById('xFgMapTooltip');
    const tooltipCountry = document.getElementById('xFgTooltipCountry');
    const tooltipFlag = document.getElementById('xFgTooltipFlag');
    const tooltipCount = document.getElementById('xFgTooltipCount');

    let currentHoveredCountry = null;
    svg.addEventListener('mousemove', (e) => {
      // Find the specific country path or group with an ISO/ID
      const targetCountry = e.target.closest('g[id], path[id]');
      if (targetCountry && targetCountry.id && targetCountry.id !== 'world-map') {
        if (targetCountry !== currentHoveredCountry) {
          if (currentHoveredCountry) {
            currentHoveredCountry.classList.remove('hovered');
            if (currentHoveredCountry.tagName.toLowerCase() === 'g') {
              currentHoveredCountry.querySelectorAll('path').forEach(p => p.classList.remove('hovered'));
            }
          }
          currentHoveredCountry = targetCountry;
          currentHoveredCountry.classList.add('hovered');
          if (currentHoveredCountry.tagName.toLowerCase() === 'g') {
            currentHoveredCountry.querySelectorAll('path').forEach(p => p.classList.add('hovered'));
          }
        }
      } else if (currentHoveredCountry) {
        currentHoveredCountry.classList.remove('hovered');
        if (currentHoveredCountry.tagName.toLowerCase() === 'g') {
          currentHoveredCountry.querySelectorAll('path').forEach(p => p.classList.remove('hovered'));
        }
        currentHoveredCountry = null;
      }

      const target = e.target.closest('[data-country]');
      if (target && tooltip) {
        tooltip.style.display = 'flex';
        tooltipFlag.innerHTML = `<img src="${getTwemojiUrl(target.dataset.flag)}" alt="" style="width:16px;height:auto;display:block;">`;
        tooltipCountry.textContent = target.dataset.country;
        tooltipCount.textContent = `${formatCount(parseInt(target.dataset.count))} accounts`;

        const x = e.clientX;
        const y = e.clientY;
        tooltip.style.left = `${x + 14}px`;
        tooltip.style.top = `${y + 14}px`;
      } else if (tooltip) {
        tooltip.style.display = 'none';
      }
    });

    svg.addEventListener('mouseleave', () => {
      if (currentHoveredCountry) {
        currentHoveredCountry.classList.remove('hovered');
        if (currentHoveredCountry.tagName.toLowerCase() === 'g') {
          currentHoveredCountry.querySelectorAll('path').forEach(p => p.classList.remove('hovered'));
        }
        currentHoveredCountry = null;
      }
      if (tooltip) tooltip.style.display = 'none';
    });

  } catch (err) {
    container.innerHTML = `<div style="padding: 24px; color: var(--tf-muted);">Map loading fallback: ${err.message}</div>`;
  }
}

function renderInPageCountryList(sortedData, blockedList) {
  const list = document.getElementById('xFgCountryList');
  const empty = document.getElementById('xFgEmptyState');
  if (!list) return;

  list.innerHTML = '';
  if (sortedData.length === 0) {
    if (empty) empty.style.display = 'block';
    return;
  }
  if (empty) empty.style.display = 'none';

  const maxCount = sortedData[0].count;
  const fragment = document.createDocumentFragment();

  sortedData.forEach((item, index) => {
    const div = document.createElement('div');
    div.className = 'country-item';
    const barWidth = Math.round((item.count / maxCount) * 100);
    const isBlocked = isLocationBlocked(item.country) || blockedList.some(b => String(b).toLowerCase() === item.country.toLowerCase());

    div.innerHTML = `
      <span class="country-rank ${index < 3 ? 'top-3' : ''}">#${index + 1}</span>
      <div class="country-flag"><img src="${getTwemojiUrl(item.flag)}" alt="${item.flag}" loading="lazy"></div>
      <div class="country-info">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="country-name">${item.country}</span>
          <span class="country-count">${formatCount(item.count)}</span>
        </div>
        <div class="country-bar">
          <div class="country-bar-fill" style="width: ${barWidth}%"></div>
        </div>
      </div>
      <button class="country-block-btn ${isBlocked ? 'is-blocked' : ''}" data-country="${item.country}">
        ${isBlocked ? 'Blocked' : 'Block'}
      </button>
    `;

    const btn = div.querySelector('.country-block-btn');
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleBlockCountryInPage(item.country, btn);
      });
    }

    const iso = getIsoCodeFromEmoji(item.flag);
    if (iso) {
      const isoLower = iso.toLowerCase();
      div.addEventListener('mouseenter', () => {
        const svg = document.querySelector('#xFgMapContainer svg');
        if (svg) {
          const el = svg.getElementById(isoLower);
          if (el) {
            el.classList.add('hovered');
            if (el.tagName.toLowerCase() === 'g') {
              el.querySelectorAll('path').forEach(p => p.classList.add('hovered'));
            }
          }
        }
      });
      div.addEventListener('mouseleave', () => {
        const svg = document.querySelector('#xFgMapContainer svg');
        if (svg) {
          const el = svg.getElementById(isoLower);
          if (el) {
            el.classList.remove('hovered');
            if (el.tagName.toLowerCase() === 'g') {
              el.querySelectorAll('path').forEach(p => p.classList.remove('hovered'));
            }
          }
        }
      });
    }

    fragment.appendChild(div);
  });

  list.appendChild(fragment);
}

function toggleBlockCountryInPage(countryName, btn) {
  const norm = countryName.toLowerCase();
  const isBlocked = isLocationBlocked(countryName);
  if (isBlocked) {
    removeBlockedCountry(countryName);
  } else {
    addBlockedCountry(countryName);
  }

  const nowBlocked = isLocationBlocked(countryName);
  btn.classList.toggle('is-blocked', nowBlocked);
  btn.textContent = nowBlocked ? 'Blocked' : 'Block';
}

function updateInPageToggleStates() {
  const setCheck = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('checked', !!val);
  };
  setCheck('tfToggleEnabled', enabled);
  setCheck('tfToggleVerified', onlyVerified);
  setCheck('tfToggleVpn', blockVpnMode);
  setCheck('tfToggleBypass', bypassFollowedMode);
  setCheck('tfToggleComments', alwaysLoadComments);
  setCheck('tfToggleAutoBlock', autoFilter);
  setCheck('tfTogglePassport', discoveryOn);
  renderChips();
}

function renderSettingsDetails() {
  // In the dialog UI our panel is laid over X's own pane, so React's nodes stay untouched
  const dialogSection = getSettingsDialog()?.querySelector('section') || null;
  const detailsSection = dialogSection?.parentElement ||
                         document.querySelector('section[aria-label="Section details"], [aria-label="Section details"]') ||
                         document.querySelector('[data-testid="primaryColumn"]') ||
                         document.querySelector('main');
  if (!detailsSection) return;

  if (!dialogSection) {
    Array.from(detailsSection.children).forEach(c => {
      if (c.id !== 'tf-settings-details-container') c.style.display = 'none';
    });
  }

  let container = document.getElementById('tf-settings-details-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'tf-settings-details-container';
    if (dialogSection) {
      container.classList.add('tf-in-dialog');
      const paneBg = window.getComputedStyle(dialogSection).backgroundColor;
      if (paneBg && paneBg !== 'rgba(0, 0, 0, 0)') container.style.backgroundColor = paneBg;
    }
    detailsSection.appendChild(container);
  }

  const isEnabled = enabled;
  const isVerifiedOnly = onlyVerified;
  const isVpnBlock = blockVpnMode;
  const isBypassFollowed = bypassFollowedMode;
  const isAlwaysComments = alwaysLoadComments;
  const isAutoBlock = autoFilter;
  const isPassport = discoveryOn;

  container.innerHTML = `
    <!-- Sticky Header -->
    <div class="tf-settings-header">
      <button class="tf-back-btn" id="tfSettingsBackBtn" aria-label="Back">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
          <g><path d="M7.414 13l5.043 5.04-1.414 1.42L3.586 12l7.457-7.46 1.414 1.42L7.414 11H21v2H7.414z"></path></g>
        </svg>
      </button>
      <h2 class="tf-header-title">Location Flags & Blocker</h2>
    </div>

    <!-- Country & Region Filters & Blocker Group (Top Priority) -->
    <h3 class="tf-section-heading">${ENABLE_REGION_BLOCKING ? 'Country & Region Blocker' : 'Country Blocker'}</h3>
    <p class="tf-section-desc">${ENABLE_REGION_BLOCKING ? 'Search and block posts and accounts from specific countries or entire regions.' : 'Search and block posts and accounts from specific countries.'}</p>

    <!-- Specific Country Search -->
    <div style="position: relative;">
      <div class="tf-search-pill">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="var(--tf-muted)">
          <g><path d="M10.25 3.75c-3.59 0-6.5 2.91-6.5 6.5s2.91 6.5 6.5 6.5c1.795 0 3.419-.726 4.596-1.904 1.178-1.177 1.904-2.801 1.904-4.596 0-3.59-2.91-6.5-6.5-6.5zm-8.5 6.5c0-4.694 3.806-8.5 8.5-8.5s8.5 3.806 8.5 8.5c0 1.986-.682 3.815-1.824 5.262l4.781 4.781-1.414 1.414-4.781-4.781c-1.447 1.142-3.276 1.824-5.262 1.824-4.694 0-8.5-3.806-8.5-8.5z"></path></g>
        </svg>
        <input type="text" class="tf-search-input" id="tfCountrySearchInput" placeholder="Search specific countries to block..." autocomplete="off">
      </div>
      <div class="tf-dropdown" id="tfCountryDropdown" style="display: none;"></div>
    </div>
    <!-- Blocked Countries Chips (Directly under Country Search Box) -->
    <div class="tf-chips-container" id="tfBlockedCountryChips"></div>

    <!-- Region / Continent Search (Directly under Country Search) -->
    <div style="position: relative; margin-top: 10px;${ENABLE_REGION_BLOCKING ? '' : ' display: none;'}">
      <div class="tf-search-pill">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="var(--tf-muted)">
          <g><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"></path></g>
        </svg>
        <input type="text" class="tf-search-input" id="tfRegionSearchInput" placeholder="Auto-hide entire regions (e.g. Africa, Middle East, Western Europe)..." autocomplete="off">
        <span class="tf-pro-badge-pill ${isProUser ? 'active' : ''}" id="tfRegionProBadge" title="${isProUser ? 'Pro Active' : 'Supporter Pro Feature'}">PRO</span>
      </div>
      <div class="tf-dropdown" id="tfRegionDropdown" style="display: none;"></div>
    </div>
    <!-- Blocked Regions Chips (Directly under Region Search Box) -->
    <div class="tf-chips-container" id="tfBlockedRegionChips"${ENABLE_REGION_BLOCKING ? '' : ' style="display: none;"'}></div>

    <div style="border-bottom: 1px solid var(--tf-border); margin: 6px 0 2px;"></div>

    <div class="tf-settings-row" id="tfRowAutoBlock">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Auto-Block Filtered Accounts</span>
        <span class="tf-settings-subtitle">Automatically block accounts associated with your filtered locations.</span>
      </div>
      <div class="tf-toggle-wrap ${isAutoBlock ? 'checked' : ''}" id="tfToggleAutoBlock">
        <div class="tf-toggle-track"></div>
        <div class="tf-toggle-thumb"></div>
      </div>
    </div>

    <!-- General Settings Group -->
    <h3 class="tf-section-heading">General</h3>
    <p class="tf-section-desc">Manage how country flags and location indicators are displayed across your timeline.</p>

    <div class="tf-settings-row" id="tfRowEnabled">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Enable Location Flags</span>
        <span class="tf-settings-subtitle">Show country flags and local time next to usernames on posts, profiles, and quotes.</span>
      </div>
      <div class="tf-toggle-wrap ${isEnabled ? 'checked' : ''}" id="tfToggleEnabled">
        <div class="tf-toggle-track"></div>
        <div class="tf-toggle-thumb"></div>
      </div>
    </div>

    <div class="tf-settings-row" id="tfRowVerified">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Verified Accounts Only</span>
        <span class="tf-settings-subtitle">Only block accounts that have an official X checkmark.</span>
      </div>
      <div class="tf-toggle-wrap ${isVerifiedOnly ? 'checked' : ''}" id="tfToggleVerified">
        <div class="tf-toggle-track"></div>
        <div class="tf-toggle-thumb"></div>
      </div>
    </div>

    <div class="tf-settings-row" id="tfRowVpn">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Detect & Filter Approximate Regions / VPN</span>
        <span class="tf-settings-subtitle">Flag or auto-hide accounts associated with VPNs or non-accurate regional proxies.</span>
      </div>
      <div class="tf-toggle-wrap ${isVpnBlock ? 'checked' : ''}" id="tfToggleVpn">
        <div class="tf-toggle-track"></div>
        <div class="tf-toggle-thumb"></div>
      </div>
    </div>

    <div class="tf-settings-row" id="tfRowBypass">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Always Allow Followed Accounts</span>
        <span class="tf-settings-subtitle">Never hide or block posts from accounts you actively follow, regardless of country.</span>
      </div>
      <div class="tf-toggle-wrap ${isBypassFollowed ? 'checked' : ''}" id="tfToggleBypass">
        <div class="tf-toggle-track"></div>
        <div class="tf-toggle-thumb"></div>
      </div>
    </div>

    <div class="tf-settings-row" id="tfRowComments">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Always Load Reply Flags</span>
        <span class="tf-settings-subtitle">Load location indicators on replies immediately without waiting for scroll interaction.</span>
      </div>
      <div class="tf-toggle-wrap ${isAlwaysComments ? 'checked' : ''}" id="tfToggleComments">
        <div class="tf-toggle-track"></div>
        <div class="tf-toggle-thumb"></div>
      </div>
    </div>

    <!-- Feed Geography Group -->
    <h3 class="tf-section-heading">Feed Geography</h3>
    <p class="tf-section-desc">Analyze geographic distribution across your Home timeline.</p>

    <div class="tf-settings-row" id="tfRowPassport">
      <div class="tf-settings-text">
        <span class="tf-settings-title">New Location Notifications</span>
        <span class="tf-settings-subtitle">Show subtle in-app notifications when a new location is detected on your timeline.</span>
      </div>
      <div class="tf-toggle-wrap ${isPassport ? 'checked' : ''}" id="tfTogglePassport">
        <div class="tf-toggle-track"></div>
        <div class="tf-toggle-thumb"></div>
      </div>
    </div>

    <div class="tf-settings-row" style="cursor: default;">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Interactive World Map & Analytics</span>
        <span class="tf-settings-subtitle">View your interactive global map, account distribution, and timeline analytics.</span>
      </div>
      <button class="tf-pill-btn" id="tfOpenDashboardBtn">Open Analytics ↗</button>
    </div>

    <!-- Storage & Support Group -->
    <h3 class="tf-section-heading">Data & Support</h3>
    <p class="tf-section-desc">Manage local cached data and project support.</p>

    <div class="tf-settings-row" style="cursor: default;">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Clear Local Location Cache</span>
        <span class="tf-settings-subtitle">Purge locally stored account location data and refresh estimates.</span>
      </div>
      <button class="tf-pill-btn-outline" id="tfClearCacheBtn">Clear Cache</button>
    </div>

    <div class="tf-settings-row" style="cursor: default;">
      <div class="tf-settings-text">
        <span class="tf-settings-title">Support Development</span>
        <span class="tf-settings-subtitle">Support development on Ko-fi to help cover server and database infrastructure.</span>
      </div>
      <a class="tf-pill-btn" href="https://ko-fi.com/incconutwo" target="_blank" rel="noopener noreferrer">Support on Ko-fi</a>
    </div>
  `;

  // Attach event handlers
  const bindToggle = (rowId, toggleId, key, onToggle) => {
    const row = document.getElementById(rowId);
    const toggle = document.getElementById(toggleId);
    if (!row || !toggle) return;
    row.addEventListener('click', () => {
      const isChecked = toggle.classList.toggle('checked');
      onToggle(isChecked);
      disk.write({ [key]: isChecked });
      chrome.runtime.sendMessage({
        type: 'settingsUpdate',
        settings: { [key]: isChecked }
      }).catch(() => {});
    });
  };

  bindToggle('tfRowEnabled', 'tfToggleEnabled', 'extension_enabled', (val) => {
    setEnabled(val);
  });

  bindToggle('tfRowVerified', 'tfToggleVerified', 'verified_only_mode', (val) => {
    onlyVerified = val;
    reevaluateProcessedNodes();
  });

  bindToggle('tfRowVpn', 'tfToggleVpn', 'block_vpn_mode', (val) => {
    blockVpnMode = val;
    reevaluateProcessedNodes();
  });

  bindToggle('tfRowBypass', 'tfToggleBypass', 'bypass_followed_mode', (val) => {
    bypassFollowedMode = val;
    reevaluateProcessedNodes();
  });

  bindToggle('tfRowComments', 'tfToggleComments', 'always_load_comments', (val) => {
    alwaysLoadComments = val;
    chrome.runtime.sendMessage({
      type: 'alwaysLoadCommentsUpdate',
      enabled: val
    }).catch(() => {});
  });

  bindToggle('tfRowAutoBlock', 'tfToggleAutoBlock', 'auto_block_mode', (val) => {
    autoFilter = val;
    reevaluateProcessedNodes();
  });

  bindToggle('tfRowPassport', 'tfTogglePassport', 'passport_mode', (val) => {
    discoveryOn = val;
  });

  // Country & Region Chips & Dropdowns
  renderChips();

  const searchInput = document.getElementById('tfCountrySearchInput');
  const dropdown = document.getElementById('tfCountryDropdown');
  const regionInput = document.getElementById('tfRegionSearchInput');
  const regionDropdown = document.getElementById('tfRegionDropdown');
  const flags = (typeof COUNTRY_FLAGS !== 'undefined') ? COUNTRY_FLAGS : {};

  function renderDropdown(filterText = '') {
    const q = filterText.toLowerCase().trim();
    // ALL countries that are NOT currently blocked
    const available = Object.keys(flags)
      .filter(name => !filteredRegions.includes(name.toLowerCase()))
      .sort();

    let matches = available;
    if (q) {
      matches = available.filter(name => name.toLowerCase().includes(q));
    }

    if (matches.length === 0) {
      dropdown.innerHTML = `<div style="padding: 12px 16px; font-size: 13px; color: var(--tf-muted);">No countries found</div>`;
      dropdown.style.display = 'block';
      return;
    }

    dropdown.innerHTML = matches.map(name => {
      const flag = flags[name] || '🏳️';
      const flagHtml = renderFlagElement(flag);
      return `
        <div class="tf-dropdown-item" data-country="${name}">
          <div class="tf-dropdown-item-left">
            ${flagHtml}
            <span>${name}</span>
          </div>
        </div>
      `;
    }).join('');
    dropdown.style.display = 'block';

    dropdown.querySelectorAll('.tf-dropdown-item').forEach(el => {
      el.addEventListener('click', () => {
        const country = el.getAttribute('data-country');
        if (country) {
          addBlockedCountry(country);
          searchInput.value = '';
          renderDropdown('');
        }
      });
    });
  }

  function renderRegionDropdown(filterText = '') {
    if (!regionDropdown || typeof WORLD_REGIONS === 'undefined') return;
    const q = filterText.toLowerCase().trim();
    const available = Object.values(WORLD_REGIONS)
      .filter(reg => !blockedRegions.includes(reg.id.toLowerCase()));

    let matches = available;
    if (q) {
      matches = available.filter(reg => {
        return reg.name.toLowerCase().includes(q) ||
               reg.continent.toLowerCase().includes(q) ||
               (reg.aliases && reg.aliases.some(a => a.includes(q))) ||
               (reg.sampleCountries && reg.sampleCountries.toLowerCase().includes(q));
      });
    }

    if (matches.length === 0) {
      regionDropdown.innerHTML = `<div style="padding: 12px 16px; font-size: 13px; color: var(--tf-muted);">No regions found</div>`;
      regionDropdown.style.display = 'block';
      return;
    }

    regionDropdown.innerHTML = matches.map(reg => `
      <div class="tf-dropdown-item" data-region-id="${reg.id}">
        <div style="font-size: 18px; margin-right: 12px; flex-shrink: 0;">${reg.icon}</div>
        <div style="flex: 1; min-width: 0;">
          <div style="font-weight: 600; color: var(--tf-text);">${reg.name}</div>
          <div class="tf-dropdown-item-desc">${reg.countryCount} countries · ${reg.sampleCountries}</div>
        </div>
        <button class="tf-view-countries-btn" data-view-region="${reg.id}" title="View all ${reg.countryCount} countries in ${reg.name}">
          View (${reg.countryCount})
        </button>
      </div>
    `).join('');
    regionDropdown.style.display = 'block';

    regionDropdown.querySelectorAll('.tf-dropdown-item').forEach(el => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('.tf-view-countries-btn')) {
          e.stopPropagation();
          const regId = e.target.closest('.tf-view-countries-btn').getAttribute('data-view-region');
          showRegionCountriesModal(regId);
          return;
        }
        const regId = el.getAttribute('data-region-id');
        if (regId) {
          if (!isProUser) {
            const regObj = (typeof WORLD_REGIONS !== 'undefined') ? WORLD_REGIONS[regId] : null;
            showProModal({
              title: "Unlock Region Auto-Hiding",
              subtitle: `Auto-hiding all ${regObj ? regObj.countryCount : ''} countries in ${regObj ? regObj.name : 'this region'} is a Pro feature. Country filtering remains 100% free!`,
              onSuccess: () => {
                addBlockedRegion(regId);
                if (regionInput) regionInput.value = '';
                renderRegionDropdown('');
              }
            });
            return;
          }
          addBlockedRegion(regId);
          if (regionInput) regionInput.value = '';
          renderRegionDropdown('');
        }
      });
    });
  }

  const proBadge = document.getElementById('tfRegionProBadge');
  if (proBadge) {
    proBadge.addEventListener('click', () => {
      if (isProUser) {
        showProModal({
          title: "Supporter Pro Active",
          subtitle: "You have full Lifetime Pro access! Thank you for supporting the project."
        });
      } else {
        showProModal();
      }
    });
  }

  searchInput.addEventListener('focus', () => {
    renderDropdown(searchInput.value.trim().toLowerCase());
  });

  searchInput.addEventListener('input', () => {
    renderDropdown(searchInput.value.trim().toLowerCase());
  });

  if (regionInput) {
    regionInput.addEventListener('focus', () => {
      renderRegionDropdown(regionInput.value.trim().toLowerCase());
    });
    regionInput.addEventListener('input', () => {
      renderRegionDropdown(regionInput.value.trim().toLowerCase());
    });
  }

  document.addEventListener('click', (e) => {
    if (searchInput && dropdown && !searchInput.contains(e.target) && !dropdown.contains(e.target)) {
      dropdown.style.display = 'none';
    }
    if (regionInput && regionDropdown && !regionInput.contains(e.target) && !regionDropdown.contains(e.target)) {
      regionDropdown.style.display = 'none';
    }
  });

  const backBtn = document.getElementById('tfSettingsBackBtn');
  if (backBtn) {
    backBtn.onclick = (e) => {
      e.preventDefault();
      window.history.pushState(null, '', '/settings');
      handleSettingsRoute();
    };
  }

  document.getElementById('tfOpenDashboardBtn').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'openDashboard' });
  });

  document.getElementById('tfClearCacheBtn').addEventListener('click', async () => {
    dataMap.clear();
    negativeMap.clear();
    await dbClear();
    initialSweep();
    const btn = document.getElementById('tfClearCacheBtn');
    btn.textContent = 'Cache Cleared!';
    setTimeout(() => { btn.textContent = 'Clear Cache'; }, 2000);
  });
}

function renderChips() {
  const countryContainer = document.getElementById('tfBlockedCountryChips');
  const regionContainer = document.getElementById('tfBlockedRegionChips');
  if (!countryContainer && !regionContainer) return;

  const hasRegions = blockedRegions && blockedRegions.length > 0;
  const hasCountries = filteredRegions && filteredRegions.length > 0;
  const flags = (typeof COUNTRY_FLAGS !== 'undefined') ? COUNTRY_FLAGS : {};

  // 1. Render Blocked Countries under Country Search
  if (countryContainer) {
    if (hasCountries) {
      countryContainer.innerHTML = filteredRegions.map(region => {
        const countryName = Object.keys(flags).find(k => k.toLowerCase() === region.toLowerCase()) || region;
        const flag = flags[countryName] || '🏳️';
        const flagHtml = renderFlagElement(flag);
        return `
          <div class="tf-chip">
            ${flagHtml}
            <span>${countryName}</span>
            <span class="tf-chip-remove" data-remove-country="${region}" title="Unblock ${countryName}">✕</span>
          </div>
        `;
      }).join('');
    } else {
      countryContainer.innerHTML = '';
    }
  }

  // 2. Render Blocked Regions under Region Search
  if (regionContainer) {
    if (hasRegions && typeof WORLD_REGIONS !== 'undefined') {
      regionContainer.innerHTML = blockedRegions.map(regId => {
        const reg = WORLD_REGIONS[regId] || { name: regId, icon: '🌍', countryCount: 0 };
        return `
          <div class="tf-chip tf-chip-region" data-region="${regId}">
            <span style="font-size: 14px;">${reg.icon}</span>
            <span><strong>${reg.name}</strong> <span class="tf-chip-count-link" data-view-region="${regId}" title="Click to view all countries in ${reg.name}">(${reg.countryCount} countries)</span></span>
            <span class="tf-chip-remove" data-remove-region="${regId}" title="Unblock ${reg.name}">✕</span>
          </div>
        `;
      }).join('');
    } else {
      regionContainer.innerHTML = '';
    }
  }

  const attachHandlers = (root) => {
    if (!root) return;
    root.querySelectorAll('.tf-chip-count-link').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const regId = el.getAttribute('data-view-region');
        if (regId) showRegionCountriesModal(regId);
      });
    });

    root.querySelectorAll('.tf-chip-remove').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const toRemoveRegion = el.getAttribute('data-remove-region');
        if (toRemoveRegion) {
          removeBlockedRegion(toRemoveRegion);
          const regionInput = document.getElementById('tfRegionSearchInput');
          const regionDropdown = document.getElementById('tfRegionDropdown');
          if (regionDropdown && regionDropdown.style.display !== 'none' && regionInput) {
            renderRegionDropdown(regionInput.value.trim().toLowerCase());
          }
          return;
        }

        const toRemoveCountry = el.getAttribute('data-remove-country') || el.getAttribute('data-remove');
        if (toRemoveCountry) {
          removeBlockedCountry(toRemoveCountry);
          const searchInput = document.getElementById('tfCountrySearchInput');
          const dropdown = document.getElementById('tfCountryDropdown');
          if (dropdown && dropdown.style.display !== 'none' && searchInput) {
            renderDropdown(searchInput.value.trim().toLowerCase());
          }
        }
      });
    });
  };

  attachHandlers(countryContainer);
  attachHandlers(regionContainer);
}

function showRegionCountriesModal(regionId) {
  ensureInPageSettingsStyles();
  const existing = document.getElementById('tf-region-modal');
  if (existing) existing.remove();

  if (typeof WORLD_REGIONS === 'undefined' || !WORLD_REGIONS[regionId]) return;
  const reg = WORLD_REGIONS[regionId];
  const flags = (typeof COUNTRY_FLAGS !== 'undefined') ? COUNTRY_FLAGS : {};

  const countries = Array.from(reg.countrySet)
    .map(c => Object.keys(flags).find(k => k.toLowerCase() === c) || (c.charAt(0).toUpperCase() + c.slice(1)))
    .filter((v, i, a) => a.indexOf(v) === i)
    .sort();

  const isBlocked = blockedRegions.includes(reg.id.toLowerCase());

  const modal = document.createElement('div');
  modal.id = 'tf-region-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  modal.innerHTML = `
    <div class="tf-modal-backdrop"></div>
    <div class="tf-modal-card">
      <div class="tf-modal-header">
        <h3 class="tf-modal-title">
          <span style="font-size: 20px;">${reg.icon}</span>
          <span>${reg.name}</span>
          <span style="font-size: 13px; font-weight: 500; color: var(--tf-muted);">(${countries.length} countries)</span>
        </h3>
        <button class="tf-modal-close-btn" id="tfRegionModalClose" aria-label="Close">✕</button>
      </div>

      <div class="tf-modal-search">
        <input type="text" id="tfRegionModalFilter" placeholder="Filter countries in ${reg.name}..." autocomplete="off">
      </div>

      <div class="tf-countries-grid" id="tfRegionCountriesGrid">
        ${renderCountryEntries(countries)}
      </div>

      <div class="tf-modal-footer">
        <button class="tf-pill-btn-outline" id="tfRegionModalToggleBlock">
          ${isBlocked ? 'Unblock Region' : 'Block Entire Region'}
        </button>
        <button class="tf-pill-btn" id="tfRegionModalDone">Done</button>
      </div>
    </div>
  `;

  function renderCountryEntries(list) {
    if (list.length === 0) {
      return `<div style="grid-column: 1 / -1; padding: 24px 16px; text-align: center; color: var(--tf-muted);">No matching countries</div>`;
    }
    return list.map(cName => {
      const flag = flags[cName] || '🏳️';
      const flagHtml = renderFlagElement(flag);
      return `
        <div class="tf-country-entry">
          ${flagHtml}
          <span class="tf-country-name" title="${cName}">${cName}</span>
        </div>
      `;
    }).join('');
  }

  document.body.appendChild(modal);

  const close = () => {
    modal.remove();
  };

  modal.querySelector('.tf-modal-backdrop').onclick = close;
  modal.querySelector('#tfRegionModalClose').onclick = close;
  modal.querySelector('#tfRegionModalDone').onclick = close;

  const filterInput = modal.querySelector('#tfRegionModalFilter');
  const grid = modal.querySelector('#tfRegionCountriesGrid');
  filterInput.addEventListener('input', () => {
    const q = filterInput.value.toLowerCase().trim();
    const filtered = countries.filter(c => c.toLowerCase().includes(q));
    grid.innerHTML = renderCountryEntries(filtered);
  });

  const toggleBtn = modal.querySelector('#tfRegionModalToggleBlock');
  toggleBtn.onclick = () => {
    const nowBlocked = blockedRegions.includes(reg.id.toLowerCase());
    if (nowBlocked) {
      removeBlockedRegion(reg.id);
      toggleBtn.textContent = 'Block Entire Region';
    } else {
      if (!isProUser) {
        showProModal({
          title: "Unlock Region Auto-Hiding",
          subtitle: `Auto-hiding all ${countries.length} countries in ${reg.name} is a Pro feature. Country filtering is 100% free!`,
          onSuccess: () => {
            addBlockedRegion(reg.id);
            toggleBtn.textContent = 'Unblock Region';
          }
        });
        return;
      }
      addBlockedRegion(reg.id);
      toggleBtn.textContent = 'Unblock Region';
    }
    const regionInput = document.getElementById('tfRegionSearchInput');
    const regionDropdown = document.getElementById('tfRegionDropdown');
    if (regionDropdown && regionDropdown.style.display !== 'none' && regionInput) {
      renderRegionDropdown(regionInput.value.trim().toLowerCase());
    }
  };

  document.addEventListener('keydown', function onEsc(e) {
    if (e.key === 'Escape') {
      close();
      document.removeEventListener('keydown', onEsc);
    }
  });
}

function addBlockedCountry(country) {
  const norm = country.toLowerCase();
  if (!filteredRegions.includes(norm)) {
    filteredRegions.push(norm);
    saveBlockedCountries();
  }
}

function removeBlockedCountry(country) {
  const norm = country.toLowerCase();
  filteredRegions = filteredRegions.filter(c => c !== norm);
  saveBlockedCountries();
}

function saveBlockedCountries() {
  // The popup and dashboard compare against properly capitalised names
  disk.write({ blocked_countries: filteredRegions.map(r => resolveCountryName(r) || r) });
  chrome.runtime.sendMessage({
    type: 'blockedCountriesUpdate',
    countries: filteredRegions
  }).catch(() => {});
  renderChips();
  reevaluateProcessedNodes();
}

function addBlockedRegion(regionId) {
  if (!ENABLE_REGION_BLOCKING) return;
  if (!isProUser) {
    const regObj = (typeof WORLD_REGIONS !== 'undefined') ? WORLD_REGIONS[regionId] : null;
    showProModal({
      title: "Unlock Region Auto-Hiding",
      subtitle: `Auto-hiding all ${regObj ? regObj.countryCount : ''} countries in ${regObj ? regObj.name : 'this region'} is a Pro feature. Country filtering remains 100% free!`,
      onSuccess: () => {
        addBlockedRegion(regionId);
      }
    });
    return;
  }
  const norm = regionId.toLowerCase();
  if (!blockedRegions.includes(norm)) {
    blockedRegions.push(norm);
    saveBlockedRegions();
  }
}

function removeBlockedRegion(regionId) {
  const norm = regionId.toLowerCase();
  blockedRegions = blockedRegions.filter(r => r !== norm);
  saveBlockedRegions();
}

function saveBlockedRegions() {
  disk.write({ blocked_regions: blockedRegions });
  chrome.runtime.sendMessage({
    type: 'blockedRegionsUpdate',
    regions: blockedRegions
  }).catch(() => {});
  renderChips();
  reevaluateProcessedNodes();
}

function updateInPageProUI() {
  const badge = document.getElementById('tfRegionProBadge');
  if (badge) {
    if (isProUser) {
      badge.classList.add('active');
      badge.textContent = 'PRO';
      badge.title = 'Pro Active';
    } else {
      badge.classList.remove('active');
      badge.textContent = 'PRO';
      badge.title = 'Unlock Supporter Pro';
    }
  }
}

function showProModal(options = {}) {
  ensureInPageSettingsStyles();
  const existing = document.getElementById('tf-pro-modal');
  if (existing) existing.remove();

  const title = options.title || "Unlock Supporter Pro";
  const subtitle = options.subtitle || "Auto-hiding entire continents & regions is a Pro feature. Country-level filtering is 100% free forever!";

  const modal = document.createElement('div');
  modal.id = 'tf-pro-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');

  modal.innerHTML = `
    <div class="tf-pro-modal-backdrop"></div>
    <div class="tf-pro-modal-card">
      <div class="tf-pro-modal-header">
        <button class="tf-modal-close-btn" id="tfProModalClose" aria-label="Close" style="position: absolute; right: 16px; top: 16px;">✕</button>
        <div class="tf-pro-crown-icon">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>
        </div>
        <h3 class="tf-pro-modal-title">${title}</h3>
        <p class="tf-pro-modal-subtitle">${subtitle}</p>
      </div>

      <div class="tf-pro-tiers-grid">
        <div class="tf-pro-tier-card">
          <div class="tf-pro-tier-badge">Monthly</div>
          <div class="tf-pro-tier-name">Supporter</div>
          <div class="tf-pro-tier-price">$2.99</div>
          <div class="tf-pro-tier-period">per month</div>
        </div>

        <div class="tf-pro-tier-card featured">
          <div class="tf-pro-tier-badge">★ Most Popular</div>
          <div class="tf-pro-tier-name">Lifetime Pro</div>
          <div class="tf-pro-tier-price">$9.99</div>
          <div class="tf-pro-tier-period">one-time pay</div>
        </div>

        <div class="tf-pro-tier-card">
          <div class="tf-pro-tier-badge">VIP Patron</div>
          <div class="tf-pro-tier-name">VIP Club</div>
          <div class="tf-pro-tier-price">$25.00</div>
          <div class="tf-pro-tier-period">super-supporter</div>
        </div>
      </div>

      <div class="tf-pro-cta-wrap">
        <a href="https://ko-fi.com/incconutwo" target="_blank" rel="noopener noreferrer" class="tf-pro-kofi-cta" id="tfProKofiLink">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="#ffffff"><path d="M23.881 8.948c-.773-4.085-4.859-4.593-4.859-4.593H.723c-.604 0-.679.798-.679.798s-.082 7.324-.022 11.822c.164 2.424 2.586 2.672 2.586 2.672s8.267-.023 11.966-.049c2.438-.426 2.683-2.566 2.658-3.734 4.352.24 7.422-2.831 6.649-6.916zm-11.062 3.511c-1.246 1.453-4.011 3.976-4.011 3.976s-.121.119-.31.023c-.076-.057-.108-.09-.108-.09-.443-.441-3.368-3.049-4.034-3.954-.709-.965-1.041-2.7-.091-3.71.951-1.01 3.005-1.086 4.363.407 0 0 1.565-1.782 3.468-.963 1.904.82 1.832 3.011.723 4.311zm6.173.478c-.928.116-1.682.028-1.682.028V7.284h1.77s1.971.551 1.971 2.638c0 1.913-.985 2.667-2.059 3.015z"/></svg>
          <span>Get Pro on Ko-fi</span>
        </a>
      </div>

      <div class="tf-pro-activate-box">
        <div class="tf-pro-activate-label">
          <span>Already Supported? Activate Instant Pro</span>
        </div>
        <div class="tf-pro-input-row">
          <input type="text" id="tfProKeyInput" class="tf-pro-key-input" placeholder="Ko-fi Transaction ID or Activation Code" autocomplete="off">
          <button id="tfProSubmitBtn" class="tf-pro-submit-btn">Activate</button>
        </div>
        <div id="tfProStatusFeedback" class="tf-pro-status"></div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const close = () => { modal.remove(); };
  modal.querySelector('.tf-pro-modal-backdrop').onclick = close;
  modal.querySelector('#tfProModalClose').onclick = close;

  const keyInput = modal.querySelector('#tfProKeyInput');
  const submitBtn = modal.querySelector('#tfProSubmitBtn');
  const statusDiv = modal.querySelector('#tfProStatusFeedback');

  submitBtn.onclick = async () => {
    const rawKey = (keyInput.value || '').trim();
    if (!rawKey) {
      statusDiv.textContent = 'Please enter your Ko-fi Transaction ID or activation code.';
      statusDiv.className = 'tf-pro-status error';
      return;
    }
    if (rawKey.includes('@')) {
      statusDiv.textContent = 'Please enter your private Ko-fi Transaction ID (from receipt) rather than an email address.';
      statusDiv.className = 'tf-pro-status error';
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Verifying...';
    statusDiv.style.display = 'none';

    const activeTwitterUser = getCurrentTwitterUsername();

    try {
      const resp = await fetch('https://twitter-countries-api.tnemoroccan.workers.dev/verify-pro', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: rawKey, twitter_username: activeTwitterUser })
      });
      const data = await resp.json();

      if (resp.ok && data.valid) {
        const payload = {
          tier: data.tier,
          name: data.supporter_name,
          key: data.activation_key || rawKey,
          activatedAt: data.activated_at || Date.now()
        };
        isProUser = true;
        if (activeTwitterUser) {
          proUsersSet.add(activeTwitterUser);
          await disk.write({
            is_pro_member: true,
            pro_membership_data: payload,
            pro_synced_handle: activeTwitterUser
          });
        } else {
          await disk.write({
            is_pro_member: true,
            pro_membership_data: payload
          });
        }
        chrome.runtime.sendMessage({
          type: 'proStatusUpdated',
          isPro: true,
          proData: payload
        }).catch(() => {});

        statusDiv.textContent = `Pro unlocked (${data.tier})! Thank you for your support!`;
        statusDiv.className = 'tf-pro-status success';

        updateInPageProUI();
        reevaluateProcessedNodes();

        setTimeout(() => {
          close();
          if (typeof options.onSuccess === 'function') {
            options.onSuccess();
          }
        }, 1200);
      } else {
        statusDiv.textContent = data.error || 'Activation failed. Please check your transaction ID and try again.';
        statusDiv.className = 'tf-pro-status error';
      }
    } catch (err) {
      statusDiv.textContent = 'Network error during verification. Please try again.';
      statusDiv.className = 'tf-pro-status error';
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Activate';
    }
  };

  keyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitBtn.click();
  });

  document.addEventListener('keydown', function onEsc(e) {
    if (e.key === 'Escape') {
      close();
      document.removeEventListener('keydown', onEsc);
    }
  });
}

function initInPageSettings() {
  ensureInPageSettingsStyles();

  // Watch URL changes for SPA navigation into /settings/location_flags or /settings
  let lastPath = window.location.pathname;
  setInterval(() => {
    if (window.location.pathname !== lastPath) {
      lastPath = window.location.pathname;
      handleSettingsRoute();
      handleFeedGeographyRoute();
    }
  }, 200);

  window.addEventListener('popstate', () => {
    handleSettingsRoute();
    handleFeedGeographyRoute();
  });

  // Watch for dynamic theme changes (Lights Out / Dim / Light)
  const themeObserver = new MutationObserver(() => {
    updateThemeVars();
  });
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });

  // Instantly detect accent color changes when user clicks display options, tabs, or settings
  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('[role="radiogroup"], [role="tab"], a[href*="settings"], a[href*="display"]')) {
      setTimeout(updateThemeVars, 50);
      setTimeout(updateThemeVars, 300);
    }
  }, { passive: true });

  // Observer to inject nav item whenever Settings menu is rendered or navigation updates
  // These checks force page layout, so run them at most every 250ms instead of on every change
  const refreshNavigation = () => {
    injectFeedGeographyNavItem();
    injectFeedGeographyDrawerItem();
    if (window.location.pathname.startsWith('/settings')) {
      injectSettingsNavItem();
      if (window.location.pathname === '/settings/location_flags') {
        const container = document.getElementById('tf-settings-details-container');
        if (!container) renderSettingsDetails();
      }
    } else if (window.location.pathname === '/i/feed_geography' || window.location.pathname === '/feed_geography') {
      const container = document.getElementById('tf-feed-geography-page-container');
      if (!container) renderFeedGeographyPage();
    }
  };
  let navTimer = null;
  const settingsObserver = new MutationObserver(() => {
    navTimer ??= setTimeout(() => { navTimer = null; refreshNavigation(); }, 250);
  });
  settingsObserver.observe(document.body, { childList: true, subtree: true });

  window.addEventListener('resize', updateSidebarCollapsedState);

  updateSidebarCollapsedState();
  injectFeedGeographyNavItem();
  injectFeedGeographyDrawerItem();
  checkAndShowUpdateChangelog();
  handleSettingsRoute();
  handleFeedGeographyRoute();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

window.addEventListener('pagehide', () => {
  drainSubmissions();
});