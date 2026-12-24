/**
 * Playwright 会话环境模块。
 * 每次登录由后端生成独立 profile，本模块负责把 profile 一致地应用到
 * Chromium 启动参数、BrowserContext 与页面 API。
 */

const fs = require('fs');

const DEFAULT_PROFILE = Object.freeze({
  enabled: true,
  id: 'preview',
  seed: 0x6d2b79f5,
  locale: 'zh-HK',
  languages: ['zh-HK', 'zh-Hant', 'en-HK', 'en'],
  acceptLanguage: 'zh-HK,zh-Hant;q=0.9,en-HK;q=0.8,en;q=0.7',
  timezoneId: 'Asia/Hong_Kong',
  geolocation: { latitude: 22.3193, longitude: 114.1694 },
  viewport: { width: 1365, height: 768 },
  screen: { width: 1366, height: 768 },
  colorDepth: 24,
  platform: 'Win32',
  hardwareConcurrency: 8,
  deviceMemory: 8,
  webglVendor: 'Google Inc. (Intel)',
  webglRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  canvasSeed: 0x13572468,
  audioSeed: 0x24681357,
  webglSeed: 0x10293847,
  webrtcPolicy: 'proxy_only',
  actionDelayMinMs: 320,
  actionDelayMaxMs: 1050,
  typingDelayMinMs: 45,
  typingDelayMaxMs: 125,
  network: { effectiveType: '4g', rtt: 58, downlink: 18.5, saveData: false },
  storage: { quota: 512 * 1024 * 1024 * 1024, usageBase: 168 * 1024 * 1024 * 1024 },
  battery: { present: true, charging: false, levelBase: 0.76 },
  hardware: {},
  hostname: 'home-pc-preview',
  macAddress: '3C:52:82:12:34:56',
  ipv6Disabled: true,
  dnsServers: ['1.1.1.1', '8.8.8.8'],
});

function asInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeProfile(input = {}) {
  const merged = {
    ...DEFAULT_PROFILE,
    ...input,
    geolocation: { ...DEFAULT_PROFILE.geolocation, ...(input.geolocation || {}) },
    viewport: { ...DEFAULT_PROFILE.viewport, ...(input.viewport || {}) },
    screen: { ...DEFAULT_PROFILE.screen, ...(input.screen || {}) },
    network: { ...DEFAULT_PROFILE.network, ...(input.network || {}) },
    storage: { ...DEFAULT_PROFILE.storage, ...(input.storage || {}) },
    battery: { ...DEFAULT_PROFILE.battery, ...(input.battery || {}) },
    hardware: { ...DEFAULT_PROFILE.hardware, ...(input.hardware || {}) },
  };
  merged.seed = asInt(merged.seed, DEFAULT_PROFILE.seed) >>> 0;
  merged.canvasSeed = asInt(input.canvasSeed, merged.seed ^ 0x13572468) >>> 0;
  merged.audioSeed = asInt(input.audioSeed, merged.seed ^ 0x24681357) >>> 0;
  merged.webglSeed = asInt(input.webglSeed, merged.seed ^ 0x10293847) >>> 0;
  merged.languages = Array.isArray(merged.languages) && merged.languages.length
    ? merged.languages.map(String)
    : [...DEFAULT_PROFILE.languages];
  return merged;
}

function chromeMajor(browserVersion) {
  const match = String(browserVersion || '').match(/(\d{2,3})\./);
  return match ? match[1] : '126';
}

function buildUserAgent(browserVersion) {
  const major = chromeMajor(browserVersion);
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
    `(KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function getProxyFromEnv() {
  const configFile = String(process.env.PROXY_CONFIG_FILE || '').trim();
  if (configFile) {
    try {
      const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      const server = String(config.server || '').trim();
      if (server) {
        return {
          server,
          username: String(config.username || ''),
          password: String(config.password || ''),
        };
      }
    } catch (error) {
      throw new Error(`代理配置读取失败: ${error.message}`);
    }
  }
  const server = String(process.env.PROXY_SERVER || '').trim();
  if (!server) return null;
  return {
    server,
    username: String(process.env.PROXY_USERNAME || ''),
    password: String(process.env.PROXY_PASSWORD || ''),
  };
}

function getLaunchOptions(proxy, inputProfile) {
  const profile = normalizeProfile(inputProfile);
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-infobars',
    '--disable-notifications',
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${profile.viewport.width},${profile.viewport.height}`,
  ];
  if (profile.enabled !== false) args.push('--disable-blink-features=AutomationControlled');

  if (profile.webrtcPolicy === 'proxy_only' || profile.webrtcPolicy === 'block') {
    args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    args.push('--webrtc-ip-handling-policy=disable_non_proxied_udp');
  }

  const options = { headless: true, args };
  if (proxy && proxy.server) {
    options.proxy = {
      server: proxy.server,
      username: proxy.username || undefined,
      password: proxy.password || undefined,
    };
  }
  return options;
}

