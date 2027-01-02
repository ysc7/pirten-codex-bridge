#!/usr/bin/env python3
"""Pirten account login helper for pirten-codex-bridge.

Reads JSON from stdin, either:
  {"email": "...", "password": "...", "totp_code": ""}
or:
  {"auth_token": "eyJ...", "refresh_token": "rt_..."}
Prints one JSON line:
  {"ok": true, "keys": [{"id":..., "name":..., "key":"sk-...", "tail":"..."}], "user": {...}, "refresh_token": "..."}
  or {"ok": false, "error": "...", "need_2fa": true}
Passwords/tokens are never logged or written to disk.
"""
import json
import sys
import time
from datetime import datetime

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


def email_from_jwt(token):
    try:
        import base64
        parts = str(token).split(".")
        if len(parts) < 2:
            return ""
        pad = "=" * ((4 - len(parts[1]) % 4) % 4)
        data = json.loads(base64.urlsafe_b64decode(parts[1] + pad).decode("utf-8", "ignore"))
        return str(data.get("email") or "")
    except Exception:
        return ""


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


def fetch_keys(session):
    kr = session.get(API + "/keys?page=1&page_size=100")
    kraw = kr.json() if kr.content else {}
    if kr.status_code >= 400:
        return None, err_msg(kraw, kr.status_code), kr.status_code
    kdata = unwrap(kraw)
    items = kdata if isinstance(kdata, list) else (kdata.get("items") if isinstance(kdata, dict) else None)
    if not isinstance(items, list):
        items = kraw.get("items") if isinstance(kraw, dict) and isinstance(kraw.get("items"), list) else []
    keys = usable_keys(items)
    if not keys:
        return None, "该账号没有可用的 API Key（未激活/过期/额度用完/分组不可用）", kr.status_code
    return keys, "", kr.status_code


