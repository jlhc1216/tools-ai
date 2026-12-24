const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const stealth = require('./stealth');

const COOKIE_FILE = process.env.WB_COOKIE_FILE || '/data/wb_cookies.json';
const API_KEYS_FILE = process.env.WB_API_KEYS_FILE || '/data/api_keys.json';
const PROXY_CONFIG_FILE = process.env.WB_PROXY_CONFIG_FILE || '/data/proxy_config.json';
const ACCOUNT_ENVIRONMENTS_FILE = process.env.WB_ACCOUNT_ENVIRONMENTS_FILE || '/data/account_environments.json';
const accounts = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf-8'));
const API_BASE = 'https://www.codebuddy.cn';
const AUTH_BASE = 'https://copilot.tencent.com';
const PERSONAL_ENTERPRISE_ID = 'personal-edition-user-id';
const STORE_LOCK_TIMEOUT_MS = Math.max(1000, Number(process.env.WB_ACCOUNT_LOCK_TIMEOUT_MS) || 15000);
const STORE_LOCK_STALE_MS = Math.max(10000, Number(process.env.WB_ACCOUNT_LOCK_STALE_MS) || 120000);
const STORE_LOCK_RETRY_MS = 40;
const API_KEYS_LOCK_PATH = `${API_KEYS_FILE}.lock`;
const API_KEY_ORPHAN_RETENTION_MS = Math.max(
  60000,
  Number(process.env.WB_API_KEY_ORPHAN_RETENTION_MS) || 7 * 24 * 60 * 60 * 1000
);

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function acquireStoreLock(lockPath, label) {
  const deadline = Date.now() + STORE_LOCK_TIMEOUT_MS;
  const owner = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const ownerPath = path.join(lockPath, 'owner');

  while (true) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      try {
        fs.writeFileSync(ownerPath, owner, { mode: 0o600 });
      } catch (ownerError) {
        fs.rmSync(lockPath, { recursive: true, force: true });
        throw ownerError;
      }
      return () => {
        try {
          if (fs.readFileSync(ownerPath, 'utf8') === owner) {
            fs.rmSync(lockPath, { recursive: true, force: true });
          }
        } catch (e) {}
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > STORE_LOCK_STALE_MS) {
          const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
          try {
            fs.renameSync(lockPath, stalePath);
            fs.rmSync(stalePath, { recursive: true, force: true });
            continue;
          } catch (staleError) {
            if (!['ENOENT', 'EEXIST'].includes(staleError.code)) throw staleError;
          }
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label} lock: ${lockPath}`);
      sleepSync(STORE_LOCK_RETRY_MS);
    }
  }
}

function atomicWriteJson(filePath, value) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
    try {
      const dirFd = fs.openSync(directory, 'r');
      fs.fsyncSync(dirFd);
      fs.closeSync(dirFd);
    } catch (e) {}
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (e) {}
  }
}

function loadApiKeys() {
  try {
    const parsed = JSON.parse(fs.readFileSync(API_KEYS_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const error = new Error('API key store must contain a JSON object');
      error.code = 'API_KEYS_INVALID_SHAPE';
      throw error;
    }
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    if (error.code === 'API_KEYS_INVALID_SHAPE') throw error;
    if (error instanceof SyntaxError) {
      const parseError = new Error('API key store contains invalid JSON');
      parseError.code = 'API_KEYS_CORRUPT';
      throw parseError;
    }
    throw error;
  }
}

function mutateApiKeys(mutator, currentAccounts = accounts) {
  const releaseLock = acquireStoreLock(API_KEYS_LOCK_PATH, 'API key store');
  try {
    const apiKeys = loadApiKeys();
    const before = JSON.stringify(apiKeys);
    const cleanup = cleanupApiKeyOrphans(apiKeys, currentAccounts);
    const value = mutator(apiKeys, cleanup);
    if (JSON.stringify(apiKeys) !== before) atomicWriteJson(API_KEYS_FILE, apiKeys);
    return { value, cleanup };
  } finally {
    releaseLock();
  }
}

function decodeJwtPayload(value) {
  try {
    const parts = String(value || '').split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch (e) {
    return null;
  }
}

function normalizeIdentity(value) {
  const identity = String(value == null ? '' : value).trim();
  if (!identity || identity.length > 512) return '';
  return /^[0-9a-f-]{16,}$/i.test(identity) || identity.includes('@')
    ? identity.toLowerCase()
    : identity;
}

function extractStableAccountIdentity(cookies) {
  const cookieList = Array.isArray(cookies) ? cookies : [];

  for (const cookie of cookieList) {
    if (String(cookie.name || '').toUpperCase() !== 'KEYCLOAK_IDENTITY') continue;
    const payload = decodeJwtPayload(cookie.value);
    const issuer = String(payload?.iss || '').replace(/\/$/, '');
    const subject = String(payload?.sub || '').toLowerCase();
    if (issuer === 'https://www.codebuddy.cn/auth/realms/copilot' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(subject)) {
      return `${issuer}\0${subject}`;
    }
  }

  // KEYCLOAK_SESSION 中 copilot/<user-id> 的 user-id 不随会话续期变化。
  for (const cookie of cookieList) {
    if (String(cookie.name || '').toUpperCase() !== 'KEYCLOAK_SESSION') continue;
    const match = String(cookie.value || '').match(/(?:^|\/)copilot\/([^/|\s]+)/i);
    const identity = normalizeIdentity(match && match[1]);
    if (identity) return identity;
  }

  // console session 的竖线前缀是账号身份，后半段才是会话数据。
  for (const cookie of cookieList) {
    if (String(cookie.name || '').toLowerCase() !== 'session') continue;
    const value = String(cookie.value || '');
    const identity = value.includes('|') ? normalizeIdentity(value.split('|', 1)[0]) : '';
    if (identity) return identity;
  }

  // 兼容只保留 JWT identity 的 Cookie 快照。
  const claimNames = ['sub', 'user_id', 'userId', 'uid', 'account_id', 'accountId', 'openid'];
  const jwtCookieNames = new Set(['keycloakidentity', 'idtoken', 'accesstoken', 'authorization']);
  for (const cookie of cookieList) {
    const normalizedName = String(cookie.name || '').toLowerCase().replace(/[-_.]/g, '');
    if (!jwtCookieNames.has(normalizedName)) continue;
    const payload = decodeJwtPayload(cookie.value);
    if (!payload) continue;
    for (const claimName of claimNames) {
      const identity = normalizeIdentity(payload[claimName]);
      if (identity) return identity;
    }
  }

  // 兼容直接保存身份字段的 Cookie，排除 session_id 等会话标识。
  const identityCookieNames = new Set(['userid', 'uid', 'accountid', 'openid', 'unionid']);
  for (const cookie of cookieList) {
    const normalizedName = String(cookie.name || '').toLowerCase().replace(/[-_.]/g, '');
    if (!identityCookieNames.has(normalizedName)) continue;
    const identity = normalizeIdentity(cookie.value);
    if (identity) return identity;
  }

  return '';
}

function getAuthSession(account) {
  const session = account?.authSession;
  const uid = normalizeIdentity(session?.account?.uid);
  const accessToken = String(session?.auth?.accessToken || '').trim();
  if (!session || !uid || !accessToken) return null;
  return session;
}

function getAccountStorageKey(account) {
  const uid = normalizeIdentity(account?.authSession?.account?.uid);
  if (uid) {
    const digest = crypto.createHash('sha256').update(`workbuddy-account\0${uid}`, 'utf8').digest('hex');
    return `wb:${digest}`;
  }

  const identity = extractStableAccountIdentity(account?.cookies);
  if (!identity) return '';
  const digest = crypto.createHash('sha256').update(`codebuddy-account\0${identity}`, 'utf8').digest('hex');
  return `kc:${digest}`;
}

// BEGIN ACCOUNT STORE
const ACCOUNT_LOCK_PATH = `${COOKIE_FILE}.lock`;
let accountBaselines = new Map();

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sameJson(left, right) {
  if (left === right) return true;
  try { return JSON.stringify(left) === JSON.stringify(right); } catch (e) { return false; }
}

function normalizeBrowserCookies(cookies, nowSeconds = Date.now() / 1000) {
  const normalized = new Map();
  for (const rawCookie of Array.isArray(cookies) ? cookies : []) {
    const expires = Number(rawCookie?.expires);
    const cookie = {
      name: String(rawCookie?.name || ''),
      value: String(rawCookie?.value || ''),
      domain: String(rawCookie?.domain || ''),
      path: String(rawCookie?.path || '/'),
      httpOnly: Boolean(rawCookie?.httpOnly),
      secure: Boolean(rawCookie?.secure),
      sameSite: rawCookie?.sameSite || 'Lax',
      expires: Number.isFinite(expires) ? expires : -1,
    };
    if (!cookie.name || !cookie.value) continue;
    if (cookie.expires > 0 && cookie.expires <= nowSeconds) continue;
    normalized.set(`${cookie.name}\t${cookie.domain}\t${cookie.path}`, cookie);
  }
  return [...normalized.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, cookie]) => cookie);
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function accountKey(account) {
  return String(account?.index);
}

function setAccountBaselines(data) {
  accountBaselines = new Map((Array.isArray(data) ? data : []).map(item => [accountKey(item), cloneJson(item)]));
}

function mergeTimestamp(value) {
  if (value == null || value === '') return 0;
  let parsed = Number(value);
  if (!Number.isFinite(parsed)) parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed < 100000000000 ? parsed * 1000 : parsed;
}

function accountFreshness(account) {
  return Math.max(
    mergeTimestamp(account?.capturedAt),
    mergeTimestamp(account?.userInfo?.capturedAt),
    mergeTimestamp(account?.usageSnapshot?.updatedAt),
    mergeTimestamp(account?.authSession?.auth?.lastRefreshTime)
  );
}

function mergeChangedRecord(latest, worker, baseline) {
  if (!isRecord(worker)) return cloneJson(latest);
  const result = isRecord(latest) ? cloneJson(latest) : {};
  const base = isRecord(baseline) ? baseline : {};
  for (const [key, workerValue] of Object.entries(worker)) {
    const baseValue = base[key];
    if (sameJson(workerValue, baseValue)) continue;
    const latestValue = isRecord(latest) ? latest[key] : undefined;
    if (sameJson(latestValue, baseValue)) {
      result[key] = cloneJson(workerValue);
    } else if (isRecord(latestValue) && isRecord(workerValue) && isRecord(baseValue)) {
      result[key] = mergeChangedRecord(latestValue, workerValue, baseValue);
    }
  }
  return result;
}

function mergeAuthSession(latest, worker, baseline) {
  const latestRefresh = mergeTimestamp(latest?.auth?.lastRefreshTime);
  const workerRefresh = mergeTimestamp(worker?.auth?.lastRefreshTime);
  if (workerRefresh > latestRefresh) return cloneJson(worker);
  if (latestRefresh > workerRefresh) return cloneJson(latest);

  const latestTokens = [latest?.auth?.accessToken || '', latest?.auth?.refreshToken || ''];
  const workerTokens = [worker?.auth?.accessToken || '', worker?.auth?.refreshToken || ''];
  if (!sameJson(latestTokens, workerTokens)) return cloneJson(latest);
  return mergeChangedRecord(latest, worker, baseline);
}

function cookieIdentity(cookie) {
  return `${cookie?.name || ''}\t${cookie?.domain || ''}\t${cookie?.path || '/'}`;
}

function mergeCookieSets(latestCookies, workerCookies, baselineCookies, preferWorker) {
  const latest = new Map((Array.isArray(latestCookies) ? latestCookies : []).map(cookie => [cookieIdentity(cookie), cookie]));
  const worker = new Map((Array.isArray(workerCookies) ? workerCookies : []).map(cookie => [cookieIdentity(cookie), cookie]));
  const baseline = new Map((Array.isArray(baselineCookies) ? baselineCookies : []).map(cookie => [cookieIdentity(cookie), cookie]));
  const order = [...new Set([...latest.keys(), ...worker.keys(), ...baseline.keys()])];
  const merged = [];

  for (const key of order) {
    const latestCookie = latest.get(key);
    const workerCookie = worker.get(key);
    const baselineCookie = baseline.get(key);
    let selected;
    if (sameJson(workerCookie, baselineCookie)) {
      selected = latestCookie;
    } else if (sameJson(latestCookie, baselineCookie)) {
      selected = workerCookie;
    } else {
      selected = preferWorker ? workerCookie : latestCookie;
    }
    if (selected !== undefined) merged.push(cloneJson(selected));
  }
  return merged;
}

function mergeAccountRecord(latest, worker, baseline) {
  if (!isRecord(baseline)) return cloneJson(latest);
  const baselineUid = String(baseline?.authSession?.account?.uid || '');
  const latestUid = String(latest?.authSession?.account?.uid || '');
  if (baselineUid && latestUid && baselineUid !== latestUid) return cloneJson(latest);

  const result = cloneJson(latest);
  for (const [key, workerValue] of Object.entries(worker)) {
    if (key === 'index') continue;
    const baselineValue = baseline[key];
    if (sameJson(workerValue, baselineValue)) continue;
    const latestValue = latest[key];
    if (sameJson(latestValue, baselineValue)) {
      result[key] = cloneJson(workerValue);
      continue;
    }

    if (key === 'authSession') {
      result[key] = mergeAuthSession(latestValue, workerValue, baselineValue);
    } else if (key === 'cookies') {
      result[key] = mergeCookieSets(
        latestValue,
        workerValue,
        baselineValue,
        accountFreshness(worker) > accountFreshness(latest)
      );
    } else if (key === 'usageSnapshot') {
      if (mergeTimestamp(workerValue?.updatedAt) > mergeTimestamp(latestValue?.updatedAt)) {
        result[key] = cloneJson(workerValue);
      }
    } else if (key === 'userInfo') {
      if (mergeTimestamp(workerValue?.capturedAt) > mergeTimestamp(latestValue?.capturedAt)) {
        result[key] = cloneJson(workerValue);
      } else {
        result[key] = mergeChangedRecord(latestValue, workerValue, baselineValue);
      }
    } else if (key === 'capturedAt') {
      if (mergeTimestamp(workerValue) > mergeTimestamp(latestValue)) result[key] = workerValue;
    } else if (isRecord(latestValue) && isRecord(workerValue) && isRecord(baselineValue)) {
      result[key] = mergeChangedRecord(latestValue, workerValue, baselineValue);
    }
  }
  return result;
}

function writeAccountsAtomicImpl(data) {
  const releaseLock = acquireStoreLock(ACCOUNT_LOCK_PATH, 'account store');
  try {
    const latest = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
    if (!Array.isArray(latest)) throw new Error('Account store must contain a JSON array');
    const updates = new Map(data.map(item => [accountKey(item), item]));
    const output = latest.map(latestItem => {
      const key = accountKey(latestItem);
      const workerItem = updates.get(key);
      if (!workerItem) return latestItem;
      return mergeAccountRecord(latestItem, workerItem, accountBaselines.get(key));
    });
    atomicWriteJson(COOKIE_FILE, output);

    const persisted = new Map(output.map(item => [accountKey(item), item]));
    for (const workerItem of data) {
      const storedItem = persisted.get(accountKey(workerItem));
      if (!storedItem) continue;
      for (const key of Object.keys(workerItem)) delete workerItem[key];
      Object.assign(workerItem, cloneJson(storedItem));
    }
    setAccountBaselines(output);
    return output;
  } finally {
    releaseLock();
  }
}

function writeAccountsAtomic(data) {
  return writeAccountsAtomicImpl(data);
}
// END ACCOUNT STORE

setAccountBaselines(accounts);

function saveAccounts() {
  return writeAccountsAtomic(accounts);
}

function getUserEnterpriseId(session) {
  return String(session?.account?.enterpriseId || PERSONAL_ENTERPRISE_ID);
}

function buildApiListUrl(enterpriseId, page = 1, pageSize = 20) {
  return `${API_BASE}/console/api/client/v1/api-keys?page=${page}&page_size=${pageSize}` +
    `&user_enterprise_id=${encodeURIComponent(enterpriseId)}`;
}

function getApiListUrl(session, page = 1, pageSize = 20) {
  return buildApiListUrl(getUserEnterpriseId(session), page, pageSize);
}

function buildBearerHeaders(session, extraHeaders = {}) {
  const account = session.account || {};
  const auth = session.auth || {};
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'X-Product': 'SaaS',
    'x-client-platform': 'web',
    ...extraHeaders,
    'Authorization': `Bearer ${auth.accessToken}`,
    'X-User-Id': String(account.uid)
  };
  if (auth.domain) headers['X-Domain'] = String(auth.domain);
  if (account.enterpriseId) {
    headers['X-Enterprise-Id'] = String(account.enterpriseId);
    headers['X-Tenant-Id'] = String(account.enterpriseId);
  }
  if (account.departmentFullName) {
    headers['X-Department-Info'] = String(account.departmentFullName);
  }
  return headers;
}

async function fetchText(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: 'manual' });
    return { status: response.status, text: await response.text() };
  } finally {
    clearTimeout(timeout);
  }
}

function tokenExpiryMs(auth, field) {
  const value = Number(auth?.[field]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value < 1e12 ? value * 1000 : value;
}

async function refreshBearerSession(account) {
  const session = getAuthSession(account);
  if (!session || !session.auth.refreshToken) {
    throw new Error('REFRESH_TOKEN_MISSING');
  }

  const refreshExpiresAt = tokenExpiryMs(session.auth, 'refreshExpiresAt');
  if (refreshExpiresAt && refreshExpiresAt <= Date.now()) {
    throw new Error('REFRESH_TOKEN_EXPIRED');
  }

  const headers = buildBearerHeaders(session, {
    'Content-Type': 'application/json',
    'X-Refresh-Token': String(session.auth.refreshToken),
    'X-Auth-Refresh-Source': 'plugin'
  });
  const response = await fetchText(`${AUTH_BASE}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers,
    body: '{}'
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`REFRESH_HTTP_${response.status}`);
  }

  let payload;
  try {
    payload = JSON.parse(response.text);
  } catch (e) {
    throw new Error('REFRESH_RESPONSE_INVALID');
  }
  const refreshed = payload?.data;
  if (!refreshed || typeof refreshed !== 'object' || !refreshed.accessToken) {
    throw new Error('REFRESH_TOKEN_INVALID');
  }

  const refreshedAt = Date.now();
  const previousAuth = session.auth;
  session.auth = {
    ...previousAuth,
    ...refreshed,
    refreshToken: refreshed.refreshToken || previousAuth.refreshToken,
    domain: refreshed.domain || previousAuth.domain,
    lastRefreshTime: refreshedAt
  };
  if (session.auth.expiresIn) {
    session.auth.expiresAt = refreshedAt + Number(session.auth.expiresIn) * 1000;
  }
  if (session.auth.refreshExpiresIn) {
    session.auth.refreshExpiresAt = refreshedAt + Number(session.auth.refreshExpiresIn) * 1000;
  }
  saveAccounts();
  log('Bearer session refreshed');
  return session;
}

