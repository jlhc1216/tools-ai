const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const COOKIE_FILE = '/data/wb_cookies.json';
const LOG_FILE = '/data/wb_checkin.log';
const LOG_MAX_BYTES = Math.max(256 * 1024, Number(process.env.WB_LOG_MAX_BYTES) || 4 * 1024 * 1024);
const LOG_BACKUP_COUNT = Math.max(1, Math.min(10, Number(process.env.WB_LOG_BACKUP_COUNT) || 3));
let accounts = [];
const API_BASE = 'https://copilot.tencent.com';
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30000;

const COMMODITY_CODES = {
  free: 'TCACA_code_001_PqouKr6QWV',
  proMon: 'TCACA_code_002_AkiJS3ZHF5',
  proYear: 'TCACA_code_003_FAnt7lcmRT',
  proMonPlus: 'TCACA_code_005_maRGyrHhw1',
  gift: 'TCACA_code_006_DbXS0lrypC',
  activity: 'TCACA_code_007_nzdH5h4Nl0',
  freeMon: 'TCACA_code_008_cfWoLwvjU4',
  extra: 'TCACA_code_009_0XmEQc2xOf',
  youth: 'TCACA_code_023_4xbGhMrE6q',
  advanced: 'TCACA_code_026_BaESVICNoi',
  flagship: 'TCACA_code_027_0FCGVA6vSa',
  bonus28: 'TCACA_code_028_NtpWi0jzXs',
  bonus29: 'TCACA_code_029_6wCGEWquYy',
  bonus30: 'TCACA_code_030_BjSt89qTvr'
};

const BASE_PLAN_CODES = new Set([
  COMMODITY_CODES.free,
  COMMODITY_CODES.proMon,
  COMMODITY_CODES.proMonPlus,
  COMMODITY_CODES.proYear,
  COMMODITY_CODES.freeMon,
  COMMODITY_CODES.gift,
  COMMODITY_CODES.youth,
  COMMODITY_CODES.advanced,
  COMMODITY_CODES.flagship
]);

const PLAN_PRIORITY = [
  COMMODITY_CODES.flagship,
  COMMODITY_CODES.advanced,
  COMMODITY_CODES.proYear,
  COMMODITY_CODES.proMonPlus,
  COMMODITY_CODES.proMon,
  COMMODITY_CODES.youth,
  COMMODITY_CODES.freeMon,
  COMMODITY_CODES.gift,
  COMMODITY_CODES.free
];

const PLAN_NAMES = new Map([
  [COMMODITY_CODES.flagship, '旗舰版'],
  [COMMODITY_CODES.advanced, '高级版'],
  [COMMODITY_CODES.proYear, '专业版'],
  [COMMODITY_CODES.proMonPlus, '专业版'],
  [COMMODITY_CODES.proMon, '专业版'],
  [COMMODITY_CODES.youth, '青年版'],
  [COMMODITY_CODES.freeMon, '体验版'],
  [COMMODITY_CODES.gift, '体验版'],
  [COMMODITY_CODES.free, '体验版']
]);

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
  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
  const line = `[${timestamp}] ${msg}`;
  console.log(line);
  try {
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) {}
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
  const expiresAt = normalizeTimestamp(rawAuth.expiresAt) ||
    (Number(rawAuth.expiresIn) > 0
      ? (lastRefreshTime || Date.now()) + Number(rawAuth.expiresIn) * 1000
      : null);
  const refreshExpiresAt = normalizeTimestamp(rawAuth.refreshExpiresAt) ||
    (Number(rawAuth.refreshExpiresIn) > 0
      ? (lastRefreshTime || Date.now()) + Number(rawAuth.refreshExpiresIn) * 1000
      : null);

  return {
    source: session.source || 'workbuddy-oauth',
    account: session.account && typeof session.account === 'object' ? session.account : {},
    accounts: Array.isArray(session.accounts) ? session.accounts : [],
    auth: {
      accessToken: String(rawAuth.accessToken || ''),
      refreshToken: String(rawAuth.refreshToken || ''),
      tokenType: String(rawAuth.tokenType || 'Bearer'),
      domain: String(rawAuth.domain || 'copilot.tencent.com'),
      expiresAt,
      refreshExpiresAt,
      lastRefreshTime
    }
  };
}

