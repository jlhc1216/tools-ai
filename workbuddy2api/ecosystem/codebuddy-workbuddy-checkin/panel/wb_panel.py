#!/usr/bin/env python3
"""
WorkBuddy Checkin Panel - Apple Style Dashboard
Monitors WorkBuddy account checkin status, credits, and cookie health.
Runs on iStoreOS (OpenWrt) with Python 3.11.
"""

import json
import os
import re
import time
import base64
import copy
import math
import hashlib
import ipaddress
import secrets
import shutil
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from datetime import datetime, timezone, timedelta
from urllib.parse import urlparse, parse_qs, unquote
import ssl as _ssl
import urllib.request as _urlreq
import urllib.error as _urlerr
from uuid import uuid4

# ============ Configuration ============
# 安装根目录：默认取本文件上级目录（项目根），可用环境变量 WB_INSTALL_DIR 覆盖
INSTALL_DIR = os.environ.get(
    'WB_INSTALL_DIR',
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)
DATA_DIR = os.path.join(INSTALL_DIR, 'data')
COOKIE_FILE = os.path.join(DATA_DIR, 'wb_cookies.json')
LOG_FILE = os.path.join(DATA_DIR, 'wb_checkin.log')
HISTORY_FILE = os.path.join(DATA_DIR, 'checkin_history.json')
API_KEYS_FILE = os.path.join(DATA_DIR, 'api_keys.json')
PROXY_CONFIG_FILE = os.path.join(DATA_DIR, 'proxy_config.json')
ENVIRONMENT_CONFIG_FILE = os.path.join(DATA_DIR, 'environment_config.json')
LOGIN_RISK_STATE_FILE = os.path.join(DATA_DIR, 'login_risk_state.json')
ACCOUNT_ENVIRONMENTS_FILE = os.path.join(DATA_DIR, 'account_environments.json')
ACCOUNT_SEQUENCE_FILE = os.path.join(DATA_DIR, 'account_sequence.json')
USAGE_HISTORY_FILE = os.path.join(DATA_DIR, 'usage_history.json')
BANNED_ACCOUNTS_FILE = os.path.join(DATA_DIR, 'banned_accounts.json')
USAGE_HISTORY_RETENTION_SECONDS = 45 * 24 * 3600
ENVIRONMENT_SNAPSHOT_DIR = os.path.join(DATA_DIR, 'environment_snapshots')
HTML_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'index.html')
STEALTH_JS = os.path.join(INSTALL_DIR, 'stealth.js')
PORT = 8092
TZ_OFFSET = 8  # UTC+8
CHECKIN_SCHEDULE_HOUR = 5
MAX_JSON_BODY_BYTES = 1024 * 1024
MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024
MAX_CHECKIN_LOG_READ_BYTES = 4 * 1024 * 1024
MAX_RECENT_LOG_READ_BYTES = 256 * 1024
ACCOUNT_LOCK_TIMEOUT_SECONDS = 15
ACCOUNT_LOCK_STALE_SECONDS = 120
CHECKIN_ACCOUNT_MAX_DURATION = 6 * 60
GENKEY_MAX_DURATION = 3 * 60
GENKEY_OPERATION_TTL = 10 * 60
GENKEY_OPERATION_CACHE_LIMIT = 32
OAUTH_MAX_DURATION = 5 * 60
DEFAULT_TOKEN_DOMAIN = 'copilot.tencent.com'

# Background profile refresh (pageText + cookies). Independent of checkin flow.
PROFILE_REFRESH_SCRIPT = os.path.join(INSTALL_DIR, 'wb_profile_refresh.js')
PROFILE_REFRESH_INTERVAL = 15 * 60  # seconds between automatic runs
PROFILE_REFRESH_INITIAL_DELAY = 30  # seconds to wait after panel start before first run
PROFILE_REFRESH_MAX_DURATION = 5 * 60  # hard cap to avoid zombie containers
PROFILE_REFRESH_CONTAINER = 'wb-profile-refresh'

# ============ Global State ============
checkin_running = False
checkin_output = []
checkin_lock = threading.Lock()
checkin_started_at = None
checkin_completed_at = None
checkin_last_exit_code = None
checkin_operation_id = None
checkin_target_account = None

genkey_running = False
genkey_output = []
genkey_result = None
genkey_operation = None
genkey_operations = {}
genkey_lock = threading.Lock()

# 批量密钥删除复用现有单账号 worker。独立维护任务状态，保持原有轮询契约，
# 同时避免两个 worker 并发修改共享的密钥存储。
bulk_genkey_running = False
bulk_genkey_operation = None
bulk_genkey_operations = {}
bulk_genkey_lock = threading.Lock()
BULK_GENKEY_OPERATION_TTL = 15 * 60
BULK_GENKEY_OPERATION_CACHE_LIMIT = 16

# Profile refresh background state
profile_refresh_state = {
    'running': False,
    'last_at': None,
    'last_status': None,        # 'ok' | 'fail' | 'error' | 'skipped'
    'last_duration': None,      # seconds
    'last_summary': None,       # e.g. "7 ok, 0 fail"
    'last_log_tail': [],        # last N lines for diagnostics
    'next_run_at': None,        # epoch seconds for next scheduled run
    'reason': None,             # 'auto' | 'manual' | None
    'started_at': None,
    'operation_id': None,
    'target_accounts': [],
    'pending_accounts': [],
}
profile_refresh_lock = threading.Lock()
profile_refresh_pending_accounts = set()
profile_refresh_pending_all = False

oauth_running = False
oauth_output = []
oauth_result = None
oauth_access_token = None
oauth_access_expires_at = 0
oauth_lock = threading.Lock()

# Phone login session (Playwright in Docker)
phone_login_container = None
phone_login_mode = None
phone_login_session = None
phone_login_lock = threading.Lock()
account_environment_lock = threading.Lock()
environment_config_lock = threading.RLock()
proxy_config_lock = threading.RLock()
login_risk_lock = threading.RLock()
environment_snapshot_lock = threading.RLock()
cookie_file_lock = threading.RLock()
proxy_sessions_lock = threading.RLock()
atomic_write_locks_guard = threading.Lock()
atomic_write_locks = {}
PHONE_LOGIN_SCRIPT = os.path.join(INSTALL_DIR, 'wb_phone_login.js')
PHONE_LOGIN_ROOT = '/tmp/wb-phone-login'
PHONE_LOGIN_RUNTIME = os.path.join(PHONE_LOGIN_ROOT, 'current.json')
PHONE_RESEND_COOLDOWN_SECONDS = 60

CONTAINER_BROWSER_HOSTS = ('download.codebuddy.cn',)
CONTAINER_DOH_ENDPOINTS = (
    'https://cloudflare-dns.com/dns-query',
    'https://dns.google/resolve',
)
CONTAINER_DNS_CACHE_SECONDS = 300
container_dns_cache = {}
container_dns_lock = threading.Lock()

DEFAULT_ENVIRONMENT_CONFIG = {
    'enabled': True,
    'region': 'HK',
    'locale': 'zh-HK',
    'timezone': 'Asia/Hong_Kong',
    'accept_language': 'zh-HK,zh-Hant;q=0.9,en-HK;q=0.8,en;q=0.7',
    'webrtc_policy': 'proxy_only',
    'rotate_profile': False,
    'persist_account_profile': True,
    'proxy_required': False,
    'network_preflight': True,
    'preflight_strict': False,
    'expected_country': 'HK',
    'disable_ipv6': True,
    'dns_servers': ['1.1.1.1', '8.8.8.8'],
    'action_delay_min_ms': 320,
    'action_delay_max_ms': 1050,
    'typing_delay_min_ms': 45,
    'typing_delay_max_ms': 125,
    'min_session_interval_seconds': 20,
    'max_failures_before_cooldown': 2,
    'risk_cooldown_seconds': 900,
    'cooldown_blocks_start': False,
}

