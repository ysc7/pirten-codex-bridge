#!/usr/bin/env python3
"""Pirten account login helper for pirten-codex-bridge.

Reads JSON from stdin: {"email": "...", "password": "...", "totp_code": ""}
Prints one JSON line:
  {"ok": true, "keys": [{"id":..., "name":..., "key":"sk-...", "tail":"..."}], "user": {...}, "refresh_token": "..."}
  or {"ok": false, "error": "...", "need_2fa": true}
Passwords are never logged or written to disk.
"""
import json
import sys
import time

try:
    from curl_cffi import requests as cf_requests
except Exception as e:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "curl_cffi 未安装: " + str(e)}, ensure_ascii=False))
    sys.exit(0)

BASE = "https://free.pirten.com"
API = BASE + "/api/v1"
IMPERSONATE = "chrome124"


def fail(msg, **extra):
    out = {"ok": False, "error": str(msg)}
    out.update(extra)
    return out


def unwrap(raw):
    if isinstance(raw, dict) and "data" in raw and isinstance(raw["data"], dict):
        return raw["data"]
    return raw if isinstance(raw, dict) else {}


def err_msg(raw, status=0):
    if isinstance(raw, dict):
        err = raw.get("error")
        if isinstance(err, dict) and err.get("message"):
            return str(err.get("message"))
        if raw.get("message"):
            return str(raw.get("message"))
    return "HTTP " + str(status)


def usable_keys(items):
    out = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        if item.get("status") != "active":
            continue
        key = item.get("key")
        if not isinstance(key, str) or not key or "*" in key or "..." in key:
            continue
        statuses = []
        if isinstance(item.get("group"), dict):
            statuses.append(item["group"].get("status"))
        statuses.append(item.get("group_status"))
        if any(s is not None and s != "active" for s in statuses):
            continue
        try:
            quota = float(item.get("quota") or 0)
            used = float(item.get("quota_used") or 0)
            if quota > 0 and used >= quota:
                continue
        except Exception:
            pass
        exp = item.get("expires_at")
        if exp:
            try:
                # tolerate ISO strings; if parsing fails, keep key
                from datetime import datetime
                s = str(exp).replace("Z", "+00:00")
                if datetime.fromisoformat(s).timestamp() <= time.time():
                    continue
            except Exception:
                pass
        out.append({
            "id": item.get("id"),
            "name": item.get("name") or "",
            "key": key,
            "tail": key[-4:],
        })
    return out


def main():
    try:
        raw_in = sys.stdin.read()
        payload = json.loads(raw_in) if raw_in.strip() else {}
    except Exception as e:
        print(json.dumps(fail("输入解析失败: " + str(e)), ensure_ascii=False))
        return

    email = str(payload.get("email") or "").strip()
    password = str(payload.get("password") or "")
    totp_code = str(payload.get("totp_code") or "").strip()
    if not email or not password:
        print(json.dumps(fail("请填写邮箱和密码"), ensure_ascii=False))
        return

    headers = {
        "accept": "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9",
        "origin": BASE,
        "referer": BASE + "/login",
    }
    try:
        s = cf_requests.Session(impersonate=IMPERSONATE, headers=headers, timeout=30)
        r = s.post(API + "/auth/login", json={"email": email, "password": password})
        raw = r.json() if r.content else {}
        data = unwrap(raw)
        if r.status_code >= 400:
            print(json.dumps(fail(err_msg(raw, r.status_code)), ensure_ascii=False))
            return
        # 2FA required?
        temp_token = data.get("temp_token") or (raw.get("temp_token") if isinstance(raw, dict) else "")
        if temp_token:
            if not totp_code:
                print(json.dumps(fail("该账号开启了两步验证，请填写 2FA 验证码后重试", need_2fa=True), ensure_ascii=False))
                return
            r2 = s.post(API + "/auth/login/2fa", json={"temp_token": temp_token, "totp_code": totp_code})
            raw2 = r2.json() if r2.content else {}
            data2 = unwrap(raw2)
            if r2.status_code >= 400:
                print(json.dumps(fail(err_msg(raw2, r2.status_code)), ensure_ascii=False))
                return
            data = data2
            raw = raw2

        access = data.get("access_token") or data.get("token") or data.get("accessToken") or ""
        refresh = data.get("refresh_token") or ""
        user = data.get("user") if isinstance(data.get("user"), dict) else {}
        if not access:
            print(json.dumps(fail("登录未返回 access_token"), ensure_ascii=False))
            return

        s.headers["authorization"] = "Bearer " + access
        kr = s.get(API + "/keys?page=1&page_size=100")
        kraw = kr.json() if kr.content else {}
        if kr.status_code >= 400:
            print(json.dumps(fail("读取 API Key 列表失败: " + err_msg(kraw, kr.status_code)), ensure_ascii=False))
            return
        kdata = unwrap(kraw)
        items = kdata if isinstance(kdata, list) else (kdata.get("items") if isinstance(kdata, dict) else None)
        if not isinstance(items, list):
            items = kraw.get("items") if isinstance(kraw, dict) and isinstance(kraw.get("items"), list) else []
        keys = usable_keys(items)
        if not keys:
            print(json.dumps(fail("该账号没有可用的 API Key（未激活/过期/额度用完/分组不可用）"), ensure_ascii=False))
            return
        print(json.dumps({
            "ok": True,
            "keys": keys,
            "user": {"id": user.get("id"), "email": user.get("email") or email},
            "refresh_token": refresh,
        }, ensure_ascii=False))
    except Exception as e:
        print(json.dumps(fail("请求失败: " + str(e)), ensure_ascii=False))


if __name__ == "__main__":
    main()
