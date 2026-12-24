const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const COOKIE_FILE = '/data/wb_cookies.json';
const LOG_FILE = '/data/profile_refresh.log';
const LOG_MAX_BYTES = Math.max(256 * 1024, Number(process.env.WB_PROFILE_LOG_MAX_BYTES) || 2 * 1024 * 1024);
const LOG_BACKUP_COUNT = Math.max(1, Math.min(10, Number(process.env.WB_LOG_BACKUP_COUNT) || 3));
const API_BASE = 'https://copilot.tencent.com';
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30000;
const TARGET_ACCOUNT_IDS = new Set(
  String(process.env.WB_PROFILE_ACCOUNT_IDS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .map(value => Number(value))
    .filter(Number.isFinite)
);

const PLAN_CODES = new Map([
  ['TCACA_code_027_0FCGVA6vSa', '旗舰版'],
  ['TCACA_code_026_BaESVICNoi', '高级版'],
  ['TCACA_code_003_FAnt7lcmRT', '专业版'],
  ['TCACA_code_005_maRGyrHhw1', '专业版'],
  ['TCACA_code_002_AkiJS3ZHF5', '专业版'],
  ['TCACA_code_023_4xbGhMrE6q', '青年版'],
  ['TCACA_code_008_cfWoLwvjU4', '体验版'],
  ['TCACA_code_006_DbXS0lrypC', '体验版'],
  ['TCACA_code_001_PqouKr6QWV', '体验版']
]);
const BASE_PLAN_CODES = new Set(PLAN_CODES.keys());

function rotateLogIfNeeded() {
  try {
    if (!fs.existsSync(LOG_FILE) || fs.statSync(LOG_FILE).size < LOG_MAX_BYTES) return;
    const oldest = `${LOG_FILE}.${LOG_BACKUP_COUNT}`;
    try { fs.rmSync(oldest, { force: true }); } catch (e) {}
    for (let index = LOG_BACKUP_COUNT - 1; index >= 1; index--) {
      const source = `${LOG_FILE}.${index}`;
      if (fs.existsSync(source)) fs.renameSync(source, `${LOG_FILE}.${index + 1}`);
    }
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch (e) {}
}

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const line = `[${ts}] ${msg}`;
  console.log(line);
  try {
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) {}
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

function normalizeTimestamp(value) {
  if (value == null || value === '') return null;
  let parsed = Number(value);
  if (!Number.isFinite(parsed)) parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed < 100000000000 ? parsed * 1000 : parsed;
}

function normalizeAuthSession(rawSession) {
  const session = rawSession && typeof rawSession === 'object' ? rawSession : {};
  const rawAuth = session.auth && typeof session.auth === 'object' ? session.auth : {};
  const lastRefreshTime = normalizeTimestamp(rawAuth.lastRefreshTime);
  return {
    source: session.source || 'workbuddy-oauth',
    account: session.account && typeof session.account === 'object' ? session.account : {},
    accounts: Array.isArray(session.accounts) ? session.accounts : [],
    auth: {
      accessToken: String(rawAuth.accessToken || ''),
      refreshToken: String(rawAuth.refreshToken || ''),
      tokenType: String(rawAuth.tokenType || 'Bearer'),
      domain: String(rawAuth.domain || 'copilot.tencent.com'),
      expiresAt: normalizeTimestamp(rawAuth.expiresAt) ||
        (Number(rawAuth.expiresIn) > 0 ? (lastRefreshTime || Date.now()) + Number(rawAuth.expiresIn) * 1000 : null),
      refreshExpiresAt: normalizeTimestamp(rawAuth.refreshExpiresAt) ||
        (Number(rawAuth.refreshExpiresIn) > 0 ? (lastRefreshTime || Date.now()) + Number(rawAuth.refreshExpiresIn) * 1000 : null),
      lastRefreshTime
    }
  };
}

function isBearerAccount(acc) {
  return Boolean(acc?.authSession?.auth?.accessToken || acc?.authSession?.auth?.refreshToken);
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return {};
    const payload = parts[1] + '='.repeat((4 - parts[1].length % 4) % 4);
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (error) {
    return {};
  }
}

function inferredTokenAccountName(acc) {
  const account = acc?.authSession?.account || {};
  const claims = decodeJwtPayload(acc?.authSession?.auth?.accessToken);
  return String(
    account.phoneNumber || account.nickname || account.name || account.uin ||
    claims.preferred_username || claims.nickname || claims.phone_number || ''
  ).trim().slice(0, 80);
}

function updateTokenAccountIdentity(acc) {
  const name = inferredTokenAccountName(acc);
  if (!name) return false;
  acc.authSession = normalizeAuthSession(acc.authSession);
  const account = acc.authSession.account;
  if (!account.nickname && !account.phoneNumber && !account.name && !account.uin) account.nickname = name;
  acc.userInfo = acc.userInfo && typeof acc.userInfo === 'object' ? acc.userInfo : {};
  const currentName = String(acc.userInfo.name || '').trim();
  if (!currentName || /^Account\s+\d+$/i.test(currentName)) acc.userInfo.name = name;
  return currentName !== acc.userInfo.name;
}

function setProfileSync(acc, status, code = '', message = '') {
  acc.profileSync = {
    status,
    code: String(code || ''),
    message: String(message || '').slice(0, 200),
    updatedAt: new Date().toISOString(),
  };
}

function persistProfileFailure(accounts, acc, code, message) {
  setProfileSync(acc, 'error', code, message);
  try { writeAccountsAtomic(accounts); } catch (error) {
    log(`  Profile error save warning: ${error.message}`);
  }
}

// BEGIN ACCOUNT STORE
const ACCOUNT_LOCK_PATH = `${COOKIE_FILE}.lock`;
const ACCOUNT_LOCK_TIMEOUT_MS = Math.max(1000, Number(process.env.WB_ACCOUNT_LOCK_TIMEOUT_MS) || 15000);
const ACCOUNT_LOCK_STALE_MS = Math.max(10000, Number(process.env.WB_ACCOUNT_LOCK_STALE_MS) || 120000);
const ACCOUNT_LOCK_RETRY_MS = 40;
let accountBaselines = new Map();

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sameJson(left, right) {
  if (left === right) return true;
  try { return JSON.stringify(left) === JSON.stringify(right); } catch (e) { return false; }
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

function authSessionChangedSinceBaseline(latest, baseline) {
  const revision = session => isRecord(session) ? [
      session?.account?.uid || '',
      session?.auth?.accessToken || '',
      session?.auth?.refreshToken || '',
      mergeTimestamp(session?.auth?.lastRefreshTime),
    ] : null;
  return !sameJson(revision(latest), revision(baseline));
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
  const authReplaced = authSessionChangedSinceBaseline(latest?.authSession, baseline?.authSession);
  const discardWorkerDerived = authReplaced && (
    !isRecord(latest?.authSession) || latest?.profileSync?.status === 'pending'
  );

  const result = cloneJson(latest);
  for (const [key, workerValue] of Object.entries(worker)) {
    if (key === 'index') continue;
    const baselineValue = baseline[key];
    if (sameJson(workerValue, baselineValue)) continue;
    const latestValue = latest[key];
    if (discardWorkerDerived && ['usageSnapshot', 'profileSync', 'userInfo', 'capturedAt'].includes(key)) continue;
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
    } else if (key === 'profileSync') {
      if (mergeTimestamp(workerValue?.updatedAt) >= mergeTimestamp(latestValue?.updatedAt)) {
        result[key] = cloneJson(workerValue);
      }
    } else if (key === 'capturedAt') {
      if (mergeTimestamp(workerValue) > mergeTimestamp(latestValue)) result[key] = workerValue;
    } else if (isRecord(latestValue) && isRecord(workerValue) && isRecord(baselineValue)) {
      result[key] = mergeChangedRecord(latestValue, workerValue, baselineValue);
    }
  }
  return result;
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function acquireAccountLock() {
  const deadline = Date.now() + ACCOUNT_LOCK_TIMEOUT_MS;
  const owner = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const ownerPath = path.join(ACCOUNT_LOCK_PATH, 'owner');

  while (true) {
    try {
      fs.mkdirSync(ACCOUNT_LOCK_PATH, { mode: 0o700 });
      try {
        fs.writeFileSync(ownerPath, owner, { mode: 0o600 });
      } catch (ownerError) {
        fs.rmSync(ACCOUNT_LOCK_PATH, { recursive: true, force: true });
        throw ownerError;
      }
      return () => {
        try {
          if (fs.readFileSync(ownerPath, 'utf8') === owner) {
            fs.rmSync(ACCOUNT_LOCK_PATH, { recursive: true, force: true });
          }
        } catch (e) {}
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const age = Date.now() - fs.statSync(ACCOUNT_LOCK_PATH).mtimeMs;
        if (age > ACCOUNT_LOCK_STALE_MS) {
          const stalePath = `${ACCOUNT_LOCK_PATH}.stale.${process.pid}.${Date.now()}`;
          try {
            fs.renameSync(ACCOUNT_LOCK_PATH, stalePath);
            fs.rmSync(stalePath, { recursive: true, force: true });
            continue;
          } catch (staleError) {
            if (!['ENOENT', 'EEXIST'].includes(staleError.code)) throw staleError;
          }
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for account store lock: ${ACCOUNT_LOCK_PATH}`);
      sleepSync(ACCOUNT_LOCK_RETRY_MS);
    }
  }
}

function replaceAccountsFile(output) {
  const directory = path.dirname(COOKIE_FILE);
  const tempPath = path.join(directory, `.${path.basename(COOKIE_FILE)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(output, null, 2), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, COOKIE_FILE);
    fs.chmodSync(COOKIE_FILE, 0o600);
    try {
      const dirFd = fs.openSync(directory, 'r');
      fs.fsyncSync(dirFd);
      fs.closeSync(dirFd);
    } catch (e) {}
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (e) {}
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (e) {}
  }
}

function writeAccountsAtomicImpl(data) {
  const releaseLock = acquireAccountLock();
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
    replaceAccountsFile(output);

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

// 保留旧的单函数提取测试兼容性；线上始终调用上面的事务实现。
function writeAccountsAtomic(data) {
  return writeAccountsAtomicImpl(data);
}
// END ACCOUNT STORE

async function requestJson(urlPath, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}${urlPath}`, {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal
    });
    const text = await response.text();
    let payload = {};
    if (text) try { payload = JSON.parse(text); } catch (e) { payload = { msg: text.slice(0, 300) }; }
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}: ${payload.msg || 'request failed'}`);
      error.status = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error(`Request timed out: ${urlPath}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function unwrapBusinessData(payload, label) {
  if (payload && payload.code !== undefined && Number(payload.code) !== 0) {
    throw new Error(`${label} failed (${payload.code}): ${payload.msg || 'unknown error'}`);
  }
  return payload?.data;
}

function buildAuthHeaders(session) {
  const { auth, account } = session;
  const headers = {
    Accept: 'application/json', Authorization: `Bearer ${auth.accessToken}`,
    'Content-Type': 'application/json', 'X-Product': 'SaaS'
  };
  if (account?.uid) headers['X-User-Id'] = account.uid;
  if (account?.enterpriseId) {
    headers['X-Enterprise-Id'] = account.enterpriseId;
    headers['X-Tenant-Id'] = account.enterpriseId;
  }
  if (account?.departmentFullName) headers['X-Department-Info'] = account.departmentFullName;
  if (auth.domain) headers['X-Domain'] = auth.domain;
  return headers;
}

async function ensureFreshAuthSession(acc, force = false) {
  let session = normalizeAuthSession(acc.authSession);
  const now = Date.now();
  const auth = session.auth;
  const needsRefresh = !auth.accessToken ||
    (auth.expiresAt !== null && auth.expiresAt <= now + TOKEN_REFRESH_SKEW_MS);
  if (!force && !needsRefresh) {
    acc.authSession = session;
    return { session, refreshed: false };
  }
  if (!auth.refreshToken) throw new Error('Refresh token is missing');
  if (auth.refreshExpiresAt !== null && auth.refreshExpiresAt <= now) throw new Error('Refresh token has expired');

  const payload = await requestJson('/v2/plugin/auth/token/refresh', {
    method: 'POST',
    headers: {
      ...buildAuthHeaders(session),
      'X-Refresh-Token': auth.refreshToken,
      'X-Auth-Refresh-Source': 'plugin'
    },
    body: {}
  });
  const token = unwrapBusinessData(payload, 'Token refresh');
  if (!token?.accessToken) throw new Error('Token refresh returned no access token');
  const refreshedAt = Date.now();
  session.auth = {
    accessToken: String(token.accessToken),
    refreshToken: String(token.refreshToken || auth.refreshToken),
    tokenType: String(token.tokenType || auth.tokenType || 'Bearer'),
    domain: String(token.domain || auth.domain || 'copilot.tencent.com'),
    expiresAt: normalizeTimestamp(token.expiresAt) ||
      (Number(token.expiresIn) > 0 ? refreshedAt + Number(token.expiresIn) * 1000 : auth.expiresAt),
    refreshExpiresAt: normalizeTimestamp(token.refreshExpiresAt) ||
      (Number(token.refreshExpiresIn) > 0 ? refreshedAt + Number(token.refreshExpiresIn) * 1000 : auth.refreshExpiresAt),
    lastRefreshTime: refreshedAt
  };

  try {
    const listPayload = await requestJson('/v2/plugin/accounts', { headers: buildAuthHeaders(session) });
    const linked = unwrapBusinessData(listPayload, 'Account list')?.accounts;
    if (Array.isArray(linked)) {
      const currentUid = String(session.account?.uid || '');
      const matchingAccount = linked.find(item => String(item?.uid || '') === currentUid);
      if (!currentUid || !matchingAccount) {
        acc.authSession = session;
        const bindingError = new Error('Refreshed account list does not contain the bound account UID');
        bindingError.code = 'BOUND_ACCOUNT_MISSING';
        throw bindingError;
      }
      session.accounts = linked;
      session.account = matchingAccount;
    }
  } catch (error) {
    if (error.code === 'BOUND_ACCOUNT_MISSING') throw error;
    log(`  Account list refresh warning: ${error.message}`);
  }
  acc.authSession = session;
  return { session, refreshed: true };
}

async function bearerPost(acc, urlPath, body = {}) {
  let ensured = await ensureFreshAuthSession(acc);
  try {
    return await requestJson(urlPath, { method: 'POST', headers: buildAuthHeaders(ensured.session), body });
  } catch (error) {
    if (error.status !== 401 && error.status !== 403) throw error;
    if (!ensured.session.auth.refreshToken) {
      const rejected = new Error('Access Token has been rejected; import a current Token');
      rejected.code = 'ACCESS_TOKEN_REJECTED';
      rejected.status = error.status;
      throw rejected;
    }
    ensured = await ensureFreshAuthSession(acc, true);
    return requestJson(urlPath, { method: 'POST', headers: buildAuthHeaders(ensured.session), body });
  }
}

function formatHongKongDateTime(date = new Date()) {
  const values = {};
  for (const part of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(date)) if (part.type !== 'literal') values[part.type] = part.value;
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}:${values.second}`;
}

function formatResourceDateTime(value) {
  const timestamp = normalizeTimestamp(value);
  return timestamp ? formatHongKongDateTime(new Date(timestamp)) : (value ? String(value) : null);
}

function currentCheckinLabel() {
  const values = {};
  for (const part of new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Hong_Kong', month: 'numeric', day: 'numeric'
  }).formatToParts(new Date())) if (part.type !== 'literal') values[part.type] = part.value;
  return `${values.month}月${values.day}日`;
}

function numberOrZero(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function stripTokenFields(value) {
  if (Array.isArray(value)) return value.map(stripTokenFields);
  if (!value || typeof value !== 'object') return value;
  const cleaned = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/token|authorization|cookie/i.test(key)) cleaned[key] = stripTokenFields(item);
  }
  return cleaned;
}

function buildUsageSnapshot(acc, resourceData, checkinStatus) {
  const resources = resourceData?.Response?.Data?.Accounts;
  const list = Array.isArray(resources) ? resources : [];
  const knownBase = list.filter(item => BASE_PLAN_CODES.has(item.PackageCode));
  const currentBase = knownBase.filter(item => Number(item.Status) === 0);
  const base = currentBase.length > 0
    ? currentBase
    : (knownBase.length > 0 ? knownBase : list.filter(item => Number(item.Status) === 0).slice(0, 1));
  const baseSet = new Set(base);
  // 排除已耗尽的历史赠送包，避免把过期额度重复计入面板余额。
  const giftResources = list.filter(item => {
    if (baseSet.has(item)) return false;
    const remaining = numberOrZero(item.CycleCapacityRemainPrecise);
    const expiry = normalizeTimestamp(item.DeductionEndTime || item.ExpiredTime || item.CycleEndTime);
    if (expiry && expiry <= Date.now()) return false;
    return Number(item.Status) === 0 || remaining > 0;
  });
  const credits = base.reduce((sum, item) => {
    const total = numberOrZero(item.CycleCapacitySizePrecise);
    const remaining = numberOrZero(item.CycleCapacityRemainPrecise);
    sum.total += total;
    sum.remaining += remaining;
    sum.used += item.CycleCapacityUsedPrecise == null ? Math.max(0, total - remaining) : numberOrZero(item.CycleCapacityUsedPrecise);
    return sum;
  }, { used: 0, total: 0, remaining: 0 });
  const planResource = base.find(item => PLAN_CODES.has(item.PackageCode)) || base[0] || null;
  const previous = acc.usageSnapshot && typeof acc.usageSnapshot === 'object' ? acc.usageSnapshot : {};
  return {
    updatedAt: new Date().toISOString(),
    plan: PLAN_CODES.get(planResource?.PackageCode) || previous.plan || (acc.authSession?.account?.enterpriseId ? '企业版' : '体验版'),
    credits,
    giftPacks: giftResources.map(item => {
      const total = numberOrZero(item.CycleCapacitySizePrecise);
      const remaining = numberOrZero(item.CycleCapacityRemainPrecise);
      return {
        used: item.CycleCapacityUsedPrecise == null ? Math.max(0, total - remaining) : numberOrZero(item.CycleCapacityUsedPrecise),
        total, remaining, active: Number(item.Status) === 0,
        expiry: formatResourceDateTime(item.DeductionEndTime || item.ExpiredTime || item.CycleEndTime)
      };
    }),
    renewal: formatResourceDateTime(planResource?.CycleEndTime) || previous.renewal || null,
    lastCheckinPage: checkinStatus?.today_checked_in ? currentCheckinLabel() : previous.lastCheckinPage || null,
    checkinStatus: stripTokenFields(checkinStatus || null),
    raw: stripTokenFields(resourceData || null)
  };
}

function userResourceRequestBody() {
  return {
    PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3],
    PackageStartTimeRangeBegin: '2024-12-01 21:25:00',
    PackageStartTimeRangeEnd: formatHongKongDateTime()
  };
}

(async () => {
  if (!fs.existsSync(COOKIE_FILE)) {
    log('ERROR: cookies file not found');
    process.exit(1);
  }

  let allAccounts;
  try {
    allAccounts = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf-8'));
  } catch (e) {
    log('ERROR: failed to parse cookies file: ' + e.message);
    process.exit(1);
  }

  if (!Array.isArray(allAccounts) || allAccounts.length === 0) {
    log('No accounts to refresh');
    process.exit(0);
  }
  setAccountBaselines(allAccounts);
  let accounts = TARGET_ACCOUNT_IDS.size
    ? allAccounts.filter(account => TARGET_ACCOUNT_IDS.has(Number(account.index)))
    : [...allAccounts];
  accounts.sort((left, right) => Number(isBearerAccount(right)) - Number(isBearerAccount(left)));

  if (accounts.length === 0) {
    log('No matching accounts to refresh');
    process.exit(0);
  }

  log(`=== Profile Refresh Start (${accounts.length} accounts${TARGET_ACCOUNT_IDS.size ? ', targeted' : ''}) ===`);

  let browser = null;

  let successCount = 0;
  let failCount = 0;
  let cookiesUpdated = false;

  try {
  for (const acc of accounts) {
    const accountName = acc.userInfo?.name || `Account ${acc.index}`;
    log(`--- Account ${acc.index}: ${accountName} ---`);

    // OAuth token 账号读取官方资源接口，不进入浏览器 Cookie 流程。
    if (isBearerAccount(acc)) {
      updateTokenAccountIdentity(acc);
      try {
        const ensured = await ensureFreshAuthSession(acc);
        if (ensured.refreshed) writeAccountsAtomic(accounts);
        const resourcePayload = await bearerPost(
          acc,
          '/v2/billing/meter/get-user-resource',
          userResourceRequestBody()
        );
        const resourceData = unwrapBusinessData(resourcePayload, 'User resource') || null;
        const statusPayload = await bearerPost(acc, '/v2/billing/meter/checkin-activity-status');
        const checkinStatus = unwrapBusinessData(statusPayload, 'Checkin status') || null;
        acc.usageSnapshot = buildUsageSnapshot(acc, resourceData, checkinStatus);
        acc.capturedAt = new Date().toISOString();
        setProfileSync(acc, 'ready');
        writeAccountsAtomic(accounts);
        successCount++;
        log('  Token usage snapshot updated');
      } catch (error) {
        failCount++;
        const code = error.code || (
          error.status === 401 || error.status === 403 || /Refresh token is missing/i.test(String(error.message || ''))
            ? 'ACCESS_TOKEN_REJECTED'
            : 'PROFILE_REFRESH_FAILED'
        );
        const message = code === 'ACCESS_TOKEN_REJECTED'
          ? 'Access Token 已失效，请重新导入当前 Token'
          : String(error.message || '资料同步失败');
        setProfileSync(acc, 'error', code, message);
        log(`  TOKEN SESSION ERROR: ${error.message}`);
        try { writeAccountsAtomic(accounts); } catch (saveError) {
          log(`  Token session save warning: ${saveError.message}`);
        }
      }
      continue;
    }

    if (!browser) {
      browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });
    }

    const context = await browser.newContext();
    try {
      const playwrightCookies = acc.cookies.map(c => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        expires: c.expires > 0 ? c.expires : undefined,
        httpOnly: c.httpOnly || false,
        secure: c.secure || false,
        sameSite: c.sameSite || 'Lax'
      }));
      await context.addCookies(playwrightCookies);

      const page = await context.newPage();

      // Visit profile page
      try {
        await page.goto('https://www.codebuddy.cn/profile/plans-usage', {
          waitUntil: 'domcontentloaded',
          timeout: 30000
        });
      } catch (e) {
        const reachedProfile = page.url().includes('/profile/plans-usage');
        if (e.name === 'TimeoutError' && reachedProfile) {
          log('  Navigation event timed out after reaching the profile page; continuing content checks');
        } else {
          log(`  Page load warning: ${e.message}`);
          failCount++;
          persistProfileFailure(accounts, acc, 'PROFILE_PAGE_LOAD_FAILED', '资料页面加载失败，请稍后重试');
          await context.close();
          continue;
        }
      }
      await page.waitForTimeout(3000);

      const currentUrl = page.url();
      if (currentUrl.includes('sso.') || currentUrl.includes('login')) {
        log(`  SKIP: redirected to SSO/login (KEYCLOAK_IDENTITY expired)`);
        failCount++;
        persistProfileFailure(accounts, acc, 'COOKIE_SESSION_EXPIRED', 'Cookie 登录状态已失效，请重新登录');
        await context.close();
        continue;
      }

      // The context was seeded with the complete stored jar, so its current
      // snapshot is authoritative and naturally drops deleted/expired cookies.
      const currentCookies = await context.cookies();
      if (currentCookies.length > 0) {
        const refreshedCookies = normalizeBrowserCookies(currentCookies);
        const storedCookies = normalizeBrowserCookies(acc.cookies || []);
        if (!sameJson(refreshedCookies, storedCookies)) {
          acc.cookies = refreshedCookies;
          cookiesUpdated = true;
          log(`  Reconciled ${refreshedCookies.length} current cookies`);
        }
      }

      // Wait for profile content
      try {
        await page.waitForSelector('text=权益赠送包', { timeout: 10000 });
      } catch (e) {
        // Fallback
        await page.waitForTimeout(5000);
      }
      await page.waitForTimeout(1000);

      // Capture pageText with stability check
      let pageText = '';
      try {
        let candidate = '';
        for (let attempt = 0; attempt < 6; attempt++) {
          const current = await page.evaluate(() => document.body ? document.body.innerText : '');
          const usable = current.length >= 50 &&
            !current.includes('加载中') &&
            (current.includes('基础用量') || current.includes('积分'));
          if (usable) {
            if (current === candidate) {
              pageText = current;
              break;
            }
            candidate = current;
          } else {
            candidate = '';
          }
          if (attempt < 5) await page.waitForTimeout(2000);
        }
        if (!pageText && candidate) pageText = candidate;
        if (!pageText) {
          log(`  Profile still loading, skip`);
          failCount++;
          persistProfileFailure(accounts, acc, 'PROFILE_STILL_LOADING', '资料页面仍在加载，请稍后重试');
          await context.close();
          continue;
        }
      } catch (e) {
        log(`  pageText capture error: ${e.message}`);
        failCount++;
        persistProfileFailure(accounts, acc, 'PROFILE_CAPTURE_FAILED', '资料页面读取失败，请稍后重试');
        await context.close();
        continue;
      }

      // Quick sanity check
      if (!pageText.includes('基础用量') && !pageText.includes('积分')) {
        log(`  pageText missing credit markers, skip`);
        failCount++;
        persistProfileFailure(accounts, acc, 'PROFILE_MARKERS_MISSING', '资料页面内容不完整，请稍后重试');
        await context.close();
        continue;
      }

      acc.userInfo = acc.userInfo || {};
      acc.userInfo.pageText = pageText;

      // Re-extract name from pageText if missing or "加载中"
      if (!acc.userInfo.name || acc.userInfo.name === '加载中...') {
        const ptName = pageText.split('\n').find(l =>
          l.trim() &&
          !l.includes('退出') &&
          !l.includes('个人版') &&
          !l.includes('套餐') &&
          !l.includes('加载中') &&
          l.trim().length >= 2 &&
          l.trim().length <= 30
        )?.trim();
        if (ptName) acc.userInfo.name = ptName;
      }

      acc.userInfo.capturedAt = new Date().toISOString();
      setProfileSync(acc, 'ready');
      cookiesUpdated = true;
      successCount++;
      log(`  pageText updated (${pageText.length} chars)`);

      await context.close();
    } catch (e) {
      log(`  ERROR: ${e.message}`);
      failCount++;
      persistProfileFailure(accounts, acc, 'PROFILE_REFRESH_FAILED', String(e.message || '资料同步失败'));
      try { await context.close(); } catch (e2) {}
    }
  }
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (error) {
        failCount++;
        log(`ERROR: failed to close browser: ${error.message}`);
      }
    }
  }

  if (cookiesUpdated) {
    try {
      writeAccountsAtomic(accounts);
      log(`Cookies and profile data saved to ${COOKIE_FILE}`);
    } catch (e) {
      failCount++;
      log(`ERROR: failed to save cookies: ${e.message}`);
    }
  }

  log(`=== Summary: ${successCount} ok, ${failCount} fail ===`);
  process.exitCode = failCount > 0 ? 1 : 0;
})().catch(error => {
  try {
    log(`FATAL PROFILE REFRESH ERROR: ${error.message}`);
    log('=== Summary: 0 ok, 1 fail ===');
  } catch (logError) {
    console.error(`FATAL PROFILE REFRESH ERROR: ${error.message}`);
  }
  process.exitCode = 1;
});
