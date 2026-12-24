const { chromium, request } = require('playwright');
const fs = require('fs');
const path = require('path');
const stealth = require('./stealth');

const COOKIE_FILE = process.env.WB_COOKIE_FILE || '/data/wb_cookies.json';
const PROXY_CONFIG_FILE = process.env.WB_PROXY_CONFIG_FILE || '/data/proxy_config.json';
const ACCOUNT_ENVIRONMENTS_FILE = process.env.WB_ACCOUNT_ENVIRONMENTS_FILE || '/data/account_environments.json';
const ACCOUNT_SEQUENCE_FILE = process.env.WB_ACCOUNT_SEQUENCE_FILE || '/data/account_sequence.json';
const ACCOUNT_LOCK_PATH = `${COOKIE_FILE}.lock`;
const STORE_LOCK_TIMEOUT_MS = 15000;
const STORE_LOCK_STALE_MS = 120000;
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 30 * 1000;
const TOKEN_AUTH_HOSTS = new Set(['copilot.tencent.com', 'www.codebuddy.cn', 'codebuddy.cn']);
const DEFAULT_TOKEN_DOMAIN = 'copilot.tencent.com';

// Deep link schemes to capture
const DEEP_LINK_SCHEMES = ['workbuddy://', 'codebuddy://'];

function isDeepLink(url) {
  if (!url || typeof url !== 'string') return false;
  return DEEP_LINK_SCHEMES.some(scheme => url.startsWith(scheme));
}

function safeUrlLabel(value) {
  if (!value || typeof value !== 'string') return '';
  if (isDeepLink(value)) return value.split(':', 1)[0] + '://[redacted]';
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch (e) {
    return '[invalid URL]';
  }
}