function isBearerAccount(acc) {
  const auth = acc?.authSession?.auth;
  return Boolean(auth?.accessToken || auth?.refreshToken);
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
  const tempPath = path.join(
    directory,
    `.${path.basename(COOKIE_FILE)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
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
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) {}
    }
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
    if (text) {
      try { payload = JSON.parse(text); } catch (e) { payload = { msg: text.slice(0, 300) }; }
    }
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
    Accept: 'application/json',
    Authorization: `Bearer ${auth.accessToken}`,
    'Content-Type': 'application/json',
    'X-Product': 'SaaS'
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

async function refreshAccountList(session) {
  const payload = await requestJson('/v2/plugin/accounts', {
    headers: buildAuthHeaders(session)
  });
  const data = unwrapBusinessData(payload, 'Account list');
  return Array.isArray(data?.accounts) ? data.accounts : [];
}

async function ensureFreshAuthSession(acc, force = false) {
  let session = normalizeAuthSession(acc.authSession);
  const now = Date.now();
  const { auth } = session;
  const accessExpiredSoon = !auth.accessToken ||
    (auth.expiresAt !== null && auth.expiresAt <= now + TOKEN_REFRESH_SKEW_MS);

  if (!force && !accessExpiredSoon) {
    acc.authSession = session;
    return { session, refreshed: false };
  }
  if (!auth.refreshToken) throw new Error('Refresh token is missing');
  if (auth.refreshExpiresAt !== null && auth.refreshExpiresAt <= now) {
    throw new Error('Refresh token has expired');
  }

  const refreshHeaders = {
    ...buildAuthHeaders(session),
    'X-Refresh-Token': auth.refreshToken,
    'X-Auth-Refresh-Source': 'plugin'
  };
  const payload = await requestJson('/v2/plugin/auth/token/refresh', {
    method: 'POST',
    headers: refreshHeaders,
    body: {}
  });
  const nextToken = unwrapBusinessData(payload, 'Token refresh');
  if (!nextToken?.accessToken) throw new Error('Token refresh returned no access token');

  const refreshedAt = Date.now();
  const nextExpiresAt = normalizeTimestamp(nextToken.expiresAt) ||
    (Number(nextToken.expiresIn) > 0
      ? refreshedAt + Number(nextToken.expiresIn) * 1000
      : auth.expiresAt);
  const nextRefreshExpiresAt = normalizeTimestamp(nextToken.refreshExpiresAt) ||
    (Number(nextToken.refreshExpiresIn) > 0
      ? refreshedAt + Number(nextToken.refreshExpiresIn) * 1000
      : auth.refreshExpiresAt);

  session = {
    ...session,
    auth: {
      accessToken: String(nextToken.accessToken),
      refreshToken: String(nextToken.refreshToken || auth.refreshToken),
      tokenType: String(nextToken.tokenType || auth.tokenType || 'Bearer'),
      domain: String(nextToken.domain || auth.domain || 'copilot.tencent.com'),
      expiresAt: nextExpiresAt,
      refreshExpiresAt: nextRefreshExpiresAt,
      lastRefreshTime: refreshedAt
    }
  };

  try {
    const linkedAccounts = await refreshAccountList(session);
    const currentUid = String(session.account?.uid || '');
    const matchingAccount = linkedAccounts.find(item => String(item?.uid || '') === currentUid);
    if (!currentUid || !matchingAccount) {
      acc.authSession = session;
      const bindingError = new Error('Refreshed account list does not contain the bound account UID');
      bindingError.code = 'BOUND_ACCOUNT_MISSING';
      throw bindingError;
    }
    session.accounts = linkedAccounts;
    session.account = matchingAccount;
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
    return await requestJson(urlPath, {
      method: 'POST',
      headers: buildAuthHeaders(ensured.session),
      body
    });
  } catch (error) {
    if (error.status !== 401 && error.status !== 403) throw error;
    ensured = await ensureFreshAuthSession(acc, true);
    return await requestJson(urlPath, {
      method: 'POST',
      headers: buildAuthHeaders(ensured.session),
      body
    });
  }
}

function formatHongKongDateTime(date = new Date()) {
  const values = {};
  for (const part of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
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
  }).formatToParts(new Date())) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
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
    if (/token|authorization|cookie/i.test(key)) continue;
    cleaned[key] = stripTokenFields(item);
  }
  return cleaned;
}

function buildUsageSnapshot(acc, resourceData, checkinStatus) {
  const resources = resourceData?.Response?.Data?.Accounts;
  const list = Array.isArray(resources) ? resources : [];
  const knownBase = list.filter(item => BASE_PLAN_CODES.has(item.PackageCode));
  const currentBase = knownBase.filter(item => Number(item.Status) === 0);
  const baseResources = currentBase.length > 0
    ? currentBase
    : (knownBase.length > 0 ? knownBase : list.filter(item => Number(item.Status) === 0).slice(0, 1));
  const baseSet = new Set(baseResources);
  // 接口会返回已耗尽的历史赠送包；只展示当前有效或仍有余额的权益。
  const giftResources = list.filter(item => {
    if (baseSet.has(item)) return false;
    const remaining = numberOrZero(item.CycleCapacityRemainPrecise);
    const expiry = normalizeTimestamp(item.DeductionEndTime || item.ExpiredTime || item.CycleEndTime);
    if (expiry && expiry <= Date.now()) return false;
    return Number(item.Status) === 0 || remaining > 0;
  });
  const totals = baseResources.reduce((result, item) => {
    const total = numberOrZero(item.CycleCapacitySizePrecise);
    const remaining = numberOrZero(item.CycleCapacityRemainPrecise);
    const usedValue = item.CycleCapacityUsedPrecise == null
      ? Math.max(0, total - remaining)
      : numberOrZero(item.CycleCapacityUsedPrecise);
    result.total += total;
    result.remaining += remaining;
    result.used += usedValue;
    return result;
  }, { used: 0, total: 0, remaining: 0 });

  let planResource = null;
  for (const code of PLAN_PRIORITY) {
    planResource = baseResources.find(item => item.PackageCode === code);
    if (planResource) break;
  }
  if (!planResource) planResource = baseResources[0] || null;
  const fallbackPlan = acc.authSession?.account?.enterpriseId ? '企业版' : '体验版';
  const previousSnapshot = acc.usageSnapshot && typeof acc.usageSnapshot === 'object'
    ? acc.usageSnapshot
    : {};

  return {
    updatedAt: new Date().toISOString(),
    plan: PLAN_NAMES.get(planResource?.PackageCode) || previousSnapshot.plan || fallbackPlan,
    credits: totals,
    giftPacks: giftResources.map(item => {
      const total = numberOrZero(item.CycleCapacitySizePrecise);
      const remaining = numberOrZero(item.CycleCapacityRemainPrecise);
      return {
        used: item.CycleCapacityUsedPrecise == null
          ? Math.max(0, total - remaining)
          : numberOrZero(item.CycleCapacityUsedPrecise),
        total,
        remaining,
        active: Number(item.Status) === 0,
        expiry: formatResourceDateTime(item.DeductionEndTime || item.ExpiredTime || item.CycleEndTime)
      };
    }),
    renewal: formatResourceDateTime(planResource?.CycleEndTime) || previousSnapshot.renewal || null,
    lastCheckinPage: checkinStatus?.today_checked_in
      ? currentCheckinLabel()
      : previousSnapshot.lastCheckinPage || null,
    checkinStatus: stripTokenFields(checkinStatus || null),
    raw: stripTokenFields(resourceData || null)
  };
}

function userResourceRequestBody() {
  return {
    PageNumber: 1,
    PageSize: 100,
    ProductCode: 'p_tcaca',
    Status: [0, 3],
    PackageStartTimeRangeBegin: '2024-12-01 21:25:00',
    PackageStartTimeRangeEnd: formatHongKongDateTime()
  };
}

(async () => {
  log('=== WorkBuddy Daily Checkin Start ===');
  accounts = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf-8'));
  if (!Array.isArray(accounts)) throw new Error('Account store must contain a JSON array');
  setAccountBaselines(accounts);

  const targetAccount = process.env.TARGET_ACCOUNT ? parseInt(process.env.TARGET_ACCOUNT) : null;
  if (targetAccount) {
    log("Target account: " + targetAccount);
  }

  let successCount = 0;
  let alreadyCount = 0;
  let failCount = 0;
  let cookiesUpdated = false;
  const results = [];

  let browser = null;

  for (const acc of accounts) {
    if (targetAccount !== null && acc.index !== targetAccount) {
      continue;
    }

    // Use stored name; only try pageText if stored name is missing or "加载中..."
    let accountName = acc.userInfo?.name || `Account ${acc.index}`;
    if (accountName === '加载中...' || !accountName) {
      const ptName = acc.userInfo?.pageText?.split('\n').find(l => l.trim() && !l.includes('退出') && !l.includes('个人版') && !l.includes('套餐') && !l.includes('加载中') && l.trim().length >= 2 && l.trim().length <= 30)?.trim();
      if (ptName) accountName = ptName;
    }
    log('');
    log(`--- Account ${acc.index}: ${accountName} ---`);

    // OAuth token 账号直接调用官方 API，不启动 Playwright。
    if (isBearerAccount(acc)) {
      let statusData = null;
      try {
        const ensured = await ensureFreshAuthSession(acc);
        if (ensured.refreshed) writeAccountsAtomic(accounts);

        const statusPayload = await bearerPost(acc, '/v2/billing/meter/checkin-activity-status');
        statusData = unwrapBusinessData(statusPayload, 'Checkin status') || {};

        if (statusData.today_checked_in) {
          const credit = numberOrZero(statusData.daily_credit || statusData.today_credit);
          alreadyCount++;
          results.push({
            account: acc.index,
            name: accountName,
            status: 'already',
            streak: statusData.streak_days,
            credit
          });
          log(`  Already checked in today. Streak: ${statusData.streak_days || 0} days, Credit: ${credit}`);
        } else if (statusData.active === false) {
          failCount++;
          results.push({ account: acc.index, name: accountName, status: 'fail', message: 'Checkin activity is inactive' });
          log('  CHECKIN FAILED: activity is inactive');
        } else {
          const claimPayload = await bearerPost(acc, '/v2/billing/meter/daily-checkin');
          if (Number(claimPayload?.code) === 0) {
            const claimData = claimPayload.data || {};
            const credit = numberOrZero(claimData.credit || claimData.today_credit || statusData.daily_credit);
            const streak = numberOrZero(claimData.streak_days || statusData.streak_days);
            successCount++;
            results.push({ account: acc.index, name: accountName, status: 'success', credit, streak });
            log(`  SUCCESS! +${credit} credits, streak: ${streak} days`);
          } else {
            const message = claimPayload?.msg || `Checkin failed (${claimPayload?.code ?? 'unknown'})`;
            if (/already|已签到/i.test(message)) {
              alreadyCount++;
              results.push({ account: acc.index, name: accountName, status: 'already', message });
              log('  Already checked in today (API confirmed)');
            } else {
              failCount++;
              results.push({ account: acc.index, name: accountName, status: 'fail', message });
              log(`  CHECKIN FAILED: ${message}`);
            }
          }

          try {
            const latestStatusPayload = await bearerPost(acc, '/v2/billing/meter/checkin-activity-status');
            statusData = unwrapBusinessData(latestStatusPayload, 'Checkin status') || statusData;
          } catch (error) {
            log(`  Checkin status refresh warning: ${error.message}`);
          }
        }

        let resourceData = null;
        try {
          const resourcePayload = await bearerPost(
            acc,
            '/v2/billing/meter/get-user-resource',
            userResourceRequestBody()
          );
          resourceData = unwrapBusinessData(resourcePayload, 'User resource') || null;
        } catch (error) {
          log(`  Usage refresh warning: ${error.message}`);
        }
        acc.usageSnapshot = buildUsageSnapshot(acc, resourceData, statusData);
        acc.capturedAt = new Date().toISOString();
        writeAccountsAtomic(accounts);
      } catch (error) {
        failCount++;
        results.push({ account: acc.index, name: accountName, status: 'auth_failed', message: error.message });
        log(`  TOKEN SESSION ERROR: ${error.message}`);
        try { writeAccountsAtomic(accounts); } catch (saveError) {
          log(`  Token session save warning: ${saveError.message}`);
        }
      }
      continue;
    }

    let context = null;
    try {
      if (!browser) {
        browser = await chromium.launch({
          headless: true,
          args: ['--no-sandbox', '--disable-setuid-sandbox']
        });
      }

      context = await browser.newContext();

      // Add cookies
      const playwrightCookies = (acc.cookies || []).map(c => ({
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

    // Step 1: Visit authenticated page to trigger SSO re-auth if session expired
      log(`  Visiting profile page (triggers SSO refresh if needed)...`);
      try {
        await page.goto('https://www.codebuddy.cn/profile/plans-usage', {
          waitUntil: 'domcontentloaded',
          timeout: 30000
        });
        await page.waitForTimeout(3000);

        const currentUrl = page.url();
        if (currentUrl.includes('sso.') || currentUrl.includes('login')) {
          log(`  WARNING: Redirected to SSO login - KEYCLOAK_IDENTITY may have expired`);
          log(`  Current URL: ${currentUrl}`);
          failCount++;
          results.push({ account: acc.index, name: accountName, status: 'auth_expired', message: 'SSO re-auth failed - need manual re-login' });
          continue;
        }
        log(`  Session OK (URL: ${currentUrl.substring(0, 50)}...)`);
      } catch (e) {
        failCount++;
        results.push({ account: acc.index, name: accountName, status: 'page_load_failed', message: e.message });
        log(`  CHECKIN FAILED: profile page load error: ${e.message}`);
        continue;
      }

      // Step 2: Collect refreshed cookies
      const currentCookies = await context.cookies();
      if (currentCookies.length > 0) {
        const oldSession = (acc.cookies || []).find(c => c.name === 'session');
        const newSession = currentCookies.find(c => c.name === 'session' && c.domain.includes('codebuddy'));
        if (newSession && oldSession && newSession.value !== oldSession.value) {
          log(`  Session cookie refreshed (auto-renewed via SSO)`);
        }
        const normalizedCookies = currentCookies.map(c => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite,
        expires: c.expires
        }));
        if (!sameJson(normalizedCookies, acc.cookies || [])) cookiesUpdated = true;
        acc.cookies = normalizedCookies;
      }

    // Step 3: Check checkin status
      const statusResult = await page.evaluate(async () => {
      try {
        const resp = await fetch('https://www.codebuddy.cn/billing/meter/checkin-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          credentials: 'include'
        });
        return await resp.json();
      } catch(e) {
        return { error: e.message };
      }
      });

      if (statusResult.error) {
        log(`  checkin-status ERROR: ${statusResult.error}`);
        failCount++;
        results.push({ account: acc.index, name: accountName, status: 'error', message: statusResult.error });
        continue;
      }

      const alreadyCheckedIn = statusResult.data?.today_checked_in;
      const dailyCredit = statusResult.data?.daily_credit || 0;

      if (alreadyCheckedIn) {
      log(`  Already checked in today. Streak: ${statusResult.data?.streak_days} days, Credit: ${dailyCredit}`);
      alreadyCount++;
      results.push({ account: acc.index, name: accountName, status: 'already', streak: statusResult.data?.streak_days, credit: dailyCredit });
      } else {
      // Step 4: Perform daily checkin
      const checkinResult = await page.evaluate(async () => {
        try {
          const resp = await fetch('https://www.codebuddy.cn/billing/meter/daily-checkin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
            credentials: 'include'
          });
          return await resp.json();
        } catch(e) {
          return { error: e.message };
        }
      });

      if (checkinResult.error) {
        log(`  daily-checkin ERROR: ${checkinResult.error}`);
        failCount++;
        results.push({ account: acc.index, name: accountName, status: 'error', message: checkinResult.error });
      } else if (checkinResult.code === 0) {
        const credit = checkinResult.data?.credit || 0;
        const streak = checkinResult.data?.streak_days || 0;
        log(`  SUCCESS! +${credit} credits, streak: ${streak} days`);
        successCount++;
        results.push({ account: acc.index, name: accountName, status: 'success', credit, streak });
      } else {
        const msg = checkinResult.msg || JSON.stringify(checkinResult);
        if (msg.includes('已签到') || msg.includes('already')) {
          log(`  Already checked in today (API confirmed)`);
          alreadyCount++;
          results.push({ account: acc.index, name: accountName, status: 'already', message: msg });
        } else {
          log(`  CHECKIN FAILED: ${msg}`);
          failCount++;
          results.push({ account: acc.index, name: accountName, status: 'fail', message: msg });
        }
      }
      }

    // Step 5: Re-visit profile page to capture FRESH pageText (after checkin)
    // This ensures gift pack data reflects the current state
      try {
      await page.goto('https://www.codebuddy.cn/profile/plans-usage', {
        waitUntil: 'domcontentloaded',
        timeout: 15000
      });
      // Wait for the page to fully load - look for key content
      try {
        await page.waitForSelector('text=权益赠送包', { timeout: 10000 });
      } catch(e) {
        // Fallback: wait for network idle
        await page.waitForTimeout(5000);
      }
      // Extra wait for dynamic content
      await page.waitForTimeout(1000);
      const pageText = await page.evaluate(() => document.body.innerText);
      if (pageText.length < 50 || pageText.includes('加载中')) {
        // Page not fully loaded, retry
        log(`  Page not fully loaded, retrying...`);
        await page.waitForTimeout(5000);
        const retryText = await page.evaluate(() => document.body.innerText);
        if (retryText.length > pageText.length && !retryText.includes('加载中')) {
          acc.userInfo = acc.userInfo || {};
          acc.userInfo.pageText = retryText;
          const ptName = retryText.split('\n').find(l => l.trim() && !l.includes('退出') && !l.includes('个人版') && !l.includes('套餐') && !l.includes('加载中') && l.trim().length >= 2 && l.trim().length <= 30)?.trim();
          if (ptName) acc.userInfo.name = ptName;
          acc.userInfo.capturedAt = new Date().toISOString();
          cookiesUpdated = true;
          log(`  Profile data refreshed (pageText updated on retry, ${retryText.length} chars)`);
        } else {
          log(`  Profile refresh: page still loading, kept old data`);
        }
      } else {
        acc.userInfo = acc.userInfo || {};
        acc.userInfo.pageText = pageText;
        const ptName = pageText.split('\n').find(l => l.trim() && !l.includes('退出') && !l.includes('个人版') && !l.includes('套餐') && !l.includes('加载中') && l.trim().length >= 2 && l.trim().length <= 30)?.trim();
        if (ptName) acc.userInfo.name = ptName;
        acc.userInfo.capturedAt = new Date().toISOString();
        cookiesUpdated = true;
        log(`  Profile data refreshed (pageText updated, ${pageText.length} chars)`);
      }
      } catch(e) {
        log(`  Profile refresh warning: ${e.message}`);
      }
    } catch (error) {
      failCount++;
      results.push({ account: acc.index, name: accountName, status: 'error', message: error.message });
      log(`  COOKIE ACCOUNT ERROR: ${error.message}`);
    } finally {
      if (context) {
        try { await context.close(); } catch (closeError) {
          log(`  Context close warning: ${closeError.message}`);
        }
      }
    }
  }

  if (browser) {
    try {
      await browser.close();
    } catch (error) {
      failCount++;
      results.push({ account: 'worker', name: 'browser', status: 'error', message: error.message });
      log(`Browser close warning: ${error.message}`);
    }
  }

  // Step 6: Save updated cookies and pageText back to file
  if (cookiesUpdated || targetAccount !== null) {
    try {
      writeAccountsAtomic(accounts);
      log(`Cookies and profile data saved to ${COOKIE_FILE}`);
    } catch (error) {
      failCount++;
      results.push({ account: 'worker', name: 'account-store', status: 'error', message: error.message });
      log(`ERROR: failed to save cookies and profile data: ${error.message}`);
    }
  }

  // Summary
  log(`\n=== Summary: ${successCount} new, ${alreadyCount} already, ${failCount} fail ===`);
  for (const r of results) {
    const detail = r.credit ? `+${r.credit}` : r.message || r.status;
    log(`  Account ${r.account} (${r.name}): ${r.status} - ${detail}`);
  }
  log('=== Checkin Complete ===\n');

  if (failCount > 0) process.exitCode = 1;
})().catch(error => {
  try {
    log(`FATAL WORKER ERROR: ${error.message}`);
    log(`\n=== Summary: 0 new, 0 already, 1 fail ===`);
    log(`  Account worker (batch): error - ${error.message}`);
    log('=== Checkin Complete ===\n');
  } catch (logError) {
    console.error(`FATAL WORKER ERROR: ${error.message}`);
  }
  process.exitCode = 1;
});
