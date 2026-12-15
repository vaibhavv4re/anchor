const TOKEN_KEY = "anchor_logs_token";
const ALLOWED_ROLES = new Set(["role-admin", "role-superadmin"]);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

const state = {
  token: sessionStorage.getItem(TOKEN_KEY) || "",
  entries: [],
  selected: null,
  timer: null
};

function toast(msg, ms = 2600) {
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

async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) showLogin(res.status === 403 ? "Admin or Superadmin PIN required." : "");
    throw new Error(data.error || `HTTP_${res.status}`);
  }
  return data;
}

function showLogin(errMsg = "") {
  sessionStorage.removeItem(TOKEN_KEY);
  state.token = "";
  clearInterval(state.timer);
  state.timer = null;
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
  setConn(true, "Admin Connected");
}

function renderDetail(entry) {
  state.selected = entry;
  if (!entry) {
    $("detail-card").hidden = true;
    return;
  }
  $("detail-card").hidden = false;
  $("detail-title").textContent = `${entry.level} · ${entry.source} · ${entry.code} (${new Date(entry.timestamp).toLocaleString()})`;
  $("detail-pre").textContent = JSON.stringify(entry, null, 2);
}

function render(data) {
  const stats = data.stats || {};
  state.entries = Array.isArray(data.entries) ? data.entries : [];
  $("kpi-total").textContent = String(stats.total ?? 0);
  $("kpi-ring-cap").textContent = `Ring buffer: ${stats.ringMax || 500} max`;
  $("kpi-errors").textContent = String(stats.errors ?? 0);
  $("kpi-warns").textContent = String(stats.warns ?? 0);
  $("kpi-disk").textContent = stats.diskEnabled ? "ACTIVE" : "RING ONLY";
  $("kpi-dir").textContent = stats.logDir || "—";

  const tbody = $("logs-tbody");
  if (!state.entries.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted center">No matching error or warning events recorded.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.entries.map((e, idx) => {
    const badgeCls = e.level === "ERROR" ? "err" : "pend";
    const route = e.path ? `${e.method ? e.method + " " : ""}${e.path}${e.status ? " (" + e.status + ")" : ""}` : e.code;
    return `<tr data-idx="${idx}" style="cursor:pointer;">
      <td class="muted">${esc(new Date(e.timestamp).toLocaleString())}</td>
      <td><span class="pill ${badgeCls}">${esc(e.level)}</span></td>
      <td><code>${esc(e.source)}</code></td>
      <td><code>${esc(route)}</code></td>
      <td>${esc(e.message)}</td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll("tr[data-idx]").forEach(tr => {
    tr.addEventListener("click", () => {
      const entry = state.entries[Number(tr.dataset.idx)];
      if (entry) renderDetail(entry);
    });
  });
}

async function refresh() {
  try {
    const params = new URLSearchParams({
      level: $("flt-level").value || "ALL",
      source: $("flt-source").value || "ALL",
      q: $("flt-search").value || "",
      limit: "200"
    });
    const data = await api(`/api/admin/logs?${params.toString()}`);
    render(data);
  } catch (err) {
    toast(`Load failed: ${err.message}`);
  }
}

function startPolling() {
  clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (state.token) refresh();
  }, 5000);
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-err").textContent = "";
  const pin = $("pin-input").value.trim();
  if (!pin) return;
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "INVALID_PIN");
    const role = String(data.staff?.role_id || data.staff?.roleId || "").toLowerCase();
    if (!ALLOWED_ROLES.has(role)) throw new Error("Admin or Superadmin PIN required");
    state.token = data.token;
    sessionStorage.setItem(TOKEN_KEY, state.token);
    $("pin-input").value = "";
    showMain();
    await refresh();
    startPolling();
  } catch (err) {
    $("login-err").textContent = err.message;
  }
});

$("btn-logout").addEventListener("click", () => showLogin());
$("btn-refresh").addEventListener("click", () => refresh());
$("flt-level").addEventListener("change", () => refresh());
$("flt-source").addEventListener("change", () => refresh());
$("flt-search").addEventListener("input", () => refresh());
$("btn-close-detail").addEventListener("click", () => renderDetail(null));

$("btn-copy-json").addEventListener("click", async () => {
  if (!state.selected) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(state.selected, null, 2));
    toast("Copied debug JSON to clipboard");
  } catch {
    toast("Clipboard copy unavailable");
  }
});

$("btn-download").addEventListener("click", () => {
  const lines = state.entries.map(e => JSON.stringify(e)).join("\n");
  const blob = new Blob([lines + "\n"], { type: "application/x-ndjson" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `anchor-logs-${new Date().toISOString().slice(0, 10)}.jsonl`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$("btn-clear").addEventListener("click", async () => {
  try {
    await api("/api/admin/logs", { method: "DELETE" });
    renderDetail(null);
    await refresh();
    toast("In-memory log buffer cleared");
  } catch (err) {
    toast(`Clear failed: ${err.message}`);
  }
});

if (state.token) {
  showMain();
  refresh();
  startPolling();
} else {
  showLogin();
}