async function ensureBearerSession(account, forceRefresh = false) {
  const session = getAuthSession(account);
  if (!session) throw new Error('AUTH_SESSION_INVALID');

  const expiresAt = tokenExpiryMs(session.auth, 'expiresAt');
  const nearExpiry = Boolean(expiresAt && expiresAt <= Date.now() + 60000);
  if ((forceRefresh || nearExpiry) && session.auth.refreshToken) {
    try {
      return await refreshBearerSession(account);
    } catch (error) {
      if (forceRefresh || (expiresAt && expiresAt <= Date.now())) throw error;
      log('Bearer refresh deferred; current access session is still valid');
    }
  }
  if (expiresAt && expiresAt <= Date.now()) throw new Error('ACCESS_TOKEN_EXPIRED');
  return session;
}

function isAuthFailureResponse(response) {
  if (response.status === 401 || response.status === 403) return true;
  try {
    const payload = JSON.parse(response.text);
    return payload?.code === 401 || payload?.code === 403;
  } catch (e) {
    return false;
  }
}

async function bearerApiFetch(account, url, options = {}) {
  let session = await ensureBearerSession(account);
  const perform = currentSession => fetchText(url, {
    method: options.method || 'GET',
    headers: buildBearerHeaders(currentSession, options.headers || {}),
    body: options.body == null ? undefined : JSON.stringify(options.body)
  });

  let response = await perform(session);
  if (isAuthFailureResponse(response) && session.auth.refreshToken) {
    session = await ensureBearerSession(account, true);
    response = await perform(session);
  }
  return response;
}