function getContextOptions(inputProfile, browserVersion) {
  const profile = normalizeProfile(inputProfile);
  return {
    userAgent: buildUserAgent(browserVersion),
    viewport: profile.viewport,
    screen: profile.screen,
    locale: profile.locale,
    timezoneId: profile.timezoneId,
    geolocation: profile.geolocation,
    permissions: ['geolocation'],
    colorScheme: 'light',
    reducedMotion: 'no-preference',
    extraHTTPHeaders: {
      'Accept-Language': profile.acceptLanguage,
    },
  };
}

/**
 * 页面脚本使用纯数据参数，保证同一会话内稳定、不同会话间可区分。
 */
async function apply(context, inputProfile, browserVersion) {
  const profile = normalizeProfile(inputProfile);
  const userAgent = buildUserAgent(browserVersion);

  await context.addInitScript(({ p, ua }) => {
    const defineGetter = (target, key, getter) => {
      try {
        Object.defineProperty(target, key, { get: getter, configurable: true });
      } catch (_) {}
    };

    const mix32 = (value) => {
      let x = value >>> 0;
      x ^= x >>> 16;
      x = Math.imul(x, 0x7feb352d);
      x ^= x >>> 15;
      x = Math.imul(x, 0x846ca68b);
      x ^= x >>> 16;
      return x >>> 0;
    };
    const signedNoise = (seed, index) => (mix32((seed + index) >>> 0) % 3) - 1;

    defineGetter(Navigator.prototype, 'webdriver', () => undefined);
    defineGetter(Navigator.prototype, 'platform', () => p.platform);
    defineGetter(Navigator.prototype, 'languages', () => Object.freeze([...p.languages]));
    defineGetter(Navigator.prototype, 'language', () => p.languages[0]);
    defineGetter(Navigator.prototype, 'hardwareConcurrency', () => p.hardwareConcurrency);
    defineGetter(Navigator.prototype, 'deviceMemory', () => p.deviceMemory);
    defineGetter(Navigator.prototype, 'userAgent', () => ua);

    if (navigator.storage && window.StorageManager) {
      try {
        StorageManager.prototype.estimate = async function() {
          const epoch = Math.floor(Date.now() / 600000);
          const variation = (mix32((p.seed ^ epoch) >>> 0) % (512 * 1024 * 1024));
          return {
            quota: Number(p.storage.quota),
            usage: Math.min(Number(p.storage.quota) - 1, Number(p.storage.usageBase) + variation),
          };
        };
      } catch (_) {}
    }

    if (p.battery && p.battery.present) {
      try {
        Object.defineProperty(Navigator.prototype, 'getBattery', {
          configurable: true,
          value: async function() {
            const epoch = Math.floor(Date.now() / 300000);
            const drift = (mix32((p.seed + epoch) >>> 0) % 5) / 100;
            const level = Math.max(0.08, Math.min(1, Number(p.battery.levelBase) + (p.battery.charging ? drift : -drift)));
            return {
              charging: Boolean(p.battery.charging),
              chargingTime: p.battery.charging ? 2700 : Infinity,
              dischargingTime: p.battery.charging ? Infinity : Math.round(level * 16800),
              level,
              addEventListener() {},
              removeEventListener() {},
              dispatchEvent() { return true; },
            };
          },
        });
      } catch (_) {}
    }
    const majorVersion = (ua.match(/Chrome\/(\d+)/) || [null, '126'])[1];
    const uaData = {
      brands: [
        { brand: 'Not/A)Brand', version: '8' },
        { brand: 'Chromium', version: majorVersion },
        { brand: 'Google Chrome', version: majorVersion },
      ],
      mobile: false,
      platform: 'Windows',
      getHighEntropyValues: async (hints) => {
        const values = {
          architecture: 'x86',
          bitness: '64',
          formFactors: ['Desktop'],
          fullVersionList: [
            { brand: 'Not/A)Brand', version: '8.0.0.0' },
            { brand: 'Chromium', version: `${majorVersion}.0.0.0` },
            { brand: 'Google Chrome', version: `${majorVersion}.0.0.0` },
          ],
          mobile: false,
          model: '',
          platform: 'Windows',
          platformVersion: '10.0.0',
          uaFullVersion: `${majorVersion}.0.0.0`,
          wow64: false,
        };
        return Object.fromEntries((hints || []).filter(key => key in values).map(key => [key, values[key]]));
      },
      toJSON() { return { brands: this.brands, mobile: this.mobile, platform: this.platform }; },
    };
    defineGetter(Navigator.prototype, 'userAgentData', () => uaData);

    if (!window.chrome) defineGetter(window, 'chrome', () => ({}));
    if (window.chrome && !window.chrome.runtime) {
      window.chrome.runtime = {
        connect: () => ({
          onDisconnect: { addListener() {} },
          onMessage: { addListener() {} },
          postMessage() {},
        }),
        sendMessage() {},
      };
    }

    try {
      const originalPermissionsQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (parameters) => {
        if (parameters && parameters.name === 'notifications') {
          return Promise.resolve({ state: Notification.permission, onchange: null });
        }
        return originalPermissionsQuery(parameters);
      };
    } catch (_) {}

    if (navigator.connection) {
      defineGetter(navigator.connection, 'effectiveType', () => p.network.effectiveType);
      defineGetter(navigator.connection, 'rtt', () => p.network.rtt);
      defineGetter(navigator.connection, 'downlink', () => p.network.downlink);
      defineGetter(navigator.connection, 'saveData', () => Boolean(p.network.saveData));
    }

    const patchWebGL = (Ctor) => {
      if (!Ctor || !Ctor.prototype) return;
      const originalGetParameter = Ctor.prototype.getParameter;
      Ctor.prototype.getParameter = function(parameter) {
        if (parameter === 37445) return p.webglVendor;
        if (parameter === 37446) return p.webglRenderer;
        return originalGetParameter.apply(this, arguments);
      };
      const originalReadPixels = Ctor.prototype.readPixels;
      if (originalReadPixels) {
        Ctor.prototype.readPixels = function() {
          const result = originalReadPixels.apply(this, arguments);
          const pixels = arguments[6];
          if (pixels && pixels.length > 32) {
            const stride = Math.max(97, Math.floor(pixels.length / 31));
            for (let i = 3; i < pixels.length; i += stride) {
              pixels[i] = Math.max(0, Math.min(255, pixels[i] + signedNoise(p.webglSeed, i)));
            }
          }
          return result;
        };
      }
    };
    patchWebGL(window.WebGLRenderingContext);
    patchWebGL(window.WebGL2RenderingContext);

    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    const noisyCopy = (source) => {
      if (!source.width || !source.height || source.width * source.height > 16_777_216) return source;
      const copy = document.createElement('canvas');
      copy.width = source.width;
      copy.height = source.height;
      const ctx = copy.getContext('2d', { willReadFrequently: true });
      if (!ctx) return source;
      try {
        ctx.drawImage(source, 0, 0);
        const image = ctx.getImageData(0, 0, copy.width, copy.height);
        const stride = Math.max(127, Math.floor(image.data.length / 43));
        for (let i = 0; i < image.data.length; i += stride) {
          image.data[i] = Math.max(0, Math.min(255, image.data[i] + signedNoise(p.canvasSeed, i)));
        }
        ctx.putImageData(image, 0, 0);
        return copy;
      } catch (_) {
        return source;
      }
    };
    HTMLCanvasElement.prototype.toDataURL = function() {
      return originalToDataURL.apply(noisyCopy(this), arguments);
    };
    HTMLCanvasElement.prototype.toBlob = function() {
      return originalToBlob.apply(noisyCopy(this), arguments);
    };

    if (window.AnalyserNode && AnalyserNode.prototype.getFloatFrequencyData) {
      const originalFrequencyData = AnalyserNode.prototype.getFloatFrequencyData;
      AnalyserNode.prototype.getFloatFrequencyData = function(array) {
        const result = originalFrequencyData.apply(this, arguments);
        for (let i = 0; i < array.length; i += 17) {
          array[i] += signedNoise(p.audioSeed, i) * 1e-7;
        }
        return result;
      };
    }

    if (p.webrtcPolicy === 'block') {
      const blocked = function() {
        throw new DOMException('WebRTC disabled by browser policy', 'NotAllowedError');
      };
      defineGetter(window, 'RTCPeerConnection', () => blocked);
      defineGetter(window, 'webkitRTCPeerConnection', () => blocked);
    }

    try {
      delete window.__playwright__eval;
      delete window.__pw_manual;
    } catch (_) {}
  }, { p: profile, ua: userAgent });
}

