const { chromium } = require('playwright');
const fs = require('fs');
const stealth = require('./stealth');

const DATA_DIR = '/data';
const SCREENSHOT_FILE = `${DATA_DIR}/login_screenshot.png`;
const STATUS_FILE = `${DATA_DIR}/login_status.json`;
const COMMAND_FILE = `${DATA_DIR}/login_command.json`;
const COOKIE_FILE = `${DATA_DIR}/wb_cookies.json`;
const PROXY_CONFIG_FILE = `${DATA_DIR}/proxy_config.json`;

const LOGIN_URL = 'https://www.codebuddy.cn/login/?platform=workbuddy';
const TIMEOUT_MS = 300000; // 5 minutes total timeout

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
  console.log(`[${ts}] ${msg}`);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function nowCnIso() {
  return new Date(Date.now() + 8 * 3600000).toISOString().replace('Z', '+08:00');
}

function writeStatus(status, extra = {}) {
  const data = { status, timestamp: nowCnIso(), ...extra };
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify(data, null, 2));
  } catch (e) {}
}

function readCommand() {
  try {
    const raw = fs.readFileSync(COMMAND_FILE, 'utf-8');
    fs.unlinkSync(COMMAND_FILE);
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function clearCommand() {
  try { fs.unlinkSync(COMMAND_FILE); } catch (e) {}
}

async function takeScreenshot(page) {
  try {
    await page.screenshot({ path: SCREENSHOT_FILE, fullPage: false });
  } catch (e) {
    log(`Screenshot error: ${e.message}`);
  }
}

// Try multiple selectors to find an element
async function findElement(page, selectors) {
  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (el) return el;
    } catch (e) {}
  }
  return null;
}

// Check if login was successful
async function checkLoginSuccess(page, context) {
  try {
    const url = page.url();
    const text = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    
    // Success indicators: URL changed away from /login, or page shows success text
    if (text.includes('登录成功') || text.includes('返回 WorkBuddy') || text.includes('返回 IDE')) {
      return true;
    }
    // Also check if we got redirected away from login page
    if (!url.includes('/login') && !url.includes('auth') && url !== 'about:blank') {
      // Double check with cookies
      const cookies = await context.cookies();
      const hasKeycloak = cookies.some(c => c.name === 'KEYCLOAK_IDENTITY');
      if (hasKeycloak) return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

async function saveCookies(context, accountName) {
  const cookies = await context.cookies();
  if (cookies.length === 0) {
    writeStatus('error', { message: 'No cookies captured' });
    return null;
  }

  let accounts = [];
  try {
    accounts = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf-8'));
  } catch (e) {}

  const existingIndices = accounts.map(a => a.index);
  const nextIndex = existingIndices.length > 0 ? Math.max(...existingIndices) + 1 : 1;

  // Deduplicate by KEYCLOAK_SESSION
  const kcSession = cookies.find(c => c.name === 'KEYCLOAK_SESSION');
  let savedAccount = null;

  if (kcSession) {
    const dup = accounts.find(a => a.cookies.some(c => c.name === 'KEYCLOAK_SESSION' && c.value === kcSession.value));
    if (dup) {
      log(`Duplicate KEYCLOAK_SESSION with Account ${dup.index}, updating`);
      dup.cookies = cookies.map(c => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path,
        httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite, expires: c.expires
      }));
      dup.capturedAt = nowCnIso();
      savedAccount = { index: dup.index, updated: true };
    }
  }

  if (!savedAccount) {
    const newAcc = {
      index: nextIndex,
      cookies: cookies.map(c => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path,
        httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite, expires: c.expires
      })),
      capturedAt: nowCnIso(),
      userInfo: {
        name: accountName || `Account ${nextIndex}`,
        pageText: '',
        capturedAt: nowCnIso()
      }
    };
    accounts.push(newAcc);
    savedAccount = { index: nextIndex, updated: false };
    log(`Created new account ${nextIndex} with ${cookies.length} cookies`);
  }

  fs.writeFileSync(COOKIE_FILE, JSON.stringify(accounts, null, 2));
  return savedAccount;
}

