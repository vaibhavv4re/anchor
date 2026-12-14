const TOKEN_KEY = "anchor_sync_token";
const ALLOWED_ROLES = new Set(["role-manager", "role-admin", "role-owner", "role-superadmin"]);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

const state = {
  token: sessionStorage.getItem(TOKEN_KEY) || "",
  status: null,
  es: null,
  refreshTimer: null
};

function toast(msg, ms = 2800) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

function setConn(ok, text) {
  const el = $("conn-pill");
  el.textContent = `● ${text}`;
  el.classList.toggle("off", !ok);
}

function relativeTime(iso) {
  if (!iso) return "Never";
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) showLogin();
    throw new Error(data.error || `HTTP_${res.status}`);
  }
  return data;
}

function showLogin(errMsg = "") {
  sessionStorage.removeItem(TOKEN_KEY);
  state.token = "";
  if (state.es) { state.es.close(); state.es = null; }
  $("login-view").hidden = false;
  $("main-view").hidden = true;
  $("btn-logout").hidden = true;
  $("login-err").textContent = errMsg;
  setConn(false, "Signed out");
}

function showMain() {
  $("login-view").hidden = true;
  $("main-view").hidden = false;
  $("btn-logout").hidden = false;
}

function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => { loadStatus().catch(() => {}); }, 200);
}

function connectSse() {
  if (state.es) state.es.close();
  if (!state.token) return;
  const es = new EventSource(`/api/events/stream?token=${encodeURIComponent(state.token)}`);
  state.es = es;
  es.addEventListener("connected", () => setConn(true, "Live LAN"));
  es.addEventListener("SYNC_UPDATED", scheduleRefresh);
  es.onerror = () => setConn(false, "Reconnecting");
}

async function loadStatus() {
  const data = await api("/api/sync/status");
  state.status = data;
  render();
}

function render() {
  const s = state.status;
  if (!s) return;

  const enEl = $("kpi-enabled");
  enEl.textContent = s.syncInProgress ? "SYNCING..." : (s.enabled ? "ENABLED" : "DISABLED");
  enEl.className = `kpi-val ${s.syncInProgress ? "warn" : (s.enabled ? "ok" : "warn")}`;
  $("kpi-interval").textContent = s.enabled
    ? `Auto-sync every ${s.intervalSeconds}s (standalone worker)`
    : "Set SYNC_ENABLED=true in server/sync.env";

  $("kpi-last").textContent = relativeTime(s.lastSyncedAt);
  $("kpi-last-abs").textContent = s.lastSyncedAt ? new Date(s.lastSyncedAt).toLocaleString() : "No sync completed yet";

  const pendEl = $("kpi-pending");
  pendEl.textContent = String(s.pendingRows);
  pendEl.className = `kpi-val ${s.pendingRows > 0 ? "warn" : "ok"}`;
  $("kpi-pending-sub").textContent = `Across ${s.totalTables} replica tables`;

  const hEl = $("kpi-health");
  if (!s.configured) {
    hEl.textContent = "NOT CONFIGURED";
    hEl.className = "kpi-val err";
  } else if (s.errorCount > 0) {
    hEl.textContent = `${s.errorCount} ERROR${s.errorCount === 1 ? "" : "S"}`;
    hEl.className = "kpi-val err";
  } else {
    hEl.textContent = "HEALTHY";
    hEl.className = "kpi-val ok";
  }
  $("kpi-target").textContent = s.targetHost || "Missing SYNC_SUPABASE_URL";

  const banner = $("error-banner");
  if (!s.configured) {
    banner.hidden = false;
    banner.textContent = "Cloud sync is not configured. Check SYNC_SUPABASE_URL and SYNC_SUPABASE_SECRET_KEY in server/sync.env.";
  } else if (s.errorCount > 0) {
    const firstErr = (s.tables || []).find((t) => t.lastError);
    banner.hidden = false;
    banner.textContent = `${s.errorCount} table(s) failed to sync. Latest: ${firstErr?.table}: ${firstErr?.lastError}`;
  } else {
    banner.hidden = true;
  }

  $("btn-sync-now").disabled = !s.configured || s.syncInProgress;
  $("btn-sync-full").disabled = !s.configured || s.syncInProgress;

  const hideEmpty = $("chk-hide-empty").checked;
  const rows = (s.tables || []).filter((t) => !hideEmpty || t.status !== "EMPTY");
  const tb = $("tables-tbody");
  if (!rows.length) {
    tb.innerHTML = `<tr><td colspan="8" class="muted">No tables to display.</td></tr>`;
    return;
  }
  tb.innerHTML = rows.map((t) => `
    <tr>
      <td><span class="pill st-${esc(t.status)}">${esc(t.status)}</span></td>
      <td><code>${esc(t.table)}</code></td>
      <td>${t.localCount}</td>
      <td><strong>${t.pendingCount}</strong></td>
      <td>${t.lastRowCount}</td>
      <td>${t.totalSynced}</td>
      <td class="muted">${t.lastSyncedAt ? esc(new Date(t.lastSyncedAt).toLocaleString()) : "—"}</td>
      <td class="muted">${esc(t.lastError || "—")}</td>
    </tr>
  `).join("");
}

async function triggerSync(full = false) {
  $("btn-sync-now").disabled = true;
  $("btn-sync-full").disabled = true;
  try {
    const res = await api("/api/sync/run", { method: "POST", body: JSON.stringify({ full }) });
    const sum = res.summary || {};
    toast(`Synced ${sum.rowsSynced || 0} row(s) across ${sum.tablesSynced || 0} table(s)${sum.errors?.length ? ` · ${sum.errors.length} error(s)` : ""}`);
    await loadStatus();
  } catch (err) {
    toast(`Sync failed: ${err.message}`);
    await loadStatus().catch(() => {});
  }
}

function bindEvents() {
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pin = $("pin-input").value.trim();
    $("pin-input").value = "";
    try {
      const res = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ pin }) });
      const role = String(res.staff?.roleId || "").toLowerCase();
      if (!ALLOWED_ROLES.has(role)) {
        await fetch("/api/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${res.token}` } }).catch(() => {});
        $("login-err").textContent = "Manager, Admin, or Owner PIN required.";
        return;
      }
      state.token = res.token;
      sessionStorage.setItem(TOKEN_KEY, state.token);
      showMain();
      await loadStatus();
      connectSse();
    } catch (err) {
      $("login-err").textContent = err.message === "INVALID_CREDENTIALS" ? "Invalid PIN." : err.message;
    }
  });

  $("btn-logout").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    showLogin();
  });
  $("btn-refresh").addEventListener("click", () => loadStatus().catch((e) => toast(e.message)));
  $("chk-hide-empty").addEventListener("change", render);
  $("btn-sync-now").addEventListener("click", () => triggerSync(false));
  $("btn-sync-full").addEventListener("click", () => triggerSync(true));
}

async function boot() {
  bindEvents();
  if (state.token) {
    try {
      const me = await api("/api/me");
      if (!ALLOWED_ROLES.has(String(me.staff?.roleId || "").toLowerCase())) {
        showLogin("Manager, Admin, or Owner PIN required.");
        return;
      }
      showMain();
      await loadStatus();
      connectSse();
      return;
    } catch {
      sessionStorage.removeItem(TOKEN_KEY);
      state.token = "";
    }
  }
  showLogin();
}

boot();