function apiErrorMessage(response) {
  try {
    const payload = JSON.parse(response.text);
    const message = payload?.msg || payload?.message || payload?.error;
    if (typeof message === 'string' && message.trim()) {
      return message.trim()
        .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
        .replace(/\beyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+){1,2}\b/g, '[redacted]')
        .substring(0, 300);
    }
  } catch (e) {}
  return `HTTP ${response.status}`;
}

function getRecordKeyId(record) {
  if (!record || typeof record !== 'object') return '';
  for (const value of [record.key_id, record.id]) {
    if (value == null) continue;
    const keyId = String(value).trim();
    if (keyId) return keyId;
  }
  return '';
}

const API_KEY_SECRET_FIELDS = new Set([
  'key', 'fullkey', 'apikey', 'secretkey', 'secret', 'token',
  'accesstoken', 'refreshtoken', 'authorization'
]);

function stripApiKeySecrets(record) {
  if (Array.isArray(record)) return record.map(stripApiKeySecrets);
  if (!record || typeof record !== 'object') return record;
  const output = {};
  for (const [key, value] of Object.entries(record || {})) {
    const normalizedKey = key.toLowerCase().replace(/[-_]/g, '');
    if (!API_KEY_SECRET_FIELDS.has(normalizedKey)) {
      output[key] = stripApiKeySecrets(value);
    }
  }
  return output;
}

function makeApiKeyOrphan(record, legacyStorageKey, reason, now = Date.now()) {
  const createdAt = new Date(now).toISOString();
  const safeRecord = stripApiKeySecrets(record);
  if (safeRecord.created_at) safeRecord.key_created_at = safeRecord.created_at;
  return {
    ...safeRecord,
    created_at: createdAt,
    orphaned_at: createdAt,
    purge_after: new Date(now + API_KEY_ORPHAN_RETENTION_MS).toISOString(),
    legacy_account_index: legacyStorageKey,
    orphan_reason: reason
  };
}

function cleanupApiKeyOrphans(apiKeys, currentAccounts, now = Date.now()) {
  const existing = Array.isArray(apiKeys._orphans) ? apiKeys._orphans : [];
  const activeIndexes = new Set(
    (Array.isArray(currentAccounts) ? currentAccounts : []).map(account => String(account.index))
  );
  const retained = [];
  let removed = 0;
  let sanitized = 0;

  for (const record of existing) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      removed += 1;
      continue;
    }
    const createdAtMs = mergeTimestamp(record.orphaned_at || record.created_at);
    const purgeAfterMs = mergeTimestamp(record.purge_after);
    const expiresAtMs = mergeTimestamp(record.expires_at);
    const legacyIndex = String(record.legacy_account_index || '');
    const deletedAccount = record.orphan_reason === 'account_deleted' ||
      (/^\d+$/.test(legacyIndex) && !activeIndexes.has(legacyIndex));
    const expiredKey = expiresAtMs > 0 && expiresAtMs <= now;
    const stale = purgeAfterMs > 0
      ? purgeAfterMs <= now
      : (!createdAtMs || now - createdAtMs >= API_KEY_ORPHAN_RETENTION_MS);
    if (deletedAccount || expiredKey || stale) {
      removed += 1;
      continue;
    }

    const safeRecord = stripApiKeySecrets(record);
    if (!sameJson(safeRecord, record)) sanitized += 1;
    const normalizedCreatedAt = new Date(createdAtMs).toISOString();
    safeRecord.created_at = normalizedCreatedAt;
    safeRecord.orphaned_at = normalizedCreatedAt;
    safeRecord.purge_after = purgeAfterMs > 0
      ? new Date(purgeAfterMs).toISOString()
      : new Date(createdAtMs + API_KEY_ORPHAN_RETENTION_MS).toISOString();
    retained.push(safeRecord);
  }

  const capped = retained.slice(-200);
  removed += retained.length - capped.length;
  if (capped.length > 0) {
    apiKeys._orphans = capped;
  } else {
    delete apiKeys._orphans;
  }
  return { removed, sanitized, retained: capped.length };
}