DEVICE_ENVIRONMENT_TEMPLATES = (
    {
        'name': 'win-intel-1366',
        'viewport': {'width': 1365, 'height': 768},
        'screen': {'width': 1366, 'height': 768},
        'hardwareConcurrency': 4,
        'deviceMemory': 8,
        'manufacturer': 'Lenovo',
        'model': 'IdeaPad 3 15ITL6',
        'cpuModel': '11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz',
        'diskGB': 512,
        'displayModel': 'BOE NV156FHM-N48',
        'biosVendor': 'LENOVO',
        'webglVendor': 'Google Inc. (Intel)',
        'webglRenderer': 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    {
        'name': 'win-intel-1536',
        'viewport': {'width': 1536, 'height': 864},
        'screen': {'width': 1536, 'height': 864},
        'hardwareConcurrency': 8,
        'deviceMemory': 8,
        'manufacturer': 'Dell Inc.',
        'model': 'Inspiron 5510',
        'cpuModel': '11th Gen Intel(R) Core(TM) i7-11390H @ 3.40GHz',
        'diskGB': 512,
        'displayModel': 'AUO B156HAN02.1',
        'biosVendor': 'Dell Inc.',
        'webglVendor': 'Google Inc. (Intel)',
        'webglRenderer': 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    {
        'name': 'win-amd-1920',
        'viewport': {'width': 1920, 'height': 1080},
        'screen': {'width': 1920, 'height': 1080},
        'hardwareConcurrency': 12,
        'deviceMemory': 8,
        'manufacturer': 'ASUSTeK COMPUTER INC.',
        'model': 'VivoBook M1603QA',
        'cpuModel': 'AMD Ryzen 7 5800H with Radeon Graphics',
        'diskGB': 1024,
        'displayModel': 'CMN N160JME-GQ1',
        'biosVendor': 'American Megatrends International, LLC.',
        'webglVendor': 'Google Inc. (AMD)',
        'webglRenderer': 'ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
)

# ============ Utility Functions ============

def now_str():
    tz = timezone(timedelta(hours=TZ_OFFSET))
    return datetime.now(tz).strftime('%Y-%m-%d %H:%M:%S')

def now_ts():
    return time.time()

def decode_jwt(token):
    """Decode JWT payload without verification"""
    try:
        parts = token.split('.')
        if len(parts) < 2:
            return {}
        payload = parts[1]
        payload += '=' * (4 - len(payload) % 4)
        return json.loads(base64.b64decode(payload))
    except Exception:
        return {}

def days_until(ts):
    """Calculate days until a Unix timestamp"""
    if not ts or ts <= 0:
        return None
    remaining = ts - now_ts()
    if remaining <= 0:
        return 0
    return int(remaining / 86400)

def normalize_unix_ts(value):
    """Return a finite Unix timestamp in seconds, or None for session/invalid values."""
    try:
        ts = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(ts) or ts <= 0:
        return None
    # Accept accidental millisecond timestamps without misclassifying them as far-future dates.
    if ts > 100_000_000_000:
        ts /= 1000
    return ts if ts > 0 else None


def normalize_expiry_ts(value):
    """Normalize numeric, ISO, or HTTP-date expiry values to Unix seconds."""
    timestamp = normalize_unix_ts(value)
    if timestamp is not None:
        return timestamp
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    try:
        parsed = parsedate_to_datetime(raw)
    except (TypeError, ValueError, OverflowError):
        try:
            parsed = datetime.fromisoformat(raw.replace('Z', '+00:00'))
        except (TypeError, ValueError, OverflowError):
            return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def hours_until(ts):
    """Calculate signed hours until a Unix timestamp."""
    normalized = normalize_unix_ts(ts)
    if normalized is None:
        return None
    return round((normalized - now_ts()) / 3600, 1)


def finite_number(value):
    """将输入转为有限浮点数，非法值返回 None。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def normalize_plan_name(value):
    """将官方套餐名称映射为面板使用的简短名称。"""
    name = str(value or '').strip()
    for label in ('旗舰版', '高级版', '青春版', '专业版', '个人标准版', '体验版', '企业版'):
        if label in name:
            return label
    return name or None


def snapshot_days_left(value):
    """计算 ISO 格式本地到期时间的剩余天数。"""
    if not value:
        return None
    try:
        timestamp = normalize_unix_ts(value)
        if timestamp is not None:
            return round((timestamp - now_ts()) / 86400, 1)
        parsed = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone(timedelta(hours=TZ_OFFSET)))
        return round((parsed.timestamp() - now_ts()) / 86400, 1)
    except (TypeError, ValueError):
        return None


def snapshot_datetime(value):
    """将接口时间戳或日期文本统一为面板日期格式。"""
    if not value:
        return None
    timestamp = normalize_unix_ts(value)
    if timestamp is not None:
        local_tz = timezone(timedelta(hours=TZ_OFFSET))
        return datetime.fromtimestamp(timestamp, local_tz).strftime('%Y-%m-%d %H:%M:%S')
    return str(value)


# ============ Data Parsing ============

_AUTHENTICATION_COOKIE_NAMES = frozenset({
    'KEYCLOAK_IDENTITY',
    'KEYCLOAK_SESSION',
    'session',
})


def _authentication_cookie_is_current(cookie):
    """Match the OAuth worker's domain, value, and expiry checks."""
    if not isinstance(cookie, dict):
        return False
    if str(cookie.get('name') or '') not in _AUTHENTICATION_COOKIE_NAMES:
        return False
    if not str(cookie.get('value') or '').strip():
        return False
    domain = str(cookie.get('domain') or '').lstrip('.').lower()
    if domain != 'codebuddy.cn' and not domain.endswith('.codebuddy.cn'):
        return False
    try:
        expires = float(cookie.get('expires', -1))
    except (TypeError, ValueError):
        expires = -1
    return not (expires > 0 and expires <= now_ts())


def _account_oauth_auth_mode(account):
    """Return the credential path the OAuth worker will actually use."""
    auth_session = account.get('authSession') if isinstance(account.get('authSession'), dict) else {}
    auth = auth_session.get('auth') if isinstance(auth_session.get('auth'), dict) else {}
    has_access_token = bool(auth.get('accessToken'))
    has_refresh_token = bool(auth.get('refreshToken'))
    if has_access_token and has_refresh_token:
        return 'token_at_rt'
    if any(_authentication_cookie_is_current(cookie) for cookie in account.get('cookies', [])):
        return 'cookie'
    if has_access_token or has_refresh_token:
        return 'refresh_token_required'
    return 'login_required'

def parse_cookies():
    """Parse cookie JSON and extract account information"""
    try:
        data = _load_account_records(allow_missing=True)
    except Exception:
        return []

    accounts = []
    for acc in data:
        user_info = acc.get('userInfo', {})
        auth_session = acc.get('authSession') if isinstance(acc.get('authSession'), dict) else {}
        auth_data = auth_session.get('auth') if isinstance(auth_session.get('auth'), dict) else {}
        auth_account = auth_session.get('account') if isinstance(auth_session.get('account'), dict) else {}
        access_payload = decode_jwt(auth_data.get('accessToken', '')) if auth_session else {}
        usage_snapshot = acc.get('usageSnapshot') if isinstance(acc.get('usageSnapshot'), dict) else {}
        profile_sync = acc.get('profileSync') if isinstance(acc.get('profileSync'), dict) else {}
        page_text = user_info.get('pageText', '') or ''
        lines = page_text.split('\n')
        token_claim_name = str(
            access_payload.get('preferred_username')
            or access_payload.get('nickname')
            or access_payload.get('phone_number')
            or ''
        ).strip()
        user_info_name = str(user_info.get('name') or '').strip()
        if token_claim_name and re.fullmatch(r'Account\s+\d+', user_info_name, re.IGNORECASE):
            user_info_name = ''
        stored_name = str(
            user_info_name
            or auth_account.get('nickname')
            or auth_account.get('phoneNumber')
            or auth_account.get('name')
            or auth_account.get('uin')
            or token_claim_name
            or ''
        ).strip()

        # Prefer the stored name; a reliably parsed profile name may override it.
        name = stored_name or f'Account {acc["index"]}'
        for i, line in enumerate(lines):
            if line.strip() == '退出登录' and i + 1 < len(lines):
                candidate = lines[i + 1].strip()
                if candidate and '退出' not in candidate and 2 <= len(candidate) <= 80:
                    name = candidate
                    break

        # Plan stays unknown until a known value is present in the profile snapshot.
        plan = None
        for i, line in enumerate(lines):
            if '订阅计划' in line and i + 1 < len(lines):
                next_line = lines[i + 1].strip()
                if next_line in ('体验版', '个人标准版', '专业版', '企业版'):
                    plan = next_line
                    break
            elif line.strip() in ('体验版', '个人标准版', '专业版', '企业版'):
                # Fallback: first occurrence of a known plan name
                if plan is None:
                    plan = line.strip()

        # Credits are unknown until the complete profile marker and remaining value exist.
        credits_used = None
        credits_total = None
        credits_remaining = None
        profile_ready = False
        for i, line in enumerate(lines):
            m = re.search(r'([\d.]+)/(\d+)\s*积分.*基础用量', line)
            if m:
                remaining_match = None
                for nearby in lines[i + 1:i + 4]:
                    remaining_match = re.search(r'([\d.]+)\s*剩余', nearby)
                    if remaining_match:
                        break
                if remaining_match:
                    credits_used = float(m.group(1))
                    credits_total = float(m.group(2))
                    credits_remaining = float(remaining_match.group(1))
                    profile_ready = True
                break

        # Gift packs: "98.10/100积分 （已用/总量）使用中" or "0/100积分 （已用/总量）"
        gift_packs = []
        for i, line in enumerate(lines):
            m = re.search(r'([\d.]+)/(\d+)积分.*已用/总量', line)
            if m:
                gp = {
                    'used': float(m.group(1)),
                    'total': float(m.group(2)),
                    'remaining': float(m.group(2)) - float(m.group(1)),
                    'active': '使用中' in line,
                }
                if i + 1 < len(lines):
                    em = re.search(r'到期时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})', lines[i + 1])
                    if em:
                        gp['expiry'] = em.group(1)
                        # Calculate days until expiry
                        try:
                            exp_dt = datetime.strptime(em.group(1), '%Y-%m-%d %H:%M:%S')
                            gp['days_left'] = round((exp_dt.timestamp() - now_ts()) / 86400, 1)
                        except Exception:
                            gp['days_left'] = None
                gift_packs.append(gp)

        # 令牌账号使用结构化快照，不依赖网页文本解析。
        snapshot_credits = usage_snapshot.get('credits') if isinstance(usage_snapshot.get('credits'), dict) else {}
        snapshot_used = finite_number(snapshot_credits.get('used'))
        snapshot_total = finite_number(snapshot_credits.get('total'))
        snapshot_remaining = finite_number(snapshot_credits.get('remaining'))
        if snapshot_used is not None and snapshot_total is not None and snapshot_remaining is not None:
            credits_used = snapshot_used
            credits_total = snapshot_total
            credits_remaining = snapshot_remaining
            profile_ready = True
            plan = normalize_plan_name(usage_snapshot.get('plan')) or plan

            raw_gift_packs = usage_snapshot.get('giftPacks')
            if raw_gift_packs is None:
                raw_gift_packs = usage_snapshot.get('gift_packs')
            if isinstance(raw_gift_packs, list):
                gift_packs = []
                for raw_pack in raw_gift_packs:
                    if not isinstance(raw_pack, dict):
                        continue
                    used = finite_number(raw_pack.get('used'))
                    total = finite_number(raw_pack.get('total'))
                    remaining = finite_number(raw_pack.get('remaining'))
                    if used is None or total is None:
                        continue
                    if remaining is None:
                        remaining = max(0, total - used)
                    expiry = snapshot_datetime(raw_pack.get('expiry'))
                    gift_packs.append({
                        'used': used,
                        'total': total,
                        'remaining': remaining,
                        'active': bool(raw_pack.get('active', True)),
                        'expiry': expiry,
                        'days_left': snapshot_days_left(expiry),
                    })

        # Next renewal date
        renewal = None
        for line in lines:
            m = re.search(r'下次权益周期更新时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})', line)
            if m:
                renewal = m.group(1)
                break
        if usage_snapshot.get('renewal'):
            renewal = str(usage_snapshot['renewal'])

        # Last checkin date from page
        last_checkin_page = None
        for line in lines:
            m = re.search(r'(\d+)月(\d+)日已领取', line)
            if m:
                last_checkin_page = f'{m.group(1)}月{m.group(2)}日'
                break
        if usage_snapshot.get('lastCheckinPage'):
            last_checkin_page = str(usage_snapshot['lastCheckinPage'])
        elif isinstance(usage_snapshot.get('checkinStatus'), dict):
            checkin_snapshot = usage_snapshot['checkinStatus']
            if checkin_snapshot.get('today_checked_in'):
                local_now = datetime.now(timezone(timedelta(hours=TZ_OFFSET)))
                last_checkin_page = f'{local_now.month}月{local_now.day}日'

        # JWT and session info from cookies
        jwt_exp = None
        jwt_iat = None
        session_exp = None
        kc_session_exp = None
        user_id = None
        for cookie in acc.get('cookies', []):
            if not isinstance(cookie, dict):
                continue
            if cookie.get('name') == 'KEYCLOAK_IDENTITY':
                payload = decode_jwt(cookie.get('value', ''))
                jwt_exp = payload.get('exp')
                jwt_iat = payload.get('iat')
            elif cookie.get('name') == 'KEYCLOAK_SESSION':
                m = re.search(r'copilot/([a-f0-9-]+)', cookie.get('value', ''))
                if m:
                    user_id = m.group(1)
                kc_session_exp = cookie.get('expires')
            elif cookie.get('name') == 'session':
                session_exp = cookie.get('expires')

        # WorkBuddy 浏览器授权使用可刷新的 Bearer Token，显式时间戳单位为毫秒。
        if auth_session:
            jwt_exp = auth_data.get('expiresAt') or access_payload.get('exp')
            jwt_iat = auth_data.get('lastRefreshTime') or access_payload.get('iat')
            session_exp = auth_data.get('refreshExpiresAt')
            user_id = auth_account.get('uid') or user_id

        jwt_exp = normalize_unix_ts(jwt_exp)
        jwt_iat = normalize_unix_ts(jwt_iat)
        jwt_days = days_until(jwt_exp)
        jwt_hours_left = hours_until(jwt_exp)
        if jwt_exp is None:
            jwt_status = 'unknown'
        elif jwt_hours_left <= 0:
            jwt_status = 'expired'
        elif jwt_hours_left <= 24 * 30:
            jwt_status = 'warning'
        else:
            jwt_status = 'ok'

        # capturedAt is the last time the cookie snapshot was refreshed. It is not an expiry time.
        captured_ts = None
        captured_at = acc.get('capturedAt')
        if captured_at:
            try:
                dt = datetime.fromisoformat(str(captured_at).replace('Z', '+00:00'))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone(timedelta(hours=TZ_OFFSET)))
                captured_ts = dt.timestamp()
            except (TypeError, ValueError):
                pass

        cookie_age_hours = None
        if captured_ts is not None:
            cookie_age_hours = max(0, round((now_ts() - captured_ts) / 3600, 1))

        cookie_session_exp = kc_session_exp if normalize_expiry_ts(kc_session_exp) is not None else session_exp
        session_exp_ts = (
            normalize_unix_ts(session_exp)
            if auth_session
            else normalize_expiry_ts(cookie_session_exp)
        )
        session_expires_in_hours = hours_until(session_exp_ts)
        has_refresh_token = bool(auth_data.get('refreshToken'))
        has_keycloak_session = any(
            isinstance(c, dict) and c.get('name') == 'KEYCLOAK_SESSION'
            for c in acc.get('cookies', [])
        )
        has_session_cookie = any(
            isinstance(c, dict) and c.get('name') == 'session'
            for c in acc.get('cookies', [])
        )
        has_identity_cookie = any(
            isinstance(c, dict) and c.get('name') == 'KEYCLOAK_IDENTITY' and c.get('value')
            for c in acc.get('cookies', [])
        )
        oauth_auth_mode = _account_oauth_auth_mode(acc)
        if auth_session and session_exp_ts is not None:
            session_cookie_type = 'token'
            if session_expires_in_hours <= 0:
                session_status = 'expired'
            elif session_expires_in_hours <= 24 * 7:
                session_status = 'warning'
            else:
                session_status = 'ok'
        elif auth_session and has_refresh_token:
            session_cookie_type = 'token'
            session_status = 'session'
        elif auth_session and auth_data.get('accessToken'):
            session_cookie_type = 'token'
            session_status = 'expired' if jwt_status == 'expired' else 'warning'
        elif auth_session:
            session_cookie_type = 'missing'
            session_status = 'missing'
        elif session_exp_ts is not None:
            session_cookie_type = 'persistent'
            if session_expires_in_hours <= 0:
                session_status = 'expired'
            elif session_expires_in_hours <= 24 * 7:
                session_status = 'warning'
            else:
                session_status = 'ok'
        elif has_keycloak_session or has_session_cookie:
            # expires=-1 is a browser-session cookie. Its lifetime cannot be derived from storage alone.
            session_cookie_type = 'session'
            session_status = 'session'
        else:
            session_cookie_type = 'missing'
            session_status = 'missing'

        if jwt_status == 'expired' or session_status == 'expired':
            auth_status = 'expired'
        elif jwt_status == 'warning' or session_status == 'warning':
            auth_status = 'warning'
        elif jwt_status == 'ok' and session_status in ('ok', 'session'):
            auth_status = 'ok'
        else:
            auth_status = 'unknown'

        # Avatar color based on name hash
        colors = [
            ('#FF6B6B', '#FF8E8E'),  # red
            ('#4ECDC4', '#6EE7DC'),  # teal
            ('#45B7D1', '#6CD0E8'),  # blue
            ('#FFA07A', '#FFB899'),  # orange
            ('#98D8C8', '#B5E5D8'),  # mint
            ('#F7DC6F', '#F9E79F'),  # yellow
            ('#BB8FCE', '#C9A0DC'),  # purple
            ('#85C1E9', '#AED6F1'),  # light blue
        ]
        color_idx = sum(ord(c) for c in name) % len(colors)
        avatar_colors = colors[color_idx]

        explicit_profile_sync_status = str(profile_sync.get('status') or '').strip().lower()
        profile_sync_code = str(profile_sync.get('code') or '')
        credential_error = bool(auth_session) or profile_sync_code in {
            'ACCESS_TOKEN_REJECTED',
            'COOKIE_SESSION_EXPIRED',
        }
        if explicit_profile_sync_status == 'pending' or (
            explicit_profile_sync_status == 'error' and credential_error
        ):
            # A newly imported or rejected credential must not inherit an older snapshot.
            profile_ready = False
        profile_sync_status = explicit_profile_sync_status or ('ready' if profile_ready else 'pending')

        accounts.append({
            'index': acc['index'],
            'name': name,
            'initial': name[0].upper() if name else '?',
            'plan': plan,
            'profile_ready': profile_ready,
            'profile_sync_status': profile_sync_status,
            'profile_sync_code': profile_sync_code,
            'profile_sync_error': str(profile_sync.get('message') or '')[:200],
            'profile_sync_updated_at': profile_sync.get('updatedAt'),
            'avatar_colors': avatar_colors,
            'credits': {
                'used': credits_used,
                'total': credits_total,
                'remaining': credits_remaining,
                'percent': round((credits_used / credits_total * 100), 1) if profile_ready and credits_total > 0 else None,
                'gift_packs': gift_packs if profile_ready else []
            },
            'renewal': renewal,
            'last_checkin_page': last_checkin_page,
            'jwt_exp': jwt_exp,
            'jwt_iat': jwt_iat,
            'jwt_days_left': jwt_days,
            'jwt_status': jwt_status,
            'session_exp': session_exp_ts,
            'session_cookie_type': session_cookie_type,
            'session_expires_in_hours': session_expires_in_hours,
            'session_hours_left': session_expires_in_hours,  # compatibility: hours until persistent cookie expiry
            'session_status': session_status,
            'auth_status': auth_status,
            'cookie_age_hours': cookie_age_hours,
            'captured_at': captured_at,
            'user_id': user_id,
            'auth_type': 'token' if auth_session else 'cookie',
            'refresh_available': has_refresh_token if auth_session else None,
            'oauth_auth_mode': oauth_auth_mode,
            'oauth_ready': oauth_auth_mode in ('cookie', 'token_at_rt'),
        })

    return accounts


def checkin_log_time_to_local(ts):
    """Convert checkin container ISO/UTC log timestamps to the panel timezone."""
    try:
        utc_dt = datetime.strptime(ts, '%Y-%m-%d %H:%M:%S').replace(tzinfo=timezone.utc)
        local_tz = timezone(timedelta(hours=TZ_OFFSET))
        return utc_dt.astimezone(local_tz).strftime('%Y-%m-%d %H:%M:%S')
    except (TypeError, ValueError):
        return ts


def _read_text_tail(path, maximum_bytes):
    """Read at most the final maximum_bytes from a UTF-8 text file."""
    try:
        with open(path, 'rb') as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            offset = max(0, size - max(1, int(maximum_bytes)))
            handle.seek(offset)
            content = handle.read()
    except Exception:
        return ''
    if offset:
        newline = content.find(b'\n')
        content = content[newline + 1:] if newline >= 0 else b''
    return content.decode('utf-8', 'replace')


def parse_log():
    """Parse checkin log and extract session history in the panel timezone."""
    if not os.path.exists(LOG_FILE):
        return []
    content = _read_text_tail(LOG_FILE, MAX_CHECKIN_LOG_READ_BYTES)
    if not content:
        return []

    sessions = []
    current = None
    last_ts = None

    for line in content.split('\n'):
        line = line.strip()
        if not line:
            continue

        m = re.match(r'\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]\s*(.*)', line)
        if m:
            ts = checkin_log_time_to_local(m.group(1))
            msg = m.group(2)
            last_ts = ts
            # Skip empty messages (from log lines starting with \n)
            if not msg:
                continue
        else:
            # Continuation line (no timestamp) - use last known timestamp
            ts = last_ts
            msg = line
            if ts is None:
                continue  # No timestamp yet, skip

        if '=== WorkBuddy Daily Checkin Start ===' in msg:
            current = {
                'timestamp': ts,
                'date': ts[:10],
                'time': ts[11:19],
                'accounts': [],
                'success': 0,
                'already': 0,
                'fail': 0,
                'total_credits': 0,
                '_streaks': {}
            }

        elif current is not None:
            # Summary line (check before _current to avoid being caught)
            # New format: "X new, Y already, Z fail"
            # Old format: "X success, Y fail"
            if '=== Summary:' in msg:
                sm_new = re.search(r'(\d+)\s*new,\s*(\d+)\s*already,\s*(\d+)\s*fail', msg)
                sm_old = re.search(r'(\d+)\s*success,\s*(\d+)\s*fail', msg)
                if sm_new:
                    current['success'] = int(sm_new.group(1))
                    current['already'] = int(sm_new.group(2))
                    current['fail'] = int(sm_new.group(3))
                elif sm_old:
                    current['success'] = int(sm_old.group(1))
                    current['fail'] = int(sm_old.group(2))
                current.pop('_current', None)

            # Session end
            elif '=== Checkin Complete ===' in msg:
                current.pop('_current', None)
                current.pop('_streaks', None)
                sessions.append(current)
                current = None

            # Cookies saved line (not an account detail)
            elif msg.startswith('Cookies auto-updated') or msg.startswith('WARNING:'):
                current.pop('_current', None)

            # Detailed account section header
            elif msg.startswith('--- Account'):
                am = re.match(r'--- Account (\d+): (.+) ---', msg)
                if am:
                    current['_current'] = {'index': int(am.group(1)), 'name': am.group(2)}

            # Detailed info lines (only if _current is set)
            elif '_current' in current:
                acc = current['_current']
                if 'Streak:' in msg and 'Credit:' in msg:
                    sm = re.search(r'Streak:\s*(\d+)', msg)
                    cm = re.search(r'Credit:\s*(\d+)', msg)
                    if sm:
                        acc['streak'] = int(sm.group(1))
                        current['_streaks'][acc['index']] = acc['streak']
                    if cm:
                        acc['credit'] = int(cm.group(1))
                elif 'SUCCESS!' in msg:
                    cm = re.search(r'\+(\d+)\s*credits', msg)
                    sm = re.search(r'streak:\s*(\d+)', msg)
                    if cm:
                        acc['credit'] = int(cm.group(1))
                        current['total_credits'] += acc['credit']
                    if sm:
                        acc['streak'] = int(sm.group(1))
                        current['_streaks'][acc['index']] = acc['streak']
                    acc['status'] = 'success'
                elif 'Already checked in' in msg:
                    acc['status'] = 'already'
                elif 'AUTH FAILED' in msg or 'auth_expired' in msg:
                    acc['status'] = 'auth_failed'
                elif 'EXCEPTION' in msg or 'ERROR' in msg:
                    acc['status'] = 'error'

            # Summary account line: "Account 1 (Mentality.): already - msg"
            elif re.match(r'Account\s+\d+\s*\(', msg):
                am = re.match(r'Account\s+(\d+)\s*\(([^)]+)\):\s*(\w+)\s*-\s*(.+)', msg)
                if am:
                    idx = int(am.group(1))
                    status = am.group(3)
                    message = am.group(4)
                    streak = current.get('_streaks', {}).get(idx)
                    found = False
                    for a in current['accounts']:
                        if a['index'] == idx:
                            a['status'] = status
                            a['message'] = message
                            if streak:
                                a['streak'] = streak
                            found = True
                            break
                    if not found:
                        current['accounts'].append({
                            'index': idx,
                            'name': am.group(2),
                            'status': status,
                            'streak': streak,
                            'credit': None,
                            'message': message
                        })

            elif '=== Checkin Complete ===' in msg:
                current.pop('_current', None)
                current.pop('_streaks', None)
                sessions.append(current)
                current = None

    if current:
        current.pop('_current', None)
        current.pop('_streaks', None)
        sessions.append(current)

    return sessions


def get_next_run():
    """Get the next daily check-in run in the router's UTC+8 timezone."""
    tz = timezone(timedelta(hours=TZ_OFFSET))
    now = datetime.now(tz)
    nxt = now.replace(hour=CHECKIN_SCHEDULE_HOUR, minute=0, second=0, microsecond=0)
    if nxt <= now:
        nxt += timedelta(days=1)
    return nxt.strftime('%Y-%m-%d %H:%M:%S')


def get_recent_log(n=80):
    """Get recent log lines"""
    if not os.path.exists(LOG_FILE):
        return []
    content = _read_text_tail(LOG_FILE, MAX_RECENT_LOG_READ_BYTES)
    limit = max(0, int(n))
    return content.splitlines()[-limit:] if content and limit else []


def trigger_checkin(account=None):
    """Trigger manual checkin in a background thread. If account is specified, only checkin that account."""
    global checkin_running, checkin_output, checkin_started_at, checkin_completed_at
    global checkin_last_exit_code, checkin_operation_id, checkin_target_account
    with checkin_lock:
        if bulk_genkey_running:
            return {
                'status': 'busy',
                'code': 'BULK_GENKEY_BUSY',
                'error': 'A bulk API key operation is running',
            }
        if checkin_running:
            return {
                'status': 'already_running',
                'operation_id': checkin_operation_id,
                'account': checkin_target_account,
                'started_at': checkin_started_at,
            }
        available_accounts = sorted(int(item['index']) for item in parse_cookies())
        targets = [int(account)] if account is not None else available_accounts
        if not targets:
            return {'status': 'error', 'error': 'No accounts available'}
        if any(target not in available_accounts for target in targets):
            return {'status': 'error', 'error': 'Account not found'}
        checkin_running = True
        checkin_output = []
        checkin_started_at = now_str()
        checkin_completed_at = None
        checkin_last_exit_code = None
        checkin_operation_id = uuid4().hex
        checkin_target_account = int(account) if account is not None else None
        operation_id = checkin_operation_id

    def run():
        global checkin_running, checkin_output, checkin_completed_at, checkin_last_exit_code
        final_exit_code = 1
        try:
            label = f'Account {account}' if account else 'all accounts'
            checkin_output.append(f'[{now_str()}] Manual checkin triggered for {label}...')
            exit_codes = []
            for position, target in enumerate(targets, 1):
                checkin_output.append(
                    f'[{now_str()}] Isolated account run {position}/{len(targets)} (Account {target})'
                )
                container_name = f'wb-checkin-{target}'
                cmd = ['docker', 'run', '--rm', '--log-driver', 'none', '--name', container_name]
                cmd.extend(get_worker_container_security_args())
                cmd.extend(get_account_container_args(target))
                cmd.extend(get_container_host_override_args())
                cmd.extend([
                    '-v', f'{DATA_DIR}:/data',
                    '-v', f'{INSTALL_DIR}/wb_checkin.js:/app/wb_checkin.js:ro',
                ])
                cmd.extend(get_proxy_env_vars(target))
                cmd.extend(['-e', f'TARGET_ACCOUNT={target}', 'wb-checkin'])
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True
                )
                completed, timed_out = _start_container_watchdog(
                    container_name,
                    CHECKIN_ACCOUNT_MAX_DURATION,
                )
                try:
                    for line in proc.stdout:
                        checkin_output.append(line.rstrip('\n'))
                    proc.wait()
                finally:
                    completed.set()
                account_exit_code = 124 if timed_out.is_set() else proc.returncode
                if timed_out.is_set():
                    checkin_output.append(
                        f'[{now_str()}] Account {target} timed out and its container was removed'
                    )
                exit_codes.append(account_exit_code)
            rc = next((code for code in exit_codes if code != 0), 0)
            final_exit_code = rc
            checkin_output.append(f'[{now_str()}] Checkin finished (exit code: {rc})')
        except Exception as e:
            checkin_output.append(f'[{now_str()}] ERROR: {e}')
        finally:
            with checkin_lock:
                checkin_running = False
                checkin_last_exit_code = final_exit_code
                checkin_completed_at = now_str()

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return {
        'status': 'started',
        'operation_id': operation_id,
        'account': checkin_target_account,
        'started_at': checkin_started_at,
    }



def load_banned_accounts():
    try:
        if os.path.exists(BANNED_ACCOUNTS_FILE):
            with open(BANNED_ACCOUNTS_FILE, 'r', encoding='utf-8') as fh:
                data = json.load(fh)
            if isinstance(data, dict):
                return set(str(x) for x in data.get('banned', []))
            if isinstance(data, list):
                return set(str(x) for x in data)
    except Exception:
        pass
    return set()


BAN_CHECK_INTERVAL = 24 * 3600
CHAT_COMPLETIONS_URL = 'https://copilot.tencent.com/v2/chat/completions'
ban_check_state = {'running': False, 'last_at': None, 'last_results': {}}
ban_check_lock = threading.Lock()


def _test_account_chat_key(api_key):
    """Probe the chat endpoint with stream:true; classify the account ban state."""
    import urllib.request
    import urllib.error
    body = json.dumps({
        'model': 'glm-5.2',
        'messages': [{'role': 'user', 'content': 'hi'}],
        'stream': True,
    }).encode('utf-8')
    req = urllib.request.Request(
        CHAT_COMPLETIONS_URL, data=body,
        headers={'Authorization': f'Bearer {api_key}', 'Content-Type': 'application/json'},
        method='POST',
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            text = resp.read(2048).decode('utf-8', errors='replace')
            return 'ok' if text.startswith('data:') else 'error'
    except urllib.error.HTTPError as exc:
        try:
            text = exc.read().decode('utf-8', errors='replace')[:2000]
        except Exception:
            text = ''
        if '11140' in text:
            return 'banned'
        if '14018' in text:
            return 'quota'
        return 'error'
    except Exception:
        return 'error'


def _account_active_api_key(account, api_keys):
    for storage_key in _account_api_key_storage_keys(account):
        records = api_keys.get(storage_key)
        if not isinstance(records, list):
            continue
        for record in records:
            if isinstance(record, dict) and record.get('status') == 'active' and record.get('key'):
                return record['key']
    return None


def run_ban_check(trigger='auto'):
    with ban_check_lock:
        if ban_check_state['running']:
            return False
        ban_check_state['running'] = True
    try:
        accounts = parse_cookies()
        try:
            api_keys = _load_api_key_store()
        except Exception:
            api_keys = {}
        results = {}
        for acc in accounts:
            name = str(acc.get('name') or f"idx{acc.get('index')}")
            key = _account_active_api_key(acc, api_keys)
            if not key:
                results[name] = 'no_key'
                continue
            results[name] = _test_account_chat_key(key)
        previous = load_banned_accounts()
        final_banned = set()
        for name, verdict in results.items():
            if verdict == 'banned':
                final_banned.add(name)
            elif verdict in ('error', 'no_key') and name in previous:
                final_banned.add(name)
        payload = {
            'banned': sorted(final_banned),
            'updated': now_str(),
            'last_results': results,
            'trigger': trigger,
            'note': 'auto ban check. verdicts: ok/banned(11140)/quota(14018)/no_key/error',
        }
        _atomic_write_json(BANNED_ACCOUNTS_FILE, payload)
        ban_check_state['last_at'] = now_str()
        ban_check_state['last_results'] = results
        print(f'[{now_str()}] [ban-check] done: {len(final_banned)} banned of {len(results)} accounts (trigger={trigger})')
        return True
    except Exception as exc:
        print(f'[{now_str()}] [ban-check] error: {exc}')
        return False
    finally:
        ban_check_state['running'] = False


def get_ban_check_snapshot():
    last_at = ban_check_state.get('last_at')
    if not last_at:
        try:
            with open(BANNED_ACCOUNTS_FILE, 'r', encoding='utf-8') as fh:
                last_at = json.load(fh).get('updated')
        except Exception:
            last_at = None
    return {
        'running': ban_check_state['running'],
        'last_at': last_at,
        'banned_count': len(load_banned_accounts()),
        'interval_seconds': BAN_CHECK_INTERVAL,
    }


def _ban_check_loop():
    time.sleep(120)
    while True:
        try:
            while (checkin_running or genkey_running or bulk_genkey_running or oauth_running or is_phone_login_running()):
                time.sleep(10)
            run_ban_check(trigger='daily')
        except Exception as exc:
            print(f'[{now_str()}] [ban-check] loop error: {exc}')
        time.sleep(BAN_CHECK_INTERVAL)


def build_status():
    """Build complete status response"""
    accounts = parse_cookies()
    banned_names = load_banned_accounts()
    for acc in accounts:
        acc['banned'] = str(acc.get('name')) in banned_names
    sessions = parse_log()
    today = now_str()[:10]

    # Merge all sessions from today to get per-account status
    # (single-account checkins create separate sessions)
    today_sessions = [s for s in sessions if s.get('date') == today]
    latest = sessions[-1] if sessions else None

    # Build merged today status: for each account, use the latest status from today's sessions
    today_account_status = {}
    current_account_indexes = {a.get('index') for a in accounts}
    for s in today_sessions:
        for a in s.get('accounts', []):
            idx = a.get('index')
            if idx not in current_account_indexes:
                continue
            # Only update if this session is newer (later sessions come later in the list)
            today_account_status[idx] = a

    ready_accounts = [a for a in accounts if a.get('profile_ready')]
    credit_accounts = [a for a in ready_accounts if not a.get('banned')]
    total_remaining = sum(a['credits']['remaining'] for a in credit_accounts)
    total_credits = sum(a['credits']['total'] for a in credit_accounts)
    total_used = sum(a['credits']['used'] for a in credit_accounts)
    # Keep both views of gift credits. The official page lists every gift pack
    # as account entitlement, while only the pack marked "使用中" is currently
    # consumed first. Returning both avoids hiding pending credits or presenting
    # them as immediately spendable.
    total_gift = sum(
        gp['remaining']
        for a in credit_accounts
        for gp in a['credits']['gift_packs']
    )
    total_active_gift = sum(
        gp['remaining']
        for a in credit_accounts
        for gp in a['credits']['gift_packs']
        if gp.get('active')
    )
    total_pending_gift = total_gift - total_active_gift
    try:
        data_version = os.stat(COOKIE_FILE).st_mtime_ns
    except OSError:
        data_version = 0

    today_checked = 0
    today_failed = 0
    today_new = 0
    today_already = 0
    for idx, a in today_account_status.items():
        status = a.get('status')
        if status == 'success':
            today_checked += 1
            today_new += 1
        elif status == 'already':
            today_checked += 1
            today_already += 1
        elif status in ('fail', 'error', 'auth_failed', 'auth_expired'):
            today_failed += 1

    # Merge today's status into accounts. The checkin log is authoritative;
    # the profile page's "M月D日已领取" marker is a reliable fallback after a
    # profile-only refresh updates credits without writing a checkin session.
    tz_now = datetime.now(timezone(timedelta(hours=TZ_OFFSET)))
    today_claim_label = f'{tz_now.month}月{tz_now.day}日'
    for acc in accounts:
        st = today_account_status.get(acc['index'])
        if st:
            acc['today_status'] = st.get('status', 'unknown')
            acc['today_streak'] = st.get('streak')
            acc['today_credit'] = st.get('credit')
            acc['today_message'] = st.get('message', '')
            acc['today_status_source'] = 'checkin_log'
        elif acc.get('last_checkin_page') == today_claim_label:
            acc['today_status'] = 'already'
            acc['today_streak'] = None
            acc['today_credit'] = None
            acc['today_message'] = '资料页显示今日已领取'
            acc['today_status_source'] = 'profile'
            today_checked += 1
            today_already += 1
        else:
            acc['today_status'] = 'pending'
            acc['today_streak'] = None
            acc['today_credit'] = None
            acc['today_message'] = ''
            acc['today_status_source'] = 'none'

    return {
        'timestamp': now_str(),
        'accounts': accounts,
        'latest_session': latest,
        'total_accounts': len(accounts),
        'profile_ready_count': len(ready_accounts),
        'data_version': data_version,
        'today_checked': today_checked,
        'today_new': today_new,
        'today_already': today_already,
        'today_failed': today_failed,
        'total_remaining': total_remaining,
        'total_credits': total_credits,
        'total_used': total_used,
        'total_gift_remaining': total_gift,
        'total_active_gift_remaining': total_active_gift,
        'total_pending_gift_remaining': total_pending_gift,
        'total_balance': total_remaining + total_gift,
        'current_spendable_balance': total_remaining + total_active_gift,
        'next_run': get_next_run(),
        'history': sessions[-30:],
        'checkin_running': checkin_running,
        'checkin_output': checkin_output[-50:] if checkin_output else [],
        'checkin_started_at': checkin_started_at,
        'checkin_completed_at': checkin_completed_at,
        'checkin_exit_code': checkin_last_exit_code,
        'checkin_operation_id': checkin_operation_id,
        'checkin_target_account': checkin_target_account,
        'profile_refresh': get_profile_refresh_snapshot(),
        'ban_check': get_ban_check_snapshot(),
        'login_environment': get_environment_snapshot(),
        'usage_stats': get_usage_stats(),
    }


def build_health_status():
    issues = []
    records = []
    accounts = []
    try:
        with cookie_file_lock:
            records = _load_account_records()
        accounts = parse_cookies()
        if len(accounts) != len(records):
            issues.append('account_parse_count_mismatch')
    except Exception as exc:
        issues.append(f'account_database:{type(exc).__name__}')
    auth_types = {'cookie': 0, 'token': 0}
    for account in accounts:
        auth_type = account.get('auth_type')
        if auth_type in auth_types:
            auth_types[auth_type] += 1
    return {
        'status': 'ok' if not issues else 'error',
        'timestamp': now_str(),
        'account_count': len(records),
        'parsed_account_count': len(accounts),
        'profile_ready_count': sum(1 for account in accounts if account.get('profile_ready')),
        'auth_types': auth_types,
        'jobs': {
            'checkin_running': bool(checkin_running),
            'genkey_running': bool(genkey_running),
            'bulk_key_delete_running': bool(bulk_genkey_running),
            'oauth_running': bool(oauth_running),
            'profile_refresh_running': bool(profile_refresh_state.get('running')),
            'phone_login_running': bool(is_phone_login_running()),
        },
        'issues': issues,
    }


# ============ Login Environment Isolation ============

def _atomic_write_json(path, data, mode=0o600):
    lock_key = os.path.realpath(path)
    with atomic_write_locks_guard:
        path_lock = atomic_write_locks.setdefault(lock_key, threading.RLock())
    with path_lock:
        directory = os.path.dirname(path) or '.'
        os.makedirs(directory, mode=0o700, exist_ok=True)
        fd, temp_path = tempfile.mkstemp(
            prefix=f'.{os.path.basename(path)}.', suffix='.tmp', dir=directory
        )
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as handle:
                json.dump(data, handle, indent=2, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(temp_path, mode)
            os.replace(temp_path, path)
            try:
                directory_fd = os.open(directory, os.O_RDONLY)
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
            except OSError:
                pass
        finally:
            try:
                if os.path.exists(temp_path):
                    os.unlink(temp_path)
            except OSError:
                pass


# ============ Usage Statistics (昨日/本月积分用量) ============
#
# The panel has no time-series usage source, so each successful profile
# refresh persists a per-account "used credits" snapshot. Period usage is the
# sum of positive per-account deltas inside the window, which keeps quota
# resets, gift-pack expiry and account add/remove from distorting the totals.

usage_history_lock = threading.RLock()
_usage_history_cache = {'mtime_ns': None, 'entries': []}
_usage_stats_cache = {'key': None, 'stats': None}


def _account_used_total(account):
    """Total consumed credits for one account: base credits + all gift packs."""
    credits = account.get('credits') or {}
    used = finite_number(credits.get('used')) or 0.0
    for pack in credits.get('gift_packs') or []:
        used += finite_number(pack.get('used')) or 0.0
    return used


def _load_usage_history():
    """Load usage snapshots from disk, cached by file mtime."""
    try:
        mtime_ns = os.stat(USAGE_HISTORY_FILE).st_mtime_ns
    except OSError:
        return []
    with usage_history_lock:
        if _usage_history_cache['mtime_ns'] == mtime_ns:
            return _usage_history_cache['entries']
        entries = []
        try:
            with open(USAGE_HISTORY_FILE, 'r', encoding='utf-8') as handle:
                raw = json.load(handle)
            if isinstance(raw, list):
                for item in raw:
                    ts = finite_number((item or {}).get('ts'))
                    accounts = (item or {}).get('a')
                    if ts and isinstance(accounts, dict):
                        entries.append({'ts': float(ts), 'a': accounts})
        except (OSError, ValueError):
            entries = []
        entries.sort(key=lambda entry: entry['ts'])
        _usage_history_cache['mtime_ns'] = mtime_ns
        _usage_history_cache['entries'] = entries
        return entries


def _record_usage_snapshot():
    """Persist a per-account usage snapshot (called after a successful profile refresh)."""
    try:
        accounts = parse_cookies()
    except Exception as exc:
        print(f'[{now_str()}] [usage-stats] snapshot skipped: parse_cookies failed: {exc}')
        return
    snapshot_accounts = {}
    for account in accounts:
        if not account.get('profile_ready'):
            continue
        idx = account.get('index')
        if idx is None:
            continue
        snapshot_accounts[str(idx)] = round(_account_used_total(account), 4)
    if not snapshot_accounts:
        return
    now_ts = time.time()
    cutoff = now_ts - USAGE_HISTORY_RETENTION_SECONDS
    with usage_history_lock:
        entries = [entry for entry in _load_usage_history() if entry['ts'] >= cutoff]
        # Collapse snapshots taken within the same minute (e.g. manual + auto refresh)
        if entries and abs(now_ts - entries[-1]['ts']) < 60:
            entries[-1] = {'ts': now_ts, 'a': snapshot_accounts}
        else:
            entries.append({'ts': now_ts, 'a': snapshot_accounts})
        try:
            _atomic_write_json(USAGE_HISTORY_FILE, entries)
            _usage_history_cache['mtime_ns'] = os.stat(USAGE_HISTORY_FILE).st_mtime_ns
            _usage_history_cache['entries'] = entries
        except OSError as exc:
            print(f'[{now_str()}] [usage-stats] snapshot write failed: {exc}')


def _sum_window_usage(entries, window_start, window_end):
    """Sum positive per-account usage deltas inside [window_start, window_end).

    The last snapshot before the window serves as the baseline; only positive
    increments between consecutive snapshots are counted so quota resets or
    gift-pack expiry never produce negative usage.
    """
    series = {}
    for entry in entries:
        if entry['ts'] >= window_end:
            break
        for idx, value in entry['a'].items():
            number = finite_number(value)
            if number is not None:
                series.setdefault(str(idx), []).append((entry['ts'], number))
    total = 0.0
    for points in series.values():
        baseline = None
        in_window = []
        for ts, value in points:
            if ts < window_start:
                baseline = value
            else:
                in_window.append((ts, value))
        prev = baseline
        for ts, value in in_window:
            if prev is not None and value > prev:
                total += value - prev
            prev = value
    return total


def get_usage_stats():
    """Compute 昨日/本月 usage totals from recorded snapshots."""
    tz = timezone(timedelta(hours=TZ_OFFSET))
    now = datetime.now(tz)
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    yesterday_start = today_start - timedelta(days=1)
    month_start = today_start.replace(day=1)
    try:
        mtime_ns = os.stat(USAGE_HISTORY_FILE).st_mtime_ns
    except OSError:
        mtime_ns = 0
    cache_key = (today_start.date().isoformat(), mtime_ns)
    with usage_history_lock:
        if _usage_stats_cache['key'] == cache_key and _usage_stats_cache['stats'] is not None:
            return dict(_usage_stats_cache['stats'])
    entries = _load_usage_history()
    if not entries:
        return {
            'yesterday_used': None,
            'month_used': None,
            'snapshot_count': 0,
            'latest_snapshot_at': None,
        }
    now_ts = now.timestamp()
    yesterday_used = _sum_window_usage(entries, yesterday_start.timestamp(), today_start.timestamp())
    month_used = _sum_window_usage(entries, month_start.timestamp(), now_ts + 1)
    latest_ts = entries[-1]['ts']
    stats = {
        'yesterday_used': round(yesterday_used, 2),
        'month_used': round(month_used, 2),
        'snapshot_count': len(entries),
        'latest_snapshot_at': datetime.fromtimestamp(latest_ts, tz).strftime('%Y-%m-%d %H:%M:%S'),
    }
    with usage_history_lock:
        _usage_stats_cache['key'] = cache_key
        _usage_stats_cache['stats'] = dict(stats)
    return stats


def _validate_account_records(data):
    if not isinstance(data, list):
        raise ValueError('Account database root must be a JSON array')
    seen = set()
    for position, account in enumerate(data):
        if not isinstance(account, dict):
            raise ValueError(f'Account record {position} must be an object')
        index = account.get('index')
        if not isinstance(index, int) or isinstance(index, bool) or index <= 0:
            raise ValueError(f'Account record {position} has an invalid index')
        if index in seen:
            raise ValueError(f'Duplicate account index: {index}')
        seen.add(index)
        cookies = account.get('cookies', [])
        if not isinstance(cookies, list) or any(not isinstance(item, dict) for item in cookies):
            raise ValueError(f'Account {index} has an invalid cookie list')
        auth_session = account.get('authSession')
        if auth_session is not None and not isinstance(auth_session, dict):
            raise ValueError(f'Account {index} has an invalid auth session')
    return data


def _load_account_records(allow_missing=False):
    if not os.path.exists(COOKIE_FILE):
        if allow_missing:
            return []
        raise FileNotFoundError(COOKIE_FILE)
    with open(COOKIE_FILE, 'r', encoding='utf-8') as handle:
        return _validate_account_records(json.load(handle))


@contextmanager
def _directory_store_lock(file_path, label):
    """Coordinate a JSON store transaction with Node workers."""
    deadline = time.monotonic() + ACCOUNT_LOCK_TIMEOUT_SECONDS
    owner = f'{os.getpid()}:{threading.get_ident()}:{time.time_ns()}:{uuid4().hex}'
    lock_path = file_path + '.lock'
    owner_path = os.path.join(lock_path, 'owner')
    acquired = False
    while not acquired:
        try:
            os.mkdir(lock_path, 0o700)
            try:
                with open(owner_path, 'x', encoding='utf-8') as handle:
                    handle.write(owner)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.chmod(owner_path, 0o600)
            except Exception:
                shutil.rmtree(lock_path, ignore_errors=True)
                raise
            acquired = True
        except FileExistsError:
            try:
                age = time.time() - os.stat(lock_path).st_mtime
                if age > ACCOUNT_LOCK_STALE_SECONDS:
                    stale_path = f'{lock_path}.stale.{os.getpid()}.{time.time_ns()}'
                    try:
                        os.replace(lock_path, stale_path)
                        shutil.rmtree(stale_path, ignore_errors=True)
                        continue
                    except (FileNotFoundError, FileExistsError, PermissionError):
                        pass
            except FileNotFoundError:
                continue
            if time.monotonic() >= deadline:
                raise TimeoutError(f'Timed out waiting for {label} lock: {lock_path}')
            time.sleep(0.04)
    try:
        yield
    finally:
        try:
            with open(owner_path, 'r', encoding='utf-8') as handle:
                current_owner = handle.read()
            if current_owner == owner:
                shutil.rmtree(lock_path, ignore_errors=True)
        except (FileNotFoundError, OSError):
            pass


@contextmanager
def _account_store_lock():
    with _directory_store_lock(COOKIE_FILE, 'account store'):
        yield


@contextmanager
def _api_key_store_lock():
    with _directory_store_lock(API_KEYS_FILE, 'API key store'):
        yield


def _backup_account_file():
    if not os.path.exists(COOKIE_FILE):
        return
    backup_path = COOKIE_FILE + '.bak'
    directory = os.path.dirname(backup_path) or '.'
    fd, temp_path = tempfile.mkstemp(
        prefix=f'.{os.path.basename(backup_path)}.', suffix='.tmp', dir=directory
    )
    os.close(fd)
    try:
        shutil.copy2(COOKIE_FILE, temp_path)
        os.chmod(temp_path, 0o600)
        os.replace(temp_path, backup_path)
    finally:
        try:
            if os.path.exists(temp_path):
                os.unlink(temp_path)
        except OSError:
            pass


def _next_account_index(records):
    current_max = max((int(item['index']) for item in records), default=0)
    sequence_max = 0
    try:
        with open(ACCOUNT_SEQUENCE_FILE, 'r', encoding='utf-8') as handle:
            sequence = json.load(handle)
        if isinstance(sequence, dict):
            sequence_max = max(0, int(sequence.get('last_index') or 0))
    except (FileNotFoundError, TypeError, ValueError, json.JSONDecodeError):
        sequence_max = 0
    next_index = max(current_max, sequence_max) + 1
    _atomic_write_json(ACCOUNT_SEQUENCE_FILE, {'last_index': next_index})
    return next_index


def _bounded_int(value, default, minimum, maximum):
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        parsed = default
    return max(minimum, min(maximum, parsed))


def _coerce_bool(value, default=False):
    if isinstance(value, bool):
        return value
    if value is None:
        return bool(default)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return bool(value)
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in ('1', 'true', 'yes', 'on'):
            return True
        if normalized in ('0', 'false', 'no', 'off', ''):
            return False
    return bool(default)


def load_environment_config():
    with environment_config_lock:
        try:
            with open(ENVIRONMENT_CONFIG_FILE, 'r', encoding='utf-8') as handle:
                stored = json.load(handle)
            if isinstance(stored, dict):
                return validate_environment_config(stored)
        except (FileNotFoundError, OSError, UnicodeError, json.JSONDecodeError):
            pass
        return validate_environment_config(DEFAULT_ENVIRONMENT_CONFIG)


def validate_environment_config(raw):
    raw = raw if isinstance(raw, dict) else {}
    config = dict(DEFAULT_ENVIRONMENT_CONFIG)
    for key in (
        'enabled', 'rotate_profile', 'persist_account_profile', 'proxy_required',
        'cooldown_blocks_start', 'network_preflight', 'preflight_strict', 'disable_ipv6',
    ):
        config[key] = _coerce_bool(raw.get(key), config[key])
    requested_country = str(raw.get('expected_country') or '').strip().upper()
    config['expected_country'] = requested_country if requested_country in ('HK', 'TW') else 'HK'
    config['region'] = 'HK'

    dns_value = raw.get('dns_servers', config['dns_servers'])
    if isinstance(dns_value, str):
        dns_value = re.split(r'[\s,;]+', dns_value)
    dns_servers = []
    for value in dns_value if isinstance(dns_value, list) else []:
        try:
            parsed_address = ipaddress.ip_address(str(value).strip())
        except ValueError:
            continue
        if (parsed_address.is_unspecified or parsed_address.is_loopback
                or parsed_address.is_link_local or parsed_address.is_multicast):
            continue
        if config['disable_ipv6'] and isinstance(parsed_address, ipaddress.IPv6Address):
            continue
        address = str(parsed_address)
        if address not in dns_servers:
            dns_servers.append(address)
    config['dns_servers'] = dns_servers[:3] or list(DEFAULT_ENVIRONMENT_CONFIG['dns_servers'])

    locale = str(raw.get('locale', config['locale'])).strip()
    config['locale'] = locale if locale in ('zh-HK', 'zh-TW', 'en-HK') else 'zh-HK'
    timezone_id = str(raw.get('timezone', config['timezone'])).strip()
    config['timezone'] = timezone_id if timezone_id in ('Asia/Hong_Kong', 'Asia/Taipei') else 'Asia/Hong_Kong'
    if 'expected_country' not in raw:
        config['expected_country'] = 'TW' if config['timezone'] == 'Asia/Taipei' else 'HK'
    config['region'] = config['expected_country']
    config['accept_language'] = {
        'zh-HK': 'zh-HK,zh-Hant;q=0.9,en-HK;q=0.8,en;q=0.7',
        'zh-TW': 'zh-TW,zh-Hant;q=0.9,en;q=0.7',
        'en-HK': 'en-HK,en;q=0.9,zh-HK;q=0.7',
    }[config['locale']]

    webrtc_policy = str(raw.get('webrtc_policy', config['webrtc_policy'])).strip()
    config['webrtc_policy'] = webrtc_policy if webrtc_policy in ('proxy_only', 'block', 'default') else 'proxy_only'

    config['action_delay_min_ms'] = _bounded_int(
        raw.get('action_delay_min_ms'), config['action_delay_min_ms'], 100, 3000
    )
    config['action_delay_max_ms'] = _bounded_int(
        raw.get('action_delay_max_ms'), config['action_delay_max_ms'],
        config['action_delay_min_ms'], 6000
    )
    config['typing_delay_min_ms'] = _bounded_int(
        raw.get('typing_delay_min_ms'), config['typing_delay_min_ms'], 20, 500
    )
    config['typing_delay_max_ms'] = _bounded_int(
        raw.get('typing_delay_max_ms'), config['typing_delay_max_ms'],
        config['typing_delay_min_ms'], 1000
    )
    config['min_session_interval_seconds'] = _bounded_int(
        raw.get('min_session_interval_seconds'), config['min_session_interval_seconds'], 0, 3600
    )
    config['max_failures_before_cooldown'] = _bounded_int(
        raw.get('max_failures_before_cooldown'), config['max_failures_before_cooldown'], 1, 10
    )
    config['risk_cooldown_seconds'] = _bounded_int(
        raw.get('risk_cooldown_seconds'), config['risk_cooldown_seconds'], 30, 86400
    )
    return config


def save_environment_config(raw):
    config = validate_environment_config(raw)
    with environment_config_lock:
        _atomic_write_json(ENVIRONMENT_CONFIG_FILE, config)
    return config


def save_environment_settings(raw_config, raw_proxy=None):
    """校验并在同一个请求中持久化登录环境和代理设置。"""
    config = validate_environment_config(raw_config)
    proxy = normalize_proxy_config(raw_proxy) if raw_proxy is not None else None
    if proxy is None:
        return {'config': save_environment_config(config), 'proxy': None}

    with environment_config_lock:
        with proxy_config_lock:
            config_exists = os.path.exists(ENVIRONMENT_CONFIG_FILE)
            proxy_exists = os.path.exists(PROXY_CONFIG_FILE)
            old_config = load_environment_config()
            old_proxy = load_proxy_config()
            try:
                _atomic_write_json(ENVIRONMENT_CONFIG_FILE, config)
                _atomic_write_json(PROXY_CONFIG_FILE, proxy)
            except Exception:
                try:
                    if config_exists:
                        _atomic_write_json(ENVIRONMENT_CONFIG_FILE, old_config)
                    elif os.path.exists(ENVIRONMENT_CONFIG_FILE):
                        os.remove(ENVIRONMENT_CONFIG_FILE)
                    if proxy_exists:
                        _atomic_write_json(PROXY_CONFIG_FILE, old_proxy)
                    elif os.path.exists(PROXY_CONFIG_FILE):
                        os.remove(PROXY_CONFIG_FILE)
                except OSError:
                    pass
                raise
    return {'config': config, 'proxy': proxy}


def load_login_risk_state():
    default = {
        'failure_count': 0,
        'cooldown_until': 0,
        'last_session_at': 0,
        'last_outcome': None,
        'last_error_kind': None,
        'last_profile': None,
        'recorded_sessions': [],
    }
    with login_risk_lock:
        try:
            with open(LOGIN_RISK_STATE_FILE, 'r', encoding='utf-8') as handle:
                stored = json.load(handle)
            if isinstance(stored, dict):
                default.update(stored)
        except (FileNotFoundError, OSError, UnicodeError, json.JSONDecodeError):
            pass
        default['failure_count'] = _bounded_int(default.get('failure_count'), 0, 0, 100000)
        for key in ('cooldown_until', 'last_session_at'):
            try:
                value = float(default.get(key) or 0)
            except (TypeError, ValueError):
                value = 0
            default[key] = value if math.isfinite(value) and value > 0 else 0
        recorded = default.get('recorded_sessions')
        default['recorded_sessions'] = [
            str(value)[:128] for value in recorded[-30:]
            if isinstance(value, (str, int))
        ] if isinstance(recorded, list) else []
        if not isinstance(default.get('last_profile'), dict):
            default['last_profile'] = None
        return default


def save_login_risk_state(state):
    with login_risk_lock:
        state = dict(state or {})
        recorded = state.get('recorded_sessions')
        state['recorded_sessions'] = list(recorded[-30:]) if isinstance(recorded, list) else []
        _atomic_write_json(LOGIN_RISK_STATE_FILE, state)


def _environment_languages(locale):
    if locale == 'en-HK':
        return ['en-HK', 'en', 'zh-HK']
    if locale == 'zh-TW':
        return ['zh-TW', 'zh-Hant', 'en']
    return ['zh-HK', 'zh-Hant', 'en-HK', 'en']


def _stable_environment_seed(identity):
    digest = hashlib.sha256(str(identity).encode('utf-8')).digest()
    return int.from_bytes(digest[:4], 'big')


def _environment_serial(prefix, seed, length=12):
    digest = hashlib.sha256(f'{prefix}:{seed}'.encode('utf-8')).hexdigest().upper()
    return f'{prefix}{digest[:length]}'


def _environment_mac(seed):
    # The MAC is scoped to the disposable Docker bridge, never the host NIC.
    ouis = ('3C:52:82', '00:E0:4C', '00:10:18')
    digest = hashlib.sha256(f'mac:{seed}'.encode('utf-8')).digest()
    suffix = ':'.join(f'{value:02X}' for value in digest[:3])
    return f'{ouis[seed % len(ouis)]}:{suffix}'


def _environment_network_adapter(seed):
    adapters = (
        'Intel(R) Ethernet Connection',
        'Realtek PCIe GbE Family Controller',
        'Broadcom NetXtreme Gigabit Ethernet',
    )
    return adapters[seed % len(adapters)]


def generate_environment_profile(config, identity, stable=False):
    rotate = bool(config.get('rotate_profile', False))
    seed = _stable_environment_seed(identity) if stable or not rotate else secrets.randbits(32)
    template = DEVICE_ENVIRONMENT_TEMPLATES[seed % len(DEVICE_ENVIRONMENT_TEMPLATES)]
    digest = hashlib.sha256(f'{identity}:{seed}:{template["name"]}'.encode()).hexdigest()
    if config.get('timezone') == 'Asia/Taipei':
        base_latitude, base_longitude = 25.0330, 121.5654
    else:
        base_latitude, base_longitude = 22.3193, 114.1694
    latitude = round(base_latitude + ((seed & 0xff) - 127) / 25000, 6)
    longitude = round(base_longitude + (((seed >> 8) & 0xff) - 127) / 25000, 6)
    machine_guid = f'{digest[:8]}-{digest[8:12]}-{digest[12:16]}-{digest[16:20]}-{digest[20:32]}'
    mac_address = _environment_mac(seed)
    hostname = f'home-pc-{digest[:8]}'
    disk_bytes = int(template['diskGB']) * 1024 * 1024 * 1024
    profile = {
        'enabled': bool(config.get('enabled', True)),
        'id': f'hk-{template["name"]}-{digest[:10]}',
        'seed': seed,
        'template': template['name'],
        'hostname': hostname,
        'macAddress': mac_address,
        'locale': config['locale'],
        'languages': _environment_languages(config['locale']),
        'acceptLanguage': config['accept_language'],
        'timezoneId': config['timezone'],
        'geolocation': {'latitude': latitude, 'longitude': longitude},
        'viewport': dict(template['viewport']),
        'screen': dict(template['screen']),
        'colorDepth': 24,
        'platform': 'Win32',
        'hardwareConcurrency': template['hardwareConcurrency'],
        'deviceMemory': template['deviceMemory'],
        'webglVendor': template['webglVendor'],
        'webglRenderer': template['webglRenderer'],
        'canvasSeed': seed ^ 0x13572468,
        'audioSeed': seed ^ 0x24681357,
        'webglSeed': seed ^ 0x10293847,
        'webrtcPolicy': config['webrtc_policy'],
        'ipv6Disabled': bool(config.get('disable_ipv6', True)),
        'dnsServers': list(config.get('dns_servers') or []),
        'actionDelayMinMs': config['action_delay_min_ms'],
        'actionDelayMaxMs': config['action_delay_max_ms'],
        'typingDelayMinMs': config['typing_delay_min_ms'],
        'typingDelayMaxMs': config['typing_delay_max_ms'],
        'riskCooldownSeconds': config['risk_cooldown_seconds'],
        'network': {
            'effectiveType': '4g',
            'rtt': 42 + (seed % 43),
            'downlink': round(12 + ((seed >> 4) % 130) / 10, 1),
            'saveData': False,
        },
        'hardware': {
            'manufacturer': template['manufacturer'],
            'model': template['model'],
            'cpuModel': template['cpuModel'],
            'memoryGB': template['deviceMemory'],
            'diskGB': template['diskGB'],
            'gpuModel': template['webglRenderer'],
            'displayModel': template['displayModel'],
            'biosVendor': template['biosVendor'],
            'machineGuid': machine_guid,
            'baseboardSerial': _environment_serial('MB', seed),
            'biosSerial': _environment_serial('BIOS', seed),
            'diskSerial': _environment_serial('SSD', seed),
            'productId': _environment_serial('PID', seed, 16),
            'monitorEdidId': _environment_serial('EDID', seed, 16),
            'networkAdapter': _environment_network_adapter(seed),
        },
        'storage': {
            'quota': disk_bytes,
            'usageBase': int(disk_bytes * (0.22 + ((seed >> 12) % 27) / 100)),
        },
        'battery': {
            'present': bool(seed & 1),
            'charging': bool(seed & 2),
            'levelBase': round(0.42 + ((seed >> 16) % 50) / 100, 2),
        },
    }
    return profile


def public_environment_profile(profile):
    if not isinstance(profile, dict):
        return None
    return {
        'enabled': _coerce_bool(profile.get('enabled'), True),
        'id': profile.get('id'),
        'template': profile.get('template'),
        'hostname': profile.get('hostname'),
        'mac_address': profile.get('macAddress'),
        'locale': profile.get('locale'),
        'timezone': profile.get('timezoneId'),
        'viewport': profile.get('viewport'),
        'platform': profile.get('platform'),
        'hardware_concurrency': profile.get('hardwareConcurrency'),
        'device_memory': profile.get('deviceMemory'),
        'webgl_vendor': profile.get('webglVendor'),
        'webgl_renderer': profile.get('webglRenderer'),
        'webrtc_policy': profile.get('webrtcPolicy'),
        'ipv6_disabled': _coerce_bool(profile.get('ipv6Disabled'), False),
        'dns_servers': list(profile.get('dnsServers') or []),
        'proxy_enabled': _coerce_bool(profile.get('proxyEnabled'), False),
        'hardware': {
            'manufacturer': (profile.get('hardware') or {}).get('manufacturer'),
            'model': (profile.get('hardware') or {}).get('model'),
            'cpu_model': (profile.get('hardware') or {}).get('cpuModel'),
            'memory_gb': (profile.get('hardware') or {}).get('memoryGB'),
            'disk_gb': (profile.get('hardware') or {}).get('diskGB'),
            'display_model': (profile.get('hardware') or {}).get('displayModel'),
            'machine_guid_hash': hashlib.sha256(
                str((profile.get('hardware') or {}).get('machineGuid') or '').encode('utf-8')
            ).hexdigest()[:12],
        },
    }


def _empty_account_environment_store():
    return {'version': 1, 'updated_at': None, 'accounts': {}}


def _load_account_environments_unlocked():
    store = _empty_account_environment_store()
    if not os.path.exists(ACCOUNT_ENVIRONMENTS_FILE):
        return store
    try:
        with open(ACCOUNT_ENVIRONMENTS_FILE, 'r', encoding='utf-8') as handle:
            saved = json.load(handle)
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError('Account environment store is unreadable') from exc
    if not isinstance(saved, dict) or not isinstance(saved.get('accounts'), dict):
        raise ValueError('Account environment store has an invalid shape')
    store.update(saved)
    store['accounts'] = dict(store.get('accounts') or {})
    return store


def load_account_environments():
    with account_environment_lock:
        return copy.deepcopy(_load_account_environments_unlocked())


def _save_account_environments_unlocked(store):
    store = dict(store or {})
    store['version'] = 1
    store['updated_at'] = now_str()
    store['accounts'] = dict(store.get('accounts') or {})
    _atomic_write_json(ACCOUNT_ENVIRONMENTS_FILE, store)
    return store


def _normalize_proxy_binding(value):
    if not value:
        return {'enabled': False, 'server': '', 'username': '', 'password': '', 'proxy_id': None}
    if isinstance(value, dict):
        raw_server = str(value.get('server') or '').strip()
        username = str(value.get('username') or '')
        password = str(value.get('password') or '')
        enabled = _coerce_bool(value.get('enabled'), True) and bool(raw_server)
    else:
        raw_server = str(value).strip()
        username = ''
        password = ''
        enabled = bool(raw_server)
    if not enabled:
        return {'enabled': False, 'server': '', 'username': '', 'password': '', 'proxy_id': None}
    if len(raw_server) > 2048 or len(username) > 256 or len(password) > 512:
        raise ValueError('Proxy configuration is too long')
    if any(ord(char) < 0x20 or ord(char) == 0x7f for char in raw_server + username + password):
        raise ValueError('代理地址包含非法字符')
    parsed = urlparse(raw_server)
    scheme = (parsed.scheme or '').lower()
    if parsed.path not in ('', '/') or parsed.params or parsed.query or parsed.fragment:
        raise ValueError('Proxy URL must not contain a path, query, or fragment')
    if scheme not in ('http', 'https', 'socks5', 'socks5h') or not parsed.hostname:
        raise ValueError('代理格式应为 http://HOST:PORT 或 socks5://HOST:PORT')
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError('代理端口无效') from exc
    if not port:
        raise ValueError('代理地址必须包含端口')
    if parsed.username is not None:
        username = unquote(parsed.username)
    if parsed.password is not None:
        password = unquote(parsed.password)
    if len(username) > 256 or len(password) > 512 or any(
            ord(char) < 0x20 or ord(char) == 0x7f for char in username + password):
        raise ValueError('Invalid proxy credentials')
    host = parsed.hostname.rstrip('.')
    try:
        host = str(ipaddress.ip_address(host))
    except ValueError:
        try:
            host = host.encode('idna').decode('ascii').lower()
        except UnicodeError as exc:
            raise ValueError('Invalid proxy hostname') from exc
        hostname_pattern = (
            r'(?=.{1,253}\Z)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*'
            r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
        )
        if not re.fullmatch(hostname_pattern, host):
            raise ValueError('Invalid proxy hostname')
    if ':' in host and not host.startswith('['):
        host = f'[{host}]'
    server = f'{scheme}://{host}:{port}'
    proxy_id = hashlib.sha256(f'{server}\0{username}'.encode('utf-8')).hexdigest()[:12]
    return {
        'enabled': True,
        'server': server,
        'username': username,
        'password': password,
        'proxy_id': proxy_id,
    }


def _global_proxy_binding():
    try:
        return _normalize_proxy_binding(load_proxy_config())
    except ValueError:
        return {'enabled': False, 'server': '', 'username': '', 'password': '', 'proxy_id': None}


def _public_proxy_binding(proxy):
    proxy = proxy if isinstance(proxy, dict) else {}
    return {
        'enabled': _coerce_bool(proxy.get('enabled'), False) and bool(proxy.get('server')),
        'server': re.sub(r'(?<=://)[^/@]+@', '***@', str(proxy.get('server') or '')),
        'proxy_id': proxy.get('proxy_id'),
        'has_username': bool(proxy.get('username')),
        'has_password': bool(proxy.get('password')),
    }


def _public_account_environment(binding):
    binding = binding if isinstance(binding, dict) else {}
    preflight = binding.get('last_preflight') if isinstance(binding.get('last_preflight'), dict) else None
    return {
        'account': binding.get('account'),
        'profile': public_environment_profile(binding.get('profile')),
        'proxy': _public_proxy_binding(binding.get('proxy')),
        'created_at': binding.get('created_at'),
        'updated_at': binding.get('updated_at'),
        'last_preflight': preflight,
    }


def _environment_profile_is_valid(profile):
    if not isinstance(profile, dict):
        return False
    if not str(profile.get('id') or '').strip() or not isinstance(profile.get('seed'), int):
        return False
    mac = str(profile.get('macAddress') or '')
    if (not re.fullmatch(r'(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}', mac)
            or int(mac.split(':', 1)[0], 16) & 1):
        return False
    hostname = str(profile.get('hostname') or '')
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}', hostname):
        return False
    template_names = {item['name'] for item in DEVICE_ENVIRONMENT_TEMPLATES}
    if profile.get('template') not in template_names:
        return False
    hardware = profile.get('hardware')
    return isinstance(hardware, dict) and bool(hardware.get('machineGuid'))


def _sync_environment_profile_config(profile, config):
    """同步配置控制字段，同时保持稳定的设备身份不变。"""
    if not isinstance(profile, dict):
        return False
    before = copy.deepcopy(profile)
    seed = int(profile.get('seed') or 0)
    if config.get('timezone') == 'Asia/Taipei':
        base_latitude, base_longitude = 25.0330, 121.5654
    else:
        base_latitude, base_longitude = 22.3193, 114.1694
    profile.update({
        'enabled': bool(config.get('enabled', True)),
        'locale': config['locale'],
        'languages': _environment_languages(config['locale']),
        'acceptLanguage': config['accept_language'],
        'timezoneId': config['timezone'],
        'webrtcPolicy': config['webrtc_policy'],
        'ipv6Disabled': bool(config.get('disable_ipv6', True)),
        'dnsServers': list(config.get('dns_servers') or []),
        'actionDelayMinMs': config['action_delay_min_ms'],
        'actionDelayMaxMs': config['action_delay_max_ms'],
        'typingDelayMinMs': config['typing_delay_min_ms'],
        'typingDelayMaxMs': config['typing_delay_max_ms'],
        'riskCooldownSeconds': config['risk_cooldown_seconds'],
        'geolocation': {
            'latitude': round(base_latitude + ((seed & 0xff) - 127) / 25000, 6),
            'longitude': round(base_longitude + (((seed >> 8) & 0xff) - 127) / 25000, 6),
        },
    })
    return profile != before


def _ensure_account_environment_unlocked(store, account, config=None, profile=None, proxy=None):
    config = config or load_environment_config()
    key = str(int(account))
    binding = store['accounts'].get(key)
    if (not isinstance(binding, dict)
            or not _environment_profile_is_valid(binding.get('profile'))):
        seed_profile = profile if _environment_profile_is_valid(profile) else generate_environment_profile(
            config, f'account:{key}', stable=True
        )
        binding = {
            'account': int(account),
            'profile': copy.deepcopy(seed_profile),
            'proxy': _normalize_proxy_binding(proxy),
            'created_at': now_str(),
            'updated_at': now_str(),
            'last_preflight': None,
        }
        store['accounts'][key] = binding
        _sync_environment_profile_config(binding['profile'], config)
    elif proxy is not None:
        binding['proxy'] = _normalize_proxy_binding(proxy)
        binding['updated_at'] = now_str()
        _sync_environment_profile_config(binding['profile'], config)
    else:
        changed = _sync_environment_profile_config(binding['profile'], config)
        if changed:
            binding['updated_at'] = now_str()
    binding['account'] = int(account)
    try:
        binding['proxy'] = _normalize_proxy_binding(binding.get('proxy'))
    except (TypeError, ValueError):
        binding['proxy'] = _normalize_proxy_binding(None)
    binding['profile']['proxyEnabled'] = bool(binding['proxy'].get('enabled'))
    return binding


def ensure_account_environment(account, profile=None, proxy=None):
    with account_environment_lock:
        store = _load_account_environments_unlocked()
        key = str(int(account))
        original = copy.deepcopy(store['accounts'].get(key))
        binding = _ensure_account_environment_unlocked(store, account, profile=profile, proxy=proxy)
        if original != store['accounts'].get(key):
            _save_account_environments_unlocked(store)
        return copy.deepcopy(binding)


def synchronize_account_environment_profiles(config=None):
    config = config or load_environment_config()
    if not os.path.exists(ACCOUNT_ENVIRONMENTS_FILE):
        return 0
    changed_count = 0
    with account_environment_lock:
        store = _load_account_environments_unlocked()
        for key, binding in list(store.get('accounts', {}).items()):
            try:
                account_id = int(key)
            except (TypeError, ValueError):
                continue
            if not isinstance(binding, dict) or not _environment_profile_is_valid(binding.get('profile')):
                _ensure_account_environment_unlocked(store, account_id, config=config)
                changed_count += 1
                continue
            if _sync_environment_profile_config(binding['profile'], config):
                binding['updated_at'] = now_str()
                changed_count += 1
        if changed_count:
            _save_account_environments_unlocked(store)
    return changed_count


def persist_session_environment(account, session):
    config = load_environment_config()
    if not config.get('persist_account_profile', True):
        return None
    if not session or not _environment_profile_is_valid(session.get('profile')):
        return None
    profile = copy.deepcopy(session['profile'])
    _sync_environment_profile_config(profile, config)
    with account_environment_lock:
        store = _load_account_environments_unlocked()
        key = str(int(account))
        existing = store['accounts'].get(key)
        created_at = existing.get('created_at') if isinstance(existing, dict) else now_str()
        binding = {
            'account': int(account),
            'profile': profile,
            'proxy': _normalize_proxy_binding(session.get('proxy')),
            'created_at': created_at,
            'updated_at': now_str(),
            'last_preflight': copy.deepcopy(session.get('preflight')),
        }
        binding['profile']['proxyEnabled'] = bool(binding['proxy'].get('enabled'))
        store['accounts'][key] = binding
        _save_account_environments_unlocked(store)
        return copy.deepcopy(binding)


def _parse_proxy_pool(raw_pool):
    if raw_pool is None:
        values = []
    elif isinstance(raw_pool, str):
        values = [line.strip() for line in raw_pool.splitlines() if line.strip()]
    elif isinstance(raw_pool, list):
        values = [value for value in raw_pool if value]
    else:
        raise ValueError('Proxy pool must be text or an array')
    proxies = []
    seen = set()
    for value in values:
        proxy = _normalize_proxy_binding(value)
        if not proxy.get('enabled'):
            continue
        if proxy['proxy_id'] in seen:
            raise ValueError('Proxy pool contains duplicate entries')
        seen.add(proxy['proxy_id'])
        proxies.append(proxy)
    return proxies


def generate_account_environment_packages(raw_pool=None, replace_proxy=False):
    replace_proxy = _coerce_bool(replace_proxy, False)
    accounts = sorted((int(item['index']) for item in parse_cookies()))
    proxies = _parse_proxy_pool(raw_pool)
    if replace_proxy and proxies and len(proxies) < len(accounts):
        raise ValueError('Proxy pool must contain at least one entry per account when replacing bindings')
    config = load_environment_config()
    with account_environment_lock:
        store = _load_account_environments_unlocked()
        active_keys = {str(account) for account in accounts}
        for position, account in enumerate(accounts):
            binding = _ensure_account_environment_unlocked(store, account, config=config)
            if proxies and (replace_proxy or not binding.get('proxy', {}).get('enabled')):
                binding['proxy'] = copy.deepcopy(proxies[position]) if position < len(proxies) else _normalize_proxy_binding(None)
                binding['profile']['proxyEnabled'] = bool(binding['proxy'].get('enabled'))
                binding['updated_at'] = now_str()
        store['orphaned_accounts'] = sorted(key for key in store['accounts'] if key not in active_keys)
        _save_account_environments_unlocked(store)
    return get_account_environment_summary(include_items=True)


def _curl_config_quote(value):
    return str(value).replace('\\', '\\\\').replace('"', '\\"').replace('\r', '').replace('\n', '')


def _redact_proxy_error(value, proxy):
    text = str(value or '')[:200]
    for secret in (proxy.get('username'), proxy.get('password')):
        if secret:
            text = text.replace(str(secret), '[redacted]')
    return text


def run_network_preflight(profile, proxy=None, timeout=12):
    config = load_environment_config()
    proxy = _normalize_proxy_binding(proxy)
    curl_config = []
    if proxy.get('enabled'):
        curl_config.append(f'proxy = "{_curl_config_quote(proxy["server"])}"')
        if proxy.get('username') or proxy.get('password'):
            credentials = f'{proxy.get("username", "")}:{proxy.get("password", "")}'
            curl_config.append(f'proxy-user = "{_curl_config_quote(credentials)}"')
    write_out = '\n__WB_META__{"http_version":"%{http_version}","time_total":%{time_total},"ssl_verify":%{ssl_verify_result}}'
    command = [
        'curl', '--silent', '--show-error', '--fail', '--max-time', str(max(3, min(30, int(timeout)))),
        '--write-out', write_out, '--config', '-', 'https://ipwho.is/'
    ]
    started = time.time()
    try:
        result = subprocess.run(
            command,
            input='\n'.join(curl_config) + '\n',
            capture_output=True,
            text=True,
            timeout=max(5, min(35, int(timeout) + 3)),
        )
    except Exception as exc:
        return {
            'success': False,
            'healthy': False,
            'checked_at': now_str(),
            'proxy_id': proxy.get('proxy_id'),
            'error': _redact_proxy_error(exc, proxy),
            'issues': [{'code': 'network_probe_failed', 'severity': 'error'}],
        }
    if result.returncode != 0:
        return {
            'success': False,
            'healthy': False,
            'checked_at': now_str(),
            'proxy_id': proxy.get('proxy_id'),
            'error': _redact_proxy_error(
                (result.stderr or '网络出口检测失败').strip(), proxy
            ),
            'issues': [{'code': 'network_probe_failed', 'severity': 'error'}],
        }
    body, _, meta_text = result.stdout.partition('\n__WB_META__')
    try:
        payload = json.loads(body)
        meta = json.loads(meta_text) if meta_text else {}
    except Exception as exc:
        return {
            'success': False,
            'healthy': False,
            'checked_at': now_str(),
            'proxy_id': proxy.get('proxy_id'),
            'error': _redact_proxy_error(f'出口检测响应解析失败: {exc}', proxy),
            'issues': [{'code': 'invalid_probe_response', 'severity': 'error'}],
        }
    issues = []
    expected_country = str(config.get('expected_country') or 'HK').upper()
    country_code = str(payload.get('country_code') or '').upper()
    if expected_country and country_code != expected_country:
        issues.append({
            'code': 'country_mismatch',
            'severity': 'error' if config.get('preflight_strict') else 'warning',
            'expected': expected_country,
            'actual': country_code or None,
        })
    ip_type = str(payload.get('type') or '')
    if config.get('disable_ipv6') and ip_type.lower() == 'ipv6':
        issues.append({'code': 'unexpected_ipv6', 'severity': 'error'})
    connection = payload.get('connection') if isinstance(payload.get('connection'), dict) else {}
    provider_text = ' '.join(str(connection.get(key) or '') for key in ('org', 'isp', 'domain')).lower()
    cloud_markers = ('amazon', 'aws', 'google cloud', 'microsoft azure', 'alibaba cloud', 'digitalocean', 'linode', 'vultr')
    if any(marker in provider_text for marker in cloud_markers):
        issues.append({'code': 'datacenter_asn', 'severity': 'warning'})
    success = bool(payload.get('success', True))
    hard_errors = [item for item in issues if item.get('severity') == 'error']
    return {
        'success': success and not hard_errors,
        'healthy': success and not issues,
        'checked_at': now_str(),
        'duration_ms': round((time.time() - started) * 1000),
        'proxy_id': proxy.get('proxy_id'),
        'public_ip': payload.get('ip'),
        'ip_type': ip_type,
        'country_code': country_code or None,
        'country': payload.get('country'),
        'region': payload.get('region'),
        'city': payload.get('city'),
        'asn': connection.get('asn'),
        'isp': connection.get('isp') or connection.get('org'),
        'transport': {
            'http_version': meta.get('http_version'),
            'ssl_verified': meta.get('ssl_verify') == 0,
            'time_total_seconds': meta.get('time_total'),
            'mode': 'host-curl-preflight',
        },
        'issues': issues,
    }


def get_account_environment_summary(include_items=False):
    accounts = sorted(int(item['index']) for item in parse_cookies())
    store = load_account_environments()
    active_keys = {str(account) for account in accounts}
    bindings = [store['accounts'].get(str(account)) for account in accounts]
    valid = [binding for binding in bindings if isinstance(binding, dict) and isinstance(binding.get('profile'), dict)]
    profile_ids = [binding['profile'].get('id') for binding in valid]
    macs = [binding['profile'].get('macAddress') for binding in valid]
    normalized_proxies = []
    for binding in valid:
        try:
            normalized = _normalize_proxy_binding(binding.get('proxy'))
        except (TypeError, ValueError):
            normalized = _normalize_proxy_binding(None)
        if normalized.get('enabled'):
            normalized_proxies.append(normalized)
    proxies = [proxy.get('proxy_id') for proxy in normalized_proxies]
    items = [_public_account_environment(binding) for binding in valid]
    healthy = sum(1 for binding in valid if (binding.get('last_preflight') or {}).get('healthy'))
    result = {
        'total_accounts': len(accounts),
        'bound_accounts': len(valid),
        'proxy_bound_accounts': len(proxies),
        'healthy_accounts': healthy,
        'unique_profiles': len({value for value in profile_ids if value}),
        'unique_macs': len({value for value in macs if value}),
        'unique_proxies': len({value for value in proxies if value}),
        'orphaned_accounts': sorted(
            set(store.get('orphaned_accounts') or [])
            | {key for key in store.get('accounts', {}) if key not in active_keys}
        ),
    }
    if include_items:
        result['items'] = items
    return result


def preflight_account_environments(live=True, auto_fix=True, account=None):
    config = load_environment_config()
    available = sorted(int(item['index']) for item in parse_cookies())
    target_account = None
    if account is not None:
        account = int(account)
        target_account = account
        if account not in available:
            raise ValueError(f'Account {account} not found')
        available = [account]
    with account_environment_lock:
        store = _load_account_environments_unlocked()
        bindings = {}
        missing = []
        for account_id in available:
            key = str(account_id)
            binding = store['accounts'].get(key)
            if auto_fix and (not isinstance(binding, dict)
                             or not _environment_profile_is_valid(binding.get('profile'))):
                binding = _ensure_account_environment_unlocked(store, account_id, config=config)
            if isinstance(binding, dict) and isinstance(binding.get('profile'), dict):
                if auto_fix and _sync_environment_profile_config(binding['profile'], config):
                    binding['updated_at'] = now_str()
                bindings[account_id] = binding
            else:
                missing.append(account_id)

        results = []
        live_cache = {}
        profile_ids = {}
        macs = {}
        proxy_ids = {}
        # 用全部账号预填重复项映射，单账号预检也能发现选中范围外的冲突。
        for key, binding in store.get('accounts', {}).items():
            if not isinstance(binding, dict):
                continue
            try:
                other_account = int(binding.get('account', key))
            except (TypeError, ValueError):
                continue
            profile = binding.get('profile') if isinstance(binding.get('profile'), dict) else {}
            for value, seen in ((profile.get('id'), profile_ids), (profile.get('macAddress'), macs)):
                if value:
                    existing = seen.get(value)
                    if existing is None or existing == target_account:
                        seen[value] = other_account
            try:
                proxy_value = _normalize_proxy_binding(binding.get('proxy'))
            except (TypeError, ValueError):
                proxy_value = _normalize_proxy_binding(None)
            proxy_value = proxy_value.get('proxy_id') if proxy_value.get('enabled') else None
            if proxy_value:
                existing = proxy_ids.get(proxy_value)
                if existing is None or existing == target_account:
                    proxy_ids[proxy_value] = other_account

        for account_id in missing:
            result = {
                'account': account_id,
                'success': False,
                'healthy': False,
                'profile_id': None,
                'proxy_id': None,
                'checked_at': now_str(),
                'issues': [{'code': 'profile_missing', 'severity': 'error'}],
            }
            results.append(result)

        for account_id, binding in bindings.items():
            profile = binding.get('profile') or {}
            try:
                proxy = _normalize_proxy_binding(binding.get('proxy'))
            except (TypeError, ValueError):
                proxy = _normalize_proxy_binding(None)
                proxy_invalid = True
            else:
                proxy_invalid = False
            issues = []
            if not _environment_profile_is_valid(profile):
                issues.append({'code': 'profile_invalid', 'severity': 'error'})
            if profile.get('timezoneId') != config.get('timezone'):
                issues.append({'code': 'timezone_mismatch', 'severity': 'warning'})
            if profile.get('locale') != config.get('locale'):
                issues.append({'code': 'locale_mismatch', 'severity': 'warning'})
            if profile.get('webrtcPolicy') != config.get('webrtc_policy'):
                issues.append({'code': 'webrtc_policy_mismatch', 'severity': 'error'})
            if bool(profile.get('ipv6Disabled')) != bool(config.get('disable_ipv6')):
                issues.append({'code': 'ipv6_policy_mismatch', 'severity': 'error'})
            if list(profile.get('dnsServers') or []) != list(config.get('dns_servers') or []):
                issues.append({'code': 'dns_policy_mismatch', 'severity': 'error'})
            if proxy_invalid:
                issues.append({'code': 'proxy_invalid', 'severity': 'error'})
            if config.get('proxy_required') and not proxy.get('enabled'):
                issues.append({'code': 'proxy_missing', 'severity': 'error'})
            for value, seen, code in (
                (profile.get('id'), profile_ids, 'duplicate_profile'),
                (profile.get('macAddress'), macs, 'duplicate_mac'),
                (proxy.get('proxy_id') if proxy.get('enabled') else None, proxy_ids, 'duplicate_proxy'),
            ):
                if value and seen.get(value) not in (None, account_id):
                    issues.append({'code': code, 'severity': 'error', 'other_account': seen[value]})
                elif value:
                    seen[value] = account_id

            live_result = None
            if live:
                cache_key = proxy.get('proxy_id') or 'direct'
                if cache_key not in live_cache:
                    live_cache[cache_key] = run_network_preflight(profile, proxy)
                live_result = copy.deepcopy(live_cache[cache_key])
                issues.extend(live_result.get('issues') or [])
            hard_errors = [item for item in issues if item.get('severity') == 'error']
            result = {
                'account': account_id,
                'success': not hard_errors,
                'healthy': not issues,
                'profile_id': profile.get('id'),
                'proxy_id': proxy.get('proxy_id'),
                'public_ip': (live_result or {}).get('public_ip'),
                'country_code': (live_result or {}).get('country_code'),
                'asn': (live_result or {}).get('asn'),
                'isp': (live_result or {}).get('isp'),
                'transport': (live_result or {}).get('transport'),
                'checked_at': now_str(),
                'issues': issues,
            }
            binding['last_preflight'] = result
            binding['updated_at'] = now_str()
            results.append(result)
        _save_account_environments_unlocked(store)
    return {
        'success': all(item['success'] for item in results),
        'healthy': all(item['healthy'] for item in results),
        'checked_at': now_str(),
        'results': results,
        'summary': get_account_environment_summary(include_items=True),
    }


def _environment_snapshot_files():
    try:
        names = [name for name in os.listdir(ENVIRONMENT_SNAPSHOT_DIR) if re.fullmatch(r'\d{8}_\d{6}_[a-f0-9]{8}\.json', name)]
    except OSError:
        return []
    return [os.path.join(ENVIRONMENT_SNAPSHOT_DIR, name) for name in sorted(names, reverse=True)]


def _validate_environment_store_snapshot(value):
    if not isinstance(value, dict) or not isinstance(value.get('accounts'), dict):
        raise ValueError('Environment snapshot account store is invalid')
    store = _empty_account_environment_store()
    for key, raw_binding in value['accounts'].items():
        if not re.fullmatch(r'[1-9]\d{0,8}', str(key)) or not isinstance(raw_binding, dict):
            raise ValueError('Environment snapshot account binding is invalid')
        account_id = int(key)
        if int(raw_binding.get('account') or account_id) != account_id:
            raise ValueError('Environment snapshot account binding does not match its key')
        profile = raw_binding.get('profile')
        if not _environment_profile_is_valid(profile):
            raise ValueError('Environment snapshot profile is invalid')
        try:
            proxy = _normalize_proxy_binding(raw_binding.get('proxy'))
        except (TypeError, ValueError) as exc:
            raise ValueError('Environment snapshot proxy is invalid') from exc
        binding = copy.deepcopy(raw_binding)
        binding['account'] = account_id
        binding['proxy'] = proxy
        binding['profile']['proxyEnabled'] = bool(proxy.get('enabled'))
        if not isinstance(binding.get('last_preflight'), dict):
            binding['last_preflight'] = None
        store['accounts'][str(account_id)] = binding
    orphaned = value.get('orphaned_accounts')
    store['orphaned_accounts'] = sorted({
        str(item) for item in orphaned or []
        if re.fullmatch(r'[1-9]\d{0,8}', str(item))
    }) if isinstance(orphaned, list) else []
    return store


def get_environment_snapshot_backup_summary():
    files = _environment_snapshot_files()
    return {
        'count': len(files),
        'latest': os.path.basename(files[0]) if files else None,
    }


def create_environment_snapshot_backup():
    with environment_snapshot_lock:
        os.makedirs(ENVIRONMENT_SNAPSHOT_DIR, mode=0o700, exist_ok=True)
        name = datetime.now().strftime('%Y%m%d_%H%M%S') + '_' + uuid4().hex[:8] + '.json'
        path = os.path.join(ENVIRONMENT_SNAPSHOT_DIR, name)
        account_environments = _validate_environment_store_snapshot(load_account_environments())
        payload = {
            'version': 1,
            'created_at': now_str(),
            'account_environments': account_environments,
            'environment_config': load_environment_config(),
            'global_proxy': load_proxy_config(),
        }
        _atomic_write_json(path, payload)
        for stale in _environment_snapshot_files()[12:]:
            try:
                os.remove(stale)
            except OSError:
                pass
        return {'success': True, 'snapshot': name, **get_environment_snapshot_backup_summary()}


def _restore_latest_environment_snapshot_legacy():
    files = _environment_snapshot_files()
    if not files:
        return {'success': False, 'error': '没有可恢复的环境快照'}
    with open(files[0], 'r', encoding='utf-8') as handle:
        payload = json.load(handle)
    environments = payload.get('account_environments')
    if not isinstance(environments, dict) or not isinstance(environments.get('accounts'), dict):
        return {'success': False, 'error': '环境快照格式无效'}
    with account_environment_lock:
        _save_account_environments_unlocked(environments)
    save_environment_config(payload.get('environment_config') or {})
    proxy = payload.get('global_proxy')
    if isinstance(proxy, dict):
        save_proxy_config(proxy)
    return {
        'success': True,
        'snapshot': os.path.basename(files[0]),
        'environment': get_environment_snapshot(),
    }


def restore_latest_environment_snapshot():
    with environment_snapshot_lock:
        files = _environment_snapshot_files()
        if not files:
            return {'success': False, 'error': 'No environment snapshot is available'}
        try:
            with open(files[0], 'r', encoding='utf-8') as handle:
                payload = json.load(handle)
            environments = _validate_environment_store_snapshot(payload.get('account_environments'))
            config = validate_environment_config(payload.get('environment_config') or {})
            proxy = normalize_proxy_config(payload.get('global_proxy') or {})
        except (OSError, TypeError, ValueError, json.JSONDecodeError) as exc:
            return {'success': False, 'error': f'Invalid environment snapshot: {exc}'}

        with account_environment_lock:
            old_environments = _load_account_environments_unlocked()
            old_config = load_environment_config()
            old_proxy = load_proxy_config()
            try:
                _save_account_environments_unlocked(environments)
                save_environment_settings(config, proxy)
            except Exception as exc:
                try:
                    _save_account_environments_unlocked(old_environments)
                    save_environment_settings(old_config, old_proxy)
                except Exception:
                    pass
                return {'success': False, 'error': f'Environment restore failed: {exc}'}
        return {
            'success': True,
            'snapshot': os.path.basename(files[0]),
            'environment': get_environment_snapshot(),
        }


def _session_paths(session_dir):
    return {
        'status': os.path.join(session_dir, 'status.json'),
        'command': os.path.join(session_dir, 'command.json'),
        'screenshot': os.path.join(session_dir, 'screenshot.png'),
        'cookies': os.path.join(session_dir, 'cookies.json'),
        'environment': os.path.join(session_dir, 'environment.json'),
        'proxy': os.path.join(session_dir, 'proxy.json'),
    }


def _load_phone_login_runtime():
    global phone_login_session, phone_login_container, phone_login_mode
    if phone_login_session:
        return phone_login_session
    try:
        with open(PHONE_LOGIN_RUNTIME, 'r', encoding='utf-8') as handle:
            session = json.load(handle)
        session_dir = os.path.realpath(session.get('host_dir', ''))
        root = os.path.realpath(PHONE_LOGIN_ROOT)
        if not session_dir.startswith(root + os.sep):
            return None
        session['paths'] = _session_paths(session_dir)
        phone_login_session = session
        phone_login_container = session.get('container')
        phone_login_mode = session.get('mode')
        return session
    except Exception:
        return None


def _save_phone_login_runtime(session):
    stored = {key: value for key, value in session.items() if key != 'paths'}
    _atomic_write_json(PHONE_LOGIN_RUNTIME, stored)


def _cleanup_phone_session(session):
    if not session:
        return
    session_dir = os.path.realpath(session.get('host_dir', ''))
    root = os.path.realpath(PHONE_LOGIN_ROOT)
    if session_dir.startswith(root + os.sep) and os.path.isdir(session_dir):
        shutil.rmtree(session_dir, ignore_errors=True)


def _cleanup_stale_phone_sessions(active_id=None):
    os.makedirs(PHONE_LOGIN_ROOT, mode=0o700, exist_ok=True)
    now = time.time()
    try:
        for entry in os.scandir(PHONE_LOGIN_ROOT):
            if not entry.is_dir(follow_symlinks=False) or entry.name == active_id:
                continue
            try:
                if now - entry.stat(follow_symlinks=False).st_mtime > 3600:
                    shutil.rmtree(entry.path, ignore_errors=True)
            except OSError:
                pass
    except OSError:
        pass


def record_phone_login_outcome(status):
    session = _load_phone_login_runtime()
    if not session or not isinstance(status, dict):
        return
    outcome = status.get('status')
    if outcome not in ('success', 'profile-pending', 'error'):
        return

    session_id = session.get('id')
    with login_risk_lock:
        state = load_login_risk_state()
        recorded = list(state.get('recorded_sessions') or [])
        if session_id in recorded:
            return

        error_kind = status.get('error_kind')
        config = load_environment_config()
        if outcome in ('success', 'profile-pending'):
            state['failure_count'] = 0
            state['cooldown_until'] = 0
            state['last_outcome'] = 'success'
            state['last_error_kind'] = None
        elif error_kind == 'risk_control':
            state['failure_count'] = int(state.get('failure_count') or 0) + 1
            state['last_outcome'] = 'risk_control'
            state['last_error_kind'] = error_kind
            if state['failure_count'] >= config['max_failures_before_cooldown']:
                state['cooldown_until'] = time.time() + config['risk_cooldown_seconds']
        else:
            state['last_outcome'] = 'error'
            state['last_error_kind'] = error_kind

        state['last_profile'] = public_environment_profile(session.get('profile'))
        recorded.append(session_id)
        state['recorded_sessions'] = recorded[-30:]
        save_login_risk_state(state)


def get_environment_snapshot():
    config = load_environment_config()
    risk = load_login_risk_state()
    proxy = load_proxy_config()
    session = _load_phone_login_runtime()
    now = time.time()
    cooldown_until = float(risk.get('cooldown_until') or 0)
    return {
        'config': config,
        'isolation': {
            'process': 'per_session_container',
            'storage': 'ephemeral_session_directory',
            'max_concurrency': 1,
            'service_workers': 'ephemeral_context',
            'link_layer': 'account_bound_container_mac',
            'profile_binding': 'persistent_per_account',
        },
        'network': {
            'proxy_enabled': bool(proxy.get('enabled') and proxy.get('server')),
            'proxy_server': re.sub(r'(?<=://)[^/@]+@', '***@', proxy.get('server', '')) if proxy.get('enabled') else '',
            'proxy_required': config['proxy_required'],
            'webrtc_policy': config['webrtc_policy'],
            'network_preflight': config['network_preflight'],
            'preflight_strict': config['preflight_strict'],
            'expected_country': config['expected_country'],
            'disable_ipv6': config['disable_ipv6'],
            'dns_servers': config['dns_servers'],
        },
        'risk': {
            'failure_count': int(risk.get('failure_count') or 0),
            'cooldown_active': cooldown_until > now,
            'cooldown_until': cooldown_until or None,
            'retry_after_seconds': max(0, math.ceil(cooldown_until - now)),
            'last_outcome': risk.get('last_outcome'),
            'last_error_kind': risk.get('last_error_kind'),
        },
        'current_session': ({
            'id': session.get('id'),
            'mode': session.get('mode'),
            'started_at': session.get('started_at'),
            'container': session.get('container'),
            'profile': public_environment_profile(session.get('profile')),
            'account': session.get('account'),
            'preflight': session.get('preflight'),
        } if session else None),
        'last_profile': risk.get('last_profile'),
        'profiles': get_account_environment_summary(include_items=True),
        'snapshots': get_environment_snapshot_backup_summary(),
    }


# ============ OAuth Penetration ============

def _default_proxy_config():
    return {'enabled': False, 'server': '', 'username': '', 'password': ''}


def normalize_proxy_config(config):
    if not isinstance(config, dict):
        raise ValueError('Proxy configuration must be an object')
    enabled = _coerce_bool(config.get('enabled'), False)
    server = str(config.get('server') or '').strip()
    username = str(config.get('username') or '')
    password = str(config.get('password') or '')
    if not server:
        if enabled:
            raise ValueError('Proxy server is required when enabled')
        return _default_proxy_config()
    normalized = _normalize_proxy_binding({
        'enabled': True,
        'server': server,
        'username': username,
        'password': password,
    })
    return {
        'enabled': enabled,
        'server': normalized['server'],
        'username': normalized['username'],
        'password': normalized['password'],
    }


def load_proxy_config():
    """Load proxy configuration from file"""
    with proxy_config_lock:
        try:
            with open(PROXY_CONFIG_FILE, 'r', encoding='utf-8') as f:
                config = json.load(f)
            normalized = normalize_proxy_config(config)
            try:
                os.chmod(PROXY_CONFIG_FILE, 0o600)
            except OSError:
                pass
            return normalized
        except (FileNotFoundError, OSError, UnicodeError, ValueError, TypeError, json.JSONDecodeError):
            return _default_proxy_config()


def save_proxy_config(config):
    """Save proxy configuration to file"""
    normalized = normalize_proxy_config(config)
    with proxy_config_lock:
        if load_proxy_config() == normalized:
            return normalized
        _atomic_write_json(PROXY_CONFIG_FILE, normalized)
    return normalized


def public_proxy_config(config=None):
    config = load_proxy_config() if config is None else normalize_proxy_config(config)
    username = str(config.get('username') or '')
    masked_username = ''
    if username:
        masked_username = username[:2] + ('*' * max(2, len(username) - 2))
    return {
        'enabled': _coerce_bool(config.get('enabled'), False),
        'server': re.sub(r'(?<=://)[^/@]+@', '***@', str(config.get('server') or '')),
        'username_masked': masked_username,
        'has_username': bool(username),
        'has_password': bool(config.get('password')),
    }


def get_account_runtime_binding(account=None):
    if account is None:
        return None
    try:
        return ensure_account_environment(int(account))
    except Exception:
        return None


def get_proxy_env_vars(account=None):
    """Get the account-bound proxy, falling back to the global proxy."""
    binding = get_account_runtime_binding(account)
    bound_proxy = _normalize_proxy_binding((binding or {}).get('proxy'))
    config = bound_proxy if bound_proxy.get('enabled') else _global_proxy_binding()
    envs = []
    if config.get('enabled') and config.get('server'):
        envs.extend(['-e', f'PROXY_SERVER={config["server"]}'])
        if config.get('username'):
            envs.extend(['-e', f'PROXY_USERNAME={config["username"]}'])
        if config.get('password'):
            envs.extend(['-e', f'PROXY_PASSWORD={config["password"]}'])
    return envs


def get_account_container_args(account=None):
    binding = get_account_runtime_binding(account)
    profile = (binding or {}).get('profile') or {}
    if not profile:
        return []
    args = ['--network', 'bridge']
    mac_address = str(profile.get('macAddress') or '')
    hostname = str(profile.get('hostname') or '')
    if re.fullmatch(r'(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}', mac_address):
        args.extend(['--mac-address', mac_address])
    if re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}', hostname):
        args.extend(['--hostname', hostname])
    for dns_server in profile.get('dnsServers') or []:
        try:
            args.extend(['--dns', str(ipaddress.ip_address(str(dns_server)))])
        except ValueError:
            pass
    if _coerce_bool(profile.get('ipv6Disabled'), False):
        args.extend(['--sysctl', 'net.ipv6.conf.all.disable_ipv6=1'])
    return args


def get_worker_container_security_args(memory='1200m', cpus='1.5'):
    """Common least-privilege and resource limits for one-shot workers."""
    return [
        '--init',
        '--read-only',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--pids-limit', '256',
        '--memory', str(memory),
        '--cpus', str(cpus),
        '--shm-size', '512m',
        '--tmpfs', '/tmp:rw,nosuid,nodev,size=384m',
    ]


def _is_usable_container_ipv4(value):
    """Reject Docker/OpenClash Fake-IP answers and non-public addresses."""
    try:
        address = ipaddress.ip_address(str(value).strip())
    except ValueError:
        return False
    return (
        isinstance(address, ipaddress.IPv4Address)
        and address.is_global
        and address not in ipaddress.ip_network('198.18.0.0/15')
    )


def resolve_container_host_ipv4(hostname, timeout=6):
    """Resolve a real public IPv4 over DoH for containers behind Fake-IP DNS."""
    hostname = str(hostname or '').strip().lower().rstrip('.')
    if not re.fullmatch(r'[a-z0-9.-]+', hostname):
        return None

    now = time.time()
    with container_dns_lock:
        cached = container_dns_cache.get(hostname)
        if cached and float(cached.get('expires_at') or 0) > now:
            return cached.get('address')

    stale_address = cached.get('address') if cached else None
    for endpoint in CONTAINER_DOH_ENDPOINTS:
        try:
            separator = '&' if '?' in endpoint else '?'
            url = f'{endpoint}{separator}name={hostname}&type=A'
            request = _urlreq.Request(url, headers={
                'Accept': 'application/dns-json',
                'User-Agent': 'wb-panel/1.0',
            })
            with _urlreq.urlopen(request, timeout=timeout) as response:
                payload = json.loads(response.read().decode('utf-8'))
            if int(payload.get('Status', -1)) != 0:
                continue
            answers = payload.get('Answer') if isinstance(payload.get('Answer'), list) else []
            for answer in answers:
                if not isinstance(answer, dict) or int(answer.get('type') or 0) != 1:
                    continue
                address = str(answer.get('data') or '').strip()
                if not _is_usable_container_ipv4(address):
                    continue
                ttl = max(30, min(CONTAINER_DNS_CACHE_SECONDS, int(answer.get('TTL') or 60)))
                with container_dns_lock:
                    container_dns_cache[hostname] = {
                        'address': address,
                        'expires_at': now + ttl,
                    }
                return address
        except Exception:
            continue
    return stale_address if _is_usable_container_ipv4(stale_address) else None


def get_container_host_override_args():
    """Build Docker host mappings needed when OpenClash returns Fake-IP values."""
    args = []
    for hostname in CONTAINER_BROWSER_HOSTS:
        address = resolve_container_host_ipv4(hostname)
        if address:
            args.extend(['--add-host', f'{hostname}:{address}'])
    return args


# ============ Phone Login (Playwright) ============

def _get_existing_container_names():
    """查找当前与旧版手机号登录容器。"""
    try:
        result = subprocess.run(
            ['docker', 'ps', '-a', '--format', '{{.Names}}'],
            capture_output=True, text=True, timeout=5
        )
        return [
            name.strip() for name in result.stdout.splitlines()
            if name.strip() == 'wb-phone-login' or name.strip().startswith('wb-phone-login-')
        ]
    except Exception:
        return []


def _get_existing_container_name():
    names = _get_existing_container_names()
    return names[0] if names else None


def _remove_phone_login_container(name='wb-phone-login'):
    """强制移除指定登录容器并等待名称释放。"""
    try:
        subprocess.run(
            ['docker', 'rm', '-f', name],
            capture_output=True, text=True, timeout=15
        )
    except Exception:
        pass

    for _ in range(30):
        if name not in _get_existing_container_names():
            return True
        time.sleep(0.1)
    return False


def _inspect_container_is_running(name):
    """Check if a specific container is running"""
    try:
        result = subprocess.run(
            ['docker', 'inspect', '-f', '{{.State.Running}}', name],
            capture_output=True, text=True, timeout=5
        )
        return result.stdout.strip() == 'true'
    except Exception:
        return False


def _force_remove_container(name):
    try:
        subprocess.run(
            ['docker', 'rm', '-f', name],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except Exception:
        pass


def _start_container_watchdog(name, timeout_seconds):
    completed = threading.Event()
    timed_out = threading.Event()

    def watch():
        if completed.wait(timeout_seconds):
            return
        timed_out.set()
        _force_remove_container(name)

    threading.Thread(
        target=watch,
        name=f'watchdog-{name}',
        daemon=True,
    ).start()
    return completed, timed_out


def start_phone_login(mode='phone', account=None):
    """在一次性容器和独立目录中启动手机号或微信登录。"""
    global phone_login_container, phone_login_mode, phone_login_session
    if account is not None:
        try:
            account = int(account)
        except (TypeError, ValueError):
            return {'status': 'error', 'error': '账号环境 ID 无效'}
        if not any(int(item['index']) == account for item in parse_cookies()):
            return {'status': 'error', 'error': f'Account {account} not found'}
    with phone_login_lock:
        active = _load_phone_login_runtime()
        existing_names = _get_existing_container_names()
        if active and active.get('container') in existing_names:
            active_name = active['container']
            if (_inspect_container_is_running(active_name)
                    and active.get('mode') == mode
                    and active.get('account') == account):
                return {
                    'status': 'already_running',
                    'container': active_name,
                    'session_id': active.get('id'),
                    'environment': public_environment_profile(active.get('profile')),
                    'preflight': active.get('preflight'),
                }

        for name in existing_names:
            if not _remove_phone_login_container(name):
                return {'status': 'error', 'error': '旧登录环境仍在清理，请稍后重试'}
        _cleanup_phone_session(active)
        phone_login_container = None
        phone_login_mode = None
        phone_login_session = None
        try:
            os.remove(PHONE_LOGIN_RUNTIME)
        except OSError:
            pass

        config = load_environment_config()
        risk = load_login_risk_state()
        now = time.time()
        cooldown_until = float(risk.get('cooldown_until') or 0)
        if config.get('cooldown_blocks_start') and cooldown_until > now:
            return {
                'status': 'cooldown',
                'error': '风控熔断冷却中',
                'retry_after_seconds': math.ceil(cooldown_until - now),
            }
        elapsed = now - float(risk.get('last_session_at') or 0)
        min_interval = config['min_session_interval_seconds']
        if elapsed < min_interval:
            return {
                'status': 'cooldown',
                'error': '登录环境切换间隔尚未结束',
                'retry_after_seconds': math.ceil(min_interval - elapsed),
            }

        global_proxy = _global_proxy_binding()
        if account is not None and config.get('persist_account_profile', True):
            binding = ensure_account_environment(account)
        elif account is not None:
            try:
                binding = load_account_environments()['accounts'].get(str(account))
            except Exception:
                binding = None
        else:
            binding = None
        bound_proxy = _normalize_proxy_binding((binding or {}).get('proxy'))
        proxy = bound_proxy if bound_proxy.get('enabled') else global_proxy
        proxy_enabled = bool(proxy.get('enabled') and proxy.get('server'))
        if config['proxy_required'] and not proxy_enabled:
            return {'status': 'error', 'error': '当前策略要求配置网络出口'}

        session_id = uuid4().hex[:16]
        container_name = f'wb-phone-login-{session_id[:10]}'
        session_dir = os.path.join(PHONE_LOGIN_ROOT, session_id)
        os.makedirs(session_dir, mode=0o700, exist_ok=False)
        paths = _session_paths(session_dir)
        profile = copy.deepcopy(binding['profile']) if (
            binding and config.get('persist_account_profile', True)
        ) else generate_environment_profile(
            config,
            f'account:{account}' if account is not None else f'session:{session_id}',
            stable=False,
        )
        profile['webrtcPolicy'] = config['webrtc_policy']
        profile['ipv6Disabled'] = config['disable_ipv6']
        profile['dnsServers'] = list(config['dns_servers'])
        profile['actionDelayMinMs'] = config['action_delay_min_ms']
        profile['actionDelayMaxMs'] = config['action_delay_max_ms']
        profile['typingDelayMinMs'] = config['typing_delay_min_ms']
        profile['typingDelayMaxMs'] = config['typing_delay_max_ms']
        profile['riskCooldownSeconds'] = config['risk_cooldown_seconds']
        profile['proxyEnabled'] = proxy_enabled
        preflight = run_network_preflight(profile, proxy) if config['network_preflight'] else {
            'success': True,
            'healthy': True,
            'checked_at': now_str(),
            'issues': [],
            'skipped': True,
        }
        if config['preflight_strict'] and not preflight.get('success'):
            _cleanup_phone_session({'host_dir': session_dir})
            return {
                'status': 'error',
                'error': '网络出口预检未通过',
                'preflight': preflight,
            }
        session = {
            'id': session_id,
            'container': container_name,
            'mode': mode,
            'account': account,
            'host_dir': session_dir,
            'started_at': now_str(),
            'started_ts': now,
            'profile': profile,
            'proxy': proxy,
            'preflight': preflight,
            'paths': paths,
        }
        _atomic_write_json(paths['environment'], profile)
        _atomic_write_json(paths['command'], {})
        _atomic_write_json(paths['proxy'], {
            'server': proxy.get('server', '') if proxy_enabled else '',
            'username': proxy.get('username', '') if proxy_enabled else '',
            'password': proxy.get('password', '') if proxy_enabled else '',
        })

        cmd = [
            'docker', 'run', '-d', '--rm', '--name', container_name,
            '--init',
            '--network', 'bridge',
            '--mac-address', profile['macAddress'],
            '--hostname', profile['hostname'],
            '--read-only',
            '--cap-drop', 'ALL',
            '--security-opt', 'no-new-privileges',
            '--pids-limit', '256',
            '--memory', '1200m',
            '--cpus', '1.5',
            '--shm-size', '512m',
            '--tmpfs', '/tmp:rw,nosuid,nodev,size=384m',
            '-e', 'LOGIN_MODE=' + mode,
            '-e', 'LOGIN_SESSION_ID=' + session_id,
            '-e', 'LOGIN_SESSION_DIR=/run/wb-session',
            '-e', 'ENV_PROFILE_FILE=/run/wb-session/environment.json',
            '-e', 'PROXY_CONFIG_FILE=/run/wb-session/proxy.json',
            '-v', PHONE_LOGIN_SCRIPT + ':/app/wb_phone_login.js:ro',
            '-v', f'{INSTALL_DIR}/stealth.js:/app/stealth.js:ro',
            '-v', f'{INSTALL_DIR}/fonts:/usr/share/fonts/truetype/custom:ro',
            '-v', session_dir + ':/run/wb-session:rw',
        ]
        for dns_server in profile.get('dnsServers') or []:
            cmd.extend(['--dns', dns_server])
        if profile.get('ipv6Disabled'):
            cmd.extend(['--sysctl', 'net.ipv6.conf.all.disable_ipv6=1'])
        cmd.extend(get_container_host_override_args())
        cmd.extend(['wb-checkin', 'node', 'wb_phone_login.js'])
        try:
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            if result.returncode == 0:
                phone_login_container = container_name
                phone_login_mode = mode
                phone_login_session = session
                _save_phone_login_runtime(session)
                with login_risk_lock:
                    current_risk = load_login_risk_state()
                    current_risk['last_session_at'] = now
                    current_risk['last_profile'] = public_environment_profile(profile)
                    save_login_risk_state(current_risk)
                _cleanup_stale_phone_sessions(active_id=session_id)
                return {
                    'status': 'started',
                    'container': container_name,
                    'session_id': session_id,
                    'environment': public_environment_profile(profile),
                    'preflight': preflight,
                }
            else:
                _cleanup_phone_session(session)
                return {'status': 'error', 'error': result.stderr.strip()[:200]}
        except Exception as e:
            _cleanup_phone_session(session)
            return {'status': 'error', 'error': str(e)[:200]}


def stop_phone_login():
    """停止登录容器并销毁本轮临时存储。"""
    global phone_login_container, phone_login_mode, phone_login_session
    with phone_login_lock:
        session = _load_phone_login_runtime()
        names = set(_get_existing_container_names())
        if session and session.get('container'):
            names.add(session['container'])
        for name in names:
            _remove_phone_login_container(name)
        _cleanup_phone_session(session)
        try:
            os.remove(PHONE_LOGIN_RUNTIME)
        except OSError:
            pass
        phone_login_container = None
        phone_login_mode = None
        phone_login_session = None
    return {'status': 'stopped'}


def is_phone_login_running():
    """检查当前登录容器是否仍在运行。"""
    session = _load_phone_login_runtime()
    name = session.get('container') if session else _get_existing_container_name()
    if not name:
        return False
    return _inspect_container_is_running(name)


def get_phone_login_status():
    """读取当前会话状态并更新熔断计数。"""
    session = _load_phone_login_runtime()
    if not session:
        return {'status': 'idle'}
    try:
        with open(session['paths']['status'], 'r', encoding='utf-8') as handle:
            status = json.load(handle)
        record_phone_login_outcome(status)
        public_status = dict(status)
        public_status.pop('page_text', None)
        public_status.pop('cookie_names', None)
        resend_available_at = float(session.get('resend_available_at') or 0)
        if public_status.get('status') in ('code-sent', 'resending-code'):
            public_status['resend_available_at'] = resend_available_at
            public_status['resend_retry_after_seconds'] = max(
                0, math.ceil(resend_available_at - now_ts())
            )
        return public_status
    except Exception:
        return {
            'status': 'starting',
            'message': '正在初始化独立登录环境...',
            'environment': public_environment_profile(session.get('profile')),
        }


def send_phone_login_cmd(action, phone='', code='', country_code=''):
    """Write a validated command to the active phone login session."""
    if not is_phone_login_running():
        return {'status': 'error', 'error': '登录会话已结束，请重新开始'}

    status = get_phone_login_status()
    current = status.get('status', 'idle')
    allowed_states = {
        'send-code': {'ready', 'code-sent'},
        'verify': {'code-sent', 'resending-code'},
    }
    if action not in allowed_states:
        return {'status': 'error', 'error': '不支持的登录操作'}
    if current not in allowed_states[action]:
        return {'status': 'error', 'error': '当前登录步骤已失效，请重新开始'}

    session = _load_phone_login_runtime()
    if not session:
        return {'status': 'error', 'error': '登录会话已结束，请重新开始'}

    resend_available_at = None
    if action == 'send-code':
        existing_phone = str(session.get('phone') or '')
        existing_country_code = str(session.get('country_code') or '')
        if current == 'code-sent' and (
            phone != existing_phone or country_code != existing_country_code
        ):
            return {
                'status': 'error',
                'error': '重新发送只能使用本轮手机号；如需更换号码，请重新开始登录',
            }
        now = now_ts()
        resend_available_at = float(session.get('resend_available_at') or 0)
        remaining = max(0, math.ceil(resend_available_at - now))
        if current == 'code-sent' and remaining > 0:
            return {
                'status': 'error',
                'error': f'请在 {remaining} 秒后重新发送',
                'retry_after_seconds': remaining,
                'resend_available_at': resend_available_at,
            }
        resend_available_at = now + PHONE_RESEND_COOLDOWN_SECONDS

    cmd = {'action': action, 'request_id': uuid4().hex, 'created_at': now_ts()}
    if phone:
        cmd['phone'] = phone
    if country_code:
        cmd['country_code'] = country_code
    if code:
        cmd['code'] = code
    try:
        _atomic_write_json(session['paths']['command'], cmd)
        result = {'status': 'ok'}
        if action == 'send-code':
            session['phone'] = phone
            session['country_code'] = country_code
            session['resend_available_at'] = resend_available_at
            _save_phone_login_runtime(session)
            result.update({
                'retry_after_seconds': PHONE_RESEND_COOLDOWN_SECONDS,
                'resend_available_at': resend_available_at,
            })
        return result
    except Exception as e:
        return {'status': 'error', 'error': str(e)}


def save_phone_login_cookies(account_name='', replace_account=None):
    """Save captured cookies as a new account or replace one existing account."""
    session = _load_phone_login_runtime()
    if not session:
        return {'success': False, 'error': 'No active login session'}
    try:
        with open(session['paths']['cookies'], 'r', encoding='utf-8') as f:
            cookies = json.load(f)
    except Exception:
        return {'success': False, 'error': 'No cookies file found'}

    if not cookies:
        return {'success': False, 'error': 'No cookies captured'}

    session_account = session.get('account')
    requested_account = None
    if replace_account is not None:
        try:
            requested_account = int(replace_account)
        except (TypeError, ValueError):
            return {'success': False, 'error': 'Invalid replacement account ID'}
    if session_account is not None and requested_account != int(session_account):
        return {'success': False, 'error': '登录环境与保存目标不一致，请重新开始登录'}

    # Read real account name + pageText captured from profile page
    detected_name = ''
    page_text = ''
    login_status = ''
    try:
        with open(session['paths']['status'], 'r', encoding='utf-8') as f:
            st = json.load(f)
        login_status = str(st.get('status') or '')
        detected_name = st.get('account_name', '') or ''
        page_text = st.get('page_text', '') or ''
    except Exception:
        return {'success': False, 'error': 'Login status is not available'}

    if login_status not in ('success', 'profile-pending'):
        return {'success': False, 'error': 'Login has not completed successfully'}
    if not all(isinstance(cookie, dict) for cookie in cookies):
        return {'success': False, 'error': 'Captured cookie data is invalid'}
    cookie_names = {str(cookie.get('name') or '') for cookie in cookies}
    if not cookie_names.intersection({'KEYCLOAK_IDENTITY', 'KEYCLOAK_SESSION', 'session'}):
        return {'success': False, 'error': 'Captured session has no authentication cookie'}

    # Keep the complete captured cookie set, including the domain/path metadata
    # required by console API endpoints.
    normalized_cookies = [{
        'name': str(c.get('name') or ''),
        'value': str(c.get('value') or ''),
        'domain': c.get('domain', '.codebuddy.cn'),
        'path': c.get('path', '/'),
        'httpOnly': c.get('httpOnly', False),
        'secure': c.get('secure', True),
        'sameSite': c.get('sameSite', 'Lax'),
        'expires': c.get('expires', -1),
    } for c in cookies if c.get('name') and c.get('value')]
    if not normalized_cookies:
        return {'success': False, 'error': 'Captured cookie data is empty'}
    final_name = account_name or detected_name or None

    if replace_account is not None:
        replace_account = requested_account
        try:
            with cookie_file_lock, _account_store_lock():
                data = _load_account_records()
                target = next((acc for acc in data if acc.get('index') == replace_account), None)
                if target is None:
                    return {'success': False, 'error': f'Account {replace_account} not found'}
                captured_at = datetime.now(timezone(timedelta(hours=TZ_OFFSET))).isoformat()
                target['cookies'] = normalized_cookies
                target['capturedAt'] = captured_at
                target['environmentProfile'] = public_environment_profile(session.get('profile'))
                target.pop('authSession', None)
                target.pop('usageSnapshot', None)
                target['profileSync'] = {
                    'status': 'pending',
                    'code': '',
                    'message': '',
                    'updatedAt': captured_at,
                }
                user_info = target.setdefault('userInfo', {})
                user_info['pageText'] = page_text
                user_info['capturedAt'] = captured_at
                if final_name:
                    user_info['name'] = final_name
                _backup_account_file()
                _atomic_write_json(COOKIE_FILE, _validate_account_records(data))
            result = {
                'success': True,
                'index': replace_account,
                'message': f'Account {replace_account} session replaced.',
                'replaced': True,
            }
        except Exception as exc:
            return {'success': False, 'error': f'Account replacement failed: {exc}'}
    else:
        cookie_str = json.dumps(normalized_cookies)
        result = add_account(cookie_str, final_name)
        if not result.get('success'):
            return result
        try:
            with cookie_file_lock, _account_store_lock():
                data = _load_account_records()
                saved = False
                for acc in data:
                    if acc['index'] == result['index']:
                        user_info = acc.setdefault('userInfo', {})
                        captured_at = datetime.now(timezone(timedelta(hours=TZ_OFFSET))).isoformat()
                        user_info['pageText'] = page_text
                        user_info['capturedAt'] = captured_at
                        acc['capturedAt'] = captured_at
                        if load_environment_config().get('persist_account_profile', True):
                            acc['environmentProfile'] = public_environment_profile(session.get('profile'))
                        else:
                            acc.pop('environmentProfile', None)
                        acc['profileSync'] = {
                            'status': 'pending',
                            'code': '',
                            'message': '',
                            'updatedAt': captured_at,
                        }
                        if detected_name and not account_name:
                            user_info['name'] = detected_name
                        saved = True
                        break
                if not saved:
                    raise ValueError('New account disappeared before profile save')
                _backup_account_file()
                _atomic_write_json(COOKIE_FILE, _validate_account_records(data))
        except Exception as exc:
            return {'success': False, 'index': result['index'], 'error': f'Account added but profile save failed: {exc}'}

    persisted_environment = persist_session_environment(result['index'], session)
    status_snapshot = build_status()
    account_snapshot = next(
        (a for a in status_snapshot['accounts'] if a['index'] == result['index']), None
    )
    result['account'] = account_snapshot
    result['status_snapshot'] = status_snapshot
    result['profile_ready'] = bool(account_snapshot and account_snapshot.get('profile_ready'))
    result['environment'] = public_environment_profile(session.get('profile'))
    result['environment_binding'] = _public_account_environment(persisted_environment)
    try:
        os.remove(session['paths']['cookies'])
    except OSError:
        pass
    return result


def trigger_oauth_penetration(auth_url, account=None, save_account=False, account_name=''):
    """Trigger OAuth penetration in a background thread."""
    global oauth_running, oauth_output, oauth_result, oauth_access_token, oauth_access_expires_at
    with oauth_lock:
        if oauth_running:
            return {'status': 'already_running'}
        oauth_running = True
        oauth_output = []
        oauth_result = None
        oauth_access_token = uuid4().hex
        oauth_access_expires_at = now_ts() + 600
        access_token = oauth_access_token

    def run():
        global oauth_running, oauth_output, oauth_result
        try:
            label = f'Account {account}' if account else 'fresh browser'
            oauth_output.append(f'[{now_str()}] OAuth penetration triggered for {label}...')
            container_name = 'wb-oauth'
            cmd = ['docker', 'run', '--rm', '--log-driver', 'none', '--name', container_name]
            cmd.extend(get_worker_container_security_args())
            cmd.extend(get_account_container_args(account))
            cmd.extend(get_container_host_override_args())
            cmd.extend([
                   '-v', f'{DATA_DIR}:/data',
                   '-v', f'{INSTALL_DIR}/wb_oauth.js:/app/wb_oauth.js:ro',
                   '-v', f'{STEALTH_JS}:/app/stealth.js:ro',
                   '-e', f'AUTH_URL={auth_url}',
                   ])
            # Add proxy env vars
            cmd.extend(get_proxy_env_vars(account))
            if account:
                cmd.extend(['-e', f'TARGET_ACCOUNT={account}'])
            if save_account:
                cmd.extend(['-e', 'SAVE_ACCOUNT=1'])
            if account_name:
                cmd.extend(['-e', f'ACCOUNT_NAME={account_name}'])
            cmd.extend(['wb-checkin', 'node', 'wb_oauth.js'])
            oauth_output.append(f'[{now_str()}] Running OAuth penetration...')
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True
            )
            completed, timed_out = _start_container_watchdog(
                container_name,
                OAUTH_MAX_DURATION,
            )
            output_lines = []
            try:
                for line in proc.stdout:
                    line = line.rstrip('\n')
                    output_lines.append(line)
                    # The final JSON may contain authorization URLs and deep-link
                    # credentials; keep it out of the public progress log.
                    if not (line.strip().startswith('{') and
                            ('"callback_url"' in line or '"auth_url"' in line)):
                        oauth_output.append(line)
                proc.wait()
            finally:
                completed.set()
            rc = 124 if timed_out.is_set() else proc.returncode
            if timed_out.is_set():
                oauth_output.append(f'[{now_str()}] OAuth worker timed out and was removed')
            oauth_output.append(f'[{now_str()}] OAuth penetration finished (exit code: {rc})')

            # Parse result from stdout
            for line in output_lines:
                line = line.strip()
                if line.startswith('{') and ('success' in line or 'callback_url' in line):
                    try:
                        oauth_result = json.loads(line)
                    except Exception:
                        pass

        except Exception as e:
            oauth_output.append(f'[{now_str()}] ERROR: {e}')
            oauth_result = {'success': False, 'error': str(e)}
        finally:
            if oauth_result is None:
                oauth_result = {
                    'success': False,
                    'error': f'OAuth worker exited without a result (exit code: {rc if "rc" in locals() else "unknown"})'
                }
            with oauth_lock:
                oauth_running = False

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return {'status': 'started', 'access_token': access_token}


# ============ Account Management ============

def _add_account_locked(cookie_str, account_name=None):
    """Add a new account from a cookie string.
    Supports two formats:
    1. 'name1=value1; name2=value2; ...' (from DevTools)
    2. JSON array: [{"name":"...","value":"...","domain":"..."}, ...] (from EditThisCookie etc.)
    """
    if not isinstance(cookie_str, str):
        return {'success': False, 'error': 'Cookies must be a string or JSON array string'}
    if account_name is not None and not isinstance(account_name, str):
        return {'success': False, 'error': 'Account name must be text'}
    try:
        data = _load_account_records(allow_missing=True)
    except Exception as exc:
        return {'success': False, 'error': f'Account database is invalid: {exc}'}

    # Parse cookie string - try JSON array first, then fallback to string format
    cookies = []
    input_str = cookie_str.strip()

    # Try JSON array format (from browser extensions like EditThisCookie)
    if input_str.startswith('['):
        try:
            json_cookies = json.loads(input_str)
            if not isinstance(json_cookies, list):
                json_cookies = []
            for c in json_cookies:
                if not isinstance(c, dict):
                    continue
                name = c.get('name', '').strip()
                value = c.get('value', '').strip()
                if not name or not value:
                    continue
                # Skip analytics/tracking cookies
                if name in ('sajssdk_2015_cross_new_user', 'sensorsdata2015jssdkcross',
                             '_gcl_au', 'qcloud_visitId', 'qcloud_from', '_TDID_CK',
                             'intl', 'i18next'):
                    continue
                domain = c.get('domain', 'www.codebuddy.cn')
                # Normalize domain - remove leading dot if present
                if domain.startswith('.') and 'codebuddy' in domain:
                    domain = domain.lstrip('.')
                cookies.append({
                    'name': name,
                    'value': value,
                    'domain': domain,
                    'path': c.get('path', '/'),
                    'httpOnly': c.get('httpOnly', False),
                    'secure': c.get('secure', True),
                    'sameSite': c.get('sameSite', 'Lax'),
                    'expires': c.get('expirationDate', c.get('expires', -1))
                })
        except json.JSONDecodeError:
            pass  # Fall through to string parsing

    # Fallback: string format 'name1=value1; name2=value2; ...'
    if not cookies:
        for part in input_str.split(';'):
            part = part.strip()
            if '=' not in part:
                continue
            name, value = part.split('=', 1)
            name = name.strip()
            value = value.strip()
            if not name or not value:
                continue
            # Skip analytics/tracking cookies
            if name in ('sajssdk_2015_cross_new_user', 'sensorsdata2015jssdkcross',
                         '_gcl_au', 'qcloud_visitId', 'qcloud_from', '_TDID_CK',
                         'intl', 'i18next'):
                continue
            cookies.append({
                'name': name,
                'value': value,
                'domain': 'www.codebuddy.cn',
                'path': '/',
                'httpOnly': False,
                'secure': True,
                'sameSite': 'Lax',
                'expires': -1
            })

    if not cookies:
        return {'success': False, 'error': 'No valid cookies found in input'}

    # Check for required cookies
    cookie_names = [c['name'] for c in cookies]
    has_auth = any(n in cookie_names for n in ('KEYCLOAK_IDENTITY', 'session', 'KEYCLOAK_SESSION'))
    if not has_auth:
        return {'success': False, 'error': 'No authentication cookies found (need KEYCLOAK_IDENTITY or session)'}

    # Warn if KEYCLOAK_IDENTITY missing: SSO auto-renewal will not work for this account
    has_identity = 'KEYCLOAK_IDENTITY' in cookie_names

    # Check for duplicate (same KEYCLOAK_SESSION user)
    new_kc_session = next((c['value'] for c in cookies if c['name'] == 'KEYCLOAK_SESSION'), None)
    if new_kc_session:
        for acc in data:
            for c in acc.get('cookies', []):
                if c['name'] == 'KEYCLOAK_SESSION' and c['value'] == new_kc_session:
                    return {'success': False, 'error': f'Duplicate account (same Keycloak session as Account {acc["index"]})'}

    # Fallback dedup by session user id (cookie without KEYCLOAK_SESSION, e.g. copied from DevTools)
    new_sess_uid = next((c['value'].split('|')[0] for c in cookies if c['name'] == 'session' and '|' in c['value']), None)
    if new_sess_uid:
        for acc in data:
            for c in acc.get('cookies', []):
                if c['name'] == 'session' and '|' in c['value'] and c['value'].split('|')[0] == new_sess_uid:
                    return {'success': False, 'error': f'Duplicate account (same session user as Account {acc["index"]} - {acc.get("userInfo", {}).get("name", "")})'}

    next_index = _next_account_index(data)

    new_acc = {
        'index': next_index,
        'cookies': cookies,
        'capturedAt': datetime.now(timezone(timedelta(hours=TZ_OFFSET))).isoformat(),
        'userInfo': {
            'name': account_name.strip()[:80] if account_name and account_name.strip() else f'Account {next_index}',
            'pageText': '',
            'capturedAt': datetime.now(timezone(timedelta(hours=TZ_OFFSET))).isoformat()
        }
    }

    data.append(new_acc)

    try:
        _backup_account_file()
        _atomic_write_json(COOKIE_FILE, _validate_account_records(data))
    except Exception as exc:
        return {'success': False, 'error': f'Account database update failed: {exc}'}

    msg = f'Account {next_index} added.'
    if has_identity:
        msg += ' Run checkin to refresh full cookie set.'
    else:
        msg += ' Warning: KEYCLOAK_IDENTITY missing - SSO auto-renewal unavailable, cookie will expire in ~7 days. Re-add via phone/wechat login for long-term use.'
    return {'success': True, 'index': next_index, 'message': msg}


def add_account(cookie_str, account_name=None):
    with cookie_file_lock:
        with _account_store_lock():
            return _add_account_locked(cookie_str, account_name)


def _token_text(value):
    return str(value or '').strip()


def _token_timestamp_ms(value):
    timestamp = normalize_unix_ts(value)
    return int(timestamp * 1000) if timestamp is not None else None


def _token_int(value, default=0):
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        return default
    return number if number > 0 else default


def _pick_token_value(mapping, *keys):
    if not isinstance(mapping, dict):
        return ''
    for key in keys:
        value = _token_text(mapping.get(key))
        if value:
            return value
    return ''


def _coerce_token_import_payload(raw_payload):
    if isinstance(raw_payload, dict):
        return raw_payload
    if isinstance(raw_payload, str):
        text_value = raw_payload.strip()
        if not text_value:
            return {}
        try:
            parsed = json.loads(text_value)
        except json.JSONDecodeError:
            parts = [part.strip() for part in re.split(r'[\r\n]+', text_value) if part.strip()]
            payload = {'accessToken': parts[0]} if parts else {}
            if len(parts) > 1:
                payload['refreshToken'] = parts[1]
            return payload
        if isinstance(parsed, dict):
            return parsed
    return {}


def _select_token_account(payload):
    account = payload.get('account') if isinstance(payload.get('account'), dict) else {}
    accounts = payload.get('accounts') if isinstance(payload.get('accounts'), list) else []
    if not account and accounts:
        account = next(
            (item for item in accounts if isinstance(item, dict) and item.get('lastLogin')),
            next((item for item in accounts if isinstance(item, dict)), {}),
        )
    if not accounts and account:
        accounts = [account]
    return account or {}, [item for item in accounts if isinstance(item, dict)]


def _extract_token_payload(raw_payload):
    payload = _coerce_token_import_payload(raw_payload)
    if not payload:
        raise ValueError('Token data is empty or invalid')

    if isinstance(payload.get('authSession'), dict):
        session = payload['authSession']
        token_data = session.get('auth') if isinstance(session.get('auth'), dict) else {}
        account, accounts = _select_token_account(session)
    elif isinstance(payload.get('auth'), dict):
        token_data = payload['auth']
        account, accounts = _select_token_account(payload)
    elif isinstance(payload.get('data'), dict):
        token_data = payload['data']
        profiles = payload.get('_profile_responses') if isinstance(payload.get('_profile_responses'), dict) else {}
        login = profiles.get('login_account') if isinstance(profiles.get('login_account'), dict) else {}
        account = login.get('data') if isinstance(login.get('data'), dict) else {}
        account_list_response = profiles.get('accounts') if isinstance(profiles.get('accounts'), dict) else {}
        account_list_data = account_list_response.get('data') if isinstance(account_list_response.get('data'), dict) else {}
        accounts = account_list_data.get('accounts') if isinstance(account_list_data.get('accounts'), list) else []
        if not account:
            account, accounts = _select_token_account(payload)
    else:
        token_data = payload
        account, accounts = _select_token_account(payload)

    access_token = _pick_token_value(token_data, 'accessToken', 'access_token', 'at', 'ACCESS_TOKEN')
    refresh_token = _pick_token_value(token_data, 'refreshToken', 'refresh_token', 'rt', 'REFRESH_TOKEN')
    if not access_token:
        raise ValueError('Access Token is missing')

    now_ms = int(now_ts() * 1000)
    access_payload = decode_jwt(access_token)
    refresh_payload = decode_jwt(refresh_token) if refresh_token else {}
    token_expires_at = (
        _token_timestamp_ms(token_data.get('expiresAt'))
        or _token_timestamp_ms(token_data.get('expires_at'))
        or _token_timestamp_ms(token_data.get('expiration'))
        or _token_timestamp_ms(access_payload.get('exp'))
    )
    refresh_expires_at = None
    if refresh_token:
        refresh_expires_at = (
            _token_timestamp_ms(token_data.get('refreshExpiresAt'))
            or _token_timestamp_ms(token_data.get('refresh_expires_at'))
            or _token_timestamp_ms(refresh_payload.get('exp'))
        )
    expires_in = _token_int(token_data.get('expiresIn') or token_data.get('expires_in'))
    refresh_expires_in = (
        _token_int(token_data.get('refreshExpiresIn') or token_data.get('refresh_expires_in'))
        if refresh_token else 0
    )
    if token_expires_at is None and expires_in:
        token_expires_at = now_ms + expires_in * 1000
    if refresh_expires_at is None and refresh_expires_in:
        refresh_expires_at = now_ms + refresh_expires_in * 1000

    uid = _token_text(account.get('uid') or account.get('userId') or account.get('user_id') or access_payload.get('sub'))
    claim_name = _token_text(
        access_payload.get('preferred_username')
        or access_payload.get('nickname')
        or access_payload.get('phone_number')
    )
    if uid and (not account.get('uid') or (claim_name and not any(
            account.get(key) for key in ('nickname', 'phoneNumber', 'name', 'uin')))):
        account = dict(account)
        account['uid'] = uid
        if claim_name and not any(account.get(key) for key in ('nickname', 'phoneNumber', 'name', 'uin')):
            account['nickname'] = claim_name[:80]
    if not uid:
        raise ValueError('Account UID is missing; paste the complete workbuddy-desktop.info JSON or include account.uid')

    auth_domain = (
        _token_text(token_data.get('domain'))
        or _token_text(payload.get('domain'))
        or DEFAULT_TOKEN_DOMAIN
    )
    auth = {
        'accessToken': access_token,
        'refreshToken': refresh_token,
        'tokenType': _token_text(token_data.get('tokenType') or token_data.get('token_type') or 'Bearer') or 'Bearer',
        'domain': auth_domain,
        'expiresIn': expires_in,
        'refreshExpiresIn': refresh_expires_in,
        'expiresAt': token_expires_at,
        'refreshExpiresAt': refresh_expires_at,
        'lastRefreshTime': _token_timestamp_ms(token_data.get('lastRefreshTime')) or now_ms,
    }
    return {
        'source': _token_text(payload.get('source') or 'workbuddy_token_import'),
        'account': account,
        'accounts': accounts,
        'auth': auth,
    }


def _verified_phone(value):
    digits = re.sub(r'\D', '', str(value or ''))
    return digits if 7 <= len(digits) <= 15 else ''


def _account_token_identity(record):
    auth_session = record.get('authSession') if isinstance(record.get('authSession'), dict) else {}
    account = auth_session.get('account') if isinstance(auth_session.get('account'), dict) else {}
    uid = _normalize_account_identity(account.get('uid'))
    if not uid:
        cookie_identity = _extract_stable_account_identity(record.get('cookies'))
        if '\0' in cookie_identity:
            cookie_identity = cookie_identity.rsplit('\0', 1)[-1]
        uid = _normalize_account_identity(cookie_identity)
    phone = _verified_phone(account.get('phoneNumber') or account.get('uin'))
    return uid, phone


def _token_batch_account_name(payload):
    if not isinstance(payload, dict):
        return None
    name = _token_text(payload.get('name') or payload.get('note') or payload.get('_batch_name'))
    return name[:80] if name else None


def _token_batch_items_from_mapping(payload):
    if 'tokens' in payload:
        items = payload.get('tokens')
    elif 'items' in payload:
        items = payload.get('items')
    else:
        return [payload]
    if not isinstance(items, list):
        raise ValueError('Batch Token tokens/items must be an array')
    return items


def _parse_token_batch_payload(raw_payload):
    if isinstance(raw_payload, list):
        items = raw_payload
    elif isinstance(raw_payload, dict):
        items = _token_batch_items_from_mapping(raw_payload)
    elif isinstance(raw_payload, str):
        text_value = raw_payload.strip()
        if not text_value:
            raise ValueError('Batch Token data is empty')
        try:
            parsed = json.loads(text_value)
        except json.JSONDecodeError:
            items = []
            for line in text_value.splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    columns = line.split('\t')
                    item = {
                        'accessToken': columns[0].strip(),
                        'refreshToken': columns[1].strip() if len(columns) > 1 else '',
                    }
                    if len(columns) > 2 and columns[2].strip():
                        item['_batch_name'] = columns[2].strip()
                items.append(item)
        else:
            if isinstance(parsed, list):
                items = parsed
            elif isinstance(parsed, dict):
                items = _token_batch_items_from_mapping(parsed)
            else:
                raise ValueError('Batch Token JSON must be an array or object')
    else:
        raise ValueError('Batch Token data must be text, an array, or an object')

    if not isinstance(items, list) or not items:
        raise ValueError('Batch Token data contains no entries')
    if len(items) > 100:
        raise ValueError('A single batch can contain at most 100 Token entries')
    return items


def _upsert_token_account_record(data, auth_session, account_name=None):
    account = auth_session['account']
    uid = _normalize_account_identity(account.get('uid'))
    phone = _verified_phone(account.get('phoneNumber') or account.get('uin'))
    display_name = (
        account_name.strip()[:80]
        if account_name and account_name.strip()
        else _token_text(account.get('phoneNumber') or account.get('nickname') or account.get('name') or account.get('uin'))[:80]
    )

    matched = None
    for record in data:
        existing_uid, existing_phone = _account_token_identity(record)
        if uid and existing_uid == uid:
            matched = record
            break
        if not uid and phone and existing_phone == phone:
            matched = record
            break

    captured_at = datetime.now(timezone(timedelta(hours=TZ_OFFSET))).isoformat()
    replaced = matched is not None
    if matched is None:
        next_index = _next_account_index(data)
        matched = {'index': next_index, 'cookies': []}
        data.append(matched)
    else:
        next_index = int(matched['index'])
        matched.setdefault('cookies', [])

    matched['authSession'] = auth_session
    matched['capturedAt'] = captured_at
    matched['profileSync'] = {
        'status': 'pending',
        'code': '',
        'message': '',
        'updatedAt': captured_at,
    }
    user_info = matched.setdefault('userInfo', {})
    user_info.update({
        'name': display_name or user_info.get('name') or f'Account {next_index}',
        'pageText': user_info.get('pageText') or '',
        'capturedAt': captured_at,
    })
    return {'index': next_index, 'updated': replaced}


def add_token_account(raw_payload, account_name=None):
    if account_name is not None and not isinstance(account_name, str):
        return {'success': False, 'error': 'Account name must be text'}
    try:
        auth_session = _extract_token_payload(raw_payload)
    except Exception as exc:
        return {'success': False, 'error': str(exc)}

    with cookie_file_lock:
        with _account_store_lock():
            try:
                data = _load_account_records(allow_missing=True)
                result = _upsert_token_account_record(data, auth_session, account_name)
                _backup_account_file()
                _atomic_write_json(COOKIE_FILE, _validate_account_records(data))
            except Exception as exc:
                return {'success': False, 'error': f'Account database update failed: {exc}'}

    return {
        'success': True,
        **result,
        'message': f'Account {result["index"]} token {"updated" if result["updated"] else "added"}.',
    }


def add_token_accounts_batch(raw_payload):
    try:
        items = _parse_token_batch_payload(raw_payload)
    except Exception as exc:
        return {'success': False, 'error': str(exc), 'results': []}

    prepared = []
    results = []
    for position, item in enumerate(items, 1):
        try:
            prepared.append((
                position,
                _extract_token_payload(item),
                _token_batch_account_name(item),
            ))
        except Exception as exc:
            results.append({
                'position': position,
                'success': False,
                'error': str(exc),
            })

    if not prepared:
        return {
            'success': False,
            'error': 'No valid Token entries were found',
            'total': len(items),
            'added': 0,
            'updated': 0,
            'failed': len(results),
            'results': sorted(results, key=lambda item: item['position']),
        }

    with cookie_file_lock:
        with _account_store_lock():
            try:
                data = _load_account_records(allow_missing=True)
                for position, auth_session, account_name in prepared:
                    applied = _upsert_token_account_record(data, auth_session, account_name)
                    results.append({
                        'position': position,
                        'success': True,
                        **applied,
                    })
                _backup_account_file()
                _atomic_write_json(COOKIE_FILE, _validate_account_records(data))
            except Exception as exc:
                return {
                    'success': False,
                    'error': f'Account database update failed: {exc}',
                    'results': [],
                }

    results.sort(key=lambda item: item['position'])
    added = sum(1 for item in results if item.get('success') and not item.get('updated'))
    updated = sum(1 for item in results if item.get('success') and item.get('updated'))
    failed = sum(1 for item in results if not item.get('success'))
    return {
        'success': True,
        'total': len(items),
        'added': added,
        'updated': updated,
        'failed': failed,
        'results': results,
    }


def _decode_token_payload(value):
    """使用 URL-safe base64 解码 JWT 载荷，不验证签名。"""
    try:
        parts = str(value or '').split('.')
        if len(parts) != 3 or not parts[1]:
            return {}
        encoded = parts[1].replace('-', '+').replace('_', '/')
        encoded += '=' * (-len(encoded) % 4)
        return json.loads(base64.b64decode(encoded.encode('ascii')))
    except (ValueError, TypeError, UnicodeError, json.JSONDecodeError):
        return {}


def _refresh_token_input_error(record, refresh_token):
    """返回不含敏感内容的校验错误码；校验通过时返回 None。"""
    token = str(refresh_token or '').strip()
    if len(token) < 16 or len(token) > 8192:
        return 'REFRESH_TOKEN_FORMAT_INVALID'
    if any(ord(char) < 0x20 or char.isspace() for char in token):
        return 'REFRESH_TOKEN_FORMAT_INVALID'
    # Opaque RT values are accepted for providers that do not use JWT, but a
    # short value is almost always a placeholder or an accidental paste.
    if token.count('.') != 2 and len(token) < 32:
        return 'REFRESH_TOKEN_FORMAT_INVALID'

    auth_session = record.get('authSession') if isinstance(record.get('authSession'), dict) else {}
    auth = auth_session.get('auth') if isinstance(auth_session.get('auth'), dict) else {}
    access_token = str(auth.get('accessToken') or '').strip()
    if not access_token:
        return 'ACCESS_TOKEN_REQUIRED'

    # WorkBuddy 导出的 RT 通常是 JWT；官方接口也可能返回不透明字符串。
    # 只有完整 JWT 才校验载荷声明。
    claims = _decode_token_payload(token)
    if token.count('.') == 2 and not claims:
        return 'REFRESH_TOKEN_FORMAT_INVALID'
    token_kind = str(claims.get('typ') or claims.get('type') or '').strip().lower()
    if token_kind in ('bearer', 'access', 'access_token', 'accesstoken'):
        return 'REFRESH_TOKEN_TYPE_INVALID'

    account_data = auth_session.get('account') if isinstance(auth_session.get('account'), dict) else {}
    access_claims = _decode_token_payload(access_token)
    account_uid = _normalize_account_identity(
        account_data.get('uid') or account_data.get('userId') or account_data.get('user_id')
        or access_claims.get('sub') or access_claims.get('uid')
    )
    token_uid = _normalize_account_identity(
        claims.get('sub') or claims.get('uid') or claims.get('user_id') or claims.get('userId')
    )
    if account_uid and token_uid and account_uid != token_uid:
        return 'REFRESH_TOKEN_ACCOUNT_MISMATCH'

    expiry = normalize_unix_ts(claims.get('exp')) if claims else None
    if expiry is not None and expiry <= now_ts():
        return 'REFRESH_TOKEN_EXPIRED'
    return None


def _refresh_token_batch_items(payload):
    """Normalize the single and batch RT request shapes used by the panel."""
    if not isinstance(payload, dict):
        raise ValueError('Request body must be an object')

    raw_items = payload.get('accounts')
    if raw_items is None:
        raw_items = payload.get('items')
    if raw_items is None and isinstance(payload.get('refreshTokens'), dict):
        raw_items = [
            {'index': index, 'refreshToken': token}
            for index, token in payload['refreshTokens'].items()
        ]
    if raw_items is None:
        raw_items = [payload]
    if not isinstance(raw_items, list) or not raw_items:
        raise ValueError('accounts must be a non-empty array')
    if len(raw_items) > 100:
        raise ValueError('A single RT batch can contain at most 100 accounts')

    # 也接受“已选账号数组 + RT 数组/换行文本”的简洁提交格式。
    if raw_items and all(not isinstance(item, dict) for item in raw_items):
        raw_tokens = payload.get('refreshTokens', payload.get('refresh_tokens'))
        if raw_tokens is None:
            raw_tokens = payload.get('tokens')
        if isinstance(raw_tokens, dict):
            raw_tokens = [raw_tokens.get(str(index), raw_tokens.get(index, '')) for index in raw_items]
        if isinstance(raw_tokens, str):
            raw_tokens = [line.strip() for line in raw_tokens.splitlines() if line.strip()]
        if not isinstance(raw_tokens, list) or len(raw_tokens) != len(raw_items):
            raise ValueError('accounts and refreshTokens must have the same length')
        raw_items = [
            {'index': index, 'refreshToken': token}
            for index, token in zip(raw_items, raw_tokens)
        ]

    items = []
    for position, raw in enumerate(raw_items, 1):
        if not isinstance(raw, dict):
            items.append({'position': position, 'error': 'REQUEST_ITEM_INVALID'})
            continue
        index = raw.get('index', raw.get('account'))
        if isinstance(index, dict):
            index = index.get('index', index.get('id'))
        token = raw.get('refreshToken')
        if token is None:
            token = raw.get('refresh_token', raw.get('rt'))
        try:
            index = int(index)
        except (TypeError, ValueError):
            index = None
        items.append({
            'position': position,
            'index': index,
            'refresh_token': str(token or '').strip(),
            'error': None,
        })
    return items


def complete_refresh_tokens(payload):
    """原子地为已有 AT 账号补齐一个或多个 RT。

    返回结果不会包含 token 值。无效条目逐条报告；有效条目统一替换 JSON 文件，
    随后排队执行资料刷新。
    """
    try:
        requested = _refresh_token_batch_items(payload)
    except Exception as exc:
        return {'success': False, 'error': str(exc), 'results': []}

    results = []
    updated_indexes = []
    seen_indexes = set()
    with cookie_file_lock:
        with _account_store_lock():
            try:
                data = _load_account_records(allow_missing=True)
            except Exception as exc:
                return {'success': False, 'error': f'Account database is invalid: {exc}', 'results': []}

            by_index = {int(record['index']): record for record in data}
            for item in requested:
                position = item['position']
                index = item.get('index')
                token = item.get('refresh_token')
                error = item.get('error')
                result = {'position': position, 'index': index, 'success': False}
                if error:
                    result['code'] = error
                    results.append(result)
                    continue
                if index is None or index <= 0:
                    result['code'] = 'ACCOUNT_ID_INVALID'
                    results.append(result)
                    continue
                if index in seen_indexes:
                    result['code'] = 'DUPLICATE_ACCOUNT'
                    results.append(result)
                    continue
                seen_indexes.add(index)
                record = by_index.get(index)
                if record is None:
                    result['code'] = 'ACCOUNT_NOT_FOUND'
                    results.append(result)
                    continue
                token_error = _refresh_token_input_error(record, token)
                if token_error:
                    result['code'] = token_error
                    results.append(result)
                    continue
                updated_indexes.append(index)
                results.append(result)

            # 先在内存中应用全部有效更新；校验或序列化失败时不会产生部分写入。
            now_ms = int(now_ts() * 1000)
            captured_at = datetime.now(timezone(timedelta(hours=TZ_OFFSET))).isoformat()
            for item, result in zip(requested, results):
                if not result.get('success', False) and result.get('code'):
                    continue
                index = item.get('index')
                if index not in updated_indexes:
                    continue
                record = by_index[index]
                session = copy.deepcopy(record.get('authSession'))
                auth = session.get('auth') if isinstance(session.get('auth'), dict) else {}
                auth['refreshToken'] = item['refresh_token']
                claims = _decode_token_payload(item['refresh_token'])
                expiry = normalize_unix_ts(claims.get('exp')) if claims else None
                if expiry is not None:
                    auth['refreshExpiresAt'] = int(expiry * 1000)
                    auth['refreshExpiresIn'] = max(0, int(expiry - now_ts()))
                auth['domain'] = str(auth.get('domain') or '').strip() or DEFAULT_TOKEN_DOMAIN
                session['auth'] = auth
                session['refreshTokenUpdatedAt'] = now_ms
                record['authSession'] = session
                record['capturedAt'] = captured_at
                record['profileSync'] = {
                    'status': 'pending',
                    'code': '',
                    'message': '',
                    'updatedAt': captured_at,
                }
                result['success'] = True
                result['code'] = 'UPDATED'
                result['refresh_expires_at'] = auth.get('refreshExpiresAt')

            if updated_indexes:
                try:
                    _backup_account_file()
                    _atomic_write_json(COOKIE_FILE, _validate_account_records(data))
                except Exception as exc:
                    return {
                        'success': False,
                        'error': f'Account database update failed: {exc}',
                        'results': [],
                    }

    if updated_indexes:
        # 释放账号锁后排队执行常规资料 worker。
        try:
            trigger_profile_refresh('refresh_token_completed', updated_indexes)
        except Exception:
            # 凭据更新已经持久化；队列繁忙时由下一次计划刷新补齐资料。
            pass

    results.sort(key=lambda item: item.get('position', 0))
    updated = sum(1 for item in results if item.get('success'))
    failed = len(results) - updated
    return {
        'success': updated > 0 and failed == 0,
        'total': len(results),
        'updated': updated,
        'failed': failed,
        'queued_profile_refresh': updated_indexes,
        'results': results,
    }


def _normalize_account_identity(value):
    identity = str(value if value is not None else '').strip()
    if not identity or len(identity) > 512:
        return ''
    if re.fullmatch(r'[0-9a-f-]{16,}', identity, re.IGNORECASE) or '@' in identity:
        return identity.lower()
    return identity


def _decode_identity_jwt(value):
    try:
        parts = str(value or '').split('.')
        if len(parts) < 2:
            return {}
        payload = parts[1] + '=' * (-len(parts[1]) % 4)
        return json.loads(base64.urlsafe_b64decode(payload.encode('ascii')).decode('utf-8'))
    except (ValueError, UnicodeError, json.JSONDecodeError):
        return {}


def _extract_stable_account_identity(cookies):
    cookie_list = cookies if isinstance(cookies, list) else []
    for cookie in cookie_list:
        if str(cookie.get('name') or '').upper() != 'KEYCLOAK_IDENTITY':
            continue
        payload = _decode_identity_jwt(cookie.get('value'))
        issuer = str(payload.get('iss') or '').rstrip('/')
        subject = str(payload.get('sub') or '').lower()
        if (issuer == 'https://www.codebuddy.cn/auth/realms/copilot'
                and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', subject)):
            return f'{issuer}\0{subject}'

    for cookie in cookie_list:
        if str(cookie.get('name') or '').upper() != 'KEYCLOAK_SESSION':
            continue
        match = re.search(r'(?:^|/)copilot/([^/|\s]+)', str(cookie.get('value') or ''), re.IGNORECASE)
        identity = _normalize_account_identity(match.group(1) if match else '')
        if identity:
            return identity

    for cookie in cookie_list:
        if str(cookie.get('name') or '').lower() != 'session':
            continue
        value = str(cookie.get('value') or '')
        identity = _normalize_account_identity(value.split('|', 1)[0] if '|' in value else '')
        if identity:
            return identity

    claim_names = ('sub', 'user_id', 'userId', 'uid', 'account_id', 'accountId', 'openid')
    jwt_cookie_names = {'keycloakidentity', 'idtoken', 'accesstoken', 'authorization'}
    for cookie in cookie_list:
        normalized_name = re.sub(r'[-_.]', '', str(cookie.get('name') or '').lower())
        if normalized_name not in jwt_cookie_names:
            continue
        payload = _decode_identity_jwt(cookie.get('value'))
        for claim_name in claim_names:
            identity = _normalize_account_identity(payload.get(claim_name))
            if identity:
                return identity

    identity_cookie_names = {'userid', 'uid', 'accountid', 'openid', 'unionid'}
    for cookie in cookie_list:
        normalized_name = re.sub(r'[-_.]', '', str(cookie.get('name') or '').lower())
        if normalized_name not in identity_cookie_names:
            continue
        identity = _normalize_account_identity(cookie.get('value'))
        if identity:
            return identity
    return ''


def _account_api_key_storage_keys(account):
    keys = {str(account.get('index'))}
    auth_session = account.get('authSession') if isinstance(account.get('authSession'), dict) else {}
    auth_account = auth_session.get('account') if isinstance(auth_session.get('account'), dict) else {}
    uid = _normalize_account_identity(auth_account.get('uid'))
    if uid:
        digest = hashlib.sha256(f'workbuddy-account\0{uid}'.encode('utf-8')).hexdigest()
        keys.add(f'wb:{digest}')
        return keys
    identity = _extract_stable_account_identity(account.get('cookies'))
    if identity:
        digest = hashlib.sha256(f'codebuddy-account\0{identity}'.encode('utf-8')).hexdigest()
        keys.add(f'kc:{digest}')
    return keys


def _load_api_key_store():
    if not os.path.exists(API_KEYS_FILE):
        return {}
    with open(API_KEYS_FILE, 'r', encoding='utf-8') as handle:
        data = json.load(handle)
    if not isinstance(data, dict):
        raise ValueError('API key store root must be a JSON object')
    return data


def _remove_account_api_key_records(api_keys, account):
    storage_keys = _account_api_key_storage_keys(account)
    removed = 0
    for storage_key in storage_keys:
        records = api_keys.pop(storage_key, None)
        if records is not None:
            removed += len(records) if isinstance(records, list) else 1
    orphans = api_keys.get('_orphans')
    if isinstance(orphans, list):
        account_index = str(account.get('index'))
        retained = [
            record for record in orphans
            if not isinstance(record, dict)
            or str(record.get('legacy_account_index') or '') != account_index
        ]
        removed += len(orphans) - len(retained)
        if retained:
            api_keys['_orphans'] = retained
        else:
            api_keys.pop('_orphans', None)
    return removed


def delete_account(index):
    """Delete an account by index"""
    with genkey_lock:
        if bulk_genkey_running:
            return {
                'success': False,
                'code': 'BULK_GENKEY_BUSY',
                'error': 'A bulk API key operation is running',
            }
        active_operation = dict(genkey_operation or {})
        if genkey_running and int(active_operation.get('account') or 0) == index:
            return {'success': False, 'error': '该账号的 API 密钥操作仍在运行，请稍后再删除'}
        with cookie_file_lock:
            with _account_store_lock():
                try:
                    data = _load_account_records()
                except Exception as exc:
                    return {'success': False, 'error': f'Account database is invalid: {exc}'}

                account = next((item for item in data if item['index'] == index), None)
                if account is None:
                    return {'success': False, 'error': f'Account {index} not found'}
                updated_accounts = [item for item in data if item['index'] != index]

                try:
                    with _api_key_store_lock():
                        api_keys = _load_api_key_store()
                        original_api_keys = copy.deepcopy(api_keys)
                        removed = _remove_account_api_key_records(api_keys, account)
                        if removed:
                            _atomic_write_json(API_KEYS_FILE, api_keys)
                        try:
                            _backup_account_file()
                            _atomic_write_json(
                                COOKIE_FILE,
                                _validate_account_records(updated_accounts),
                            )
                        except Exception:
                            if removed:
                                _atomic_write_json(API_KEYS_FILE, original_api_keys)
                            raise
                except Exception as exc:
                    return {'success': False, 'error': f'Account deletion failed: {exc}'}

                return {'success': True, 'index': index, 'message': f'Account {index} deleted'}


def _bulk_genkey_prune_locked(now=None):
    now = now_ts() if now is None else float(now)
    for operation_id, operation in list(bulk_genkey_operations.items()):
        stamp = operation.get('completed_at') or operation.get('started_at') or 0
        try:
            expired = now - float(stamp) > BULK_GENKEY_OPERATION_TTL
        except (TypeError, ValueError):
            expired = True
        if expired:
            bulk_genkey_operations.pop(operation_id, None)
    if len(bulk_genkey_operations) <= BULK_GENKEY_OPERATION_CACHE_LIMIT:
        return
    active_id = (bulk_genkey_operation or {}).get('id')
    ordered = sorted(
        bulk_genkey_operations.items(),
        key=lambda item: item[1].get('completed_at') or item[1].get('started_at') or 0,
    )
    for operation_id, _ in ordered:
        if len(bulk_genkey_operations) <= BULK_GENKEY_OPERATION_CACHE_LIMIT:
            break
        if operation_id != active_id:
            bulk_genkey_operations.pop(operation_id, None)


def get_bulk_genkey_operation_status(operation_id):
    if not isinstance(operation_id, str) or not operation_id:
        return None
    with bulk_genkey_lock:
        _bulk_genkey_prune_locked()
        operation = bulk_genkey_operations.get(operation_id)
        if not isinstance(operation, dict):
            return None
        return {
            'success': True,
            'operation_id': operation_id,
            'running': bool(operation.get('running')),
            'target_accounts': list(operation.get('target_accounts') or []),
            'completed_accounts': int(operation.get('completed_accounts') or 0),
            'results': copy.deepcopy(operation.get('results') or []),
            'started_at': operation.get('started_at'),
            'completed_at': operation.get('completed_at'),
        }


def _bulk_wait_for_genkey(operation_id, timeout_seconds):
    deadline = time.monotonic() + max(1, float(timeout_seconds))
    while time.monotonic() < deadline:
        status = get_genkey_operation_status(operation_id)
        if status is None:
            return None
        if not status.get('running'):
            return status.get('result') or {}
        time.sleep(0.15)
    return {'success': False, 'code': 'GENKEY_OPERATION_TIMEOUT'}


def _local_api_key_ids(account):
    """只读取本地密钥标识，不返回密钥值。"""
    try:
        with _api_key_store_lock():
            api_keys = _load_api_key_store()
    except Exception:
        return set()
    ids = set()
    for storage_key in _account_api_key_storage_keys(account):
        records = api_keys.get(storage_key)
        if not isinstance(records, list):
            continue
        for record in records:
            if not isinstance(record, dict):
                continue
            key_id = str(record.get('key_id') or record.get('id') or '').strip()
            if key_id and re.fullmatch(r'[A-Za-z0-9._:-]+', key_id):
                ids.add(key_id)
    return ids


def _purge_local_api_key_records(account):
    """远端删除成功后清除账号的全部本地密钥记录。"""
    try:
        with _api_key_store_lock():
            api_keys = _load_api_key_store()
            removed = _remove_account_api_key_records(api_keys, account)
            if removed:
                _atomic_write_json(API_KEYS_FILE, api_keys)
            return removed
    except Exception:
        return 0


def _bulk_delete_one_account(index):
    try:
        account = next(
            item for item in _load_account_records()
            if int(item.get('index')) == int(index)
        )
    except (StopIteration, OSError, ValueError, json.JSONDecodeError):
        return {'index': index, 'success': False, 'code': 'ACCOUNT_NOT_FOUND'}

    list_started = trigger_genkey(index, 'list', allow_bulk=True)
    if list_started.get('status') != 'started':
        return {
            'index': index,
            'success': False,
            'code': 'GENKEY_WORKER_BUSY',
        }
    list_result = _bulk_wait_for_genkey(
        list_started.get('operation_id'),
        GENKEY_MAX_DURATION + 30,
    )
    if not isinstance(list_result, dict) or not list_result.get('success'):
        return {
            'index': index,
            'success': False,
            'code': str((list_result or {}).get('code') or 'API_KEY_LIST_FAILED'),
        }

    merged = list_result.get('merged')
    if not isinstance(merged, list):
        return {'index': index, 'success': False, 'code': 'API_KEY_LIST_INVALID'}
    if list_result.get('page_complete') is False:
        return {'index': index, 'success': False, 'code': 'API_KEY_LIST_INCOMPLETE'}

    # 远端列表是删除集合的权威来源。仅在列表明确给出 key ID 时执行删除；
    # 本地残留记录会在远端全部成功后统一清理，不向远端提交已不存在的 ID。
    key_ids = set()
    for key in merged:
        if not isinstance(key, dict):
            return {'index': index, 'success': False, 'code': 'REMOTE_KEY_ID_MISSING'}
        key_id = str(key.get('key_id') or key.get('id') or '').strip()
        if not key_id or not re.fullmatch(r'[A-Za-z0-9._:-]+', key_id):
            return {'index': index, 'success': False, 'code': 'REMOTE_KEY_ID_MISSING'}
        key_ids.add(key_id)

    deleted = 0
    failures = []
    for key_id in sorted(key_ids):
        started = trigger_genkey(index, 'delete', key_id=key_id, allow_bulk=True)
        if started.get('status') != 'started':
            failures.append({'code': 'GENKEY_WORKER_BUSY'})
            continue
        result = _bulk_wait_for_genkey(
            started.get('operation_id'),
            GENKEY_MAX_DURATION + 30,
        )
        if isinstance(result, dict) and result.get('success'):
            deleted += 1
        else:
            failures.append({
                'code': str((result or {}).get('code') or 'API_KEY_DELETE_FAILED'),
            })

    local_removed = 0
    if not failures:
        local_removed = _purge_local_api_key_records(account)
    return {
        'index': index,
        'success': not failures,
        'remote_found': len(key_ids),
        'deleted': deleted,
        'failed': len(failures),
        'local_removed': local_removed,
        'errors': failures,
        # 为保持响应紧凑且不含敏感值，正常结果不回传密钥标识列表。
        'errors': failures,
    }


def trigger_bulk_genkey_delete(account_indexes):
    """启动串行的远端及本地 API 密钥删除任务。"""
    global bulk_genkey_running, bulk_genkey_operation
    indexes = sorted(set(int(index) for index in (account_indexes or [])))
    if not indexes:
        return {'status': 'error', 'code': 'NO_ACCOUNTS', 'error': 'No accounts specified'}
    if len(indexes) > 100:
        return {'status': 'error', 'code': 'TOO_MANY_ACCOUNTS', 'error': 'At most 100 accounts can be selected'}
    with bulk_genkey_lock:
        if bulk_genkey_running:
            active = dict(bulk_genkey_operation or {})
            return {
                'status': 'busy',
                'code': 'BULK_GENKEY_BUSY',
                'error': 'Another bulk API key operation is running',
                'operation_id': active.get('id'),
            }
        if checkin_running:
            return {
                'status': 'busy',
                'code': 'CHECKIN_BUSY',
                'error': 'A check-in operation is running',
            }
        if profile_refresh_state.get('running'):
            return {
                'status': 'busy',
                'code': 'PROFILE_REFRESH_BUSY',
                'error': 'A profile refresh operation is running',
            }
        with genkey_lock:
            if genkey_running:
                active = dict(genkey_operation or {})
                return {
                    'status': 'busy',
                    'code': 'GENKEY_BUSY',
                    'error': 'Another API key operation is running',
                    'active_account': active.get('account'),
                }
        try:
            available = {int(item['index']) for item in _load_account_records()}
        except Exception as exc:
            return {'status': 'error', 'code': 'ACCOUNT_DATABASE_INVALID', 'error': str(exc)[:200]}
        missing = [index for index in indexes if index not in available]
        if missing:
            return {'status': 'error', 'code': 'ACCOUNT_NOT_FOUND', 'account': missing[0]}

        operation_id = uuid4().hex
        operation = {
            'id': operation_id,
            'target_accounts': indexes,
            'completed_accounts': 0,
            'results': [],
            'running': True,
            'started_at': now_ts(),
        }
        bulk_genkey_running = True
        bulk_genkey_operation = operation
        bulk_genkey_operations[operation_id] = operation
        _bulk_genkey_prune_locked()

    def run():
        global bulk_genkey_running, bulk_genkey_operation
        try:
            for index in indexes:
                try:
                    result = _bulk_delete_one_account(index)
                except Exception:
                    # 单个账号异常不应阻断同一批次的其他账号。
                    result = {
                        'index': index,
                        'success': False,
                        'code': 'BULK_ACCOUNT_OPERATION_FAILED',
                    }
                with bulk_genkey_lock:
                    operation['results'].append(result)
                    operation['completed_accounts'] = len(operation['results'])
        except Exception as exc:
            with bulk_genkey_lock:
                operation['results'].append({
                    'index': indexes[len(operation['results'])] if len(operation['results']) < len(indexes) else None,
                    'success': False,
                    'code': 'BULK_OPERATION_FAILED',
                })
                operation['completed_accounts'] = len(operation['results'])
        finally:
            with bulk_genkey_lock:
                operation['running'] = False
                operation['completed_at'] = now_ts()
                bulk_genkey_running = False
                _bulk_genkey_prune_locked()
            _start_pending_profile_refresh()

    threading.Thread(target=run, daemon=True).start()
    return {
        'status': 'started',
        'operation_id': operation_id,
        'target_accounts': indexes,
    }


def _prune_genkey_operations_locked(now=None):
    """Keep a short, bounded result cache for clients polling completed tasks."""
    now = now_ts() if now is None else float(now)
    expired = []
    for operation_id, operation in genkey_operations.items():
        timestamp = operation.get('completed_at') or operation.get('started_at') or 0
        try:
            age = now - float(timestamp)
        except (TypeError, ValueError):
            age = GENKEY_OPERATION_TTL + 1
        if age > GENKEY_OPERATION_TTL:
            expired.append(operation_id)
    for operation_id in expired:
        genkey_operations.pop(operation_id, None)

    if len(genkey_operations) <= GENKEY_OPERATION_CACHE_LIMIT:
        return
    active_id = (genkey_operation or {}).get('id')
    ordered = sorted(
        genkey_operations.items(),
        key=lambda item: item[1].get('completed_at') or item[1].get('started_at') or 0,
    )
    for operation_id, _ in ordered:
        if len(genkey_operations) <= GENKEY_OPERATION_CACHE_LIMIT:
            break
        if operation_id != active_id:
            genkey_operations.pop(operation_id, None)


def get_genkey_operation_status(operation_id):
    """Return one operation snapshot without exposing a newer operation's result."""
    if not isinstance(operation_id, str) or not operation_id:
        return None
    with genkey_lock:
        _prune_genkey_operations_locked()
        operation = genkey_operations.get(operation_id)
        if not isinstance(operation, dict):
            return None

        active_id = (genkey_operation or {}).get('id')
        active = operation_id == active_id and bool(genkey_running)
        output = genkey_output if operation_id == active_id else operation.get('output', [])
        result = genkey_result if operation_id == active_id else operation.get('result')
        return {
            'success': True,
            'operation_id': operation_id,
            'account': operation.get('account'),
            'action': operation.get('action'),
            'running': active,
            'output': list(output[-30:] if isinstance(output, list) else []),
            'result': copy.deepcopy(result),
        }


def trigger_genkey(account, action='list', key_name=None, key_id=None, allow_bulk=False):
    """Trigger an API key operation and return an immutable operation identity."""
    global genkey_running, genkey_output, genkey_result, genkey_operation
    with genkey_lock:
        if bulk_genkey_running and not allow_bulk:
            return {
                'status': 'busy',
                'error': 'A bulk API key operation is running',
                'code': 'BULK_GENKEY_BUSY',
            }
        try:
            if not any(item['index'] == account for item in _load_account_records()):
                return {'status': 'error', 'error': f'Account {account} not found'}
        except Exception as exc:
            return {'status': 'error', 'error': f'Account database is invalid: {exc}'}
        if genkey_running:
            active = dict(genkey_operation or {})
            return {
                'status': 'busy',
                'error': 'Another API key operation is running',
                'active_account': active.get('account'),
                'active_action': active.get('action'),
            }
        operation_id = uuid4().hex
        genkey_running = True
        genkey_output = []
        genkey_result = None
        genkey_operation = {
            'id': operation_id,
            'account': account,
            'action': action,
            'started_at': now_ts(),
            'running': True,
            'output': genkey_output,
            'result': None,
        }
        genkey_operations[operation_id] = genkey_operation
        _prune_genkey_operations_locked()

    def run():
        global genkey_running, genkey_output, genkey_result
        try:
            label = f'Account {account}'
            genkey_output.append(f'[{now_str()}] API key {action} triggered for {label}...')
            container_name = f'wb-genkey-{account}'
            cmd = ['docker', 'run', '--rm', '--log-driver', 'none', '--name', container_name]
            cmd.extend(get_worker_container_security_args())
            cmd.extend(get_account_container_args(account))
            cmd.extend(get_container_host_override_args())
            cmd.extend([
                   '-v', f'{DATA_DIR}:/data',
                   '-v', f'{INSTALL_DIR}/wb_genkey.js:/app/wb_genkey.js:ro',
                   '-v', f'{STEALTH_JS}:/app/stealth.js:ro',
                   '-e', f'TARGET_ACCOUNT={account}',
                   '-e', f'KEY_ACTION={action}',
                   ])
            # Add proxy env vars
            cmd.extend(get_proxy_env_vars(account))
            if key_name:
                cmd.extend(['-e', f'KEY_NAME={key_name}'])
            if key_id:
                cmd.extend(['-e', f'KEY_ID={key_id}'])
            cmd.extend(['wb-checkin', 'node', 'wb_genkey.js'])
            genkey_output.append(f'[{now_str()}] Running: {" ".join(cmd[:6])}...')
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True
            )
            completed, timed_out = _start_container_watchdog(
                container_name,
                GENKEY_MAX_DURATION,
            )
            output_lines = []
            try:
                for line in proc.stdout:
                    line = line.rstrip('\n')
                    output_lines.append(line)
                    stripped = line.strip()
                    if stripped.startswith('{') and ('"success"' in stripped or '"action"' in stripped):
                        genkey_output.append(f'[{now_str()}] API key worker result received')
                    else:
                        genkey_output.append(line)
                proc.wait()
            finally:
                completed.set()
            rc = 124 if timed_out.is_set() else proc.returncode
            if timed_out.is_set():
                genkey_output.append(f'[{now_str()}] API key worker timed out and was removed')
            genkey_output.append(f'[{now_str()}] Genkey finished (exit code: {rc})')

            # Parse result from stdout - look for JSON output
            for line in output_lines:
                line = line.strip()
                if line.startswith('{') and ('success' in line or 'action' in line):
                    try:
                        parsed_result = json.loads(line)
                        parsed_result['_operation_id'] = operation_id
                        parsed_result['_account'] = account
                        parsed_result['_action'] = action
                        genkey_result = parsed_result
                    except Exception:
                        pass

            if genkey_result is None:
                detail = next((line.strip() for line in reversed(output_lines) if line.strip()), '')
                genkey_result = {
                    'success': False,
                    'action': action,
                    'error': f'API key worker exited without a result (exit code: {rc})',
                    'detail': detail[:500],
                    'worker_exit_code': rc,
                    '_operation_id': operation_id,
                    '_account': account,
                    '_action': action,
                }

        except Exception as e:
            genkey_output.append(f'[{now_str()}] ERROR: {e}')
            genkey_result = {
                'success': False,
                'action': action,
                'error': 'API key worker failed to start',
                'detail': str(e)[:500],
                '_operation_id': operation_id,
                '_account': account,
                '_action': action,
            }
        finally:
            with genkey_lock:
                cached = genkey_operations.get(operation_id)
                if isinstance(cached, dict):
                    cached['running'] = False
                    cached['completed_at'] = now_ts()
                    cached['output'] = list(genkey_output)
                    cached['result'] = copy.deepcopy(genkey_result)
                genkey_running = False
                _prune_genkey_operations_locked()

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return {
        'status': 'started',
        'operation_id': operation_id,
        'account': account,
        'action': action,
    }


# ============ Reverse Proxy for Login ============
PROXY_TARGET = 'https://www.codebuddy.cn'
PROXY_PREFIX = '/wb-proxy'

_proxy_ssl = _ssl.create_default_context()

_proxy_sessions = {}

class _NoRedirect(_urlreq.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None

_proxy_opener = _urlreq.build_opener(_NoRedirect(), _urlreq.HTTPSHandler(context=_proxy_ssl))

_PROXY_STRIP = frozenset([
    'content-security-policy', 'content-security-policy-report-only',
    'x-frame-options', 'x-content-type-options', 'strict-transport-security',
    'transfer-encoding', 'content-encoding', 'content-length', 'connection',
    'keep-alive', 'access-control-allow-origin', 'access-control-allow-methods',
    'access-control-allow-headers'
])

_INJECT = r"""<script>(function(){
var P="/wb-proxy";
var ORIGIN="https://www.codebuddy.cn";

// Compute logical codebuddy.cn href from current proxy URL
function logicalHref(){
  var p=window.location.pathname||"/";
  var s=window.location.search||"";
  if(p.indexOf(P+"/")===0)p=p.substring(P.length);
  else if(p===P)p="";
  return ORIGIN+p+s;
}

// Fix redirect_uri: replace any proxy URL (URL-encoded) back to codebuddy.cn
function fixRd(u){
  if(typeof u!=="string")return u;
  return u
    .replace(/https?%3A%2F%2F[^%]+%3A\d+%2Fwb-proxy%2F[^&\s]*/gi,"https%3A%2F%2Fwww.codebuddy.cn%2Fconsole%2Faccounts%2F.apisix%2Fredirect")
    .replace(/https?%3A%2F%2F[^%]+%2Fwb-proxy%2F[^&\s]*/gi,"https%3A%2F%2Fwww.codebuddy.cn%2Fconsole%2Faccounts%2F.apisix%2Fredirect");
}

// Rewrite copilot.tencent.com/codebuddy.cn URLs to proxy paths
function r(u){
  if(typeof u!=="string")return u;
  u=fixRd(u);
  u=u.replace(/(?:https?:)?\/\/(?:www\.|)copilot\.tencent\.com/gi,P)
     .replace(/(?:https?:)?\/\/(?:www\.|)codebuddy\.cn/gi,P);
  if(u.charAt(0)==="/"&&u.charAt(1)!=="/"&&u.indexOf(P+"/")!==0&&u!==P)u=P+u;
  return u;
}

// Process a single element - skip scripts to avoid issues
function h(el){
  if(!el)return;
  if(el.tagName==="SCRIPT")return;
  try{if(el.href){var nh=r(el.href);if(nh!==el.href)el.href=nh}}catch(e){}
  try{if(el.action){var na=r(el.action);if(na!==el.action)el.action=na}}catch(e){}
  try{if(el.src){var ns=r(el.src);if(ns!==el.src)el.src=ns}}catch(e){}
}

// Debounced fixAll - NO setInterval
var _t=null;
function fixAll(){
  if(_t)return;
  _t=setTimeout(function(){_t=null;document.querySelectorAll("a,form,iframe,link").forEach(h)},50);
}

// Override fetch
var f=window.fetch;
if(f)window.fetch=function(i,o){
  if(typeof i==="string")i=r(fixRd(i));
  else if(i&&i.url){var R=new Request(r(fixRd(i.url)),i);return f.call(this,R,o)}
  return f.call(this,i,o);
};

// Override XHR
var x=XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open=function(m,u){
  if(typeof u==="string")arguments[1]=r(fixRd(u));
  return x.apply(this,arguments);
};

// Override window.open
var w=window.open;
window.open=function(u){
  if(typeof u==="string")arguments[0]=r(fixRd(u));
  return w.apply(this,arguments);
};

// Override location - DYNAMIC getter (not fixed)
var L=window.location;
var OA=L.assign;
var OR=L.replace;
var ORG_reload=L.reload;
try{
  Object.defineProperty(L,"href",{
    configurable:true,
    set:function(v){OA.call(L,r(fixRd(v)))},
    get:function(){return logicalHref()}
  });
  L.assign=function(u){OA.call(L,r(fixRd(u)))};
  L.replace=function(u){OR.call(L,r(fixRd(u)))};
  L.reload=function(){console.warn("[WB-Proxy] reload blocked");return};
}catch(e){}

// Fix form submissions
document.addEventListener("submit",function(e){
  try{var fm=e.target;if(fm&&fm.action)fm.action=r(fixRd(fm.action))}catch(e){}
},true);

// MutationObserver - debounced only, NO setInterval
var MO=window.MutationObserver;
if(MO){
  new MO(function(){fixAll()}).observe(document.documentElement,{childList:true,subtree:true});
}

// Initial fix
fixAll();

// Fix URL: strip /wb-proxy prefix so React Router matches routes correctly
// This changes the browser URL from /wb-proxy/login/ to /login/ without page reload
// All subsequent requests are handled by the catch-all proxy or r() rewriting
try{
  var _cp=window.location.pathname||"/";
  var _cs=window.location.search||"";
  var _ch=window.location.hash||"";
  var _np=_cp;
  if(_np.indexOf(P+"/")===0)_np=_np.substring(P.length);
  else if(_np===P)_np="/";
  if(_np!==_cp){
    window.history.replaceState(null,"",_np+_cs+_ch);
  }
}catch(e){}

// Override history.pushState/replaceState to strip /wb-proxy from URLs
var _ps=window.history.pushState;
var _rs=window.history.replaceState;
window.history.pushState=function(st,t,u){
  if(typeof u==="string"){
    var _m=u;
    if(_m.indexOf(P+"/")===0)_m=_m.substring(P.length);
    else if(_m===P)_m="/";
    arguments[2]=_m;
  }
  return _ps.apply(this,arguments);
};
window.history.replaceState=function(st,t,u){
  if(typeof u==="string"){
    var _m=u;
    if(_m.indexOf(P+"/")===0)_m=_m.substring(P.length);
    else if(_m===P)_m="/";
    arguments[2]=_m;
  }
  return _rs.apply(this,arguments);
};

// Anti-refresh: detect and break refresh loops
try{
  var k="_wb_nav";
  var n=Date.now();
  var h2=[];
  try{h2=JSON.parse(sessionStorage.getItem(k)||"[]")}catch(e){}
  h2=h2.filter(function(t){return n-t<15000});
  h2.push(n);
  sessionStorage.setItem(k,JSON.stringify(h2));
  if(h2.length>5){
    sessionStorage.removeItem(k);
    L.assign=function(){};
    L.replace=function(){};
    L.reload=function(){};
    try{Object.defineProperty(L,"href",{configurable:true,set:function(){},get:function(){return logicalHref()}})}catch(e){}
    console.warn("[WB-Proxy] Refresh loop detected, navigations blocked");
  }
}catch(e){}
})();</script>"""


def _parse_cookie_hdr(val):
    """Parse a Set-Cookie header value into a cookie dict."""
    parts = val.split(';')
    if not parts or '=' not in parts[0]:
        return None
    n, v = parts[0].strip().split('=', 1)
    attrs = {}
    for p in parts[1:]:
        p = p.strip()
        if '=' in p:
            k, val2 = p.split('=', 1)
            attrs[k.strip().lower()] = val2.strip()
        else:
            attrs[p.lower()] = True
    return {
        'name': n.strip(), 'value': v.strip(),
        'domain': attrs.get('domain', 'www.codebuddy.cn'),
        'path': attrs.get('path', '/'),
        'httpOnly': 'httponly' in attrs,
        'secure': 'secure' in attrs,
        'sameSite': attrs.get('samesite', 'Lax'),
        'expires': attrs.get('expires', -1)
    }


def _save_proxy_cookies_locked(sid, session):
    """Save captured cookies from proxy session as a new account."""
    cookies = session.get('cookies', [])
    if not isinstance(cookies, list) or any(not isinstance(cookie, dict) for cookie in cookies):
        session['status'] = 'error'
        session['save_result'] = {'success': False, 'error': 'Captured cookie data is invalid'}
        return
    try:
        data = _load_account_records(allow_missing=True)
    except Exception as exc:
        session['status'] = 'error'
        session['save_result'] = {'success': False, 'error': f'Account database is invalid: {exc}'}
        return
    # Check duplicate
    kc = next((c['value'] for c in cookies if c['name'] == 'KEYCLOAK_SESSION'), None)
    if kc:
        for a in data:
            for c in a.get('cookies', []):
                if c['name'] == 'KEYCLOAK_SESSION' and c['value'] == kc:
                    session['status'] = 'duplicate'
                    session['save_result'] = {'success': False, 'error': f'与 Account {a["index"]} 重复'}
                    return
    # Filter analytics cookies
    skip = frozenset(['sajssdk_2015_cross_new_user', 'sensorsdata2015jssdkcross', '_gcl_au',
                      'qcloud_visitId', 'qcloud_from', '_TDID_CK', 'intl', 'i18next'])
    filtered = [c for c in cookies if c.get('name') and c.get('value') and c.get('name') not in skip]
    if not filtered:
        session['status'] = 'error'
        session['save_result'] = {'success': False, 'error': 'Captured cookie data is empty'}
        return
    ni = _next_account_index(data)
    now = datetime.now(timezone(timedelta(hours=TZ_OFFSET))).isoformat()
    data.append({
        'index': ni, 'cookies': filtered, 'capturedAt': now,
        'userInfo': {'name': session.get('account_name') or f'Account {ni}',
                     'pageText': '', 'capturedAt': now}
    })
    try:
        _backup_account_file()
        _atomic_write_json(COOKIE_FILE, _validate_account_records(data))
    except Exception as exc:
        session['status'] = 'error'
        session['save_result'] = {'success': False, 'error': f'Account database update failed: {exc}'}
        return
    session['status'] = 'saved'
    session['save_result'] = {'success': True, 'index': ni}


def _save_proxy_cookies(sid, session):
    with cookie_file_lock:
        with _account_store_lock():
            _save_proxy_cookies_locked(sid, session)


# ============ HTTP Handler ============

class RequestBodyError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status

class PanelHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Suppress default logging

    def _security_headers(self):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
        self.send_header('X-Frame-Options', 'SAMEORIGIN')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')

    def _json(self, data, code=200):
        body = json.dumps(data, ensure_ascii=False, default=str).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', len(body))
        self.send_header('Cache-Control', 'no-store')
        self._security_headers()
        self.end_headers()
        self.wfile.write(body)

    def _html(self, content):
        body = content.encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', len(body))
        self.send_header('Cache-Control', 'no-cache')
        self.send_header(
            'Content-Security-Policy',
            "default-src 'self'; img-src 'self' data: blob:; "
            "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
            "connect-src 'self'; object-src 'none'; base-uri 'none'; "
            "frame-ancestors 'self'; form-action 'self'"
        )
        self._security_headers()
        self.end_headers()
        self.wfile.write(body)

    def _content_length(self, maximum):
        raw = self.headers.get('Content-Length')
        if raw in (None, ''):
            return 0
        try:
            content_length = int(raw)
        except (TypeError, ValueError):
            raise RequestBodyError('Invalid Content-Length header')
        if content_length < 0:
            raise RequestBodyError('Invalid Content-Length header')
        if content_length > maximum:
            raise RequestBodyError('Request body is too large', 413)
        return content_length

    def _read_raw_body(self, maximum=MAX_PROXY_BODY_BYTES):
        content_length = self._content_length(maximum)
        return self.rfile.read(content_length) if content_length else b''

    def _read_body(self):
        """Read a bounded JSON object body from a POST request."""
        content_length = self._content_length(MAX_JSON_BODY_BYTES)
        if content_length == 0:
            return {}
        content_type = self.headers.get('Content-Type', '').split(';', 1)[0].strip().lower()
        if content_type != 'application/json':
            raise RequestBodyError('Content-Type must be application/json', 415)
        body = self.rfile.read(content_length)
        try:
            payload = json.loads(body.decode('utf-8'))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise RequestBodyError('Request body must be valid UTF-8 JSON')
        if not isinstance(payload, dict):
            raise RequestBodyError('JSON request body must be an object')
        return payload

    def _text_field(self, payload, key, default='', maximum=4096, strip=True):
        value = payload.get(key, default)
        if value is None:
            value = default
        if not isinstance(value, str):
            raise RequestBodyError(f'{key} must be text')
        if len(value) > maximum:
            raise RequestBodyError(f'{key} is too long')
        return value.strip() if strip else value

    def _same_origin_mutation_allowed(self):
        if self.headers.get('Sec-Fetch-Site', '').strip().lower() == 'cross-site':
            return False
        origin = self.headers.get('Origin')
        if not origin:
            return True
        try:
            parsed = urlparse(origin)
        except ValueError:
            return False
        return (
            parsed.scheme in ('http', 'https')
            and parsed.netloc.lower() == self.headers.get('Host', '').strip().lower()
        )

    def handle_proxy(self, method):
        """Reverse proxy to codebuddy.cn — captures all cookies including HttpOnly."""
        parsed = urlparse(self.path)
        params = parse_qs(parsed.query)
        # Session ID from query param or cookie
        sid = params.get('wb_session', [None])[0]
        if not sid:
            for c in self.headers.get('Cookie', '').split(';'):
                if c.strip().startswith('wb_proxy_session='):
                    sid = c.strip().split('=', 1)[1]
                    break
        if not isinstance(sid, str) or not re.fullmatch(r'[a-f0-9]{32}', sid):
            sid = None
        now_t = time.time()
        with proxy_sessions_lock:
            for old_sid in list(_proxy_sessions.keys()):
                if now_t - _proxy_sessions[old_sid].get('created_at', 0) > 600:
                    del _proxy_sessions[old_sid]
            if not sid or sid not in _proxy_sessions:
                sid = secrets.token_hex(16)
                _proxy_sessions[sid] = {
                    'cookies': [], 'status': 'waiting',
                    'account_name': str(params.get('account_name', [''])[0])[:80],
                    'save_result': None, 'created_at': now_t
                }
            session = _proxy_sessions[sid]

        # Build target URL (strip proxy prefix if present)
        if parsed.path.startswith(PROXY_PREFIX):
            real_path = parsed.path[len(PROXY_PREFIX):]
            if real_path == '':
                real_path = '/'
        else:
            real_path = parsed.path
        fq = re.sub(r'(^|&)wb_session=[^&]*', '', parsed.query)
        fq = re.sub(r'(^|&)account_name=[^&]*', '', fq).lstrip('&')
        target = PROXY_TARGET + real_path + ('?' + fq if fq else '')

        # Read request body
        body = None
        if method in ('POST', 'PUT', 'PATCH'):
            body = self._read_raw_body()
            if not body:
                body = None

        # Build upstream request
        req = _urlreq.Request(target, data=body, method=method)
        req.add_header('Host', 'www.codebuddy.cn')
        for k, v in self.headers.items():
            kl = k.lower()
            if kl in ('host', 'content-length', 'transfer-encoding', 'connection', 'accept-encoding'):
                continue
            if kl == 'cookie':
                continue  # Never forward browser cookies - use session cookie jar
            if kl == 'referer':
                # Rewrite proxy referer to copilot.tencent.com
                v = re.sub(r'http://[^/]+/wb-proxy', PROXY_TARGET, v)
                v = re.sub(r'http://[^/]+(/(?!(?:api|wb-proxy)/))', PROXY_TARGET + '/', v)
            elif kl == 'origin':
                v = PROXY_TARGET
            req.add_header(k, v)

        # Use session cookie jar instead of browser cookies
        with proxy_sessions_lock:
            session_cookies = list(session['cookies'])
        if session_cookies:
            cookie_str = '; '.join(f"{c['name']}={c['value']}" for c in session_cookies)
            req.add_header('Cookie', cookie_str)

        # Execute request (no auto-redirect)
        try:
            resp = _proxy_opener.open(req, timeout=30)
            status = resp.status
            headers = resp.headers
            content = resp.read()
            resp.close()
        except _urlerr.HTTPError as e:
            status = e.code
            headers = e.headers
            content = e.read() if e.fp else b''
        except Exception as e:
            self.send_response(502)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self._security_headers()
            self.end_headers()
            self.wfile.write(f'Proxy error: {e}'.encode())
            return

        # Capture Set-Cookie headers
        with proxy_sessions_lock:
            for sc in headers.get_all('Set-Cookie') or []:
                pc = _parse_cookie_hdr(sc)
                if pc:
                    existing = next((c for c in session['cookies'] if c['name'] == pc['name']), None)
                    if existing:
                        existing.update(pc)
                    else:
                        session['cookies'].append(pc)

            # Check login success
            cnames = [c['name'] for c in session['cookies']]
            should_save = 'KEYCLOAK_IDENTITY' in cnames and session['status'] == 'waiting'
            if should_save:
                session['status'] = 'saving'
        if should_save:
            _save_proxy_cookies(sid, session)

        # Send response
        self.send_response(status)
        # The proxy session is server-managed and must not be readable by page scripts.
        self.send_header('Set-Cookie', f'wb_proxy_session={sid}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax')

        for k, v in headers.items():
            kl = k.lower()
            if kl in _PROXY_STRIP:
                continue
            if kl == 'set-cookie':
                continue  # Don't pass upstream cookies to browser - managed in session
            if kl == 'location':
                v = re.sub(r'https?://[^/]*codebuddy\.cn', PROXY_PREFIX, v, flags=re.IGNORECASE)
                v = re.sub(r'https?://[^/]*copilot\.tencent\.com', PROXY_PREFIX, v, flags=re.IGNORECASE)
                if v.startswith('/') and not v.startswith('//') and not v.startswith(PROXY_PREFIX):
                    v = PROXY_PREFIX + v
                self.send_header('Location', v)
                continue
            self.send_header(k, v)

        # Inject script for HTML responses
        ct = headers.get('Content-Type', '')
        if 'text/html' in ct:
            cs = content.decode('utf-8', errors='replace')
            if re.search(r'<head[^>]*>', cs, re.IGNORECASE):
                cs = re.sub(r'(<head[^>]*>)', lambda m: m.group(1) + _INJECT, cs, count=1, flags=re.IGNORECASE)
            else:
                cs = _INJECT + cs
            content = cs.encode('utf-8')

        self.send_header('Content-Length', str(len(content)))
        self._security_headers()
        self.end_headers()
        if method != 'HEAD':
            self.wfile.write(content)

    def do_GET(self):
        path = urlparse(self.path).path

        # Reverse proxy for login
        if path.startswith('/wb-proxy/'):
            self.handle_proxy('GET')
            return

        if path == '/' or path == '/index.html':
            # Serve HTML file
            html_path = HTML_FILE
            if not os.path.exists(html_path):
                html_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'index.html')
            if os.path.exists(html_path):
                with open(html_path, 'r', encoding='utf-8') as f:
                    self._html(f.read())
            else:
                self._html('<html><body><h1>HTML file not found</h1></body></html>')

        elif path == '/api/status':
            self._json(build_status())

        elif path == '/api/log':
            n = 80
            self._json({'lines': get_recent_log(n)})

        elif path == '/api/health':
            health = build_health_status()
            self._json(health, 200 if health['status'] == 'ok' else 503)

        elif path == '/api/checkin/status':
            self._json({
                'running': checkin_running,
                'output': checkin_output[-30:] if checkin_output else [],
                'started_at': checkin_started_at,
                'completed_at': checkin_completed_at,
                'exit_code': checkin_last_exit_code,
                'operation_id': checkin_operation_id,
                'account': checkin_target_account,
            })

        elif path == '/api/genkey/status':
            operation_id = parse_qs(urlparse(self.path).query).get('operation_id', [''])[0]
            operation = get_genkey_operation_status(operation_id)
            if operation is None:
                self._json({'success': False, 'error': 'Unknown API key operation'}, 404)
                return
            self._json(operation)

        elif path in ('/api/genkey/bulk-delete/status', '/api/genkey/batch-delete/status'):
            operation_id = parse_qs(urlparse(self.path).query).get('operation_id', [''])[0]
            operation = get_bulk_genkey_operation_status(operation_id)
            if operation is None:
                self._json({'success': False, 'error': 'Unknown bulk API key operation'}, 404)
                return
            self._json(operation)

        elif path == '/api/accounts/list':
            accounts = parse_cookies()
            self._json({'accounts': [{'index': a['index'], 'name': a['name'], 'plan': a['plan']} for a in accounts]})

        elif path == '/api/oauth/penetrate/status':
            access_token = parse_qs(urlparse(self.path).query).get('token', [''])[0]
            if (not access_token or access_token != oauth_access_token
                    or now_ts() > oauth_access_expires_at):
                self._json({'success': False, 'error': 'Invalid or expired OAuth status token'}, 403)
                return
            self._json({
                'running': oauth_running,
                'output': oauth_output[-30:] if oauth_output else [],
                'result': oauth_result
            })

        elif path == '/api/proxy/config':
            self._json(public_proxy_config())

        elif path == '/api/environment/config':
            snapshot = get_environment_snapshot()
            snapshot['proxy'] = public_proxy_config()
            self._json(snapshot)

        elif path == '/api/environment/profiles':
            self._json(get_account_environment_summary(include_items=True))

        elif path == '/api/phone-login/status':
            status = get_phone_login_status()
            status['container_running'] = is_phone_login_running()
            self._json(status)

        elif path == '/api/phone-login/screenshot':
            try:
                session = _load_phone_login_runtime()
                if not session:
                    raise FileNotFoundError('No active login session')
                with open(session['paths']['screenshot'], 'rb') as f:
                    img_data = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'image/png')
                self.send_header('Cache-Control', 'no-cache, no-store')
                self._security_headers()
                self.end_headers()
                self.wfile.write(img_data)
            except Exception:
                self.send_response(404)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self._security_headers()
                self.end_headers()
                self.wfile.write(json.dumps({'error': 'No screenshot'}).encode())

        elif path == '/api/proxy-login/status':
            query = parse_qs(urlparse(self.path).query)
            sid = query.get('session', [None])[0]
            with proxy_sessions_lock:
                if not isinstance(sid, str) or not re.fullmatch(r'[a-f0-9]{32}', sid) or sid not in _proxy_sessions:
                    snapshot = None
                else:
                    s = _proxy_sessions[sid]
                    snapshot = {
                        'status': s['status'],
                        'save_result': s.get('save_result'),
                        'cookie_count': len(s['cookies']),
                        'cookie_names': [c['name'] for c in s['cookies']]
                    }
            self._json(snapshot or {'status': 'idle'})

        else:
            if path.startswith('/api/'):
                self._json({'success': False, 'error': 'API endpoint not found'}, 404)
                return
            # Catch-all: proxy everything else to codebuddy.cn
            self.handle_proxy('GET')

    def do_POST(self):
        path = urlparse(self.path).path
        if path.startswith('/api/') and not self._same_origin_mutation_allowed():
            self._json({'success': False, 'error': 'Cross-origin API request rejected'}, 403)
            return
        try:
            self._do_POST()
        except RequestBodyError as exc:
            self._json({'success': False, 'error': str(exc)}, exc.status)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            print(f'[{now_str()}] HTTP POST error on {path}: {type(exc).__name__}: {exc}')
            self._json({'success': False, 'error': 'Internal request error'}, 500)

    def _do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        # Reverse proxy for login
        if path.startswith('/wb-proxy/'):
            self.handle_proxy('POST')
            return

        if path == '/api/refresh_profile':
            body = self._read_body()
            raw_accounts = body.get('accounts')
            account_indexes = None
            if raw_accounts is not None:
                if not isinstance(raw_accounts, list) or len(raw_accounts) > 100:
                    self._json({'success': False, 'error': 'accounts must be an array of at most 100 account IDs'}, 400)
                    return
                try:
                    account_indexes = sorted(set(int(index) for index in raw_accounts))
                except (TypeError, ValueError):
                    self._json({'success': False, 'error': 'accounts contains an invalid account ID'}, 400)
                    return
                available = {int(item['index']) for item in parse_cookies()}
                missing = [index for index in account_indexes if index not in available]
                if missing:
                    self._json({'success': False, 'error': f'Account {missing[0]} not found'}, 404)
                    return
            result = trigger_profile_refresh('manual', account_indexes)
            result['state'] = get_profile_refresh_snapshot()
            self._json(result)
            return

        if path == '/api/checkin':
            account = None
            if 'account' in query:
                try:
                    account = int(query['account'][0])
                except (TypeError, ValueError):
                    self._json({'success': False, 'error': 'Invalid account ID'}, 400)
                    return
                if not any(item.get('index') == account for item in parse_cookies()):
                    self._json({'success': False, 'error': f'Account {account} not found'}, 404)
                    return
            result = trigger_checkin(account)
            self._json(result)

        elif path == '/api/accounts/add':
            body = self._read_body()
            mode = self._text_field(body, 'mode', maximum=20).lower()
            cookie_str = self._text_field(body, 'cookies', maximum=MAX_JSON_BODY_BYTES, strip=False)
            account_name = self._text_field(body, 'name', maximum=80)
            token_payload = self._text_field(body, 'token', maximum=MAX_JSON_BODY_BYTES, strip=False)
            if mode == 'token_batch':
                batch_payload = body.get('tokens')
                if batch_payload is None:
                    batch_payload = body.get('token_batch')
                result = add_token_accounts_batch(batch_payload)
                self._json(result, 200 if result.get('success') else 400)
                return
            if mode == 'token' or token_payload or body.get('accessToken') or body.get('refreshToken') or isinstance(body.get('auth'), dict):
                result = add_token_account(token_payload or body, account_name or None)
                self._json(result, 200 if result.get('success') else 400)
                return
            if not cookie_str:
                self._json({'success': False, 'error': 'No cookies provided'}, 400)
                return
            result = add_account(cookie_str, account_name or None)
            self._json(result, 200 if result.get('success') else 400)

        elif path in (
            '/api/accounts/refresh-token',
            '/api/accounts/complete-refresh-token',
            '/api/accounts/batch-refresh-token',
        ):
            body = self._read_body() or {}
            result = complete_refresh_tokens(body)
            # 部分成功批次也返回逐账号结果，并使用 HTTP 200 便于界面展示。
            self._json(result, 200 if result.get('updated', 0) > 0 or result.get('total', 0) > 0 else 400)

        elif path == '/api/accounts/delete':
            index = None
            if 'index' in query:
                try:
                    index = int(query['index'][0])
                except ValueError:
                    pass
            if index is None:
                self._json({'success': False, 'error': 'No index provided'}, 400)
                return
            result = delete_account(index)
            self._json(result, 200 if result.get('success') else 400)

        elif path == '/api/proxy/config':
            body = self._read_body()
            existing_proxy = load_proxy_config()
            config = {
                'enabled': body.get('enabled', existing_proxy.get('enabled', False)),
                'server': self._text_field(body, 'server', maximum=2048)
                if 'server' in body else existing_proxy.get('server', ''),
                'username': self._text_field(body, 'username', maximum=256) if 'username' in body else existing_proxy.get('username', ''),
                'password': self._text_field(body, 'password', maximum=512) if body.get('password') else existing_proxy.get('password', '')
            }
            if body.get('clear_credentials'):
                config['username'] = ''
                config['password'] = ''
            try:
                normalized = save_proxy_config(config)
            except (TypeError, ValueError) as exc:
                self._json({'success': False, 'error': str(exc)}, 400)
                return
            self._json({'success': True, 'config': public_proxy_config(normalized)})

        elif path == '/api/environment/config':
            body = self._read_body() or {}
            config_body = body.get('config') if isinstance(body.get('config'), dict) else body
            proxy_body = body.get('proxy')
            validated_proxy = None
            if proxy_body is not None and not isinstance(proxy_body, dict):
                self._json({'success': False, 'error': 'Proxy configuration must be an object'}, 400)
                return
            if isinstance(proxy_body, dict):
                existing_proxy = load_proxy_config()
                candidate_proxy = {
                    'enabled': proxy_body.get('enabled', existing_proxy.get('enabled', False)),
                    'server': proxy_body.get('server', existing_proxy.get('server', '')),
                    'username': proxy_body.get('username', existing_proxy.get('username', '')),
                    'password': proxy_body.get('password') or existing_proxy.get('password', ''),
                }
                if proxy_body.get('clear_credentials'):
                    candidate_proxy['username'] = ''
                    candidate_proxy['password'] = ''
                try:
                    validated_proxy = normalize_proxy_config(candidate_proxy)
                except (TypeError, ValueError) as exc:
                    self._json({'success': False, 'error': str(exc)}, 400)
                    return
            config = save_environment_settings(config_body, validated_proxy)['config']
            synchronize_account_environment_profiles(config)
            snapshot = get_environment_snapshot()
            snapshot['proxy'] = public_proxy_config()
            self._json({'success': True, 'environment': snapshot, 'config': config})

        elif path == '/api/environment/reset-risk':
            with login_risk_lock:
                state = load_login_risk_state()
                state.update({
                    'failure_count': 0,
                    'cooldown_until': 0,
                    'last_outcome': 'manual_reset',
                    'last_error_kind': None,
                })
                save_login_risk_state(state)
            self._json({'success': True, 'risk': get_environment_snapshot()['risk']})

        elif path == '/api/environment/profiles/generate':
            body = self._read_body() or {}
            try:
                summary = generate_account_environment_packages(
                    body.get('proxy_pool'),
                    replace_proxy=_coerce_bool(body.get('replace_proxy'), False),
                )
                self._json({'success': True, 'profiles': summary, 'environment': get_environment_snapshot()})
            except ValueError as exc:
                self._json({'success': False, 'error': str(exc)}, 400)

        elif path == '/api/environment/preflight':
            body = self._read_body() or {}
            try:
                result = preflight_account_environments(
                    live=_coerce_bool(body.get('live'), True),
                    auto_fix=_coerce_bool(body.get('auto_fix'), True),
                    account=body.get('account'),
                )
                self._json(result)
            except (TypeError, ValueError) as exc:
                self._json({'success': False, 'error': str(exc)}, 400)

        elif path == '/api/environment/snapshot':
            self._json(create_environment_snapshot_backup())

        elif path == '/api/environment/restore':
            result = restore_latest_environment_snapshot()
            self._json(result, 200 if result.get('success') else 404)

        elif path in ('/api/genkey/bulk-delete', '/api/genkey/batch-delete', '/api/accounts/keys/delete-all'):
            body = self._read_body() or {}
            raw_accounts = body.get('accounts', body.get('indexes'))
            if not isinstance(raw_accounts, list):
                self._json({'success': False, 'code': 'ACCOUNTS_ARRAY_REQUIRED', 'error': 'accounts must be an array'}, 400)
                return
            try:
                indexes = [int(index) for index in raw_accounts]
            except (TypeError, ValueError):
                self._json({'success': False, 'code': 'ACCOUNT_ID_INVALID', 'error': 'accounts contains an invalid account ID'}, 400)
                return
            result = trigger_bulk_genkey_delete(indexes)
            self._json(result, 200 if result.get('status') == 'started' else 400)

        elif path == '/api/ban-check':
            threading.Thread(target=run_ban_check, kwargs={'trigger': 'manual'}, daemon=True).start()
            self._json({'success': True, 'message': 'ban check started'})
        elif path == '/api/genkey':
            account = None
            if 'account' in query:
                try:
                    account = int(query['account'][0])
                except ValueError:
                    pass
            if account is None:
                self._json({'success': False, 'error': 'No account specified'}, 400)
                return
            action = query.get('action', ['list'])[0]
            if action not in ('list', 'create', 'delete'):
                self._json({'success': False, 'error': 'Invalid action'}, 400)
                return
            if not any(a.get('index') == account for a in parse_cookies()):
                self._json({'success': False, 'error': f'Account {account} not found'}, 404)
                return
            key_name = query.get('name', [None])[0]
            key_id = query.get('key_id', [None])[0]
            if key_name is not None:
                key_name = str(key_name).strip()
                if len(key_name) > 80:
                    self._json({'success': False, 'error': 'Key name is too long'}, 400)
                    return
            if action == 'delete':
                key_id = (key_id or '').strip()
                if not key_id or not re.fullmatch(r'[A-Za-z0-9._:-]+', key_id):
                    self._json({'success': False, 'error': 'Invalid key ID'}, 400)
                    return
            result = trigger_genkey(account, action, key_name, key_id)
            self._json(result)

        elif path == '/api/oauth/penetrate':
            body = self._read_body()
            auth_url = self._text_field(body, 'auth_url', maximum=8192)
            account = body.get('account')
            save_account = body.get('save_account', False)
            account_name = self._text_field(body, 'account_name', maximum=80)

            if not auth_url:
                self._json({'success': False, 'error': 'No auth URL provided'}, 400)
                return

            # Only allow official HTTPS OAuth endpoints. Deep links are outputs,
            # not valid inputs, and arbitrary HTTP(S) URLs would create SSRF risk.
            try:
                parsed_auth_url = urlparse(auth_url)
                auth_host = (parsed_auth_url.hostname or '').lower().rstrip('.')
            except Exception:
                parsed_auth_url = None
                auth_host = ''
            allowed_auth_hosts = ('copilot.tencent.com', 'codebuddy.cn')
            host_allowed = any(
                auth_host == host or auth_host.endswith('.' + host)
                for host in allowed_auth_hosts
            )
            if not parsed_auth_url or parsed_auth_url.scheme != 'https' or not host_allowed:
                self._json({
                    'success': False,
                    'error': 'Only official WorkBuddy/CodeBuddy HTTPS authorization URLs are allowed'
                }, 400)
                return

            if account is not None:
                try:
                    account = int(account)
                except (TypeError, ValueError):
                    self._json({'success': False, 'error': 'Invalid account ID'}, 400)
                    return
                if not any(a.get('index') == account for a in parse_cookies()):
                    self._json({'success': False, 'error': f'Account {account} not found'}, 400)
                    return
                try:
                    account_record = next(
                        item for item in _load_account_records() if int(item['index']) == account
                    )
                except (StopIteration, ValueError, OSError, json.JSONDecodeError):
                    self._json({'success': False, 'error': f'Account {account} not found'}, 400)
                    return
                oauth_auth_mode = _account_oauth_auth_mode(account_record)
                if oauth_auth_mode == 'refresh_token_required':
                    self._json({
                        'success': False,
                        'code': 'OAUTH_REFRESH_TOKEN_REQUIRED',
                        'error': 'OAuth 穿透需要 Refresh Token，请重新导入完整 AT/RT',
                    }, 400)
                    return
                if oauth_auth_mode == 'login_required':
                    self._json({
                        'success': False,
                        'code': 'OAUTH_LOGIN_REQUIRED',
                        'error': '该账号登录状态已失效，请先通过手机号或微信重新登录',
                    }, 400)
                    return

            result = trigger_oauth_penetration(
                auth_url,
                account=account,
                save_account=bool(save_account),
                account_name=account_name
            )
            self._json(result)

        elif path == '/api/phone-login/start':
            body = self._read_body() or {}
            mode = body.get('mode', 'phone')
            if mode not in ('phone', 'wechat'):
                mode = 'phone'
            result = start_phone_login(mode, body.get('account'))
            self._json(result)

        elif path == '/api/phone-login/send-code':
            body = self._read_body()
            country_code = str(body.get('country_code', '+86')).strip()
            phone = re.sub(r'\D', '', str(body.get('phone', '')).strip())
            phone_patterns = {
                '+86': (r'^1[3-9]\d{9}$', '请输入有效的 11 位中国大陆手机号'),
                '+852': (r'^[456789]\d{7}$', '请输入有效的 8 位中国香港手机号'),
            }
            if country_code not in phone_patterns:
                self._json({'status': 'error', 'error': 'Unsupported country code'}, 400)
                return
            pattern, error_message = phone_patterns[country_code]
            if not re.fullmatch(pattern, phone):
                self._json({'status': 'error', 'error': error_message}, 400)
                return
            result = send_phone_login_cmd(
                'send-code', phone=phone, country_code=country_code
            )
            self._json(result)

        elif path == '/api/phone-login/verify':
            body = self._read_body()
            code = self._text_field(body, 'code', maximum=8)
            if not re.fullmatch(r'\d{4,8}', code):
                self._json({'status': 'error', 'error': '验证码应为 4 到 8 位数字'}, 400)
                return
            result = send_phone_login_cmd('verify', code=code)
            self._json(result)

        elif path == '/api/phone-login/save':
            body = self._read_body()
            account_name = self._text_field(body, 'name', maximum=80)
            replace_account = body.get('replace_account')
            if replace_account is not None:
                try:
                    replace_account = int(replace_account)
                except (TypeError, ValueError):
                    self._json({'success': False, 'error': 'Invalid replacement account ID'}, 400)
                    return
                if not any(a.get('index') == replace_account for a in parse_cookies()):
                    self._json({'success': False, 'error': f'Account {replace_account} not found'}, 404)
                    return
            result = save_phone_login_cookies(account_name, replace_account)
            self._json(result, 200 if result.get('success') else 400)

        elif path == '/api/phone-login/stop':
            result = stop_phone_login()
            self._json(result)

        else:
            if path.startswith('/api/'):
                self._json({'success': False, 'error': 'API endpoint not found'}, 404)
                return
            # Catch-all: proxy everything else to codebuddy.cn
            self.handle_proxy('POST')


