#!/usr/bin/env python3
"""WorkBuddy 顺序批量登录运行器。"""

import argparse
import json
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


TERMINAL_STATUSES = {"success", "profile-pending", "error"}


class JsonClient:
    def __init__(self, base_url, token="", timeout=20):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def request(self, path="", method="GET", body=None, query=None):
        url = self.base_url + path
        if query:
            url += ("&" if "?" in url else "?") + urllib.parse.urlencode(query)
        payload = None if body is None else json.dumps(body).encode("utf-8")
        request = urllib.request.Request(url, data=payload, method=method)
        request.add_header("Accept", "application/json")
        if payload is not None:
            request.add_header("Content-Type", "application/json")
        if self.token:
            request.add_header("Authorization", f"Bearer {self.token}")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            try:
                detail = json.load(error)
            except Exception:
                detail = {"error": error.reason}
            raise RuntimeError(f"HTTP {error.code}: {detail.get('error') or detail}") from error


class BatchRunner:
    def __init__(self, args):
        self.args = args
        self.panel = JsonClient(args.panel_url, timeout=args.request_timeout)
        self.otp = JsonClient(
            args.otp_provider_url,
            token=os.environ.get("OTP_PROVIDER_TOKEN", ""),
            timeout=args.request_timeout,
        ) if args.otp_provider_url else None
        self.report_path = Path(args.report).resolve()

    def emit(self, account, status, **fields):
        record = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "account_id": account.get("id"),
            "name": account.get("name") or account.get("id"),
            "status": status,
            **fields,
        }
        self.report_path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.report_path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        print(json.dumps(record, ensure_ascii=False))

    def wait_phone_status(self, expected=None, timeout=90):
        deadline = time.time() + timeout
        failures = 0
        while time.time() < deadline:
            try:
                status = self.panel.request("/api/phone-login/status")
                failures = 0
            except Exception:
                failures += 1
                if failures >= 3:
                    raise
                time.sleep(2)
                continue
            current = status.get("status")
            if expected and current in expected:
                return status
            if current in TERMINAL_STATUSES:
                return status
            time.sleep(self.args.poll_interval)
        raise TimeoutError(f"登录状态等待超时，目标状态: {sorted(expected or [])}")

    def wait_environment(self):
        while True:
            snapshot = self.panel.request("/api/environment/config")
            risk = snapshot.get("risk") or {}
            retry = int(risk.get("retry_after_seconds") or 0)
            if not risk.get("cooldown_active") or retry <= 0:
                return snapshot
            time.sleep(min(retry + random.randint(1, 5), self.args.max_cooldown_wait))

    def fetch_otp(self, account):
        if not self.otp:
            raise RuntimeError("OTP_PROVIDER_URL is required for unattended execution")
        deadline = time.time() + self.args.otp_timeout
        while time.time() < deadline:
            result = self.otp.request("", query={"account_id": account["id"]})
            code = str(result.get("code") or "").strip()
            if code.isdigit() and 4 <= len(code) <= 8:
                return code
            time.sleep(self.args.otp_poll_interval)
        raise TimeoutError("验证码服务等待超时")

    def run_account(self, account):
        required = ("id", "phone")
        missing = [field for field in required if not str(account.get(field) or "").strip()]
        if missing:
            raise ValueError(f"账号缺少字段: {', '.join(missing)}")
        country_code = str(account.get("country_code") or "+852")
        phone = "".join(char for char in str(account["phone"]) if char.isdigit())

        self.wait_environment()
        start_body = {"mode": "phone"}
        if account.get("replace_account") is not None:
            start_body["account"] = int(account["replace_account"])
        started = self.panel.request("/api/phone-login/start", method="POST", body=start_body)
        if started.get("status") == "cooldown":
            wait_seconds = min(
                int(started.get("retry_after_seconds") or 1) + random.randint(1, 5),
                self.args.max_cooldown_wait,
            )
            time.sleep(wait_seconds)
            return self.run_account(account)
        if started.get("status") not in ("started", "already_running"):
            raise RuntimeError(started.get("error") or "登录环境启动失败")

        environment = started.get("environment") or {}
        self.emit(account, "environment_started", profile_id=environment.get("id"))
        try:
            ready = self.wait_phone_status({"ready"}, timeout=self.args.navigation_timeout)
            if ready.get("status") == "error":
                raise RuntimeError(ready.get("message") or "登录页初始化失败")

            sent = self.panel.request("/api/phone-login/send-code", method="POST", body={
                "country_code": country_code,
                "phone": phone,
            })
            if sent.get("status") != "ok":
                raise RuntimeError(sent.get("error") or "验证码发送失败")

            code_state = self.wait_phone_status({"code-sent"}, timeout=45)
            if code_state.get("status") == "error":
                return self.handle_login_error(account, code_state, environment)

            code = self.fetch_otp(account)
            verified = self.panel.request("/api/phone-login/verify", method="POST", body={"code": code})
            if verified.get("status") != "ok":
                raise RuntimeError(verified.get("error") or "验证码提交失败")

            completed = self.wait_phone_status(TERMINAL_STATUSES, timeout=self.args.login_timeout)
            if completed.get("status") == "error":
                return self.handle_login_error(account, completed, environment)

            save_body = {"name": account.get("name") or str(account["id"])}
            if account.get("replace_account") is not None:
                save_body["replace_account"] = int(account["replace_account"])
            saved = self.panel.request("/api/phone-login/save", method="POST", body=save_body)
            if not saved.get("success"):
                raise RuntimeError(saved.get("error") or "Cookie 入库失败")
            self.emit(
                account,
                "success",
                profile_id=environment.get("id"),
                saved_account_index=saved.get("index"),
                profile_ready=bool(saved.get("profile_ready")),
            )
            return True
        finally:
            try:
                self.panel.request("/api/phone-login/stop", method="POST")
            except Exception:
                pass

    def handle_login_error(self, account, status, environment):
        error_kind = status.get("error_kind") or "login_error"
        self.emit(
            account,
            "failed",
            profile_id=environment.get("id"),
            error_kind=error_kind,
            message=status.get("message"),
        )
        if error_kind == "risk_control":
            retry = int(status.get("retry_after_seconds") or self.args.failure_delay)
            time.sleep(min(retry + random.randint(1, 10), self.args.max_cooldown_wait))
        return False

    def run(self, accounts):
        success = 0
        failed = 0
        for position, account in enumerate(accounts):
            try:
                if self.run_account(account):
                    success += 1
                else:
                    failed += 1
            except Exception as error:
                failed += 1
                self.emit(account, "error", error_kind=type(error).__name__, message=str(error))
                try:
                    self.panel.request("/api/phone-login/stop", method="POST")
                except Exception:
                    pass
                time.sleep(self.args.failure_delay)

            if position + 1 < len(accounts):
                delay = random.randint(self.args.interval_min, self.args.interval_max)
                time.sleep(delay)
        return {"total": len(accounts), "success": success, "failed": failed}