function migrateLegacyApiKeys(
  apiKeys,
  accountStorageKey,
  legacyStorageKey,
  remoteItems,
  remoteListComplete = false
) {
  const remoteIds = new Set(
    (Array.isArray(remoteItems) ? remoteItems : []).map(getRecordKeyId).filter(Boolean)
  );
  const originalStableRecords = Array.isArray(apiKeys[accountStorageKey])
    ? [...apiKeys[accountStorageKey]]
    : [];
  let stableRecords = originalStableRecords;
  let pruned = 0;
  if (remoteListComplete) {
    const now = Date.now();
    stableRecords = stableRecords.filter(record => {
      const keyId = getRecordKeyId(record);
      const expiresAt = mergeTimestamp(record?.expires_at);
      const keep = Boolean(keyId && remoteIds.has(keyId) && (!expiresAt || expiresAt > now));
      if (!keep) pruned += 1;
      return keep;
    });
  }
  const legacyRecords = Array.isArray(apiKeys[legacyStorageKey]) ? apiKeys[legacyStorageKey] : [];

  if (legacyRecords.length === 0) {
    if (stableRecords.length > 0) {
      apiKeys[accountStorageKey] = stableRecords;
    } else if (pruned > 0) {
      delete apiKeys[accountStorageKey];
    }
    return { stored: stableRecords, migrated: 0, pruned, changed: pruned > 0 };
  }

  const remainingLegacyRecords = [];
  const orphanRecords = [];
  let migrated = 0;
  for (const legacyRecord of legacyRecords) {
    const legacyId = getRecordKeyId(legacyRecord);
    if (!legacyId || !remoteIds.has(legacyId)) {
      if (remoteListComplete) {
        orphanRecords.push(makeApiKeyOrphan(
          legacyRecord,
          legacyStorageKey,
          'remote_key_not_present'
        ));
      } else {
        remainingLegacyRecords.push(legacyRecord);
      }
      continue;
    }

    const existingIndex = stableRecords.findIndex(record => getRecordKeyId(record) === legacyId);
    if (existingIndex === -1) {
      stableRecords.push(legacyRecord);
    } else if (!stableRecords[existingIndex].key && legacyRecord.key) {
      stableRecords[existingIndex] = { ...legacyRecord, ...stableRecords[existingIndex], key: legacyRecord.key };
    }
    migrated += 1;
  }

  if (stableRecords.length > 0) {
    apiKeys[accountStorageKey] = stableRecords;
  } else {
    delete apiKeys[accountStorageKey];
  }
  if (orphanRecords.length > 0) {
    const orphans = Array.isArray(apiKeys._orphans) ? apiKeys._orphans : [];
    apiKeys._orphans = [...orphans, ...orphanRecords].slice(-200);
  }
  if (remainingLegacyRecords.length > 0) {
    apiKeys[legacyStorageKey] = remainingLegacyRecords;
  } else {
    delete apiKeys[legacyStorageKey];
  }
  return {
    stored: stableRecords,
    migrated,
    pruned,
    orphaned: orphanRecords.length,
    changed: migrated > 0 || orphanRecords.length > 0 || pruned > 0
  };
}

function removeStoredKey(apiKeys, storageKey, keyId) {
  const stored = Array.isArray(apiKeys[storageKey]) ? apiKeys[storageKey] : [];
  if (stored.length === 0) return 0;
  const remaining = stored.filter(record => getRecordKeyId(record) !== keyId);
  const removed = stored.length - remaining.length;
  if (removed === 0) return 0;
  if (remaining.length > 0) {
    apiKeys[storageKey] = remaining;
  } else {
    delete apiKeys[storageKey];
  }
  return removed;
}

function removeStoredKeyEverywhere(apiKeys, keyId) {
  let removed = 0;
  for (const storageKey of Object.keys(apiKeys)) {
    if (!Array.isArray(apiKeys[storageKey])) continue;
    removed += removeStoredKey(apiKeys, storageKey, keyId);
  }
  return removed;
}

function quarantineDeletedAccountRecords(apiKeys, currentAccounts) {
  const activeIndexes = new Set((Array.isArray(currentAccounts) ? currentAccounts : []).map(account => String(account.index)));
  let moved = 0;
  for (const storageKey of Object.keys(apiKeys)) {
    if (!/^\d+$/.test(storageKey) || activeIndexes.has(storageKey) || !Array.isArray(apiKeys[storageKey])) continue;
    moved += apiKeys[storageKey].length;
    delete apiKeys[storageKey];
  }
  return moved;
}

function isCompleteApiKey(value) {
  if (typeof value !== 'string') return false;
  const key = value.trim();
  return /^(?:sk|cb|ck)-[A-Za-z0-9_.-]{20,}$/.test(key);
}

function isExplicitApiKeyValue(value) {
  if (typeof value !== 'string') return false;
  const key = value.trim();
  return key.length > 20 && !/\s/.test(key) &&
    !/[\u2022\u2026\u25cf*]/.test(key) && !/\.\.\./.test(key);
}

function extractFullApiKey(keyData) {
  if (!keyData || typeof keyData !== 'object') return '';
  const candidates = [
    keyData.key,
    keyData.full_key,
    keyData.api_key,
    keyData.apiKey,
    keyData.secret_key,
    keyData.secretKey,
    keyData.secret,
    keyData.token
  ];
  // These candidates come from explicit secret fields in the official create
  // response. UI text scraping continues to use the stricter prefix check.
  const fullKey = candidates.find(isExplicitApiKeyValue);
  return fullKey ? fullKey.trim() : '';
}

function parseApiJson(response) {
  try {
    return JSON.parse(response.text);
  } catch (e) {
    return null;
  }
}

function apiPayloadSucceeded(payload) {
  if (!payload || payload.code == null) return true;
  return payload.code === 0 || payload.code === 200 || payload.code === '0' || payload.code === '200';
}

function extractApiKeyItems(payload) {
  const items = payload?.data?.list || payload?.data?.items || payload?.data || [];
  return Array.isArray(items) ? items : null;
}