# ============ Profile Refresh (background) ============

def _summarize_refresh_log(stdout_text):
    """Extract 'N ok, M fail' from refresh script output."""
    try:
        for line in stdout_text.splitlines()[::-1]:
            line = line.strip()
            if 'Summary:' in line and 'ok' in line and 'fail' in line:
                return line.split('Summary:', 1)[-1].strip()
    except Exception:
        pass
    return None


def _mark_profile_refresh_started_locked(reason, account_indexes):
    targets = sorted(set(int(index) for index in (account_indexes or [])))
    profile_refresh_state.update({
        'running': True,
        'reason': reason,
        'started_at': now_str(),
        'next_run_at': None,
        'operation_id': uuid4().hex,
        'target_accounts': targets,
    })


def trigger_profile_refresh(reason='manual', account_indexes=None):
    """Start or queue a profile refresh without losing newly imported accounts."""
    global profile_refresh_pending_accounts, profile_refresh_pending_all
    targets = None if account_indexes is None else sorted(set(int(index) for index in account_indexes))
    if bulk_genkey_running:
        with profile_refresh_lock:
            if targets is None:
                profile_refresh_pending_all = True
                profile_refresh_pending_accounts.clear()
            elif not profile_refresh_pending_all:
                profile_refresh_pending_accounts.update(targets)
            profile_refresh_state['pending_accounts'] = (
                [] if profile_refresh_pending_all else sorted(profile_refresh_pending_accounts)
            )
            profile_refresh_state['last_summary'] = 'queued behind bulk API key deletion'
        state = get_profile_refresh_snapshot()
        return {
            'success': True,
            'status': 'queued',
            'reason': 'bulk_api_key_delete',
            'target_accounts': targets or [],
            'state': state,
        }
    with profile_refresh_lock:
        if profile_refresh_state['running']:
            if targets is None:
                profile_refresh_pending_all = True
                profile_refresh_pending_accounts.clear()
            elif not profile_refresh_pending_all:
                profile_refresh_pending_accounts.update(targets)
            profile_refresh_state['pending_accounts'] = (
                [] if profile_refresh_pending_all else sorted(profile_refresh_pending_accounts)
            )
            return {
                'success': True,
                'status': 'queued',
                'state': dict(profile_refresh_state),
            }
        _mark_profile_refresh_started_locked(reason, targets)
        operation_id = profile_refresh_state['operation_id']

    thread = threading.Thread(
        target=_run_profile_refresh,
        kwargs={'reason': reason, 'account_indexes': targets},
        name=f'profile-refresh-{operation_id[:8]}',
        daemon=True,
    )
    thread.start()
    return {
        'success': True,
        'status': 'started',
        'operation_id': operation_id,
        'target_accounts': targets or [],
    }