(async () => {
  log('=== Interactive Login Session Started ===');
  
  const accountName = process.env.ACCOUNT_NAME || '';
  clearCommand();
  writeStatus('starting', { message: '正在启动浏览器...' });

  // Load proxy
  let proxy = null;
  try {
    const config = JSON.parse(fs.readFileSync(PROXY_CONFIG_FILE, 'utf-8'));
    if (config.enabled && config.server) {
      proxy = { server: config.server, username: config.username || '', password: config.password || '' };
    }
  } catch (e) {}

  const launchOpts = stealth.getLaunchOptions(proxy ? proxy.server : null);
  const browser = await chromium.launch(launchOpts);
  const contextOpts = stealth.getContextOptions(proxy);
  const context = await browser.newContext(contextOpts);
  await stealth.apply(context);
  const page = await context.newPage();

  const startTime = Date.now();
  let loginDone = false;

  try {
    // Navigate to login page
    writeStatus('navigating', { message: '正在打开登录页...' });
    log(`Navigating to ${LOGIN_URL}`);
    await page.goto(LOGIN_URL, { waitUntil: 'load', timeout: 60000 });
    await sleep(2000);

    // Auto-click "同意" button if present
    const agreeBtn = await findElement(page, [
      'button:has-text("同意")',
      'text=同意',
      '[class*="agree"]',
      '[class*="confirm"]'
    ]);
    if (agreeBtn) {
      log('Found "同意" button, clicking...');
      await agreeBtn.click();
      await sleep(1500);
    }

    await takeScreenshot(page);
    writeStatus('ready', { 
      url: page.url(), 
      message: '登录页已打开。微信扫码或切换手机号登录',
      login_methods: ['wechat', 'phone']
    });
    log('Login page ready, waiting for user action');

    // Main command loop
    while (!loginDone) {
      // Check timeout
      if (Date.now() - startTime > TIMEOUT_MS) {
        log('Timeout reached, exiting');
        writeStatus('timeout', { message: '登录超时（5分钟），请重试' });
        break;
      }

      const cmd = readCommand();
      if (!cmd) {
        await sleep(800);
        
        // Periodically check if login succeeded (e.g., after QR code scan)
        const success = await checkLoginSuccess(page, context);
        if (success) {
          log('Login success detected automatically!');
          await takeScreenshot(page);
          writeStatus('success', { url: page.url(), message: '登录成功！正在保存Cookie...' });
          
          const saved = await saveCookies(context, accountName);
          if (saved) {
            writeStatus('done', { saved_account: saved, message: `账号${saved.updated ? '更新' : '添加'}成功 (Account ${saved.index})` });
          } else {
            writeStatus('error', { message: '保存Cookie失败' });
          }
          loginDone = true;
        }
        continue;
      }

      log(`Command received: ${cmd.action}`);

      switch (cmd.action) {
        case 'screenshot': {
          await takeScreenshot(page);
          writeStatus('ready', { url: page.url(), message: '截图已刷新' });
          break;
        }

        case 'switch_phone': {
          log('Switching to phone login...');
          // Try to find and click the "手机号" tab/link
          const phoneTab = await findElement(page, [
            'text=手机号',
            'a:has-text("手机号")',
            'div:has-text("手机号")',
            'span:has-text("手机号")',
            '[class*="phone"]',
            '[data-type="phone"]'
          ]);
          if (phoneTab) {
            await phoneTab.click();
            await sleep(1500);
            await takeScreenshot(page);
            writeStatus('phone_input', { 
              url: page.url(), 
              message: '已切换到手机号登录，请输入手机号' 
            });
            log('Switched to phone login');
          } else {
            await takeScreenshot(page);
            writeStatus('error', { 
              url: page.url(), 
              message: '未找到手机号登录入口，请手动操作后刷新截图' 
            });
            log('Phone tab not found');
          }
          break;
        }

        case 'send_code': {
          log(`Inputting phone number: ${cmd.phone}`);
          // Find phone input
          const phoneInput = await findElement(page, [
            'input[type="tel"]',
            'input[placeholder*="手机"]',
            'input[placeholder*="phone"]',
            'input[placeholder*="号码"]',
            'input[name*="phone"]',
            'input[name*="mobile"]'
          ]);
          if (!phoneInput) {
            await takeScreenshot(page);
            writeStatus('error', { message: '未找到手机号输入框，请确认已切换到手机号登录' });
            break;
          }
          await phoneInput.fill('');
          await phoneInput.fill(cmd.phone);
          await sleep(800);

          // Find and click "发送验证码" button
          const sendBtn = await findElement(page, [
            'button:has-text("发送验证码")',
            'button:has-text("获取验证码")',
            'button:has-text("验证码")',
            'text=发送验证码',
            'text=获取验证码',
            '[class*="send"]',
            '[class*="code"]'
          ]);
          if (sendBtn) {
            await sendBtn.click();
            await sleep(2000);
            await takeScreenshot(page);
            writeStatus('code_input', { 
              url: page.url(), 
              message: `验证码已发送到 ${cmd.phone}，请输入验证码` 
            });
            log('Verification code sent');
          } else {
            await takeScreenshot(page);
            writeStatus('phone_input', { 
              url: page.url(), 
              message: '未找到发送验证码按钮，请手动点击后刷新截图' 
            });
            log('Send code button not found');
          }
          break;
        }

        case 'submit_code': {
          log('Inputting verification code...');
          // Find code input
          const codeInput = await findElement(page, [
            'input[placeholder*="验证码"]',
            'input[placeholder*="code"]',
            'input[type="number"]',
            'input[name*="code"]',
            'input[name*="verify"]',
            'input[name*="otp"]'
          ]);
          if (!codeInput) {
            await takeScreenshot(page);
            writeStatus('error', { message: '未找到验证码输入框' });
            break;
          }
          await codeInput.fill('');
          await codeInput.fill(cmd.code);
          await sleep(800);

          // Find and click login button
          const loginBtn = await findElement(page, [
            'button:has-text("登录")',
            'button:has-text("确定")',
            'button:has-text("确认")',
            'button[type="submit"]',
            '[class*="login"][class*="btn"]',
            '[class*="submit"]'
          ]);
          if (loginBtn) {
            await loginBtn.click();
            log('Login button clicked, waiting for result...');
            await sleep(4000);
            await takeScreenshot(page);

            const success = await checkLoginSuccess(page, context);
            if (success) {
              log('Login success after code submission!');
              writeStatus('success', { url: page.url(), message: '登录成功！正在保存Cookie...' });
              const saved = await saveCookies(context, accountName);
              if (saved) {
                writeStatus('done', { saved_account: saved, message: `账号${saved.updated ? '更新' : '添加'}成功 (Account ${saved.index})` });
              } else {
                writeStatus('error', { message: '保存Cookie失败' });
              }
              loginDone = true;
            } else {
              writeStatus('code_input', { 
                url: page.url(), 
                message: '登录可能失败，请检查验证码或重新操作' 
              });
            }
          } else {
            await takeScreenshot(page);
            writeStatus('code_input', { 
              url: page.url(), 
              message: '未找到登录按钮，请手动点击后刷新截图' 
            });
          }
          break;
        }

        case 'check': {
          log('Manual login check...');
          await takeScreenshot(page);
          const success = await checkLoginSuccess(page, context);
          if (success) {
            log('Login success detected!');
            writeStatus('success', { url: page.url(), message: '登录成功！正在保存Cookie...' });
            const saved = await saveCookies(context, accountName);
            if (saved) {
              writeStatus('done', { saved_account: saved, message: `账号${saved.updated ? '更新' : '添加'}成功 (Account ${saved.index})` });
            } else {
              writeStatus('error', { message: '保存Cookie失败' });
            }
            loginDone = true;
          } else {
            writeStatus('ready', { 
              url: page.url(), 
              message: '尚未检测到登录成功，请继续操作后点击"检查登录状态"' 
            });
          }
          break;
        }

        case 'cancel': {
          log('Login cancelled by user');
          writeStatus('cancelled', { message: '用户取消登录' });
          loginDone = true;
          break;
        }

        default:
          log(`Unknown command: ${cmd.action}`);
      }
    }

  } catch (e) {
    log(`Error: ${e.message}`);
    writeStatus('error', { message: `浏览器错误: ${e.message}` });
  } finally {
    try { await browser.close(); } catch (e) {}
    // Clean up command file
    clearCommand();
    log('=== Interactive Login Session Ended ===');
  }
})();