def load_accounts(args):
    if args.account_provider_url:
        provider = JsonClient(
            args.account_provider_url,
            token=os.environ.get("ACCOUNT_PROVIDER_TOKEN", ""),
            timeout=args.request_timeout,
        )
        payload = provider.request("")
        accounts = payload.get("accounts") if isinstance(payload, dict) else payload
    else:
        with open(args.accounts_file, "r", encoding="utf-8") as handle:
            accounts = json.load(handle)
    if not isinstance(accounts, list):
        raise ValueError("账号来源必须返回 JSON 数组或 {accounts: [...]} 对象")
    return accounts[:args.max_accounts] if args.max_accounts else accounts


def parse_args():
    parser = argparse.ArgumentParser(description="顺序执行 WorkBuddy 独立环境登录")
    parser.add_argument("--panel-url", default=os.environ.get("PANEL_URL", "http://localhost:8092"))
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--accounts-file")
    source.add_argument("--account-provider-url", default=os.environ.get("ACCOUNT_PROVIDER_URL"))
    parser.add_argument("--otp-provider-url", default=os.environ.get("OTP_PROVIDER_URL"))
    parser.add_argument("--report", default=f"batch-login-report-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
    parser.add_argument("--max-accounts", type=int, default=0)
    parser.add_argument("--interval-min", type=int, default=35)
    parser.add_argument("--interval-max", type=int, default=75)
    parser.add_argument("--poll-interval", type=float, default=1.5)
    parser.add_argument("--otp-poll-interval", type=float, default=2.0)
    parser.add_argument("--request-timeout", type=int, default=20)
    parser.add_argument("--navigation-timeout", type=int, default=60)
    parser.add_argument("--otp-timeout", type=int, default=180)
    parser.add_argument("--login-timeout", type=int, default=90)
    parser.add_argument("--failure-delay", type=int, default=30)
    parser.add_argument("--max-cooldown-wait", type=int, default=1800)
    args = parser.parse_args()
    if args.interval_min < 0 or args.interval_max < args.interval_min:
        parser.error("interval range is invalid")
    return args


def main():
    args = parse_args()
    accounts = load_accounts(args)
    summary = BatchRunner(args).run(accounts)
    print(json.dumps({"summary": summary}, ensure_ascii=False))
    return 0 if summary["failed"] == 0 else 2


if __name__ == "__main__":
    sys.exit(main())
