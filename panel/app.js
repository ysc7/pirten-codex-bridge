(async () => {
  await magpie.ready;
  const app = document.getElementById("app");
  const msg = document.getElementById("msg");
  const tokenEl = document.getElementById("token");
  const uaEl = document.getElementById("ua");
  let opts = {};
  try { opts = (await magpie.options.get()) || {}; } catch { opts = {}; }
  if (opts.dashboard_user_agent) uaEl.value = opts.dashboard_user_agent;

  const say = (t, err = false) => {
    msg.hidden = !t;
    msg.textContent = t || "";
    msg.className = "msg" + (err ? " err" : "");
  };
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const card = (title) => {
    const c = el("div", "card");
    if (title) c.appendChild(el("h3", "", title));
    return c;
  };
  const kv = (k, v) => {
    const wrap = el("div", "kv");
    wrap.appendChild(el("span", "k", k));
    wrap.appendChild(el("span", "", v === undefined || v === null || v === "" ? "—" : String(v)));
    return wrap;
  };

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      say("已复制 Key");
    } catch {
      prompt("复制 Key", text);
    }
  }

  function renderAccount(d, label) {
    const a = d.account || {};
    const ac = card(label || (a.email || "账号"));
    ac.appendChild(kv("邮箱", a.email));
    ac.appendChild(kv("用户名", a.username));
    ac.appendChild(kv("余额", a.balance));
    ac.appendChild(kv("并发", a.concurrency));
    ac.appendChild(kv("状态", a.status));
    ac.appendChild(kv("最后活跃", a.last_active_at));
    app.appendChild(ac);

    const kc = card("API Keys");
    const keys = Array.isArray(d.keys) ? d.keys : [];
    if (!keys.length) kc.appendChild(el("div", "empty", "没有 Key"));
    for (const k of keys) {
      const row = el("div", "keyrow");
      row.appendChild(el("span", "name", k.name || "未命名"));
      const badge = el("span", "badge" + (k.status === "active" ? "" : " warn"), k.status || "unknown");
      row.appendChild(badge);
      const keyText = el("span", "key", "sk-…" + (k.tail || ""));
      row.appendChild(keyText);
      let shown = false;
      const showBtn = el("button", "", "显示");
      showBtn.type = "button";
      showBtn.onclick = () => {
        shown = !shown;
        keyText.textContent = shown ? k.key : "sk-…" + (k.tail || "");
        showBtn.textContent = shown ? "隐藏" : "显示";
      };
      const copyBtn = el("button", "", "复制");
      copyBtn.type = "button";
      copyBtn.onclick = () => copyText(k.key || "");
      row.appendChild(showBtn);
      row.appendChild(copyBtn);
      kc.appendChild(row);
    }
    app.appendChild(kc);

    const q = d.quality || {};
    const s = q.summary || {};
    const qt = s.quality_tier || {};
    const qc = card("平台质量");
    qc.appendChild(el("div", "quality-big", (qt.pass_rate_pct ?? "—") + "% 通过率"));
    qc.appendChild(kv("合格 / 已判", (qt.passed ?? "—") + " / " + (qt.judged ?? "—")));
    qc.appendChild(kv("档位", (qt.tier || "—") + " · " + (qt.compute || "—")));
    qc.appendChild(kv("并发", qt.concurrency ?? "—"));
    qc.appendChild(kv("额度状态", (q.quota && q.quota.status) || "—"));
    const recent = Array.isArray(q.recent) ? q.recent : [];
    if (recent.length) {
      const rbox = el("div", "recent");
      for (const r of recent) {
        const line = el("div", "rec");
        const v = r.verdict || "unknown";
        line.appendChild(el("span", "badge" + (v === "pass" ? "" : v === "fail" ? " err" : " warn"), v));
        line.appendChild(document.createTextNode(" " + (r.user_turns ?? "?") + " 用户 · " + (r.assistant_turns ?? "?") + " 助手"));
        if (r.reason_label) line.appendChild(document.createTextNode(" · " + r.reason_label));
        if (r.judged_at || r.recorded_at) line.appendChild(document.createTextNode(" · " + (r.judged_at || r.recorded_at)));
        rbox.appendChild(line);
      }
      qc.appendChild(rbox);
    }
    app.appendChild(qc);
  }

  function render() {
    app.textContent = "";
    const d = window.__PIRTEN_DASHBOARD__;
    if (!d) {
      app.appendChild(el("div", "empty", "还没有看板数据。请在上方填写 auth_token 和 User-Agent 后保存，等 host 重启后点刷新。"));
      return;
    }
    if (!d.ok) {
      const c = card("读取失败");
      c.appendChild(el("div", "msg err", d.error || "未知错误"));
      app.appendChild(c);
      return;
    }
    const accounts = Array.isArray(d.accounts) ? d.accounts : [d];
    for (const acc of accounts) renderAccount(acc, (acc.account && acc.account.email) || acc.account_key || "账号");
  }

  document.getElementById("reload").onclick = () => location.reload();
  document.getElementById("save").onclick = async () => {
    const token = tokenEl.value.trim();
    const ua = uaEl.value.trim();
    const next = { ...opts };
    if (token) next.dashboard_auth_token = token;
    if (ua) next.dashboard_user_agent = ua;
    try {
      opts = (await magpie.options.set(next)) || next;
      tokenEl.value = "";
      say("已保存，host 重启后点「刷新」");
    } catch (e) {
      say("保存失败：" + ((e && e.message) || String(e)), true);
    }
  };
  render();
})();