def _start_pending_profile_refresh():
    global profile_refresh_pending_accounts, profile_refresh_pending_all
    with profile_refresh_lock:
        pending_all = profile_refresh_pending_all
        pending_accounts = sorted(profile_refresh_pending_accounts)
        profile_refresh_pending_all = False
        profile_refresh_pending_accounts.clear()
        profile_refresh_state['pending_accounts'] = []
    if pending_all or pending_accounts:
        trigger_profile_refresh('queued', None if pending_all else pending_accounts)


def _run_profile_refresh(reason='auto', account_indexes=None):
    """Run one targeted or full refresh job in an isolated container."""
    global profile_refresh_state
    if _inspect_container_is_running(PROFILE_REFRESH_CONTAINER):
        with profile_refresh_lock:
            profile_refresh_state['running'] = False
            profile_refresh_state['last_at'] = now_str()
            profile_refresh_state['last_status'] = 'skipped'
            profile_refresh_state['last_summary'] = 'existing profile refresh worker is still running'
            profile_refresh_state['next_run_at'] = int(time.time()) + PROFILE_REFRESH_INTERVAL
        _start_pending_profile_refresh()
        return False

    started = time.time()
    cmd = ['docker', 'run', '--rm', '--log-driver', 'none', '--name', PROFILE_REFRESH_CONTAINER]
    cmd.extend(get_worker_container_security_args())
    cmd.extend(get_container_host_override_args())
    if account_indexes:
        cmd.extend(['-e', 'WB_PROFILE_ACCOUNT_IDS=' + ','.join(str(index) for index in account_indexes)])
    cmd.extend([
        '-v', f'{DATA_DIR}:/data',
        '-v', f'{PROFILE_REFRESH_SCRIPT}:/app/refresh.js:ro',
        'wb-checkin', 'sh', '-c', 'cd /app && node refresh.js',
    ])
    print(f'[{now_str()}] [profile-refresh] start reason={reason}')
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=PROFILE_REFRESH_MAX_DURATION,
        )
        duration = round(time.time() - started, 1)
        stdout = proc.stdout or ''
        stderr = proc.stderr or ''
        rc = proc.returncode
        tail = stdout.strip().splitlines()[-12:] if stdout.strip() else []
        summary = _summarize_refresh_log(stdout)
        if rc == 0:
            status = 'ok'
        else:
            status = 'fail' if rc != 0 else 'error'
        with profile_refresh_lock:
            profile_refresh_state['running'] = False
            profile_refresh_state['last_at'] = now_str()
            profile_refresh_state['last_status'] = status
            profile_refresh_state['last_duration'] = duration
            profile_refresh_state['last_summary'] = summary
            profile_refresh_state['last_log_tail'] = tail
            profile_refresh_state['next_run_at'] = int(time.time()) + PROFILE_REFRESH_INTERVAL
        print(f'[{now_str()}] [profile-refresh] done status={status} duration={duration}s summary={summary}')
        if status == 'ok':
            try:
                _record_usage_snapshot()
            except Exception as exc:
                print(f'[{now_str()}] [usage-stats] snapshot error: {exc}')
        if stderr.strip():
            print(f'[profile-refresh] stderr: {stderr.strip()[-500:]}')
        _start_pending_profile_refresh()
        return True
    except subprocess.TimeoutExpired:
        duration = round(time.time() - started, 1)
        _force_remove_container(PROFILE_REFRESH_CONTAINER)
        with profile_refresh_lock:
            profile_refresh_state['running'] = False
            profile_refresh_state['last_at'] = now_str()
            profile_refresh_state['last_status'] = 'timeout'
            profile_refresh_state['last_duration'] = duration
            profile_refresh_state['last_summary'] = f'timeout after {duration}s'
            profile_refresh_state['next_run_at'] = int(time.time()) + PROFILE_REFRESH_INTERVAL
        print(f'[{now_str()}] [profile-refresh] TIMEOUT after {duration}s')
        _start_pending_profile_refresh()
        return True
    except Exception as e:
        with profile_refresh_lock:
            profile_refresh_state['running'] = False
            profile_refresh_state['last_at'] = now_str()
            profile_refresh_state['last_status'] = 'error'
            profile_refresh_state['last_summary'] = str(e)[:200]
            profile_refresh_state['next_run_at'] = int(time.time()) + PROFILE_REFRESH_INTERVAL
        print(f'[{now_str()}] [profile-refresh] ERROR: {e}')
        _start_pending_profile_refresh()
        return True