def refresh_session(session, refresh_token):
    r = session.post(API + "/auth/refresh", json={"refresh_token": refresh_token})
    raw = r.json() if r.content else {}
    data = unwrap(raw)
    if r.status_code >= 400:
        return None, None, err_msg(raw, r.status_code)
    access = data.get("access_token") or data.get("token") or data.get("accessToken") or ""
    next_refresh = data.get("refresh_token") or refresh_token
    if not access:
        return None, None, "refresh 未返回 access_token"
    return access, next_refresh, ""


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
    auth_token = str(payload.get("auth_token") or "").strip().strip('"').strip("'")
    refresh_token = str(payload.get("refresh_token") or "").strip().strip('"').strip("'")
    user_agent = str(payload.get("user_agent") or "").strip().strip('"').strip("'")
    # 防止把 refresh_token 填到 auth_token 栏（或反过来）
    if auth_token.startswith("rt_") and not refresh_token:
        refresh_token, auth_token = auth_token, ""
    if refresh_token.startswith("eyJ") and not auth_token:
        auth_token, refresh_token = refresh_token, ""

    if not auth_token and not refresh_token and (not email or not password):
        print(json.dumps(fail("请填写 auth_token 或 refresh_token，或邮箱+密码"), ensure_ascii=False))
        return

    headers = {
        "accept": "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9",
        "origin": BASE,
        "referer": BASE + "/login",
    }
    if user_agent:
        headers["user-agent"] = user_agent
    try:
        s = cf_requests.Session(impersonate=IMPERSONATE, headers=headers, timeout=30)
        user = {}
        access = auth_token
        next_refresh = refresh_token

        # 0) Dashboard mode: fetch account, keys, quality
        if payload.get("dashboard"):
            if not auth_token:
                print(json.dumps(fail("缺少 auth_token"), ensure_ascii=False))
                return
            s.headers["authorization"] = "Bearer " + auth_token
            me_r = s.get(API + "/auth/me")
            me_raw = me_r.json() if me_r.content else {}
            if me_r.status_code >= 400:
                hint = "（请填写与登录浏览器一致的 User-Agent）" if "SESSION_BINDING" in str(me_raw) or "fingerprint" in str(me_raw).lower() else ""
                print(json.dumps(fail(err_msg(me_raw, me_r.status_code) + hint), ensure_ascii=False))
                return
            me = unwrap(me_raw)
            kr = s.get(API + "/keys?page=1&page_size=100")
            kraw = kr.json() if kr.content else {}
            if kr.status_code >= 400:
                print(json.dumps(fail("读取 Key 列表失败: " + err_msg(kraw, kr.status_code)), ensure_ascii=False))
                return
            kdata = unwrap(kraw)
            items = kdata if isinstance(kdata, list) else (kdata.get("items") if isinstance(kdata, dict) else None)
            if not isinstance(items, list):
                items = kraw.get("items") if isinstance(kraw, dict) and isinstance(kraw.get("items"), list) else []
            keys_all = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                key = str(item.get("key") or "")
                keys_all.append({
                    "id": item.get("id"),
                    "name": item.get("name") or "",
                    "key": key,
                    "tail": key[-4:] if key else "",
                    "status": item.get("status"),
                    "group_id": item.get("group_id"),
                    "quota": item.get("quota"),
                    "quota_used": item.get("quota_used"),
                    "expires_at": item.get("expires_at"),
                })
            qr = s.get(BASE + "/contribute/quality")
            qraw = qr.json() if qr.content else {}
            qout = {}
            if qr.status_code < 400 and isinstance(qraw, dict):
                qout = {
                    "quota": qraw.get("quota"),
                    "personal_4q": qraw.get("personal_4q"),
                    "summary": qraw.get("summary"),
                    "recent": [
                        {k: r.get(k) for k in ("judged_at", "recorded_at", "verdict", "user_turns", "assistant_turns", "reason_code", "reason_label", "reason_hint", "adoption", "deadline")}
                        for r in (qraw.get("recent") or []) if isinstance(r, dict)
                    ],
                    "retractable": [
                        {k: r.get(k) for k in ("judged_at", "recorded_at", "verdict", "user_turns", "assistant_turns", "reason_code", "reason_label", "reason_hint", "adoption", "deadline")}
                        for r in (qraw.get("retractable") or []) if isinstance(r, dict)
                    ],
                }
            account = {k: me.get(k) for k in ("id", "email", "username", "role", "balance", "frozen_balance", "concurrency", "status", "allowed_groups", "last_active_at", "created_at")}
            print(json.dumps({"ok": True, "account": account, "keys": keys_all, "quality": qout, "fetched_at": int(time.time() * 1000)}, ensure_ascii=False))
            return

        # 1) Token mode: use auth_token directly; refresh if expired and refresh_token exists
        if auth_token or refresh_token:
            if access:
                s.headers["authorization"] = "Bearer " + access
                keys, err, status = fetch_keys(s)
                if keys:
                    user = {"email": email_from_jwt(access)}
                    print(json.dumps({"ok": True, "keys": keys, "user": user, "refresh_token": next_refresh}, ensure_ascii=False))
                    return
                # try refresh if auth_token failed
                if status in (401, 403) and refresh_token:
                    new_access, next_refresh, rerr = refresh_session(s, refresh_token)
                    if new_access:
                        access = new_access
                        s.headers["authorization"] = "Bearer " + access
                        keys, err, status = fetch_keys(s)
                        if keys:
                            user = {"email": email_from_jwt(access)}
                            print(json.dumps({"ok": True, "keys": keys, "user": user, "refresh_token": next_refresh}, ensure_ascii=False))
                            return
                    else:
                        print(json.dumps(fail(f"auth_token 请求失败（{err}），refresh_token 刷新失败（{rerr}）"), ensure_ascii=False))
                        return
                print(json.dumps(fail("读取 API Key 失败: " + err), ensure_ascii=False))
                return
            # only refresh_token provided
            new_access, next_refresh, rerr = refresh_session(s, refresh_token)
            if not new_access:
                print(json.dumps(fail("refresh_token 刷新失败: " + rerr), ensure_ascii=False))
                return
            s.headers["authorization"] = "Bearer " + new_access
            keys, err, status = fetch_keys(s)
            if not keys:
                print(json.dumps(fail("读取 API Key 失败: " + err), ensure_ascii=False))
                return
            print(json.dumps({"ok": True, "keys": keys, "user": user, "refresh_token": next_refresh}, ensure_ascii=False))
            return

        # 2) Email/password mode (may require Turnstile)
        r = s.post(API + "/auth/login", json={"email": email, "password": password})
        raw = r.json() if r.content else {}
        data = unwrap(raw)
        if r.status_code >= 400:
            print(json.dumps(fail(err_msg(raw, r.status_code)), ensure_ascii=False))
            return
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
        next_refresh = data.get("refresh_token") or ""
        user = data.get("user") if isinstance(data.get("user"), dict) else {}
        if not access:
            print(json.dumps(fail("登录未返回 access_token"), ensure_ascii=False))
            return
        s.headers["authorization"] = "Bearer " + access
        keys, err, status = fetch_keys(s)
        if not keys:
            hint = "（请填写与登录浏览器一致的 User-Agent）" if "SESSION_BINDING" in str(err) or "fingerprint" in str(err).lower() else ""
            print(json.dumps(fail("读取 API Key 列表失败: " + err + hint), ensure_ascii=False))
            return
        print(json.dumps({"ok": True, "keys": keys, "user": {"id": user.get("id"), "email": user.get("email") or email}, "refresh_token": next_refresh}, ensure_ascii=False))
    except Exception as e:
        print(json.dumps(fail("请求失败: " + str(e)), ensure_ascii=False))


if __name__ == "__main__":
    main()