function randomInt(min, max) {
  const low = Math.ceil(Number(min));
  const high = Math.floor(Number(max));
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function randomDelay(profile, min, max) {
  const p = normalizeProfile(profile);
  const low = Number.isFinite(min) ? min : p.actionDelayMinMs;
  const high = Number.isFinite(max) ? max : p.actionDelayMaxMs;
  return new Promise(resolve => setTimeout(resolve, randomInt(low, Math.max(low, high))));
}

async function humanMoveTo(page, locator) {
  try {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (!box) return;
    const x = box.x + box.width * (0.35 + Math.random() * 0.3);
    const y = box.y + box.height * (0.35 + Math.random() * 0.3);
    await page.mouse.move(x, y, { steps: randomInt(8, 18) });
  } catch (_) {}
}

async function humanClick(page, locator, profile) {
  await humanMoveTo(page, locator);
  await randomDelay(profile, 120, 420);
  await locator.click();
  await randomDelay(profile);
}

async function humanType(page, locator, value, profile) {
  const p = normalizeProfile(profile);
  await humanMoveTo(page, locator);
  await locator.click();
  await locator.fill('');
  await randomDelay(p, 140, 390);
  await locator.type(String(value), {
    delay: randomInt(p.typingDelayMinMs, p.typingDelayMaxMs),
  });
  await randomDelay(p);
}

module.exports = {
  DEFAULT_PROFILE,
  normalizeProfile,
  buildUserAgent,
  getProxyFromEnv,
  getLaunchOptions,
  getContextOptions,
  apply,
  randomDelay,
  humanMoveTo,
  humanClick,
  humanType,
};