def _profile_refresh_loop():
    """Daemon loop: run on a fixed interval, never overlap."""
    # First run after a small delay so the panel is fully up
    time.sleep(PROFILE_REFRESH_INITIAL_DELAY)
    while True:
        try:
            # Skip if a checkin, API-key, OAuth, or bulk deletion task is running to
            # avoid contending for the same wb-cookies file.
            while (checkin_running or genkey_running or bulk_genkey_running or oauth_running or is_phone_login_running()):
                time.sleep(5)
            trigger_profile_refresh(reason='auto')
        except Exception as e:
            print(f'[{now_str()}] [profile-refresh] loop error: {e}')
        # Sleep until next slot
        for _ in range(PROFILE_REFRESH_INTERVAL):
            if not profile_refresh_state.get('running'):
                break
            time.sleep(1)
        # Simpler: sleep the full interval
        time.sleep(PROFILE_REFRESH_INTERVAL)


def get_profile_refresh_snapshot():
    """Public read-only snapshot for /api/status."""
    with profile_refresh_lock:
        return {
            'running': profile_refresh_state['running'],
            'reason': profile_refresh_state['reason'],
            'started_at': profile_refresh_state['started_at'],
            'last_at': profile_refresh_state['last_at'],
            'last_status': profile_refresh_state['last_status'],
            'last_duration': profile_refresh_state['last_duration'],
            'last_summary': profile_refresh_state['last_summary'],
            'next_run_at': profile_refresh_state['next_run_at'],
            'interval_seconds': PROFILE_REFRESH_INTERVAL,
            'operation_id': profile_refresh_state['operation_id'],
            'target_accounts': list(profile_refresh_state['target_accounts']),
            'pending_accounts': list(profile_refresh_state['pending_accounts']),
        }