function extractApiKeyTotal(payload) {
  const candidates = [
    payload?.data?.total,
    payload?.data?.total_count,
    payload?.data?.totalCount,
    payload?.data?.pagination?.total,
    payload?.pagination?.total,
    payload?.total
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function extractHasMore(payload) {
  const candidates = [
    payload?.data?.has_more,
    payload?.data?.hasMore,
    payload?.data?.pagination?.has_more,
    payload?.data?.pagination?.hasMore,
    payload?.pagination?.has_more,
    payload?.pagination?.hasMore
  ];
  for (const candidate of candidates) {
    if (candidate === true || candidate === false) return candidate;
  }
  return null;
}

function withAggregatedApiKeyItems(payload, items) {
  const output = cloneJson(payload);
  if (Array.isArray(output?.data)) {
    output.data = items;
  } else if (Array.isArray(output?.data?.list)) {
    output.data.list = items;
  } else if (Array.isArray(output?.data?.items)) {
    output.data.items = items;
  }
  return output;
}

async function collectApiKeyPages(fetchPage, options = {}) {
  const pageSize = Math.max(1, Number(options.pageSize) || 20);
  const maxPages = Math.max(1, Number(options.maxPages) || 100);
  const allItems = [];
  const seenRecords = new Set();
  const seenPages = new Set();
  let firstPayload = null;
  let lastResponse = null;
  let complete = false;

  for (let page = 1; page <= maxPages; page += 1) {
    const response = page === 1 && options.firstResponse
      ? options.firstResponse
      : await fetchPage(page, pageSize);
    lastResponse = response;
    const parsed = parseApiJson(response);
    if (response.status < 200 || response.status >= 300 || !parsed || !apiPayloadSucceeded(parsed)) {
      return { ok: false, response, payload: parsed, items: allItems, complete: false, pages: page - 1 };
    }
    const pageItems = extractApiKeyItems(parsed);
    if (!pageItems) {
      return { ok: false, response, payload: parsed, items: allItems, complete: false, pages: page - 1 };
    }
    if (!firstPayload) firstPayload = parsed;

    const signature = JSON.stringify(pageItems.map(item => getRecordKeyId(item) || item?.name || item));
    if (page > 1 && seenPages.has(signature)) {
      break;
    }
    seenPages.add(signature);

    for (const item of pageItems) {
      const identity = getRecordKeyId(item) || JSON.stringify(item);
      if (seenRecords.has(identity)) continue;
      seenRecords.add(identity);
      allItems.push(item);
    }

    const total = extractApiKeyTotal(parsed);
    const hasMore = extractHasMore(parsed);
    if (((total === 0 && allItems.length === 0) || (total !== null && total > 0 && allItems.length >= total)) ||
        hasMore === false || pageItems.length < pageSize) {
      complete = true;
      break;
    }
  }

  return {
    ok: true,
    response: lastResponse,
    payload: withAggregatedApiKeyItems(firstPayload, allItems),
    items: allItems,
    complete,
    pages: seenPages.size
  };
}

function deletePayloadSucceeded(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.code != null) return apiPayloadSucceeded(payload);
  return payload.success === true || payload?.data?.success === true || payload?.data?.deleted === true;
}

function isApiKeyStoreError(error) {
  return ['API_KEYS_CORRUPT', 'API_KEYS_INVALID_SHAPE'].includes(String(error?.code || ''));
}

function outputApiKeyStoreFailure(action, error, extra = {}) {
  console.log(JSON.stringify({
    success: false,
    action,
    error: 'Local API key store is damaged; repair api_keys.json before continuing',
    code: String(error?.code || 'API_KEYS_STORAGE_FAILED'),
    ...extra
  }));
}

function outputBearerFailure(action, response, label) {
  const authFailed = isAuthFailureResponse(response);
  console.log(JSON.stringify({
    success: false,
    action,
    error: authFailed ? '授权会话已过期，请重新登录' : `${label}失败（${response.status}）`,
    detail: apiErrorMessage(response)
  }));
}

async function runBearerApiKeyAction(account, targetAccount, action, keyName, keyId, accountStorageKey, legacyStorageKey) {
  const session = getAuthSession(account);
  const apiListUrl = getApiListUrl(session);
  const enterpriseId = getUserEnterpriseId(session);
  log('Using stored WorkBuddy authorization session');

  if (action === 'list') {
    log('Listing API keys via Bearer API...');
    const listing = await collectApiKeyPages(
      (page, pageSize) => bearerApiFetch(account, getApiListUrl(session, page, pageSize)),
      { pageSize: 20 }
    );
    const response = listing.response || { status: 0, text: '' };
    log(`API response status: ${response.status}`);
    const parsed = listing.payload;
    if (!listing.ok) {
      outputBearerFailure('list', response, '读取密钥');
      return;
    }
    if (!parsed) {
      console.log(JSON.stringify({ success: false, action: 'list', error: '密钥接口返回格式异常' }));
      return;
    }

    const items = listing.items;
    const storageResult = mutateApiKeys(apiKeys => {
      const quarantinedCount = quarantineDeletedAccountRecords(apiKeys, accounts);
      const migration = migrateLegacyApiKeys(
        apiKeys,
        accountStorageKey,
        legacyStorageKey,
        items,
        listing.complete
      );
      return { migration, quarantinedCount };
    });
    const { migration, quarantinedCount } = storageResult.value;
    const stored = migration.stored;
    const merged = Array.isArray(items) ? items.map(remoteKey => {
      const remoteId = getRecordKeyId(remoteKey);
      const local = remoteId ? stored.find(item => getRecordKeyId(item) === remoteId) : null;
      return local?.key
        ? { ...remoteKey, full_key: local.key, has_full_key: true }
        : { ...remoteKey, has_full_key: false };
    }) : [];
    log(`Found ${merged.length} API keys`);
    console.log(JSON.stringify({
      success: true,
      action: 'list',
      keys: parsed,
      merged,
      storedCount: stored.length,
      migratedCount: migration.migrated,
      quarantinedCount,
      pages: listing.pages,
      page_complete: listing.complete,
      orphanCleanupCount: storageResult.cleanup.removed
    }));
    return;
  }

  if (action === 'delete') {
    if (!keyId || !/^[A-Za-z0-9._:-]+$/.test(keyId)) {
      console.log(JSON.stringify({ success: false, action: 'delete', error: 'Invalid KEY_ID' }));
      return;
    }
    log(`Deleting API key: ${keyId} via Bearer API...`);
    const response = await bearerApiFetch(
      account,
      `${API_BASE}/console/api/client/v1/api-keys/${encodeURIComponent(keyId)}/delete`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { user_enterprise_id: enterpriseId }
      }
    );
    const parsed = parseApiJson(response);
    if (response.status < 200 || response.status >= 300) {
      outputBearerFailure('delete', response, '删除密钥');
      return;
    }
    let deleteConfirmed = response.status === 204 || deletePayloadSucceeded(parsed);
    if (!deleteConfirmed) {
      const listing = await collectApiKeyPages(
        (page, pageSize) => bearerApiFetch(account, getApiListUrl(session, page, pageSize)),
        { pageSize: 20 }
      );
      deleteConfirmed = listing.ok && listing.complete &&
        !listing.items.some(item => getRecordKeyId(item) === keyId);
    }
    if (!deleteConfirmed) {
      console.log(JSON.stringify({
        success: false,
        action: 'delete',
        error: 'Delete request was not confirmed by the API or a complete follow-up list',
        code: 'DELETE_UNCONFIRMED'
      }));
      return;
    }
    const localRemoved = mutateApiKeys(apiKeys => removeStoredKeyEverywhere(apiKeys, keyId)).value;
    console.log(JSON.stringify({ success: true, action: 'delete', key_id: keyId, local_removed: localRemoved }));
    return;
  }

  if (action === 'create') {
    log(`Creating API key: ${keyName} via Bearer API...`);
    const response = await bearerApiFetch(account, apiListUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { name: keyName, expire_in_days: 365, user_enterprise_id: enterpriseId }
    });
    const parsed = parseApiJson(response);
    if (response.status < 200 || response.status >= 300 || !apiPayloadSucceeded(parsed)) {
      outputBearerFailure('create', response, '创建密钥');
      return;
    }
    if (!parsed) {
      console.log(JSON.stringify({ success: false, action: 'create', error: '创建接口返回格式异常' }));
      return;
    }

    const keyData = parsed.data || parsed;
    const fullKey = extractFullApiKey(keyData);
    const createdKeyId = getRecordKeyId(keyData);
    if (!fullKey) {
      console.log(JSON.stringify({
        success: false,
        action: 'create',
        error: '创建已完成，但响应中缺少一次性完整 API key，请到官网密钥页核对',
        code: 'FULL_KEY_MISSING',
        key_id: createdKeyId || undefined
      }));
      return;
    }

    try {
      mutateApiKeys(apiKeys => {
        if (!Array.isArray(apiKeys[accountStorageKey])) apiKeys[accountStorageKey] = [];
        apiKeys[accountStorageKey].unshift({
          name: keyName,
          key: fullKey,
          key_id: createdKeyId,
          status: keyData.status || 'active',
          expires_at: keyData.expires_at || null,
          created_at: new Date().toISOString()
        });
      });
    } catch (error) {
      if (isApiKeyStoreError(error)) {
        outputApiKeyStoreFailure('create', error, {
          key_id: createdKeyId || undefined,
          full_key: fullKey
        });
        return;
      }
      console.log(JSON.stringify({
        success: false,
        action: 'create',
        error: 'API key 已生成，但本地密钥记录写入失败，请立即保存本次返回的完整 key',
        code: 'FULL_KEY_STORAGE_FAILED',
        key_id: createdKeyId || undefined,
        full_key: fullKey
      }));
      return;
    }
    log('API key created and persisted');
    console.log(JSON.stringify({ success: true, action: 'create', key: parsed, full_key: fullKey }));
    return;
  }

  console.log(JSON.stringify({ success: false, error: `Unsupported KEY_ACTION: ${action}` }));
}

