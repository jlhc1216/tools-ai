/**
 * WorkBuddy Phone/WeChat Login - Playwright script
 * Runs in Docker on the router. Handles login on codebuddy.cn
 * Communicates with panel via files.
 * mode=phone: SMS code login via Keycloak iframe
 * mode=wechat: show QR code, wait for user scan
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const stealth = require(process.env.WB_STEALTH_MODULE || '/app/stealth.js');

const SESSION_DIR = process.env.LOGIN_SESSION_DIR || '/tmp';
const ENV_PROFILE_FILE = process.env.ENV_PROFILE_FILE || path.join(SESSION_DIR, 'environment.json');
const STATUS_FILE = path.join(SESSION_DIR, 'status.json');
const CMD_FILE = path.join(SESSION_DIR, 'command.json');
const SCREENSHOT_FILE = path.join(SESSION_DIR, 'screenshot.png');
const COOKIES_FILE = path.join(SESSION_DIR, 'cookies.json');
const LOGIN_URL = 'https://www.codebuddy.cn/login/?platform=workbuddy';
const MODE = process.env.LOGIN_MODE || 'phone';
const SESSION_ID = process.env.LOGIN_SESSION_ID || 'legacy';
const PHONE_COMMAND_TIMEOUT_MS = 3 * 60 * 1000;
const CODE_COMMAND_TIMEOUT_MS = 3 * 60 * 1000;

function loadEnvironmentProfile() {
    try {
        return stealth.normalizeProfile(JSON.parse(fs.readFileSync(ENV_PROFILE_FILE, 'utf8')));
    } catch (error) {
        console.warn('Environment profile fallback:', error.message);
        return stealth.normalizeProfile({ id: SESSION_ID });
    }
}

fs.mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
const ENV_PROFILE = loadEnvironmentProfile();
const SESSION_PROXY = stealth.getProxyFromEnv();
const PUBLIC_ENVIRONMENT = {
    session_id: SESSION_ID,
    profile_id: ENV_PROFILE.id,
    locale: ENV_PROFILE.locale,
    timezone: ENV_PROFILE.timezoneId,
    viewport: ENV_PROFILE.viewport,
    platform: ENV_PROFILE.platform,
    hardware_concurrency: ENV_PROFILE.hardwareConcurrency,
    device_memory: ENV_PROFILE.deviceMemory,
    webrtc_policy: ENV_PROFILE.webrtcPolicy,
    proxy_enabled: Boolean(SESSION_PROXY && SESSION_PROXY.server),
    hostname: ENV_PROFILE.hostname,
    mac_address: ENV_PROFILE.macAddress,
    ipv6_disabled: Boolean(ENV_PROFILE.ipv6Disabled),
    dns_servers: ENV_PROFILE.dnsServers,
    device_model: ENV_PROFILE.hardware?.model,
};

function writeStatus(status, msg, extra) {
    const data = {
        status,
        message: msg || '',
        timestamp: Date.now(),
        environment: PUBLIC_ENVIRONMENT,
    };
    if (extra) Object.assign(data, extra);
    const tempFile = STATUS_FILE + '.tmp';
    fs.writeFileSync(tempFile, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tempFile, STATUS_FILE);
    console.log('[' + status + ']', msg || '');
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function collectFrameText(page) {
    const chunks = [];
    for (const frame of page.frames()) {
        try {
            const text = (await frame.locator('body').innerText({ timeout: 2000 })).trim();
            if (text) chunks.push(text);
        } catch(e) {}
    }
    return chunks.join('\n');
}

function classifyLoginFailure(text) {
    const normalized = String(text || '').replace(/\s+/g, ' ');
    const riskPatterns = [
        /风控|风险控制|安全风险|账号存在风险/,
        /网络环境.*(异常|风险)|设备环境.*(异常|风险)|设备.*异常/,
        /访问受限|限制登录|登录受限|验证失败次数过多/
    ];
    if (riskPatterns.some(pattern => pattern.test(normalized))) {
        return {
            message: '检测到风控响应，本轮环境已封存并进入冷却；下一次启动将生成新的隔离环境',
            error_kind: 'risk_control',
            retry_after_seconds: Number(ENV_PROFILE.riskCooldownSeconds || 900)
        };
    }
    if (/操作.*频繁|请求.*频繁|次数过多/.test(normalized)) {
        return {
            message: '请求频率较高，请稍等片刻后重试',
            error_kind: 'rate_limited',
            retry_after_seconds: 60
        };
    }
    if (/请稍后再试|请稍后重试|系统繁忙|服务异常|网络错误/.test(normalized)) {
        return {
            message: '登录服务暂时繁忙，请重新开始',
            error_kind: 'transient_error'
        };
    }
    if (/验证码.*(错误|不正确|无效|失效|过期)|错误的验证码/.test(normalized)) {
        return { message: '验证码错误或已过期，请重新开始登录', error_kind: 'invalid_code' };
    }
    if (/账号.*(不存在|未注册)|用户不存在|手机号.*未注册/.test(normalized)) {
        return { message: '该手机号对应的账号不存在或未注册', error_kind: 'account_not_found' };
    }
    return null;
}

function isValidPhone(countryCode, phone) {
    if (countryCode === '+86') return /^1[3-9]\d{9}$/.test(phone);
    if (countryCode === '+852') return /^[456789]\d{7}$/.test(phone);
    return false;
}

function maskPhone(countryCode, phone) {
    if (!phone) return countryCode || '';
    if (phone.length <= 4) return `${countryCode} ${'*'.repeat(phone.length)}`;
    return `${countryCode} ${phone.slice(0, 2)}${'*'.repeat(Math.max(3, phone.length - 4))}${phone.slice(-2)}`;
}

function readCmd() {
    try {
        const data = JSON.parse(fs.readFileSync(CMD_FILE, 'utf-8'));
        if (data && data.action) return data;
    } catch(e) {}
    return null;
}

function clearCmd() {
    try { fs.writeFileSync(CMD_FILE, '{}'); } catch(e) {}
}

function hasAuthenticationCookie(cookies) {
    const accepted = new Set(['KEYCLOAK_IDENTITY', 'KEYCLOAK_SESSION', 'session']);
    return cookies.some(cookie => {
        const domain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
        const value = String(cookie.value || '').trim();
        const expires = Number(cookie.expires);
        if (!accepted.has(cookie.name) || !value) return false;
        if (domain !== 'codebuddy.cn' && !domain.endsWith('.codebuddy.cn')) return false;
        if (Number.isFinite(expires) && expires > 0 && expires <= Date.now() / 1000) return false;
        if (cookie.name === 'KEYCLOAK_IDENTITY') {
            try {
                const payloadPart = value.split('.')[1];
                if (!payloadPart) return false;
                const padded = payloadPart.replace(/-/g, '+').replace(/_/g, '/')
                    .padEnd(Math.ceil(payloadPart.length / 4) * 4, '=');
                const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
                if (Number(payload.exp) > 0 && Number(payload.exp) <= Date.now() / 1000) return false;
                if (payload.iss && !String(payload.iss).startsWith('https://www.codebuddy.cn/')) return false;
                if (!payload.sub) return false;
            } catch (e) {
                return false;
            }
        }
        return true;
    });
}

async function waitForLoginSuccess(context, page, maxSec) {
    for (let i = 0; i < maxSec; i++) {
        await sleep(1000);
        const cookies = await context.cookies();
        if (hasAuthenticationCookie(cookies)) return true;
    }
    return false;
}

async function saveCookiesAndReport(context, page) {
    let accountName = '';
    let pageText = '';
    let profileReady = false;
    try {
        writeStatus('fetching-profile', '登录成功，正在获取账号信息...');
        await page.goto('https://www.codebuddy.cn/profile/plans-usage', { waitUntil: 'domcontentloaded', timeout: 30000 });

        let previousText = '';
        let stableCount = 0;
        for (let i = 0; i < 15; i++) {
            await sleep(1000);
            const currentText = (await page.evaluate(() => document.body?.innerText || '')).trim();
            const hasProfileMarker = /基础用量|订阅计划|退出登录/.test(currentText);
            const hasCredits = /[\d.]+\/\d+\s*积分.*基础用量/.test(currentText) && /[\d.]+\s*剩余/.test(currentText);
            stableCount = currentText && currentText === previousText ? stableCount + 1 : 0;
            previousText = currentText;
            pageText = currentText;
            if (hasProfileMarker && hasCredits && stableCount >= 1) {
                profileReady = true;
                break;
            }
        }

        const lines = pageText.split('\n').map(line => line.trim());
        const logoutIndex = lines.findIndex(line => line === '退出登录');
        if (logoutIndex >= 0) {
            const candidate = lines[logoutIndex + 1] || '';
            if (candidate && !candidate.includes('退出') && candidate.length >= 2 && candidate.length <= 80) {
                accountName = candidate;
            }
        }
    } catch(e) {
        console.log('Profile fetch failed:', e.message);
    }

    await page.screenshot({ path: SCREENSHOT_FILE }).catch(() => {});
    const cookies = await context.cookies();
    if (!hasAuthenticationCookie(cookies)) {
        try { fs.unlinkSync(COOKIES_FILE); } catch(e) {}
        writeStatus('error', 'Login completed without a valid authentication session', {
            error_kind: 'no_session_cookie'
        });
        return false;
    }
    fs.writeFileSync(COOKIES_FILE, JSON.stringify(cookies), { mode: 0o600 });
    writeStatus(profileReady ? 'success' : 'profile-pending', profileReady ? '登录成功，资料已同步' : '登录成功，账号资料仍在同步', {
        cookie_count: cookies.length,
        cookie_names: cookies.map(c => c.name),
        account_name: accountName,
        page_text: pageText,
        profile_ready: profileReady
    });
    return true;
}

async function clickWeChatTab(page) {
    const selectors = [
        'text=微信登录',
        'text=微信',
        ':has-text("微信登录")',
        'img[src*="wechat"]',
        '[class*="wechat"]'
    ];
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        for (const sel of selectors) {
            try {
                const entry = page.locator(sel).first();
                if (!await entry.isVisible({ timeout: 500 }).catch(() => false)) continue;
                await stealth.humanClick(page, entry, ENV_PROFILE);
                return true;
            } catch(e) {}
        }
        await sleep(500);
    }
    return false;
}

async function waitForKeycloakFrame(page, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const frame = page.frames().find(candidate =>
            candidate.url().includes('auth/realms') || candidate.url().includes('openid-connect')
        );
        if (frame) return frame;
        await sleep(500);
    }
    return null;
}

async function screenshotQR(page) {
    // WeChat renders the QR image inside a cross-origin iframe. Playwright can
    // inspect that frame directly, so capture the QR element instead of the page.
    const qrSelectors = [
        'img.js_qrcode_img',
        'img.qrcode',
        'img.web_qrcode_img',
        'img[src*="/connect/qrcode/"]'
    ];

    for (const frame of page.frames()) {
        for (const sel of qrSelectors) {
            try {
                const matches = frame.locator(sel);
                const count = await matches.count();
                for (let i = 0; i < count; i++) {
                    const el = matches.nth(i);
                    if (!await el.isVisible({ timeout: 1000 }).catch(() => false)) continue;
                    const box = await el.boundingBox();
                    if (!box) continue;

                    const squareEnough = Math.abs(box.width - box.height) <= 12;
                    const validSize = box.width >= 150 && box.width <= 320 &&
                                      box.height >= 150 && box.height <= 320;
                    if (squareEnough && validSize) {
                        await el.screenshot({ path: SCREENSHOT_FILE });
                        return true;
                    }
                }
            } catch(e) {}
        }
    }

    // Do not expose a full login-page screenshot in QR mode.
    try { fs.unlinkSync(SCREENSHOT_FILE); } catch(e) {}
    return false;
}

async function runWechatMode(page, context) {
    writeStatus('clicking', '切换到微信登录...');
    const clicked = await clickWeChatTab(page);
    let cropped = false;
    const qrDeadline = Date.now() + 40000;
    while (clicked && !cropped && Date.now() < qrDeadline) {
        cropped = await screenshotQR(page);
        if (!cropped) await sleep(2000);
    }
    if (!clicked || !cropped) {
        writeStatus('error', 'QR code was not detected; restart the login session', {
            error_kind: 'qr_not_found'
        });
        return;
    }
    writeStatus('qr-ready', '二维码已显示，请使用微信扫码登录');

    // Wait up to 5 minutes for scan + login; refresh QR screenshot periodically
    let loginOk = false;
    for (let i = 0; i < 60; i++) {
        await sleep(5000);
        const cookies = await context.cookies();
        if (hasAuthenticationCookie(cookies)) { loginOk = true; break; }
        // Refresh QR screenshot every ~10s (QR may refresh/rotate)
        if (i % 2 === 0) await screenshotQR(page).catch(() => {});
    }

    if (loginOk) {
        await saveCookiesAndReport(context, page);
    } else {
        writeStatus('error', '扫码超时（5分钟），请重新开始');
    }
}

async function findEnabledResendControl(kcFrame, timeoutMs = 7000) {
    const selectors = [
        'input[type="button"][value*="重新发送"]',
        'input[type="button"][value*="重新获取"]',
        'input[type="button"][value*="获取验证码"]',
        'input[type="button"][value*="发送验证码"]',
        'button:has-text("重新发送")',
        'button:has-text("重新获取")',
        'button:has-text("获取验证码")',
        'button:has-text("发送验证码")',
    ];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        for (const selector of selectors) {
            const control = kcFrame.locator(selector).first();
            const usable = await control.isVisible().catch(() => false) &&
                await control.isEnabled().catch(() => false);
            if (usable) return control;
        }
        await sleep(500);
    }
    return null;
}

async function resendPhoneCode(page, kcFrame) {
    writeStatus('resending-code', '正在重新发送验证码...');
    const resendControl = await findEnabledResendControl(kcFrame);
    if (!resendControl) {
        writeStatus('code-sent', '重新发送按钮尚未就绪，可继续输入已收到的验证码', {
            resend_failed: true,
            error_kind: 'resend_not_ready',
        });
        return false;
    }

    try {
        await stealth.humanClick(page, resendControl, ENV_PROFILE);
        await sleep(1200);
        const failure = classifyLoginFailure(await collectFrameText(page));
        if (failure) {
            writeStatus('code-sent', `${failure.message}；可继续输入先前收到的验证码`, {
                ...failure,
                resend_failed: true,
            });
            return false;
        }
        writeStatus('code-sent', '验证码已重新发送，请输入最新收到的验证码');
        await page.screenshot({ path: SCREENSHOT_FILE }).catch(() => {});
        return true;
    } catch (error) {
        writeStatus('code-sent', '重新发送暂未完成，可继续输入先前收到的验证码', {
            resend_failed: true,
            error_kind: 'resend_click_failed',
        });
        return false;
    }
}

async function runPhoneMode(page, context) {
    writeStatus('clicking', '切换到手机号登录...');
    const phoneTab = page.locator('text=手机号').first();
    await phoneTab.waitFor({ state: 'visible', timeout: 30000 });
    await stealth.humanClick(page, phoneTab, ENV_PROFILE);
    await stealth.randomDelay(ENV_PROFILE, 1800, 3400);

    const kcFrame = await waitForKeycloakFrame(page, 30000);

    if (!kcFrame) {
        await page.screenshot({ path: SCREENSHOT_FILE });
        writeStatus('error', '找不到登录表单 iframe');
        return;
    }

    writeStatus('ready', '登录页已就绪，请输入手机号');
    await page.screenshot({ path: SCREENSHOT_FILE });

    // Wait for phone number command
    let phoneCmd = null;
    const phoneCommandDeadline = Date.now() + PHONE_COMMAND_TIMEOUT_MS;
    while (!phoneCmd && Date.now() < phoneCommandDeadline) {
        phoneCmd = readCmd();
        if (phoneCmd && phoneCmd.action === 'send-code' && phoneCmd.phone) break;
        phoneCmd = null;
        await sleep(500);
    }
    if (!phoneCmd) {
        writeStatus('error', 'Phone number entry timed out; restart the login session', {
            error_kind: 'phone_command_timeout'
        });
        return;
    }
    clearCmd();

    const countryCode = phoneCmd.country_code || '+86';
    const phone = String(phoneCmd.phone || '').replace(/\D/g, '');
    if (!isValidPhone(countryCode, phone)) {
        writeStatus('error', '手机号格式无效，请检查区号和号码');
        return;
    }

    writeStatus('entering-phone', '正在输入手机号: ' + maskPhone(countryCode, phone));

    // Select the official Keycloak country code control, then fill the local number.
    const countrySelector = kcFrame.locator('.kc-country-selector');
    if (await countrySelector.count()) {
        const currentCode = (await kcFrame.locator('.kc-country-code-text').textContent().catch(() => ''))?.trim();
        if (currentCode !== countryCode) {
            await stealth.humanClick(page, countrySelector, ENV_PROFILE);
            const countryOption = kcFrame.locator('.kc-country-option').filter({ hasText: countryCode });
            await stealth.humanClick(page, countryOption, ENV_PROFILE);
        }
    } else if (countryCode !== '+86') {
        writeStatus('error', '官方登录页暂不支持选择该区号');
        return;
    }

    const phoneInput = kcFrame.locator('input.kc-phone-number-input, input[placeholder*="手机号"]').first();
    await stealth.humanType(page, phoneInput, phone, ENV_PROFILE);

    // Click send code button and verify that the official page accepted it.
    const sendBtn = kcFrame.locator('input[type=button]').first();
    await stealth.humanClick(page, sendBtn, ENV_PROFILE);
    await sleep(1200);
    const sendFailure = classifyLoginFailure(await collectFrameText(page));
    if (sendFailure) {
        await page.screenshot({ path: SCREENSHOT_FILE }).catch(() => {});
        writeStatus('error', sendFailure.message, sendFailure);
        return;
    }
    writeStatus('code-sent', '验证码已发送，请输入收到的验证码');
    await page.screenshot({ path: SCREENSHOT_FILE });

    // Wait for verification code. A send-code command in this state means
    // the same phone number requested another SMS after the cooldown.
    let verifyCmd = null;
    let codeCommandDeadline = Date.now() + CODE_COMMAND_TIMEOUT_MS;
    while (!verifyCmd && Date.now() < codeCommandDeadline) {
        const command = readCmd();
        if (command && command.action) {
            clearCmd();
            if (command.action === 'verify' && command.code) {
                verifyCmd = command;
                break;
            }
            if (command.action === 'send-code' && command.phone) {
                const requestedPhone = String(command.phone || '').replace(/\D/g, '');
                const requestedCountryCode = command.country_code || '+86';
                if (requestedPhone !== phone || requestedCountryCode !== countryCode) {
                    writeStatus('code-sent', '本轮手机号已锁定；更换号码需要重新开始登录');
                    continue;
                }
                const resent = await resendPhoneCode(page, kcFrame);
                if (resent) codeCommandDeadline = Date.now() + CODE_COMMAND_TIMEOUT_MS;
                continue;
            }
        }
        await sleep(500);
    }
    if (!verifyCmd) {
        writeStatus('error', 'Verification code entry timed out; restart the login session', {
            error_kind: 'code_command_timeout'
        });
        return;
    }
    writeStatus('entering-code', '正在输入验证码...');

    // Enter verification code
    const codeInput = kcFrame.locator('input[placeholder*="验证码"]');
    await stealth.humanType(page, codeInput, verifyCmd.code, ENV_PROFILE);

    // Click login button
    const loginBtn = kcFrame.locator('input[type=submit]');
    await stealth.humanClick(page, loginBtn, ENV_PROFILE);
    writeStatus('logging-in', '正在登录...');

    const loginDeadline = Date.now() + 30000;
    let ok = false;
    let failure = null;
    while (Date.now() < loginDeadline) {
        await sleep(1000);
        const cookies = await context.cookies();
        if (hasAuthenticationCookie(cookies)) {
            ok = true;
            break;
        }
        failure = classifyLoginFailure(await collectFrameText(page));
        if (failure) break;
    }

    if (ok) {
        await saveCookiesAndReport(context, page);
    } else {
        await page.screenshot({ path: SCREENSHOT_FILE }).catch(() => {});
        failure = failure || classifyLoginFailure(await collectFrameText(page));
        if (failure) {
            writeStatus('error', failure.message, failure);
        } else {
            writeStatus('error', '登录未完成，平台未返回有效会话；本轮环境已结束，重新启动时将生成新的 profile。', {
                error_kind: 'no_session_cookie'
            });
        }
    }
}

async function main() {
    writeStatus('starting', '正在创建独立浏览器环境... (模式: ' + MODE + ')');

    const browser = await chromium.launch(stealth.getLaunchOptions(SESSION_PROXY, ENV_PROFILE));
    const browserVersion = browser.version();
    const context = await browser.newContext(stealth.getContextOptions(ENV_PROFILE, browserVersion));
    if (ENV_PROFILE.enabled !== false) {
        await stealth.apply(context, ENV_PROFILE, browserVersion);
    }
    const page = await context.newPage();

    try {
        writeStatus('navigating', '隔离环境已就绪，正在打开登录页...', {
            browser_version: browserVersion,
        });
        await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await stealth.randomDelay(ENV_PROFILE, 2200, 4100);

        writeStatus('clicking', '选择个人登录...');
        const personalEntry = page.locator('text=个人').first();
        const loginShellReady = await personalEntry.waitFor({ state: 'visible', timeout: 45000 })
            .then(() => true)
            .catch(() => false);
        if (!loginShellReady) {
            await page.screenshot({ path: SCREENSHOT_FILE }).catch(() => {});
            writeStatus('error', '登录页加载超时，请重新开始', {
                error_kind: 'login_page_timeout'
            });
            await browser.close();
            return;
        }
        await stealth.humanClick(page, personalEntry, ENV_PROFILE);

        try {
            const consent = page.locator('button:has-text("同意")').first();
            await consent.waitFor({ state: 'visible', timeout: 5000 });
            await stealth.humanClick(page, consent, ENV_PROFILE);
        } catch(e) {}
        await stealth.randomDelay(ENV_PROFILE, 650, 1400);

        if (MODE === 'wechat') {
            await runWechatMode(page, context);
        } else {
            await runPhoneMode(page, context);
        }

    } catch(e) {
        try { await page.screenshot({ path: SCREENSHOT_FILE }); } catch(e2) {}
        writeStatus('error', '异常: ' + e.message.substring(0, 200));
    }

    await browser.close();
}

if (require.main === module) {
    main().catch(error => {
        writeStatus('error', '异常: ' + String(error?.message || error).substring(0, 200), {
            error_kind: 'worker_start_failed'
        });
        process.exitCode = 1;
    });
}

module.exports = {
    classifyLoginFailure,
    hasAuthenticationCookie,
    isValidPhone,
};