function safeProxyLabel(proxy) {
  const value = String(proxy?.server || '');
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}`;
  } catch (error) {
    return value.replace(/\/\/[^/@\s]+@/, '//[redacted]@');
  }
}

function safeErrorDetail(value) {
  return String(value || '')
    .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/(?:access|refresh)[_-]?token\s*[:=]\s*[^\s,;]+/gi, 'token=[redacted]')
    .replace(/[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/g, '[redacted-token]')
    .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
    .substring(0, 300);
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function acquireAccountLock() {
  const deadline = Date.now() + STORE_LOCK_TIMEOUT_MS;
  const owner = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const ownerPath = path.join(ACCOUNT_LOCK_PATH, 'owner');
  while (true) {
    try {
      fs.mkdirSync(ACCOUNT_LOCK_PATH, { mode: 0o700 });
      fs.writeFileSync(ownerPath, owner, { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          if (fs.readFileSync(ownerPath, 'utf8') === owner) {
            fs.rmSync(ACCOUNT_LOCK_PATH, { recursive: true, force: true });
          }
        } catch (e) {}
      };
    } catch (error) {
      if (error.code !== 'EEXIST') {
        try { fs.rmSync(ACCOUNT_LOCK_PATH, { recursive: true, force: true }); } catch (e) {}
        throw error;
      }
      try {
        if (Date.now() - fs.statSync(ACCOUNT_LOCK_PATH).mtimeMs > STORE_LOCK_STALE_MS) {
          const stalePath = `${ACCOUNT_LOCK_PATH}.stale.${process.pid}.${Date.now()}`;
          fs.renameSync(ACCOUNT_LOCK_PATH, stalePath);
          fs.rmSync(stalePath, { recursive: true, force: true });
          continue;
        }
      } catch (staleError) {
        if (!['ENOENT', 'EEXIST'].includes(staleError.code)) throw staleError;
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for account store lock');
      sleepSync(40);
    }
  }
}

function atomicWriteJson(filePath, value) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (e) {}
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (e) {}
  }
}

function loadAccounts() {
  const accounts = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
  if (!Array.isArray(accounts)) throw new Error('Account store must contain a JSON array');
  return accounts;
}

function normalizeTimestamp(value) {
  if (value == null || value === '') return null;
  let parsed = Number(value);
  if (!Number.isFinite(parsed)) parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed < 100000000000 ? parsed * 1000 : parsed;
}

function tokenOAuthAuth(account) {
  const session = account?.authSession && typeof account.authSession === 'object' ? account.authSession : {};
  const auth = session.auth && typeof session.auth === 'object' ? session.auth : {};
  return {
    accessToken: String(auth.accessToken || ''),
    refreshToken: String(auth.refreshToken || ''),
    domain: String(auth.domain || '').trim() || DEFAULT_TOKEN_DOMAIN,
    expiresAt: normalizeTimestamp(auth.expiresAt),
    refreshExpiresAt: normalizeTimestamp(auth.refreshExpiresAt),
  };
}

function tokenOAuthCapability(account) {
  const auth = tokenOAuthAuth(account);
  if (auth.accessToken && auth.refreshToken) return 'token_ready';
  if (hasValidAuthenticationCookie(account?.cookies)) return 'cookie';
  if (auth.accessToken || auth.refreshToken) return 'token_refresh_required';
  return 'login_required';
}

function tokenRequestContextOptions(proxy) {
  const options = {};
  if (proxy?.server) {
    options.proxy = {
      server: proxy.server,
      username: proxy.username || undefined,
      password: proxy.password || undefined,
    };
  }
  return options;
}

function buildScopedTokenHeaders(requestUrl, requestHeaders, account) {
  const auth = tokenOAuthAuth(account);
  if (!auth.accessToken || !auth.refreshToken) return null;
  let parsed;
  try { parsed = new URL(requestUrl); } catch (error) { return null; }
  if (parsed.protocol !== 'https:' || !TOKEN_AUTH_HOSTS.has(parsed.hostname.toLowerCase()) || !parsed.pathname.startsWith('/console/')) {
    return null;
  }
  return {
    ...requestHeaders,
    authorization: `Bearer ${auth.accessToken}`,
    'x-refresh-token': auth.refreshToken,
    'x-domain': auth.domain,
    'x-product': 'SaaS',
  };
}

function tokenAuthBaseline(account) {
  const session = account?.authSession && typeof account.authSession === 'object' ? account.authSession : {};
  const auth = session.auth && typeof session.auth === 'object' ? session.auth : {};
  const identity = session.account && typeof session.account === 'object' ? session.account : {};
  return {
    uid: String(identity.uid || ''),
    accessToken: String(auth.accessToken || ''),
    refreshToken: String(auth.refreshToken || ''),
  };
}

function persistTokenAuthSession(accountIndex, auth, expectedBaseline) {
  const releaseLock = acquireAccountLock();
  try {
    const accounts = loadAccounts();
    const account = accounts.find(item => Number(item.index) === Number(accountIndex));
    if (!account?.authSession) throw new Error(`Account ${accountIndex} disappeared before Token refresh`);
    const currentBaseline = tokenAuthBaseline(account);
    const unchanged = currentBaseline.uid === expectedBaseline.uid &&
      currentBaseline.accessToken === expectedBaseline.accessToken &&
      currentBaseline.refreshToken === expectedBaseline.refreshToken;
    if (!unchanged) {
      return { persisted: false, authSession: account.authSession };
    }
    account.authSession.auth = { ...account.authSession.auth, ...auth };
    atomicWriteJson(COOKIE_FILE, accounts);
    return { persisted: true, authSession: account.authSession };
  } finally {
    releaseLock();
  }
}

function oauthError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function requestTokenJson(requestContext, url, options = {}) {
  let response;
  try {
    response = await requestContext.fetch(url, {
      failOnStatusCode: false,
      maxRedirects: 0,
      timeout: TOKEN_REQUEST_TIMEOUT_MS,
      ...options,
    });
  } catch (error) {
    throw oauthError('Token 网络校验失败，请检查账号代理和网络后重试', 'OAUTH_TOKEN_NETWORK_FAILED');
  }
  try {
    let payload = null;
    try { payload = await response.json(); } catch (error) {}
    const status = response.status();
    return {
      status,
      ok: status >= 200 && status < 300,
      payload,
    };
  } finally {
    await response.dispose().catch(() => {});
  }
}

function tokenRequestHeaders(auth) {
  return {
    Accept: 'application/json',
    Authorization: `Bearer ${auth.accessToken}`,
    'X-Refresh-Token': auth.refreshToken,
    'X-Domain': auth.domain,
    'X-Product': 'SaaS',
  };
}

async function refreshTokenOAuthAuth(account, requestContext) {
  const auth = tokenOAuthAuth(account);
  if (!auth.refreshToken) {
    throw oauthError('OAuth 穿透需要 Refresh Token，请重新导入完整 AT/RT', 'OAUTH_REFRESH_TOKEN_REQUIRED');
  }
  if (auth.refreshExpiresAt !== null && auth.refreshExpiresAt <= Date.now()) {
    throw oauthError('Refresh Token 已过期，请重新导入完整 AT/RT', 'OAUTH_REFRESH_TOKEN_EXPIRED');
  }
  const baseline = tokenAuthBaseline(account);
  const response = await requestTokenJson(requestContext, 'https://copilot.tencent.com/v2/plugin/auth/token/refresh', {
    method: 'POST',
    headers: {
      ...tokenRequestHeaders(auth),
      'Content-Type': 'application/json',
      'X-Auth-Refresh-Source': 'plugin',
    },
    data: {},
  });
  const payload = response.payload || {};
  const data = payload?.data || {};
  if (!response.ok || Number(payload?.code) !== 0 || !data.accessToken) {
    throw oauthError('Token 刷新失败，请重新导入完整 AT/RT', 'OAUTH_TOKEN_REFRESH_FAILED');
  }
  const now = Date.now();
  const updated = {
    accessToken: String(data.accessToken),
    refreshToken: String(data.refreshToken || auth.refreshToken),
    tokenType: String(data.tokenType || 'Bearer'),
    domain: String(data.domain || auth.domain),
    expiresAt: normalizeTimestamp(data.expiresAt) || (Number(data.expiresIn) > 0 ? now + Number(data.expiresIn) * 1000 : auth.expiresAt),
    refreshExpiresAt: normalizeTimestamp(data.refreshExpiresAt) || (Number(data.refreshExpiresIn) > 0 ? now + Number(data.refreshExpiresIn) * 1000 : auth.refreshExpiresAt),
    lastRefreshTime: now,
  };
  const persisted = persistTokenAuthSession(account.index, updated, baseline);
  account.authSession = persisted.authSession;
  if (!persisted.persisted) {
    const latest = tokenOAuthAuth(account);
    if (!latest.accessToken || !latest.refreshToken) {
      throw oauthError('账号 Token 已在本次操作期间发生变化，请重试', 'OAUTH_TOKEN_CHANGED');
    }
    return latest;
  }
  return tokenOAuthAuth(account);
}

async function validateTokenOAuthAuth(account, auth, requestContext) {
  const accountsResponse = await requestTokenJson(requestContext, 'https://copilot.tencent.com/console/accounts', {
    headers: tokenRequestHeaders(auth),
  });
  const accountsPayload = accountsResponse.payload;
  if (!accountsResponse.ok || !accountsPayload || Number(accountsPayload.code) !== 0) {
    return { ok: false, kind: 'auth' };
  }
  const linkedAccounts = accountsPayload?.data?.accounts;
  const uid = String(account?.authSession?.account?.uid || '');
  if (!uid || !Array.isArray(linkedAccounts) || !linkedAccounts.some(item => String(item?.uid || '') === uid)) {
    return { ok: false, kind: 'account' };
  }

  const refreshResponse = await requestTokenJson(requestContext, 'https://copilot.tencent.com/console/validate/refresh-token', {
    headers: tokenRequestHeaders(auth),
  });
  const refreshPayload = refreshResponse.payload;
  if (!refreshResponse.ok || !refreshPayload || Number(refreshPayload.code) !== 0) {
    return { ok: false, kind: 'refresh' };
  }
  return { ok: true, kind: 'ready' };
}

async function prepareTokenOAuthAuth(account, requestContext) {
  if (tokenOAuthCapability(account) === 'cookie') return null;
  if (tokenOAuthCapability(account) !== 'token_ready') {
    throw oauthError('OAuth 穿透需要 Refresh Token，请重新导入完整 AT/RT', 'OAUTH_REFRESH_TOKEN_REQUIRED');
  }
  let auth = tokenOAuthAuth(account);
  if (auth.expiresAt !== null && auth.expiresAt <= Date.now() + TOKEN_REFRESH_SKEW_MS) {
    auth = await refreshTokenOAuthAuth(account, requestContext);
  }
  let validation = await validateTokenOAuthAuth(account, auth, requestContext);
  if (!validation.ok && validation.kind !== 'account') {
    auth = await refreshTokenOAuthAuth(account, requestContext);
    validation = await validateTokenOAuthAuth(account, auth, requestContext);
  }
  if (!validation.ok) {
    if (validation.kind === 'account') {
      throw oauthError('Token 账号与导入账号不一致，请重新导入正确的 AT/RT', 'OAUTH_TOKEN_ACCOUNT_MISMATCH');
    }
    if (validation.kind === 'refresh') {
      throw oauthError('Refresh Token 校验失败，请重新导入完整 AT/RT', 'OAUTH_REFRESH_TOKEN_INVALID');
    }
    throw oauthError('Token 登录状态校验失败，请重新导入完整 AT/RT', 'OAUTH_TOKEN_REJECTED');
  }
  return auth;
}

function normalizeCookie(cookie) {
  return {
    name: String(cookie.name || ''),
    value: String(cookie.value || ''),
    domain: String(cookie.domain || ''),
    path: String(cookie.path || '/'),
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    sameSite: cookie.sameSite || 'Lax',
    expires: Number.isFinite(Number(cookie.expires)) ? Number(cookie.expires) : -1,
  };
}

function cookieIsCurrent(cookie) {
  const expires = Number(cookie?.expires);
  return String(cookie?.name || '').trim() && String(cookie?.value || '').trim() &&
    !(Number.isFinite(expires) && expires > 0 && expires <= Date.now() / 1000);
}

function hasValidAuthenticationCookie(cookies) {
  const accepted = new Set(['KEYCLOAK_IDENTITY', 'KEYCLOAK_SESSION', 'session']);
  return (Array.isArray(cookies) ? cookies : []).some(cookie => {
    const domain = String(cookie?.domain || '').replace(/^\./, '').toLowerCase();
    if (!accepted.has(cookie?.name) || !cookieIsCurrent(cookie)) return false;
    return domain === 'codebuddy.cn' || domain.endsWith('.codebuddy.cn');
  });
}

function mergeCookies(existing, captured) {
  const key = cookie => `${cookie.name}\t${cookie.domain}\t${cookie.path || '/'}`;
  const managedDomain = cookie => {
    const domain = String(cookie?.domain || '').replace(/^\./, '').toLowerCase();
    return domain === 'codebuddy.cn' || domain.endsWith('.codebuddy.cn') ||
      domain === 'tencent.com' || domain.endsWith('.tencent.com') ||
      domain === 'workbuddy.cn' || domain.endsWith('.workbuddy.cn');
  };
  const retained = (Array.isArray(existing) ? existing : [])
    .filter(cookie => cookieIsCurrent(cookie) && !managedDomain(cookie));
  const merged = new Map(retained.map(cookie => [key(cookie), normalizeCookie(cookie)]));
  for (const cookie of captured.filter(cookieIsCurrent).map(normalizeCookie)) {
    merged.set(key(cookie), cookie);
  }
  return [...merged.values()];
}

function nextAccountIndex(accounts) {
  let sequence = 0;
  try {
    sequence = Number(JSON.parse(fs.readFileSync(ACCOUNT_SEQUENCE_FILE, 'utf8')).last_index) || 0;
  } catch (e) {}
  const current = Math.max(0, ...accounts.map(account => Number(account.index) || 0));
  const next = Math.max(current, sequence) + 1;
  atomicWriteJson(ACCOUNT_SEQUENCE_FILE, { last_index: next });
  return next;
}

function persistCapturedCookies({ targetAccount, saveAccount, accountName, cookies }) {
  const releaseLock = acquireAccountLock();
  try {
    const accounts = loadAccounts();
    const captured = cookies.map(normalizeCookie).filter(cookie => cookie.name && cookie.value);
    if (!captured.length) return null;
    const capturedAt = nowCnIso();
    if (saveAccount) {
      const kcSession = captured.find(cookie => cookie.name === 'KEYCLOAK_SESSION');
      const duplicate = kcSession && accounts.find(account =>
        (account.cookies || []).some(cookie => cookie.name === 'KEYCLOAK_SESSION' && cookie.value === kcSession.value)
      );
      if (duplicate) {
        duplicate.cookies = mergeCookies(duplicate.cookies, captured);
        duplicate.capturedAt = capturedAt;
        atomicWriteJson(COOKIE_FILE, accounts);
        return { index: duplicate.index, updated: true };
      }
      const index = nextAccountIndex(accounts);
      accounts.push({
        index,
        cookies: captured,
        capturedAt,
        userInfo: {
          name: accountName || `Account ${index}`,
          pageText: '',
          capturedAt,
        },
      });
      atomicWriteJson(COOKIE_FILE, accounts);
      return { index, updated: false };
    }
    if (targetAccount) {
      const account = accounts.find(item => item.index === targetAccount);
      if (!account) throw new Error(`Account ${targetAccount} disappeared before cookie update`);
      account.cookies = mergeCookies(account.cookies, captured);
      account.capturedAt = capturedAt;
      atomicWriteJson(COOKIE_FILE, accounts);
    }
    return null;
  } finally {
    releaseLock();
  }
}

function loadAccountEnvironmentProfile(account) {
  try {
    const store = JSON.parse(fs.readFileSync(ACCOUNT_ENVIRONMENTS_FILE, 'utf8'));
    const profile = store?.accounts?.[String(account)]?.profile;
    return profile && typeof profile === 'object' ? profile : null;
  } catch (e) {
    return null;
  }
}

function loadProxyConfig() {
  try {
    const config = JSON.parse(fs.readFileSync(PROXY_CONFIG_FILE, 'utf-8'));
    if (config.enabled && config.server) {
      return {
        server: config.server,
        username: config.username || '',
        password: config.password || ''
      };
    }
  } catch (e) {}
  return null;
}

function log(msg) {
  const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
  console.log(`[${timestamp}] ${msg}`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function nowCnIso() {
  const tz = 8 * 60;
  const now = new Date(Date.now() + tz * 60000);
  return now.toISOString().replace('Z', '+08:00');
}

async function main() {
  log('=== WorkBuddy OAuth Penetration (Deep Link Mode) ===');

  const authUrl = process.env.AUTH_URL || '';
  const targetAccount = process.env.TARGET_ACCOUNT ? parseInt(process.env.TARGET_ACCOUNT) : null;
  const saveAccount = process.env.SAVE_ACCOUNT === '1';
  const accountName = process.env.ACCOUNT_NAME || '';

  if (!authUrl) {
    console.log(JSON.stringify({ success: false, error: 'AUTH_URL not set' }));
    process.exit(1);
  }

  const accounts = loadAccounts();
  const acc = targetAccount ? accounts.find(a => a.index === targetAccount) : null;

  if (targetAccount && !acc) {
    console.log(JSON.stringify({ success: false, error: `Account ${targetAccount} not found` }));
    process.exit(1);
  }

  const oauthCapability = acc ? tokenOAuthCapability(acc) : 'cookie';
  if (oauthCapability === 'token_refresh_required') {
    console.log(JSON.stringify({
      success: false,
      error: 'OAuth 穿透需要 Refresh Token，请重新导入完整 AT/RT',
      code: 'OAUTH_REFRESH_TOKEN_REQUIRED',
      login_required: true,
    }));
    process.exitCode = 1;
    return;
  }
  if (oauthCapability === 'login_required') {
    console.log(JSON.stringify({
      success: false,
      error: '该账号登录状态已失效，请先通过手机号或微信重新登录',
      code: 'OAUTH_LOGIN_REQUIRED',
      login_required: true,
    }));
    process.exitCode = 1;
    return;
  }
  let preparedTokenAuth = null;

  log(`Auth URL: ${safeUrlLabel(authUrl)}`);
  log(`Target account: ${targetAccount || 'none (will login fresh)'}`);
  log(`Save account: ${saveAccount}`);

  // Proxy config
  const proxy = stealth.getProxyFromEnv() || loadProxyConfig();
  if (proxy && proxy.server) {
    log(`Using proxy: ${safeProxyLabel(proxy)}`);
  } else {
    log('No proxy configured (direct connection)');
  }

  if (acc && oauthCapability === 'token_ready') {
    let tokenRequestContext = null;
    try {
      tokenRequestContext = await request.newContext(tokenRequestContextOptions(proxy));
      preparedTokenAuth = await prepareTokenOAuthAuth(acc, tokenRequestContext);
      log('Token OAuth session prepared with scoped official-host headers');
    } catch (error) {
      const knownError = String(error?.code || '').startsWith('OAUTH_');
      console.log(JSON.stringify({
        success: false,
        error: knownError
          ? error.message
          : 'Token OAuth 准备失败，请检查账号代理和网络后重试',
        code: knownError ? error.code : 'OAUTH_TOKEN_PREPARE_FAILED',
        login_required: true,
      }));
      process.exitCode = 1;
      return;
    } finally {
      if (tokenRequestContext) await tokenRequestContext.dispose().catch(() => {});
    }
  }

  const environmentProfile = stealth.normalizeProfile(loadAccountEnvironmentProfile(targetAccount) || {
    id: `oauth-account-${targetAccount || 'fresh'}`,
    seed: (0x5A17C9E3 ^ (targetAccount || 0)) >>> 0,
  });
  const launchOpts = stealth.getLaunchOptions(proxy, environmentProfile);
  log(`Launch args: ${launchOpts.args.length} flags`);

  const browser = await chromium.launch(launchOpts);
  try {
  const browserVersion = browser.version();
  log(`User-Agent: ${stealth.buildUserAgent(browserVersion).substring(0, 80)}...`);
  const contextOpts = stealth.getContextOptions(environmentProfile, browserVersion);
  const context = await browser.newContext(contextOpts);

  if (preparedTokenAuth) {
    await context.route('**/*', async route => {
      const headers = buildScopedTokenHeaders(route.request().url(), route.request().headers(), acc);
      await route.continue(headers ? { headers } : undefined);
    });
  }

  // Inject init script to intercept location changes for workbuddy:// URLs
  // This runs before any page script, so we can capture JS-based redirects
  await context.addInitScript(`
    (function() {
      try {
        var origDescriptor = Object.getOwnPropertyDescriptor(window.Location.prototype, 'href');
        if (origDescriptor && origDescriptor.set) {
          Object.defineProperty(window.Location.prototype, 'href', {
            get: origDescriptor.get,
            set: function(value) {
              if (typeof value === 'string' && (value.indexOf('workbuddy://') === 0 || value.indexOf('codebuddy://') === 0)) {
                window.__capturedDeepLink = value;
              }
              origDescriptor.set.call(this, value);
            },
            configurable: true
          });
        }
      } catch(e) {}
      try {
        var origAssign = window.location.assign.bind(window.location);
        window.location.assign = function(url) {
          if (typeof url === 'string' && (url.indexOf('workbuddy://') === 0 || url.indexOf('codebuddy://') === 0)) {
            window.__capturedDeepLink = url;
          }
          origAssign(url);
        };
      } catch(e) {}
      try {
        var origReplace = window.location.replace.bind(window.location);
        window.location.replace = function(url) {
          if (typeof url === 'string' && (url.indexOf('workbuddy://') === 0 || url.indexOf('codebuddy://') === 0)) {
            window.__capturedDeepLink = url;
          }
          origReplace(url);
        };
      } catch(e) {}
      try {
        var origOpen = window.open.bind(window);
        window.open = function(url) {
          if (typeof url === 'string' && (url.indexOf('workbuddy://') === 0 || url.indexOf('codebuddy://') === 0)) {
            window.__capturedDeepLink = url;
          }
          return origOpen.apply(this, arguments);
        };
      } catch(e) {}
    })();
  `);

  // Apply stealth anti-detection
  await stealth.apply(context, environmentProfile, browserVersion);
  log('Stealth + deep link interception scripts injected');

  // Token AT+RT is authoritative. Do not let an older browser session override it.
  if (!preparedTokenAuth && acc && acc.cookies && acc.cookies.length > 0) {
    const playwrightCookies = acc.cookies.map(c => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
      expires: c.expires > 0 ? c.expires : undefined,
      httpOnly: c.httpOnly || false, secure: c.secure || false,
      sameSite: c.sameSite || 'Lax'
    }));
    await context.addCookies(playwrightCookies);
    log(`Loaded ${playwrightCookies.length} cookies for account ${targetAccount}`);
  }

  const page = await context.newPage();

  // ============ Deep Link Capture (multiple sources) ============
  const deepLinkUrls = [];
  const navigations = [];
  const redirects = [];

  function addDeepLink(url, source) {
    if (url && isDeepLink(url) && !deepLinkUrls.includes(url)) {
      deepLinkUrls.push(url);
      log(`>> Deep link captured [${source}]: ${safeUrlLabel(url)}`);
    }
  }

  // 1. Capture all requests (fires before navigation completes)
  page.on('request', req => {
    const url = req.url();
    if (isDeepLink(url)) {
      addDeepLink(url, 'request');
    }
  });

  // 2. Capture failed requests (workbuddy:// will fail as unknown scheme)
  page.on('requestfailed', req => {
    const url = req.url();
    if (isDeepLink(url)) {
      addDeepLink(url, 'requestfailed');
    }
  });

  // 3. Capture frame navigations
  page.on('framenavigated', frame => {
    const url = frame.url();
    if (url && url !== 'about:blank') {
      navigations.push(url);
      if (isDeepLink(url)) {
        addDeepLink(url, 'framenavigated');
      } else if (!navigations.includes(url, navigations.indexOf(url) + 1)) {
        log(`Navigation: ${safeUrlLabel(url)}`);
      }
    }
  });

  // 4. Capture redirect responses (302 with Location: workbuddy://...)
  page.on('response', response => {
    const status = response.status();
    if (status >= 300 && status < 400) {
      const loc = response.headers()['location'];
      if (loc) {
        redirects.push(loc);
        if (isDeepLink(loc)) {
          addDeepLink(loc, `redirect-${status}`);
        } else {
          log(`Redirect ${status}: ${safeUrlLabel(loc)}`);
        }
      }
    }
  });

  // 5. Capture popups (window.open to workbuddy://)
  context.on('page', popup => {
    const url = popup.url();
    if (isDeepLink(url)) {
      addDeepLink(url, 'popup');
    }
  });

  // ============ Navigation ============
  let finalUrl = null;
  let loginRequired = false;
  let finalPageText = '';

  try {
    log('Visiting auth URL...');
    await page.goto(authUrl, { waitUntil: 'load', timeout: 60000 });

    // Simulate human behavior
    await stealth.randomDelay(environmentProfile, 2000, 4000);
    await stealth.randomDelay(environmentProfile, 500, 1500);

    finalUrl = page.url();
    log(`Final URL after load: ${safeUrlLabel(finalUrl)}`);

    // Check if still on login page
    finalPageText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    const lowerText = (finalPageText || '').toLowerCase();
    loginRequired = lowerText.includes('登录') || lowerText.includes('login') || lowerText.includes('扫码') || lowerText.includes('授权');

    // If login is required but we have cookies, wait for auto-redirect
    if (loginRequired && !preparedTokenAuth && acc && acc.cookies && acc.cookies.length > 0) {
      log('Login page detected but cookies loaded, waiting for auto-redirect...');
      await stealth.randomDelay(environmentProfile, 3000, 5000);

      const newUrl = page.url();
      if (newUrl !== finalUrl) {
        log(`URL changed to: ${safeUrlLabel(newUrl)}`);
        finalUrl = newUrl;
        if (isDeepLink(newUrl)) {
          addDeepLink(newUrl, 'url-change-after-wait');
        }
      }
      finalPageText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => finalPageText);
    }

    // Wait for JS-based redirects to workbuddy://
    // Poll for deep link capture via init script and event listeners
    if (deepLinkUrls.length === 0) {
      log('No deep link captured yet, polling for JS redirect...');
      for (let i = 0; i < 8; i++) {
        await sleep(2000);

        // Check if deep link was captured via init script
        const captured = await page.evaluate(() => window.__capturedDeepLink || null).catch(() => null);
        if (captured) {
          addDeepLink(captured, 'init-script');
          break;
        }

        // Check if event listeners captured it
        if (deepLinkUrls.length > 0) break;

        // Check if URL changed
        const currentUrl = page.url();
        if (currentUrl !== finalUrl) {
          log(`URL changed to: ${safeUrlLabel(currentUrl)}`);
          finalUrl = currentUrl;
          finalPageText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => finalPageText);
          if (isDeepLink(currentUrl)) {
            addDeepLink(currentUrl, 'url-change-poll');
            break;
          }
        }
      }
    }

  } catch (e) {
    // Navigation errors may embed the complete authorization URL, including
    // one-time credentials. Keep the progress log free of that value.
    log(`Navigation error: ${e && e.name ? e.name : 'Error'}`);
    finalUrl = page.url();

    // The error might be because browser tried to navigate to workbuddy://
    if (isDeepLink(finalUrl)) {
      addDeepLink(finalUrl, 'navigation-error-url');
    }

    // Try to read captured deep link from page
    const captured = await page.evaluate(() => window.__capturedDeepLink || null).catch(() => null);
    if (captured) {
      addDeepLink(captured, 'init-script-post-error');
    }
  }

  // ============ Determine Result ============
  let callbackUrl = deepLinkUrls.length > 0 ? deepLinkUrls[0] : null;
  const finalUrlObj = (() => {
    try { return finalUrl ? new URL(finalUrl) : null; } catch (e) { return null; }
  })();
  const finalPath = finalUrlObj ? finalUrlObj.pathname : '';
  const finalSearchParams = finalUrlObj ? finalUrlObj.searchParams : new URLSearchParams();
  const platform = (finalSearchParams.get('platform') || '').toLowerCase();
  const finalLowerText = (finalPageText || '').toLowerCase();
  const officialSuccessPage = finalPath === '/login/started' || finalPath.endsWith('/login/started');
  const officialSuccessText = finalLowerText.includes('login successful')
    || finalPageText.includes('登录成功')
    || finalLowerText.includes('return to workbuddy')
    || finalPageText.includes('返回 WorkBuddy');
  const officialFailureText = finalLowerText.includes('login failed') || finalPageText.includes('登录失败');
  const desktopLaunchAttempted = (officialSuccessPage || officialSuccessText)
    && !officialFailureText
    && (platform === 'workbuddy' || finalLowerText.includes('workbuddy') || finalPageText.includes('WorkBuddy'));
  const success = !!callbackUrl || desktopLaunchAttempted;
  const successReason = callbackUrl
    ? 'deep_link_captured'
    : desktopLaunchAttempted
      ? 'official_success_page'
      : null;

  if (callbackUrl) {
    log(`SUCCESS: Callback deep link captured: ${safeUrlLabel(callbackUrl)}`);
  } else if (desktopLaunchAttempted) {
    log('SUCCESS: Official login success page reached and WorkBuddy launch was attempted');
  } else {
    log('No deep link callback URL captured');
    // Log all captured URLs for debugging
    if (navigations.length > 0) {
      log(`Navigations captured: ${navigations.length}`);
    }
    if (redirects.length > 0) {
      log(`Redirects captured: ${redirects.length}`);
      for (const r of redirects) {
        log(`  Redirect: ${safeUrlLabel(r)}`);
      }
    }
  }

  // ============ Save Cookies ============
  let savedAccount = null;
  if ((saveAccount || acc) && success) {
    const currentCookies = await context.cookies();
    if (hasValidAuthenticationCookie(currentCookies)) {
      savedAccount = persistCapturedCookies({
        targetAccount,
        saveAccount,
        accountName,
        cookies: currentCookies,
      });
      log(saveAccount
        ? `Account cookies persisted for Account ${savedAccount?.index || 'unknown'}`
        : `Updated existing account ${targetAccount} cookies`);
    } else {
      log('OAuth succeeded without a valid authentication cookie; account store was not changed');
    }
  } else if (saveAccount || acc) {
    log('OAuth did not complete successfully; account store was not changed');
  }

  log('=== OAuth Penetration Complete ===');

  console.log(JSON.stringify({
    success: success,
    final_url: safeUrlLabel(finalUrl),
    callback_url: callbackUrl,
    login_required: loginRequired && !success,
    navigations: navigations.map(safeUrlLabel),
    redirects: redirects.map(safeUrlLabel),
    saved_account: savedAccount,
    proxy_used: !!(proxy && proxy.server),
    deep_link_captured: deepLinkUrls.length > 0,
    desktop_launch_attempted: desktopLaunchAttempted,
    official_success_page: officialSuccessPage,
    official_success_text: officialSuccessText,
    success_reason: successReason,
    auth_mode: preparedTokenAuth ? 'token_at_rt' : (acc ? 'cookie' : 'fresh')
  }));
  } finally {
    await browser.close().catch(() => {});
  }
}

if (require.main === module) {
  main().catch(error => {
    console.log(JSON.stringify({
      success: false,
      error: 'OAuth worker failed',
      detail: safeErrorDetail(error?.message || error),
    }));
    process.exitCode = 1;
  });
}

module.exports = {
  acquireAccountLock,
  atomicWriteJson,
  mergeCookies,
  hasValidAuthenticationCookie,
  nextAccountIndex,
  persistCapturedCookies,
  safeUrlLabel,
  safeProxyLabel,
  safeErrorDetail,
  tokenOAuthCapability,
  tokenRequestContextOptions,
  buildScopedTokenHeaders,
  tokenAuthBaseline,
  persistTokenAuthSession,
  requestTokenJson,
  validateTokenOAuthAuth,
  refreshTokenOAuthAuth,
  prepareTokenOAuthAuth,
};