function loadProxyConfig() {
  try {
    return JSON.parse(fs.readFileSync(PROXY_CONFIG_FILE, 'utf-8'));
  } catch (e) {
    return null;
  }
}

function loadAccountEnvironmentProfile(account) {
  try {
    const store = JSON.parse(fs.readFileSync(ACCOUNT_ENVIRONMENTS_FILE, 'utf-8'));
    const profile = store?.accounts?.[String(account)]?.profile;
    return profile && typeof profile === 'object' ? profile : null;
  } catch (e) {
    return null;
  }
}

function log(msg) {
  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const line = `[${timestamp}] ${msg}`;
  console.log(line);
}

async function main() {
  log('=== WorkBuddy API Key Generator (page fetch) ===');

  const targetAccount = process.env.TARGET_ACCOUNT ? parseInt(process.env.TARGET_ACCOUNT) : null;
  if (!targetAccount) {
    console.log(JSON.stringify({ success: false, error: 'TARGET_ACCOUNT not set' }));
    process.exit(1);
  }

  const action = process.env.KEY_ACTION || 'list';
  const keyName = process.env.KEY_NAME || 'WB-Panel-' + new Date().toISOString().slice(0, 10);
  const keyId = (process.env.KEY_ID || '').trim();

  const acc = accounts.find(a => a.index === targetAccount);
  if (!acc) {
    console.log(JSON.stringify({ success: false, error: `Account ${targetAccount} not found` }));
    process.exit(1);
  }

  const accountStorageKey = getAccountStorageKey(acc);
  const legacyStorageKey = String(targetAccount);
  if (!accountStorageKey) {
    console.log(JSON.stringify({
      success: false,
      error: '账号中缺少可用于绑定 API key 的稳定身份，请重新登录后再试'
    }));
    process.exit(1);
  }

  let accountName = acc.userInfo?.name || `Account ${acc.index}`;
  log(`Account ${acc.index}: ${accountName} - Action: ${action}`);

  if (getAuthSession(acc)) {
    try {
      await runBearerApiKeyAction(
        acc,
        targetAccount,
        action,
        keyName,
        keyId,
        accountStorageKey,
        legacyStorageKey
      );
    } catch (error) {
      if (isApiKeyStoreError(error)) {
        outputApiKeyStoreFailure(action, error);
        log('=== API Key Generator Complete ===');
        return;
      }
      log('Bearer API operation failed');
      console.log(JSON.stringify({
        success: false,
        action,
        error: error?.name === 'AbortError' ? '请求超时，请稍后重试' : '授权请求执行失败',
        detail: /^[A-Z0-9_]+$/.test(String(error?.message || '')) ? error.message : 'REQUEST_FAILED'
      }));
    }
    log('=== API Key Generator Complete ===');
    return;
  }

  // 读取代理配置
  const proxyConfig = loadProxyConfig();
  const accountProxy = stealth.getProxyFromEnv();
  const proxy = accountProxy || ((proxyConfig && proxyConfig.enabled && proxyConfig.server) ? proxyConfig : null);
  if (proxy && proxy.server) {
    log(`Using proxy: ${proxy.server}`);
  } else {
    log('No proxy configured (direct connection)');
  }

  // 密钥任务与登录 worker 共用新版 stealth API。账号级 seed 保证多次执行稳定。
  const environmentProfile = stealth.normalizeProfile(loadAccountEnvironmentProfile(targetAccount) || {
    id: `api-key-account-${targetAccount}`,
    seed: (0x48A31C72 ^ targetAccount) >>> 0
  });
  const launchOpts = stealth.getLaunchOptions(proxy, environmentProfile);
  log(`Launch args: ${launchOpts.args.length} flags`);

  let browser = null;
  try {
  browser = await chromium.launch(launchOpts);
  const browserVersion = browser.version();
  log(`User-Agent: ${stealth.buildUserAgent(browserVersion).substring(0, 80)}...`);

  // 使用同一份 profile 生成 Context 参数并注入页面脚本。
  const contextOpts = stealth.getContextOptions(environmentProfile, browserVersion);
  const context = await browser.newContext(contextOpts);

  await stealth.apply(context, environmentProfile, browserVersion);
  log('Stealth scripts injected');

  const playwrightCookies = acc.cookies.map(c => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
    expires: c.expires > 0 ? c.expires : undefined,
    httpOnly: c.httpOnly || false, secure: c.secure || false,
    sameSite: c.sameSite || 'Lax'
  }));
  await context.addCookies(playwrightCookies);
  log(`Loaded ${playwrightCookies.length} cookies for account ${targetAccount}`);

  // ---- 会话有效性检测与控制台初始化 ----
  const page = await context.newPage();
  const apiPath = '/console/api/client/v1/api-keys';
  const initialApiResponsePromise = page.waitForResponse(
    response => response.url().includes(apiPath) && response.request().method() === 'GET',
    { timeout: 30000 }
  ).catch(() => null);
  let sessionValid = false;
  try {
    const resp = await page.goto('https://www.codebuddy.cn/profile/keys', {
      waitUntil: 'networkidle', timeout: 45000
    });
    const currentUrl = page.url();
    if (currentUrl.includes('sso.') || currentUrl.includes('login')) {
      log('WARNING: Redirected to SSO login - session may be expired');
    } else {
      sessionValid = true;
      log('Session OK (page navigation succeeded)');
    }
  } catch (e) {
    log(`Page navigation warning: ${e.message.split('\n')[0]}`);
  }
  // Wait for the console's own first API request. It is sent after the app has
  // completed its session bootstrap; firing our request earlier receives a
  // misleading 401 even with valid cookies.
  const initialApiResponse = await initialApiResponsePromise;
  if (initialApiResponse) {
    log(`Console bootstrap API status: ${initialApiResponse.status()}`);
  } else {
    log('Console bootstrap API request was not observed');
  }

  // A 401/403 from the key management API is often misleading (WAF hiccup,
  // rate limiting, token rotation). Before telling the user to re-login,
  // double-check the session with a cheap probe.
  async function probeSessionAlive() {
    if (sessionValid) return true;
    try {
      const session = getAuthSession(targetAccount);
      const at = String(session?.auth?.accessToken || '').trim();
      if (!at) return false;
      const probe = await fetchText('https://www.codebuddy.cn/auth/realms/copilot/protocol/openid-connect/userinfo', {
        headers: { Authorization: `Bearer ${at}` }
      });
      return probe.status === 200;
    } catch (e) {
      return false;
    }
  }

  async function outputAuthFailure(action, status, detailText) {
    const alive = await probeSessionAlive();
    if (alive) {
      log(`Misleading ${status} from key API but session probe is alive - reporting transient error`);
      console.log(JSON.stringify({
        success: false,
        action,
        error: `上游接口临时返回 ${status}，请稍后重试（会话状态正常）`,
        code: 'UPSTREAM_TRANSIENT_AUTH',
        retriable: true,
        detail: (detailText || '').substring(0, 300)
      }));
    } else {
      log('Authentication failed - session expired');
      console.log(JSON.stringify({
        success: false,
        action,
        error: '会话已过期，请重新登录后再试',
        detail: (detailText || '').substring(0, 300)
      }));
    }
  }

  const API_LIST_URL = buildApiListUrl(PERSONAL_ENTERPRISE_ID, 1, 20);
  const API_HEADERS = {
    'Accept': 'application/json, text/plain, */*',
    'x-client-platform': 'web'
  };

  // The console establishes its authorization context inside the loaded page.
  // APIRequestContext does not reproduce that context for this endpoint, even
  // with the same cookies, and consistently receives 401. Use page fetch so
  // requests follow the exact browser path used by the official console.
  async function pageApiFetch(url, options = {}) {
    return page.evaluate(async ({ url, options }) => {
      try {
        const response = await fetch(url, {
          method: options.method || 'GET',
          headers: options.headers || {},
          body: options.body == null ? undefined : JSON.stringify(options.body),
          credentials: 'include'
        });
        return { status: response.status, text: await response.text() };
      } catch (error) {
        return { status: 0, error: error.message || String(error), text: '' };
      }
    }, { url, options });
  }

  async function collectPageApiKeys(firstResponse = null) {
    return collectApiKeyPages(
      (pageNumber, pageSize) => pageApiFetch(
        buildApiListUrl(PERSONAL_ENTERPRISE_ID, pageNumber, pageSize),
        { headers: API_HEADERS }
      ),
      { pageSize: 20, firstResponse }
    );
  }

  if (action === 'list') {
    log('Listing API keys via authenticated page fetch...');
    try {
      let firstResponse = null;
      if (initialApiResponse && initialApiResponse.status() === 200) {
        firstResponse = {
          status: initialApiResponse.status(),
          text: await initialApiResponse.text()
        };
        log('Reusing the console bootstrap response');
      }
      const listing = await collectPageApiKeys(firstResponse);
      const status = listing.ok ? 200 : (listing.response?.status || 0);
      const text = listing.ok
        ? JSON.stringify(listing.payload)
        : String(listing.response?.text || '');
      log(`API response status: ${status}`);

      if (status === 200) {
        try {
          const parsed = JSON.parse(text);
          const items = listing.items;
          const keyCount = Array.isArray(items) ? items.length : 0;
          log(`Found ${keyCount} API keys`);

          // Merge with locally stored full keys
          const storageResult = mutateApiKeys(apiKeys => {
            const quarantinedCount = quarantineDeletedAccountRecords(apiKeys, accounts);
            const migration = migrateLegacyApiKeys(
              apiKeys,
              accountStorageKey,
              legacyStorageKey,
              items,
              listing.complete
            );
            return { migration, quarantinedCount };
          });
          const { migration, quarantinedCount } = storageResult.value;
          const stored = migration.stored;
          const merged = Array.isArray(items) ? items.map(k => {
            const remoteId = getRecordKeyId(k);
            const local = remoteId
              ? stored.find(s => getRecordKeyId(s) === remoteId)
              : null;
            if (local && local.key) {
              return { ...k, full_key: local.key, has_full_key: true };
            }
            return { ...k, has_full_key: false };
          }) : [];

          console.log(JSON.stringify({
            success: true,
            action: 'list',
            keys: parsed,
            merged: merged,
            storedCount: stored.length,
            migratedCount: migration.migrated,
            quarantinedCount,
            pages: listing.pages,
            page_complete: listing.complete,
            orphanCleanupCount: storageResult.cleanup.removed
          }));
        } catch (e) {
          log(`List processing error: ${e.message}`);
          if (isApiKeyStoreError(e)) {
            outputApiKeyStoreFailure('list', e);
          } else {
            console.log(JSON.stringify({
              success: false,
              action: 'list',
              error: 'API key list response could not be processed',
              code: 'LIST_RESPONSE_INVALID'
            }));
          }
        }
      } else if (status === 401 || status === 403) {
        await outputAuthFailure('list', status, text);
      } else {
        log(`API error: ${text.substring(0, 200)}`);
        console.log(JSON.stringify({ success: false, error: `接口返回 ${status}，请稍后重试`, detail: text.substring(0, 500) }));
      }
    } catch (e) {
      log(`Request error: ${e.message}`);
      console.log(JSON.stringify({ success: false, error: '网络请求失败，请检查网络连接', detail: e.message.split('\n')[0] }));
    }

  } else if (action === 'delete') {
    if (!keyId || !/^[A-Za-z0-9._:-]+$/.test(keyId)) {
      console.log(JSON.stringify({ success: false, action: 'delete', error: 'Invalid KEY_ID' }));
      process.exitCode = 1;
      return;
    }

    log(`Deleting API key: ${keyId} via authenticated page fetch...`);
    try {
      const response = await pageApiFetch(
        `${API_BASE}/console/api/client/v1/api-keys/${encodeURIComponent(keyId)}/delete`,
        {
          method: 'POST',
          headers: { ...API_HEADERS, 'Content-Type': 'application/json' },
          body: { user_enterprise_id: 'personal-edition-user-id' }
        }
      );
      const status = response.status;
      const text = response.text;
      log(`API delete result: ${status}`);

      let deleteConfirmed = status === 204 || deletePayloadSucceeded(parseApiJson(response));
      if (status >= 200 && status < 300 && !deleteConfirmed) {
        const listing = await collectPageApiKeys();
        deleteConfirmed = listing.ok && listing.complete &&
          !listing.items.some(item => getRecordKeyId(item) === keyId);
      }

      if (status >= 200 && status < 300 && deleteConfirmed) {
        const localRemoved = mutateApiKeys(apiKeys => removeStoredKeyEverywhere(apiKeys, keyId)).value;
        console.log(JSON.stringify({
          success: true,
          action: 'delete',
          key_id: keyId,
          local_removed: localRemoved
        }));
      } else if (status >= 200 && status < 300) {
        console.log(JSON.stringify({
          success: false,
          action: 'delete',
          error: 'Delete request was not confirmed by the API or a complete follow-up list',
          code: 'DELETE_UNCONFIRMED'
        }));
      } else if (status === 401 || status === 403) {
        await outputAuthFailure('delete', status, text);
      } else {
        console.log(JSON.stringify({
          success: false,
          action: 'delete',
          error: `删除失败（${status}），请稍后重试`,
          detail: text.substring(0, 500)
        }));
      }
    } catch (e) {
      if (isApiKeyStoreError(e)) {
        outputApiKeyStoreFailure('delete', e);
        return;
      }
      log(`Delete request error: ${e.message}`);
      console.log(JSON.stringify({ success: false, action: 'delete', error: '网络请求失败，请检查网络连接' }));
    }

  } else if (action === 'create') {
    log(`Creating API key: ${keyName} via authenticated page fetch...`);

    const payload = {
      name: keyName,
      expire_in_days: 365,
      user_enterprise_id: 'personal-edition-user-id'
    };

    try {
      const response = await pageApiFetch(API_LIST_URL, {
        method: 'POST',
        headers: { ...API_HEADERS, 'Content-Type': 'application/json' },
        body: payload
      });
      const status = response.status;
      const text = response.text;
      log(`API create result: ${status}`);

      if (status >= 200 && status < 300) {
        try {
          const parsed = JSON.parse(text);
          const keyData = parsed.data || parsed;
          const fullKey = extractFullApiKey(keyData);
          const createdKeyId = getRecordKeyId(keyData);

          if (!fullKey) {
            log('API accepted the create request but did not return a complete one-time key');
            console.log(JSON.stringify({
              success: false,
              action: 'create',
              error: '创建请求已被服务端接受，但响应中缺少一次性完整 API key，请前往官网密钥页面确认后再操作',
              code: 'FULL_KEY_MISSING',
              status: status,
              key_id: createdKeyId || undefined
            }));
          } else {
            let persisted = false;
            try {
              mutateApiKeys(apiKeys => {
                if (!Array.isArray(apiKeys[accountStorageKey])) apiKeys[accountStorageKey] = [];
                apiKeys[accountStorageKey].unshift({
                  name: keyName,
                  key: fullKey,
                  key_id: createdKeyId,
                  status: keyData.status || 'active',
                  expires_at: keyData.expires_at || null,
                  created_at: new Date().toISOString()
                });
              });
              persisted = true;
              log('Full API key persisted locally');
            } catch (storageError) {
              log('Full API key local persistence failed');
              console.log(JSON.stringify({
                success: false,
                action: 'create',
                error: 'API key 已生成，但本地密钥记录写入失败，请立即保存本次返回的完整 key',
                code: isApiKeyStoreError(storageError) ? storageError.code : 'FULL_KEY_STORAGE_FAILED',
                key_id: createdKeyId || undefined,
                full_key: fullKey
              }));
            }

            if (persisted) {
              log('API key created successfully');
              console.log(JSON.stringify({ success: true, action: 'create', key: parsed, full_key: fullKey }));
            }
          }
        } catch (e) {
          log('Create response could not be parsed as JSON');
          console.log(JSON.stringify({
            success: false,
            action: 'create',
            error: '创建接口返回成功状态，但响应格式异常，未取得一次性完整 API key',
            code: 'CREATE_RESPONSE_INVALID',
            status: status
          }));
        }
      } else if (status === 401 || status === 403) {
        await outputAuthFailure('create', status, text);
      } else {
        // API 失败时尝试 UI 降级（仅在页面导航成功时）
        log(`API create failed (${status}), trying UI fallback...`);

        if (!sessionValid) {
          console.log(JSON.stringify({
            success: false,
            action: 'create',
            error: `创建失败（${status}），且页面导航异常，无法使用界面降级`,
            detail: text.substring(0, 500)
          }));
        } else {
          const beforeListing = await collectPageApiKeys();
          const beforeItems = beforeListing.ok ? beforeListing.items : [];
          const beforeIds = new Set(beforeItems.map(getRecordKeyId).filter(Boolean));
          const beforeNamedCount = beforeItems.filter(item => String(item?.name || '') === keyName).length;
          const clickResult = await page.evaluate(() => {
            const buttons = document.querySelectorAll('button, [role="button"], a, span');
            for (const btn of buttons) {
              const text = btn.innerText.trim();
              if (text === '创建密钥' || text === '去创建' || text.includes('创建')) {
                btn.click();
                return { clicked: true, text: text };
              }
            }
            return { clicked: false, buttons: Array.from(buttons).map(b => b.innerText.trim()).filter(t => t && t.length < 30).slice(0, 20) };
          });

          log(`Click result: ${JSON.stringify(clickResult).substring(0, 200)}`);

          if (clickResult.clicked) {
            await stealth.randomDelay(environmentProfile, 1500, 3000);

            const fillResult = await page.evaluate(({ name }) => {
              const inputs = document.querySelectorAll('input[type="text"], input:not([type]), textarea');
              for (const input of inputs) {
                if (input.offsetParent !== null) {
                  const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                  nativeInputValueSetter.call(input, name);
                  input.dispatchEvent(new Event('input', { bubbles: true }));
                  input.dispatchEvent(new Event('change', { bubbles: true }));
                  return { filled: true, placeholder: input.placeholder };
                }
              }
              return { filled: false };
            }, { name: keyName });

            log(`Fill result: ${JSON.stringify(fillResult)}`);
            await stealth.randomDelay(environmentProfile, 300, 800);

            const confirmResult = await page.evaluate(() => {
              const buttons = document.querySelectorAll('button, [role="button"]');
              for (const btn of buttons) {
                const text = btn.innerText.trim();
                if (text === '确定' || text === '确认' || text === 'OK' || text === 'Confirm' ||
                    text === '创建' || text === 'Create' || text === '生成' || text === 'Generate') {
                  btn.click();
                  return { clicked: true, text: text };
                }
              }
              return { clicked: false };
            });

            log(`Confirm result: ${JSON.stringify(confirmResult)}`);
            await stealth.randomDelay(environmentProfile, 2000, 4000);

            // Re-list every page through the authenticated browser context.
            const afterListing = await collectPageApiKeys();
            const newKeys = afterListing.ok ? afterListing.payload : null;

            const keyData = await page.evaluate(() => {
              const body = document.body.innerText;
              const skKeys = body.match(/sk-[a-zA-Z0-9_-]+/g) || [];
              const cbKeys = body.match(/cb-[a-zA-Z0-9_-]+/g) || [];
              const ckKeys = body.match(/ck-[a-zA-Z0-9_.-]+/g) || [];
              const codeEls = document.querySelectorAll('code, pre, [class*="key"], [class*="token"], [class*="secret"]');
              const codeTexts = Array.from(codeEls).map(el => el.textContent.trim()).filter(t => t.length > 10);
              const modal = document.querySelector('[class*="modal"], [class*="dialog"], [class*="drawer"], [class*="popup"]');
              const modalText = modal ? modal.innerText : '';
              return {
                skKeys, cbKeys, ckKeys, codeTexts,
                modalText: modalText.substring(0, 2000),
                pageText: body.substring(0, 3000)
              };
            });

            log(`Extracted: sk=${keyData.skKeys.length}, cb=${keyData.cbKeys.length}, ck=${keyData.ckKeys.length}, code=${keyData.codeTexts.length}`);

            const afterItems = afterListing.ok ? afterListing.items : [];
            const newRemoteRecord = afterItems.find(item => {
              const remoteId = getRecordKeyId(item);
              return remoteId && !beforeIds.has(remoteId) && String(item?.name || '') === keyName;
            }) || (
              afterItems.filter(item => String(item?.name || '') === keyName).length > beforeNamedCount
                ? afterItems.find(item => String(item?.name || '') === keyName)
                : null
            );
            const fallbackConfirmed = fillResult.filled && confirmResult.clicked &&
              beforeListing.ok && beforeListing.complete &&
              afterListing.ok && afterListing.complete && Boolean(newRemoteRecord);
            const fallbackFullKey = [
              ...keyData.skKeys,
              ...keyData.cbKeys,
              ...keyData.ckKeys,
              ...keyData.codeTexts
            ].find(isCompleteApiKey) || '';

            if (!fallbackConfirmed) {
              console.log(JSON.stringify({
                success: false,
                action: 'create',
                error: 'UI fallback did not produce a confirmed new API key record',
                code: 'UI_CREATE_UNCONFIRMED',
                clicked: clickResult.clicked,
                filled: fillResult.filled,
                confirmed: confirmResult.clicked,
                list_complete: Boolean(beforeListing.complete && afterListing.complete)
              }));
            } else if (!fallbackFullKey) {
              console.log(JSON.stringify({
                success: false,
                action: 'create',
                error: 'UI create was confirmed but the one-time complete key was not available',
                code: 'FULL_KEY_MISSING',
                key_id: getRecordKeyId(newRemoteRecord) || undefined
              }));
            } else {
              const createdKeyId = getRecordKeyId(newRemoteRecord);
              try {
                mutateApiKeys(apiKeys => {
                  if (!Array.isArray(apiKeys[accountStorageKey])) apiKeys[accountStorageKey] = [];
                  apiKeys[accountStorageKey].unshift({
                    name: keyName,
                    key: fallbackFullKey,
                    key_id: createdKeyId,
                    status: newRemoteRecord.status || 'active',
                    expires_at: newRemoteRecord.expires_at || null,
                    created_at: new Date().toISOString()
                  });
                });
                console.log(JSON.stringify({
                  success: true,
                  action: 'create',
                  key: newKeys,
                  key_id: createdKeyId,
                  full_key: fallbackFullKey
                }));
              } catch (storageError) {
                outputApiKeyStoreFailure('create', storageError, {
                  key_id: createdKeyId || undefined,
                  full_key: fallbackFullKey
                });
              }
            }
          } else {
            console.log(JSON.stringify({
              success: false,
              action: 'create',
              error: `创建失败（${status}），界面降级也未找到创建入口`,
              detail: text.substring(0, 500),
              buttons: clickResult.buttons
            }));
          }
        }
      }
    } catch (e) {
      log(`Create request error: ${e.message}`);
      console.log(JSON.stringify({ success: false, action: 'create', error: '网络请求失败，请检查网络连接' }));
    }
  }

  // The context started with the complete stored jar, so its current snapshot
  // is authoritative and naturally removes cookies deleted by the browser.
  const currentCookies = await context.cookies();
  if (currentCookies.length > 0) {
    const refreshedCookies = normalizeBrowserCookies(currentCookies);
    if (!sameJson(normalizeBrowserCookies(acc.cookies || []), refreshedCookies)) {
      acc.cookies = refreshedCookies;
      saveAccounts();
      log(`Reconciled ${refreshedCookies.length} current cookies`);
    }
  }

  log('=== API Key Generator Complete ===');
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

if (require.main === module) {
  main().catch(() => {
    console.log(JSON.stringify({
      success: false,
      action: process.env.KEY_ACTION || 'list',
      error: 'API key worker failed unexpectedly',
      code: 'WORKER_FAILED'
    }));
    process.exitCode = 1;
  });
}

module.exports = {
  accounts,
  setAccountBaselines,
  writeAccountsAtomic,
  loadApiKeys,
  mutateApiKeys,
  cleanupApiKeyOrphans,
  stripApiKeySecrets,
  migrateLegacyApiKeys,
  removeStoredKeyEverywhere,
  collectApiKeyPages,
  isCompleteApiKey,
  isExplicitApiKeyValue,
  normalizeBrowserCookies
};