# ============ Main ============

def main():
    print(f'[{now_str()}] WorkBuddy Checkin Panel starting on port {PORT}...')
    print(f'  Cookie file: {COOKIE_FILE}')
    print(f'  Log file: {LOG_FILE}')
    print(f'  HTML file: {HTML_FILE}')

    # Background profile refresh (pageText + cookies) so the panel reflects
    # real usage between checkin runs. Independent of the user-facing
    # checkin / genkey / oauth flows.
    refresh_thread = threading.Thread(target=_profile_refresh_loop, name='profile-refresh', daemon=True)
    refresh_thread.start()
    print(f'  Background profile refresh: every {PROFILE_REFRESH_INTERVAL}s (first run in {PROFILE_REFRESH_INITIAL_DELAY}s)')

    # Baseline usage snapshot so 昨日/本月 statistics have a reference point
    # even before the first scheduled refresh completes.
    threading.Thread(target=_record_usage_snapshot, name='usage-snapshot-init', daemon=True).start()

    # Daily ban check: probes each account's API key against the chat endpoint
    # and refreshes data/banned_accounts.json (banned badge + credit exclusion).
    ban_thread = threading.Thread(target=_ban_check_loop, name='ban-check', daemon=True)
    ban_thread.start()
    print(f'  Background ban check: every {BAN_CHECK_INTERVAL}s (first run in 120s)')

    server = ThreadingHTTPServer(('0.0.0.0', PORT), PanelHandler)
    server.serve_forever()


if __name__ == '__main__':
    main()
