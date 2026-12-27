import { evaluateMenuItemOffer, evaluateCartOffers, getNextOfferBoundary } from "/businessos/platform/offers/offerEngine.js";
// Generate a secure UUID v4 without relying on randomUUID(), which is unavailable
// in some browsers when Captain is served over plain HTTP on a private LAN.
function createUuidV4(cryptoApi = globalThis.crypto) {
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  if (typeof cryptoApi?.getRandomValues !== "function") {
    throw new Error("Secure UUID generation is unavailable in this browser");
  }
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join("-");
}


const TOKEN_KEY = "anchor_captain_token";
const DRAFTS_KEY = "anchor_captain_drafts";
const $ = (id) => document.getElementById(id);

function readDraftMap() {
  try {
    const raw = localStorage.getItem(DRAFTS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
  } catch {
    return {};
  }
}

function buildDraftSubmissionSignature(sessionId, draft, orderNote = "") {
  return JSON.stringify({
    sessionId: String(sessionId || ""),
    notes: String(orderNote || "").trim(),
    items: (Array.isArray(draft) ? draft : []).map((d) => ({
      itemCode: String(d.itemCode || ""),
      variantId: d.variantId || null,
      quantity: Number(d.quantity),
      notes: String(d.notes || "").trim()
    }))
  });
}

function loadDraftStateForSession(sessionId) {
  if (!sessionId) return { items: [], orderNote: "", operationId: null, payloadSignature: null };
  const map = readDraftMap();
  const entry = map[String(sessionId)];
  if (Array.isArray(entry)) {
    return { items: entry.map((d) => ({ ...d })), orderNote: "", operationId: null, payloadSignature: null };
  }
  if (entry && typeof entry === "object") {
    return {
      items: Array.isArray(entry.items) ? entry.items.map((d) => ({ ...d })) : [],
      orderNote: typeof entry.orderNote === "string" ? entry.orderNote : "",
      operationId: typeof entry.operationId === "string" && entry.operationId ? entry.operationId : null,
      payloadSignature: typeof entry.payloadSignature === "string" && entry.payloadSignature ? entry.payloadSignature : null
    };
  }
  return { items: [], orderNote: "", operationId: null, payloadSignature: null };
}

function saveDraftForSession(sessionId, draft, orderNote = "", opMeta = null) {
  if (!sessionId) return;
  const map = readDraftMap();
  const cleanNote = String(orderNote || "").trim();
  const sig = buildDraftSubmissionSignature(sessionId, draft, orderNote);
  const existing = map[String(sessionId)];
  let operationId = null;
  let payloadSignature = null;
  if (opMeta && opMeta.operationId && opMeta.payloadSignature === sig) {
    operationId = opMeta.operationId;
    payloadSignature = opMeta.payloadSignature;
  } else if (existing && typeof existing === "object" && existing.operationId && existing.payloadSignature === sig) {
    operationId = existing.operationId;
    payloadSignature = existing.payloadSignature;
  }
  state.draftOperationId = operationId;
  state.draftPayloadSignature = payloadSignature;
  if ((Array.isArray(draft) && draft.length > 0) || cleanNote) {
    map[String(sessionId)] = { items: Array.isArray(draft) ? draft : [], orderNote: orderNote || "", operationId, payloadSignature };
  } else {
    delete map[String(sessionId)];
  }
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(map));
  } catch {}
}

function clearDraftForSession(sessionId) {
  state.draft = [];
  state.orderNote = "";
  state.draftOperationId = null;
  state.draftPayloadSignature = null;
  if (!sessionId) return;
  const map = readDraftMap();
  if (Object.prototype.hasOwnProperty.call(map, String(sessionId))) {
    delete map[String(sessionId)];
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(map));
    } catch {}
  }
}

function applyLoadedDraft(sessionId) {
  const loaded = loadDraftStateForSession(sessionId);
  state.draft = loaded.items;
  state.orderNote = loaded.orderNote;
  state.draftOperationId = loaded.operationId;
  state.draftPayloadSignature = loaded.payloadSignature;
}

const state = {
  token: sessionStorage.getItem(TOKEN_KEY) || "",
  staff: null,
  pin: "",
  tab: "floor",
  areaId: "ALL",
  diet: "ALL",
  category: "ALL",
  search: "",
  areas: [],
  tables: [],
  sessions: [],
  menu: [],
  offers: [],
  orders: [],
  tickets: [],
  selectedTableId: null,
  selectedSessionId: null,
  seatTargetTable: null,
  pendingLineAction: null,
  noteTargetKey: null,
  draft: [], // [{ key, itemCode, itemName, variantId, variantName, price, quantity, notes }]
  orderNote: "",
  draftOperationId: null,
  draftPayloadSignature: null,
  es: null,
  refreshTimer: null,
  offerBoundaryTimer: null,
  wakeLock: null
};

const money = (n) => `₹${Number(n || 0).toFixed(2)}`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

function toast(msg, ms = 2400) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

let captainPendingRequests = 0;
function setCaptainActivity(active) {
  captainPendingRequests = Math.max(0, captainPendingRequests + (active ? 1 : -1));
  const el = $("cap-activity");
  if (el) {
    el.hidden = captainPendingRequests === 0;
    el.textContent = captainPendingRequests ? "Working…" : "";
  }
}
async function api(path, opts = {}) {
  setCaptainActivity(true);
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  try {
    const res = await fetch(path, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) handleUnauthorized();
      throw new Error(data.error || `HTTP_${res.status}`);
    }
    return data;
  } finally {
    setCaptainActivity(false);
  }
}

function handleUnauthorized() {
  sessionStorage.removeItem(TOKEN_KEY);
  state.token = "";
  state.staff = null;
  if (state.es) { state.es.close(); state.es = null; }
  showAuth();
}

async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator && document.visibilityState === "visible" && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request("screen");
      state.wakeLock.addEventListener("release", () => { state.wakeLock = null; });
    }
  } catch { /* ignore if unsupported or battery saver blocks */ }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.staff) requestWakeLock();
});

/* ---------------- PIN PAD AUTH ---------------- */
function renderPinPad() {
  const pad = $("pin-pad");
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "CLR", "0", "GO"];
  pad.innerHTML = keys.map((k) => {
    const label = k === "CLR" ? "⌫" : k === "GO" ? "✓" : k;
    return `<button type="button" class="pin-key" data-key="${k}">${label}</button>`;
  }).join("");
  pad.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-key]");
    if (btn) onPinKey(btn.dataset.key);
  });
  renderPinDots();
}

function renderPinDots() {
  const dots = $("pin-dots");
  const len = 6;
  dots.innerHTML = Array.from({ length: len }, (_, i) =>
    `<span class="pin-dot ${i < state.pin.length ? "filled" : ""}"></span>`
  ).join("");
}

function onPinKey(k) {
  $("login-err").textContent = "";
  if (k === "CLR") {
    state.pin = state.pin.slice(0, -1);
    renderPinDots();
    return;
  }
  if (k === "GO") {
    submitPin();
    return;
  }
  if (state.pin.length < 6) {
    state.pin += k;
    renderPinDots();
  }
}

function isWaiterRole(staff) {
  const r = String(staff?.roleId || staff?.role_id || "").trim().toLowerCase();
  return r === "role-waiter" || r === "waiter";
}

async function rejectNonWaiter(token) {
  if (token) {
    await fetch("/api/auth/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` }
    }).catch(() => {});
  }
  sessionStorage.removeItem(TOKEN_KEY);
  state.token = "";
  state.staff = null;
  state.pin = "";
  renderPinDots();
  showAuth();
  $("login-err").textContent = "Captain tablet is for Waiter PINs only. Please use Desktop (/app).";
}

async function submitPin() {
  if (!state.pin) return;
  try {
    const res = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ pin: state.pin }) });
    if (!isWaiterRole(res.staff)) {
      await rejectNonWaiter(res.token);
      return;
    }
    state.token = res.token;
    state.staff = res.staff;
    state.pin = "";
    sessionStorage.setItem(TOKEN_KEY, state.token);
    renderPinDots();
    await enterWorkspace();
  } catch (err) {
    state.pin = "";
    renderPinDots();
    $("login-err").textContent = err.message === "INVALID_PIN" || err.message === "INVALID_CREDENTIALS"
      ? "Invalid PIN. Try again."
      : err.message;
  }
}

document.addEventListener("keydown", (e) => {
  if ($("cap-login").hidden) return;
  if (/^[0-9]$/.test(e.key)) onPinKey(e.key);
  else if (e.key === "Backspace") onPinKey("CLR");
  else if (e.key === "Enter") onPinKey("GO");
});

function showAuth() {
  $("cap-login").hidden = false;
  $("cap-main").hidden = true;
  $("cap-tabs").hidden = true;
  $("cap-user-bar").hidden = true;
  setConn(false, "Signed out");
}

function setConn(ok, text) {
  const el = $("cap-conn");
  el.textContent = `● ${text}`;
  el.classList.toggle("off", !ok);
}

/* ---------------- WORKSPACE & SSE ---------------- */
async function enterWorkspace() {
  $("cap-login").hidden = true;
  $("cap-main").hidden = false;
  $("cap-tabs").hidden = false;
  $("cap-user-bar").hidden = false;
  $("cap-staff-label").textContent = `${state.staff?.name || "Captain"} (${state.staff?.roleId || ""})`;
  requestWakeLock();
  await refreshAll();
  connectSse();
  switchTab("floor");
}

async function refreshAll() {
  const [floor, menuRes, ordRes, offersRes] = await Promise.all([
    api("/api/floor"),
    api("/api/menu"),
    api("/api/orders"),
    api("/api/offers").catch(() => ({ offers: [] }))
  ]);
  state.areas = floor.areas || [];
  state.tables = floor.tables || [];
  state.sessions = floor.sessions || [];
  state.menu = (menuRes.items || []).filter((i) => i.availability_status !== "ARCHIVED");
  state.offers = Array.isArray(offersRes.offers) ? offersRes.offers : [];
  state.orders = ordRes.orders || [];
  state.tickets = ordRes.tickets || [];

  if (state.selectedTableId) {
    const liveSess = activeSessionForTable(state.selectedTableId);
    state.selectedSessionId = liveSess ? liveSess.id : null;
  }
  scheduleOfferBoundaryRefresh();
  renderAll();
}

// Re-evaluate right when an offer window opens or closes so badges/prices flip live.
function scheduleOfferBoundaryRefresh() {
  if (state.offerBoundaryTimer) {
    clearTimeout(state.offerBoundaryTimer);
    state.offerBoundaryTimer = null;
  }
  try {
    const boundary = getNextOfferBoundary(state.offers, new Date());
    if (!boundary || !Number.isFinite(boundary.timestamp)) return;
    const delay = Math.max(1000, Math.min(boundary.timestamp - Date.now() + 500, 6 * 60 * 60 * 1000));
    state.offerBoundaryTimer = setTimeout(() => { refreshAll().catch(() => {}); }, delay);
  } catch { /* ignore boundary scheduling failures */ }
}

function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => {
    refreshAll().catch(() => {});
  }, 150);
}

function connectSse() {
  if (state.es) state.es.close();
  if (!state.token) return;
  const es = new EventSource(`/api/events/stream?token=${encodeURIComponent(state.token)}`);
  state.es = es;
  const onEvt = () => scheduleRefresh();
  es.addEventListener("connected", () => setConn(true, "Live LAN"));
  for (const type of ["FLOOR_UPDATED", "ORDER_CONFIRMED", "ORDER_UPDATED", "TICKET_UPDATED", "BILL_GENERATED", "SESSION_SETTLED"]) {
    es.addEventListener(type, onEvt);
  }
  es.onerror = () => setConn(false, "Reconnecting");
}

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".cap-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  $("view-floor").hidden = tab !== "floor";
  $("view-pickup").hidden = tab !== "pickup";
  $("view-order").hidden = tab !== "order";
  $("tab-order-btn").hidden = !state.selectedSessionId;
  renderAll();
}

/* ---------------- HELPERS ---------------- */
function activeSessionForTable(tableId) {
  return state.sessions.find((s) => s.table_id === tableId && !["CLOSED", "CANCELLED", "ARCHIVED"].includes(String(s.status || "").toUpperCase())) || null;
}

function areaForTable(table) {
  return state.areas.find((a) => a.id === table?.area_id) || null;
}

function pricingModeForSelectedTable() {
  const table = state.tables.find((t) => t.id === state.selectedTableId);
  const area = areaForTable(table);
  return String(area?.pricing_mode || "AC").toUpperCase();
}

function resolveItemPrice(item, variant = null) {
  const mode = pricingModeForSelectedTable();
  if (variant) {
    const vNonAc = variant.sellingPriceNonAC ?? variant.priceNonAC ?? variant.selling_price_non_ac;
    const vAc = variant.sellingPriceAC ?? variant.priceAC ?? variant.selling_price_ac;
    const vBase = variant.sellingPrice ?? variant.price ?? variant.selling_price;
    if (mode === "NON_AC" && vNonAc != null) return Number(vNonAc);
    if (mode === "AC" && vAc != null) return Number(vAc);
    return Number(vBase ?? item.selling_price ?? 0);
  }
  if (mode === "NON_AC" && item.selling_price_non_ac != null) return Number(item.selling_price_non_ac);
  if (mode === "AC" && item.selling_price_ac != null) return Number(item.selling_price_ac);
  return Number(item.selling_price ?? 0);
}

/* ---------------- OFFERS ---------------- */
function offerForCaptainItem(item, variant = null) {
  if (!item || !Array.isArray(state.offers) || state.offers.length === 0) return null;
  const price = resolveItemPrice(item, variant);
  const pricingMode = pricingModeForSelectedTable();
  try {
    return evaluateMenuItemOffer({
      ...item,
      ...(variant || {}),
      itemCode: item.item_code,
      item_code: item.item_code,
      name: variant ? `${item.item_name} (${variant.name})` : item.item_name,
      sellingPrice: price,
      selling_price: price,
      price,
      pricingMode
    }, state.offers, new Date(), { pricingMode });
  } catch {
    return null;
  }
}

function offerBadgeText(offer) {
  if (!offer) return "";
  const label = offer.label || offer.offerName || offer.offerCode || "Offer";
  if (offer.type === "BOGO") return `${label} · Buy ${offer.buyQty} Get ${offer.freeQty} FREE`;
  if (offer.type === "PERCENT") return `${label} · ${offer.effectiveDiscountPercent}% OFF`;
  if (offer.type === "FIXED_PRICE") return `${label} · Now ₹${offer.offerUnitPrice}`;
  if (offer.type === "FLAT") return `${label} · ₹${offer.discountPerUnit} OFF/unit`;
  return label;
}

// Draft lines are stripped to cart fields for storage; re-attach menu routing/
// category (and pricing mode) so domain-scoped offers match during preview.
function draftItemsForOfferEval() {
  const pricingMode = pricingModeForSelectedTable();
  return state.draft.map((d) => {
    const menuItem = state.menu.find((m) => m.item_code === d.itemCode) || {};
    const variant = Array.isArray(menuItem.variants)
      ? menuItem.variants.find((v) => String(v.id || v.variantId || v.name) === String(d.variantId || ""))
      : null;
    return {
      ...menuItem,
      ...(variant || {}),
      ...d,
      itemCode: d.itemCode,
      price: d.price,
      unitPrice: d.price,
      pricingMode
    };
  });
}

// BOGO taps add a full buy+free bundle so the deal is realized immediately.
function addQuantityForOffer(offer) {
  if (offer && offer.type === "BOGO") {
    const bundle = Number(offer.bundleQty);
    if (Number.isFinite(bundle) && bundle > 1) return bundle;
  }
  return 1;
}

// Order-time offer pins carried on fired order/ticket lines.
function ticketOfferInfo(item = {}) {
  if (!item) return null;
  const rawSnaps = item.offerSnapshots || item.offer_snapshots
    || (item.offerSnapshot ? [item.offerSnapshot] : null)
    || (item.offer_snapshot ? [item.offer_snapshot] : null)
    || [];
  const snaps = (Array.isArray(rawSnaps) ? rawSnaps : [rawSnaps]).filter((s) => s && typeof s === "object");
  const label = String(
    item.offerLabel || item.offer_label
    || snaps.map((s) => s.label || s.offerName).filter(Boolean).join(" + ")
    || ""
  ).trim();
  if (!label) return null;
  const discount = Number(
    item.offerDiscount ?? item.offer_discount
    ?? snaps.reduce((sum, s) => sum + Number(s.discountAmount || 0), 0)
  ) || 0;
  const bogo = snaps.find((s) => String(s.offerType || s.type || "").toUpperCase() === "BOGO") || null;
  return { label, discount, bogo };
}

function ticketOfferChipHtml(item) {
  const info = ticketOfferInfo(item);
  if (!info) return "";
  const detail = info.bogo
    ? ` · Buy ${info.bogo.buyQty || 1} Get ${info.bogo.freeQty || 1} FREE`
    : "";
  const save = info.discount > 0 ? ` · Save ${money(info.discount)}` : "";
  return `<div class="offer-chip">🏷️ OFFER: ${esc(info.label)}${esc(detail)}${esc(save)}</div>`;
}

function sessionOrders(sessionId) {
  return state.orders.filter((o) => o.session_id === sessionId);
}

function sessionTickets(sessionId) {
  const ordIds = new Set(sessionOrders(sessionId).map((o) => o.id));
  return state.tickets.filter((t) => ordIds.has(t.order_id));
}

function readyTickets() {
  return state.tickets.filter((t) => t.status === "READY");
}

function isBarItem(item) {
  const routingStr = typeof item.routing === "string"
    ? item.routing
    : (item.routing?.station || item.routing?.kds || "");
  if (String(routingStr).toUpperCase().includes("BAR")) return true;
  const tax = String(item.tax_profile || "").toUpperCase();
  return tax.includes("BAR") || tax.includes("LIQUOR");
}

function countActiveOrderItems(orders) {
  return (orders || []).reduce((count, o) => {
    const items = Array.isArray(o.payload?.items) ? o.payload.items : [];
    return count + items.filter((it) => String(it.status || it.itemStatus || "").toUpperCase() !== "CANCELLED" && !it.cancelled).length;
  }, 0);
}

function deriveSessionStage(sess, orders, tickets) {
  if (!sess) return "AVAILABLE";
  const st = String(sess.status || sess.session_status || "").trim().toUpperCase();
  const bs = String(sess.bill_status || sess.billStatus || sess.payment_status || sess.paymentStatus || sess.settlement_status || sess.settlementStatus || "").trim().toUpperCase();
  // Cashier and settlement flows may persist either PAYMENT_RECEIVED/PAID or
  // SETTLED variants. Treat all confirmed settlement markers as paid so the
  // captain always gets the explicit Close & Free Table action.
  if (["PAYMENT_RECEIVED", "PAID", "SETTLED", "PAYMENT_SETTLED", "SETTLEMENT_COMPLETE"].includes(st) ||
      ["PAID", "SETTLED", "PAYMENT_SETTLED", "SETTLEMENT_COMPLETE"].includes(bs)) return "PAID_CLEARING";
  if (st === "BILL_GENERATED" || st === "PAYMENT_PENDING" || bs === "GENERATED") return "WITH_CASHIER";
  if (st === "WAITER_REVISION_REQUIRED" || bs === "RECALLED") return "RECALLED";
  if (countActiveOrderItems(orders) === 0) return "SEATED";
  if (tickets.some((t) => t.status === "READY")) return "READY_PICKUP";
  return "IN_PROGRESS";
}

/* ---------------- RENDERERS ---------------- */
function updateOrderFloatPills() {
  const draftCount = state.draft.reduce((n, item) => n + Number(item.quantity || 0), 0);
  const draftCart = evaluateCartOffers(draftItemsForOfferEval(), state.offers, new Date(), { pricingMode: pricingModeForSelectedTable() });
  const draftTotal = Number(draftCart.netSubtotal || 0);
  const orders = state.selectedSessionId ? sessionOrders(state.selectedSessionId) : [];
  let runningCount = 0;
  for (const order of orders) for (const item of order.payload?.items || []) {
    if (String(item.status || item.itemStatus || "").toUpperCase() === "CANCELLED" || item.cancelled) continue;
    runningCount += Number(item.quantity || 1);
  }
  const runningTotal = orders.reduce((sum, order) => sum + orderNetTotal(order), 0);
  if ($("float-draft-count")) $("float-draft-count").textContent = String(draftCount);
  if ($("float-draft-total")) $("float-draft-total").textContent = money(draftTotal);
  if ($("float-running-count")) $("float-running-count").textContent = String(runningCount);
  if ($("float-running-total")) $("float-running-total").textContent = money(runningTotal);
  $("draft-float-pill")?.classList.toggle("has-items", draftCount > 0);
  $("running-float-pill")?.classList.toggle("has-items", runningCount > 0);
  $("running-float-pill")?.classList.toggle("is-empty", runningCount === 0);
}

function renderAll() {
  updateOrderFloatPills();
  const ready = readyTickets();
  const badge = $("pickup-badge");
  badge.textContent = String(ready.length);
  badge.hidden = ready.length === 0;

  if (state.tab === "floor") renderFloor();
  else if (state.tab === "pickup") renderPickup();
  else if (state.tab === "order") renderOrderPad();
}

// Net order amount after pinned offer discounts (matches the session/order pad
// total). Falls back to the stored subtotal when line detail is unavailable.
function orderNetTotal(order) {
  const items = Array.isArray(order?.payload?.items) ? order.payload.items : [];
  if (!items.length) return Number(order?.subtotal || 0);
  let total = 0;
  for (const it of items) {
    if (String(it.status || "").toUpperCase() === "CANCELLED" || it.cancelled) continue;
    const qty = Number(it.quantity || 1);
    const gross = qty * Number(it.unitPrice ?? it.price ?? 0);
    const offerInfo = ticketOfferInfo(it);
    total += Math.max(0, gross - (offerInfo ? offerInfo.discount : 0));
  }
  return total;
}

function renderFloor() {
  const areaBar = $("area-chips");
  const chips = [{ id: "ALL", area_name: "All Areas" }, ...state.areas];
  areaBar.innerHTML = chips.map((a) =>
    `<button type="button" class="chip ${state.areaId === a.id ? "active" : ""}" data-area="${esc(a.id)}">${esc(a.area_name)}${a.pricing_mode ? ` · ${esc(a.pricing_mode)}` : ""}</button>`
  ).join("");

  const tables = state.tables.filter((t) => state.areaId === "ALL" || t.area_id === state.areaId);
  const grid = $("floor-grid");
  if (!tables.length) {
    grid.innerHTML = `<p class="muted">No tables configured in this area.</p>`;
    return;
  }

  grid.innerHTML = tables.map((t) => {
    const sess = activeSessionForTable(t.id);
    const area = areaForTable(t);
    let cls = "avail";
    let pillCls = "pill-avail";
    let pillText = "Available";
    let label = "Tap to seat";
    let sub = `${t.seats || 4} seats · ${area?.area_name || ""}`;
    if (sess) {
      const ords = sessionOrders(sess.id);
      const tix = sessionTickets(sess.id);
      const stage = deriveSessionStage(sess, ords, tix);
      const readyCount = tix.filter((x) => x.status === "READY").length;
      const total = ords.reduce((s, o) => s + orderNetTotal(o), 0);
      if (stage === "PAID_CLEARING") {
        cls = "clearing"; pillCls = "pill-clearing"; pillText = "Paid · Clear";
        label = `Settled · ${money(total)}`;
      } else if (stage === "WITH_CASHIER") {
        cls = "bill"; pillCls = "pill-bill"; pillText = "With Cashier";
        label = `Awaiting Payment · ${money(total)}`;
      } else if (stage === "RECALLED") {
        cls = "recalled"; pillCls = "pill-recalled"; pillText = "Recalled";
        label = `Edit Bill · ${money(total)}`;
      } else if (stage === "READY_PICKUP") {
        cls = "ready"; pillCls = "pill-ready"; pillText = `${readyCount} Ready`;
        label = `Ready Pickup · ${money(total)}`;
      } else if (stage === "IN_PROGRESS") {
        cls = "active"; pillCls = "pill-active"; pillText = "Ordering";
        label = `Ordered · ${money(total)}`;
      } else {
        cls = "active"; pillCls = "pill-active"; pillText = "Seated";
        label = `Seated (${sess.guest_count || 1} guests)`;
      }
      sub = `${sess.guest_count || 1} guests · ${area?.pricing_mode || "AC"}`;
    }
    return `<button type="button" class="table-card ${cls}" data-table="${esc(t.id)}" data-session="${esc(sess?.id || "")}" data-stage="${esc(sess ? deriveSessionStage(sess, sessionOrders(sess.id), sessionTickets(sess.id)) : "AVAILABLE")}">
      <div class="table-card-top">
        <strong>${esc(t.table_number || t.table_code)}</strong>
        <span class="table-pill ${pillCls}">${esc(pillText)}</span>
      </div>
      <small>${esc(label)}</small>
      <span class="muted" style="font-size:.74rem">${esc(sub)}</span>
    </button>`;
  }).join("");
}

function renderPickup() {
  const list = $("pickup-list");
  const ready = readyTickets();
  $("btn-serve-all-pickup").hidden = ready.length === 0;
  if (!ready.length) {
    list.innerHTML = `<p class="muted">No dishes or drinks waiting for pickup right now.</p>`;
    return;
  }
  list.innerHTML = ready.map((t) => {
    const ord = state.orders.find((o) => o.id === t.order_id);
    const sess = ord ? state.sessions.find((s) => s.id === ord.session_id) : null;
    const tbl = sess ? state.tables.find((x) => x.id === sess.table_id) : null;
    const items = (t.payload?.items || ord?.payload?.items || []).filter((i) => {
      const st = String(i.status || i.itemStatus || "").toUpperCase();
      return st !== "CANCELLED" && !i.cancelled && st !== "SERVED";
    });
    const itemRows = items.map((i) => {
      const lid = i.id || i.lineItemId || "";
      return `<div class="live-row" style="margin-bottom:4px">
        <div style="min-width:0">
          <span><strong>${i.quantity || 1}×</strong> ${esc(i.itemName || i.itemCode)}${i.variantName ? ` (${esc(i.variantName)})` : ""}</span>
          ${ticketOfferChipHtml(i)}
        </div>
        ${lid ? `<button type="button" class="act-mini" style="background:var(--accent);color:#052e16;border-color:var(--accent)" data-serve-ticket="${esc(t.id)}" data-serve-line="${esc(lid)}">Serve</button>` : ""}
      </div>`;
    }).join("");
    return `<div class="pickup-card">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>${esc(tbl ? (tbl.table_number || tbl.table_code) : "Table")}</strong>
        <span class="st-pill st-READY">${esc(t.station)} READY</span>
      </div>
      <div>${itemRows || "Order ready"}</div>
      <button type="button" class="btn-serve" data-serve-ticket="${esc(t.id)}">✓ Serve All (${items.length || 1})</button>
    </div>`;
  }).join("");
}

function renderOrderPad() {
  const table = state.tables.find((t) => t.id === state.selectedTableId);
  const sess = state.sessions.find((s) => s.id === state.selectedSessionId) || activeSessionForTable(state.selectedTableId);
  if (!table || !sess) {
    switchTab("floor");
    return;
  }
  const orders = sessionOrders(sess.id);
  const tickets = sessionTickets(sess.id);
  const stage = deriveSessionStage(sess, orders, tickets);
  const isWithCashier = stage === "WITH_CASHIER";
  const isPaidClearing = stage === "PAID_CLEARING";
  const isRecalled = stage === "RECALLED";
  const isLocked = isWithCashier || isPaidClearing;

  const area = areaForTable(table);
  $("ord-table-title").textContent = table.table_number || table.table_code;
  $("ord-table-meta").textContent = `${area?.area_name || ""} · ${area?.pricing_mode || "AC"} · ${sess.guest_count || 1} guests · ${stage.replace("_", " ")}`;

  const banner = $("session-stage-banner");
  banner.className = "stage-banner";
  if (isWithCashier) {
    banner.hidden = false;
    banner.classList.add("banner-cashier");
    banner.textContent = "🧾 With Cashier — Awaiting payment settlement (ordering locked).";
  } else if (isPaidClearing) {
    banner.hidden = false;
    banner.classList.add("banner-clearing");
    banner.textContent = "💜 Bill Settled & Paid — Clear table when guests leave.";
  } else if (isRecalled) {
    banner.hidden = false;
    banner.classList.add("banner-recalled");
    banner.textContent = "↩️ Bill Recalled by Cashier — Modify items and re-send bill.";
  } else {
    banner.hidden = true;
  }

  document.querySelector(".order-menu-pane")?.classList.toggle("locked", isLocked);

  // Diet filter + search
  document.querySelectorAll("#diet-filters .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.diet === state.diet);
  });
  $("search-clear").hidden = !state.search;

  const q = state.search.trim().toLowerCase();
  const baseItems = state.menu.filter((item) => {
    if (state.diet === "BAR" && !isBarItem(item)) return false;
    if (state.diet === "FOOD" && isBarItem(item)) return false;
    if (state.diet === "VEG" && (isBarItem(item) || String(item.dietary_type || "").toUpperCase() !== "VEG")) return false;
    if (state.diet === "NON_VEG" && (isBarItem(item) || String(item.dietary_type || "").toUpperCase() !== "NON_VEG")) return false;
    if (q && !item.item_name.toLowerCase().includes(q) && !String(item.category || "").toLowerCase().includes(q)) return false;
    return true;
  });

  const categories = ["ALL", ...new Set(baseItems.map((i) => i.category).filter(Boolean))];
  if (!categories.includes(state.category)) state.category = "ALL";
  $("cat-chips").innerHTML = categories.map((c) =>
    `<button type="button" class="chip ${state.category === c ? "active" : ""}" data-cat="${esc(c)}">${esc(c === "ALL" ? "All Categories" : c)}</button>`
  ).join("");

  const visible = baseItems.filter((i) => state.category === "ALL" || i.category === state.category);
  $("menu-grid").innerHTML = visible.length
    ? visible.map((item) => {
        const hasVariants = Boolean(item.has_variants && Array.isArray(item.variants) && item.variants.length > 0);
        const dietDot = isBarItem(item) ? "🍸" : String(item.dietary_type).toUpperCase() === "VEG" ? "🟢" : "🔴";
        const basePrice = hasVariants
          ? Math.min(...item.variants.map((v) => resolveItemPrice(item, v)))
          : resolveItemPrice(item);
        if (hasVariants) {
          const variantOffers = item.variants.map((v) => offerForCaptainItem(item, v));
          const bestOffer = variantOffers.find(Boolean) || null;
          const effectiveMin = Math.min(...item.variants.map((v, idx) => variantOffers[idx] ? variantOffers[idx].offerUnitPrice : resolveItemPrice(item, v)));
          return `<button type="button" class="menu-card ${bestOffer ? "has-offer" : ""}" data-item="${esc(item.item_code)}">
            <div style="font-size:.75rem;color:var(--muted)">${dietDot} ${esc(item.category || "")}</div>
            <strong>${esc(item.item_name)}</strong>
            ${bestOffer ? `<div class="offer-badge">🏷️ ${esc(offerBadgeText(bestOffer))}</div>` : ""}
            <div class="menu-card-price">
              <span class="price">From ${esc(money(effectiveMin))}</span>
              ${bestOffer ? `<span class="offer-strike">${esc(money(basePrice))}</span>` : ""}
            </div>
          </button>`;
        }
        const offer = offerForCaptainItem(item);
        const priceHtml = offer
          ? `<span class="price">${esc(money(offer.offerUnitPrice))}</span><span class="offer-strike">${esc(money(basePrice))}</span>${offer.type === "BOGO" ? `<div class="offer-bundle">${offer.bundleQty} for ₹${offer.bundleAmount}</div>` : ""}`
          : `<span class="price">${esc(money(basePrice))}</span>`;
        return `<button type="button" class="menu-card ${offer ? "has-offer" : ""}" data-item="${esc(item.item_code)}">
          <div style="font-size:.75rem;color:var(--muted)">${dietDot} ${esc(item.category || "")}</div>
          <strong>${esc(item.item_name)}</strong>
          ${offer ? `<div class="offer-badge">🏷️ ${esc(offerBadgeText(offer))}</div>` : ""}
          <div class="menu-card-price">${priceHtml}</div>
        </button>`;
      }).join("")
    : `<p class="muted">No matching items.</p>`;

  // Draft list (offer-aware preview via the shared engine)
  const pricingMode = pricingModeForSelectedTable();
  const cartEval = evaluateCartOffers(draftItemsForOfferEval(), state.offers, new Date(), { pricingMode });
  const draftLineByIndex = new Map((cartEval.lines || []).map((line) => [line.index, line]));
  const draftEl = $("draft-list");
  const draftCount = state.draft.reduce((n, item) => n + Number(item.quantity || 0), 0);
  const draftTotalValue = Number(cartEval.netSubtotal || 0);
  $("draft-count").textContent = `${draftCount} ${draftCount === 1 ? "item" : "items"}`;
  $("draft-total").textContent = money(draftTotalValue);
  $("float-draft-count").textContent = String(draftCount);
  $("float-draft-total").textContent = money(draftTotalValue);
  updateOrderFloatPills();
  draftEl.innerHTML = state.draft.length
    ? state.draft.map((d, idx) => {
        const line = draftLineByIndex.get(idx) || null;
        const gross = d.price * d.quantity;
        const hasDiscount = Boolean(line && line.totalDiscount > 0);
        const net = hasDiscount ? line.finalLineAmount : gross;
        return `<div class="draft-row">
        <div>
          <strong>${esc(d.itemName)}</strong>
          ${d.variantName ? `<div class="muted" style="font-size:.78rem">${esc(d.variantName)}</div>` : ""}
          <div class="muted" style="font-size:.78rem">${hasDiscount ? `<span class="offer-strike">${money(gross)}</span> ` : ""}${money(net)}</div>
          ${hasDiscount ? `<div class="offer-badge">🏷️ ${esc(line.label)} −${money(line.totalDiscount)}</div>` : ""}
          ${line && line.pendingOffer ? `<div class="offer-pending">🏷️ ${esc(line.pendingOffer.hint)} · ${line.pendingOffer.bundleQty} for ₹${line.pendingOffer.bundleAmount}</div>` : ""}
          ${d.notes ? `<div class="draft-note-badge">📝 ${esc(d.notes)}</div>` : ""}
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px">
          <div class="stepper">
            <button type="button" class="step-btn" data-step="${esc(d.key)}" data-delta="-1">−</button>
            <strong>${d.quantity}</strong>
            <button type="button" class="step-btn" data-step="${esc(d.key)}" data-delta="1">+</button>
          </div>
          <button type="button" class="btn-item-note ${d.notes ? "has-note" : ""}" data-note-key="${esc(d.key)}">📝 ${d.notes ? "Edit Note" : "Add Note"}</button>
        </div>
      </div>`;
      }).join("") + (cartEval.discountTotal > 0
        ? `<div class="draft-offer-summary">🏷️ Offer savings: −${money(cartEval.discountTotal)} · Draft total ${money(cartEval.netSubtotal)}</div>`
        : "")
    : `<p class="muted" style="margin:0;font-size:.85rem">Tap dishes or drinks on the left to add.</p>`;
  const orderNoteWrap = $("order-note-wrap");
  if (orderNoteWrap) {
    orderNoteWrap.hidden = state.draft.length === 0;
    const orderNoteInput = $("order-note-input");
    if (orderNoteInput && orderNoteInput.value !== (state.orderNote || "")) {
      orderNoteInput.value = state.orderNote || "";
    }
  }

  // Live KOT/BOT items
  const ticketByOrd = new Map();
  for (const t of tickets) ticketByOrd.set(`${t.order_id}:${t.station}`, t);

  const liveRows = [];
  let hasReadyInSession = false;
  for (const o of orders) {
    const items = o.payload?.items || [];
    for (const it of items) {
      const menuItem = state.menu.find((m) => m.item_code === it.itemCode);
      const station = it.station || (menuItem && isBarItem(menuItem) ? "BAR" : "KITCHEN");
      const t = ticketByOrd.get(`${o.id}:${station}`) || tickets.find((x) => x.order_id === o.id);
      const lineId = it.id || it.lineItemId || "";
      const tItem = (t?.payload?.items || []).find((ti) => String(ti.id || ti.lineItemId) === String(lineId));
      const isCancelled = it.status === "CANCELLED" || Boolean(it.cancelled);
      const lineServed = String(it.status || it.itemStatus || "").toUpperCase() === "SERVED" || String(tItem?.status || tItem?.itemStatus || "").toUpperCase() === "SERVED";
      const st = isCancelled ? "CANCELLED" : lineServed ? "SERVED" : (t?.status || "QUEUED");
      if (!isCancelled && st === "READY") hasReadyInSession = true;
      const label = `${it.quantity || 1}× ${it.itemName || it.itemCode}${it.variantName ? ` (${it.variantName})` : ""}`;
      const liveOfferChip = ticketOfferChipHtml(it) || ticketOfferChipHtml(tItem);
      liveRows.push(`<div class="live-row ${isCancelled ? "is-cancelled" : ""}">
        <div style="min-width:0">
          <span><strong>${it.quantity || 1}×</strong> ${esc(it.itemName || it.itemCode)}${it.variantName ? ` (${esc(it.variantName)})` : ""}</span>
          ${liveOfferChip}
        </div>
        <span class="live-actions">
          <span class="st-pill st-${esc(st)}">${esc(it.transferStatus === "TRANSFERRED_OUT" ? "MOVED" : st)}</span>
          ${!isCancelled && st === "READY" && t ? `<button type="button" class="act-mini" style="background:var(--accent);color:#052e16;border-color:var(--accent)" data-serve-ticket="${esc(t.id)}" data-serve-line="${esc(lineId)}">Serve</button>` : ""}
          ${!isCancelled && !isLocked && st === "QUEUED" && lineId ? `<button type="button" class="act-mini" title="Move to another table" data-move-order="${esc(o.id)}" data-move-line="${esc(lineId)}" data-move-name="${esc(label)}">⇄</button>` : ""}
          ${!isCancelled && !isLocked && lineId ? `<button type="button" class="act-mini danger" title="Cancel item" data-cancel-order="${esc(o.id)}" data-cancel-line="${esc(lineId)}" data-cancel-name="${esc(label)}" data-cancel-status="${esc(st)}">✕</button>` : ""}
        </span>
      </div>`);
    }
  }
  $("btn-serve-all-session").hidden = !hasReadyInSession;
  $("live-items-list").innerHTML = liveRows.length ? liveRows.join("") : `<p class="muted" style="margin:0;font-size:.85rem">No orders fired yet.</p>`;

  const confirmedTotal = orders.reduce((s, o) => s + Number(o.subtotal || 0), 0);
  let confirmedOfferDiscount = 0;
  const activeItems = countActiveOrderItems(orders);
  let foodTotal = 0;
  let barTotal = 0;
  let activeQty = 0;
  for (const o of orders) {
    for (const it of o.payload?.items || []) {
      if (it.status === "CANCELLED" || it.cancelled) continue;
      const qty = Number(it.quantity || 1);
      const offerInfo = ticketOfferInfo(it);
      const offerDiscount = offerInfo ? offerInfo.discount : 0;
      confirmedOfferDiscount += offerDiscount;
      const amt = Math.max(0, qty * Number(it.unitPrice ?? it.price ?? 0) - offerDiscount);
      const menuItem = state.menu.find((m) => m.item_code === it.itemCode);
      const isBar = String(it.routing || "").toUpperCase().includes("BAR") || (menuItem && isBarItem(menuItem));
      if (isBar) barTotal += amt;
      else foodTotal += amt;
      activeQty += qty;
    }
  }
  const confirmedNet = Math.max(0, confirmedTotal - confirmedOfferDiscount);
  const draftDiscount = cartEval.discountTotal;
  const draftNet = cartEval.netSubtotal;
  const totalSavings = Number((confirmedOfferDiscount + draftDiscount).toFixed(2));
  $("rb-count").textContent = `${activeQty} item${activeQty === 1 ? "" : "s"}`;
  $("rb-split").textContent = activeQty > 0
    ? `Food ${money(foodTotal)} · Bar ${money(barTotal)}${confirmedOfferDiscount > 0 ? ` · Saved ${money(confirmedOfferDiscount)}` : ""}`
    : "No confirmed items yet";
  $("rb-amount").textContent = money(confirmedNet);
  // The collapsed-panel peek prioritizes the confirmed running bill whenever one exists.
  $("float-running-count").textContent = String(activeQty);
  $("float-running-total").textContent = money(confirmedNet);
  $("running-float-pill")?.classList.toggle("is-empty", activeQty === 0);
  $("draft-float-pill")?.classList.toggle("has-items", draftCount > 0);
  $("running-float-pill")?.classList.toggle("has-items", activeQty > 0);
  const draftStripCount = $("draft-strip-count");
  const draftStripTotal = $("draft-strip-total");
  if (draftStripCount) draftStripCount.textContent = draftCount + " items · Not sent";
  if (draftStripTotal) draftStripTotal.textContent = money(draftTotalValue);
  if (!$("draft-order-drawer").hidden) renderDraftDrawer();
  $("session-total-label").textContent = state.draft.length ? "Bill + Draft" : "Running Bill Total";
  const rbPill = $("rb-pill");
  rbPill.className = "table-pill";
  if (isPaidClearing) { rbPill.classList.add("pill-clearing"); rbPill.textContent = "Paid · Clear"; }
  else if (isWithCashier) { rbPill.classList.add("pill-bill"); rbPill.textContent = "With Cashier"; }
  else if (isRecalled) { rbPill.classList.add("pill-recalled"); rbPill.textContent = "Recalled"; }
  else if (activeItems > 0) { rbPill.classList.add("pill-active"); rbPill.textContent = "Running"; }
  else { rbPill.classList.add("pill-avail"); rbPill.textContent = "Empty"; }

  $("session-total").textContent = state.draft.length
    ? `${money(confirmedNet + draftNet)}${totalSavings > 0 ? ` (saved ${money(totalSavings)})` : " (incl. draft)"}`
    : `${money(confirmedNet)}${confirmedOfferDiscount > 0 ? ` (saved ${money(confirmedOfferDiscount)})` : ""}`;

  $("btn-swap-table").hidden = isLocked;
  $("btn-fire-order").hidden = isPaidClearing;
  $("btn-fire-order").disabled = isLocked || state.draft.length === 0;
  const clearPaidBtn = $("btn-clear-table");
  clearPaidBtn.hidden = !isPaidClearing;
  clearPaidBtn.textContent = "✓ Close & Free Table";

  const sendBtn = $("btn-send-cashier");
  // Empty sessions should show one clear action: Free Empty Table.\n  sendBtn.hidden = isPaidClearing || activeItems === 0;
  sendBtn.disabled = activeItems === 0 || isLocked;
  sendBtn.textContent = isWithCashier ? "With Cashier ✓" : isRecalled ? "Re-send Bill to Cashier" : "Send Bill to Cashier";

  const closeEmptyBtn = $("btn-close-empty");
  closeEmptyBtn.hidden = activeItems > 0 || isLocked;
  closeEmptyBtn.textContent = "✓ Free Empty Table";
}

/* ---------------- ACTIONS ---------------- */
async function closeFloorSession(table, sess) {
  const tableLabel = table?.table_number || table?.table_code || "This table";
  if (!window.confirm(tableLabel + " is already settled. Close the table and make it available?")) return;
  try {
    await api("/api/sessions/" + encodeURIComponent(sess.id), { method: "PATCH", body: JSON.stringify({ status: "CLOSED" }) });
    clearDraftForSession(sess.id);
    if (state.selectedSessionId === sess.id) { state.selectedTableId = null; state.selectedSessionId = null; }
    await refreshAll();
    toast(tableLabel + " is now available");
  } catch (err) { toast("Could not close table: " + err.message); }
}

function openEmptySessionChoice(table, sess) {
  state.emptySessionChoice = { tableId: table.id, sessionId: sess.id };
  const label = table?.table_number || table?.table_code || "Table";
  $("empty-session-choice-title").textContent = label + " · Empty session";
  $("empty-session-choice").hidden = false;
}

function continueEmptySession() {
  const choice = state.emptySessionChoice;
  $("empty-session-choice").hidden = true; state.emptySessionChoice = null;
  if (!choice) return;
  const table = state.tables.find((t) => t.id === choice.tableId);
  const sess = state.sessions.find((x) => x.id === choice.sessionId);
  if (!table || !sess) { toast("Session is no longer available. Refreshing floor."); refreshAll().catch((err) => toast(err.message)); return; }
  state.selectedTableId = table.id; state.selectedSessionId = sess.id;
  applyLoadedDraft(sess.id); switchTab("order");
}

async function closeChosenEmptySession() {
  const choice = state.emptySessionChoice;
  $("empty-session-choice").hidden = true; state.emptySessionChoice = null;
  if (!choice) return;
  const table = state.tables.find((t) => t.id === choice.tableId);
  const sess = state.sessions.find((x) => x.id === choice.sessionId);
  if (!table || !sess) { toast("Session is no longer available. Refreshing floor."); refreshAll().catch((err) => toast(err.message)); return; }
  const label = table.table_number || table.table_code || "Table";
  try {
    await api("/api/sessions/" + encodeURIComponent(sess.id), { method: "PATCH", body: JSON.stringify({ status: "CLOSED" }) });
    clearDraftForSession(sess.id);
    if (state.selectedSessionId === sess.id) { state.selectedTableId = null; state.selectedSessionId = null; }
    await refreshAll(); toast(label + " is now available");
  } catch (err) { toast("Could not close table: " + err.message); }
}

function openSeatModal(table) {
  state.seatTargetTable = table;
  $("seat-modal-title").textContent = `Seat ${table.table_number || table.table_code}`;
  const customInput = $("seat-custom-count");
  if (customInput) customInput.value = "";
  $("seat-modal").hidden = false;
}

async function seatAndOpenTable(guestCount) {
  const table = state.seatTargetTable;
  $("seat-modal").hidden = true;
  if (!table) return;
  try {
    const res = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify({ tableId: table.id, guestCount, status: "GUESTS_SEATED" })
    });
    state.selectedTableId = table.id;
    state.selectedSessionId = res.session.id;
    applyLoadedDraft(res.session.id);
    await refreshAll();
    switchTab("order");
    toast(`${table.table_number || table.table_code} seated (${guestCount} guests)`);
  } catch (err) {
    toast(err.message);
  }
}

function addToDraft(item, variant = null) {
  const price = resolveItemPrice(item, variant);
  const key = `${item.item_code}::${variant?.id || ""}`;
  const offer = offerForCaptainItem(item, variant);
  const addQty = addQuantityForOffer(offer);
  const existing = state.draft.find((d) => d.key === key);
  if (existing) existing.quantity += addQty;
  else {
    state.draft.push({
      key,
      itemCode: item.item_code,
      itemName: item.item_name,
      variantId: variant?.id || null,
      variantName: variant?.name || null,
      price,
      routing: item.routing || null,
      category: item.category || null,
      quantity: addQty,
      notes: ""
    });
  }
  saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
  updateOrderFloatPills();
  renderOrderPad();
  if (addQty > 1 && offer) {
    toast(`🏷️ ${offerBadgeText(offer)} — added ${addQty} × ${item.item_name}`);
  }
}

function renderDraftDrawer() {
  const body = $("draft-drawer-body"); if (!body) return;
  const table = state.tables.find((t) => t.id === state.selectedTableId);
  const cart = evaluateCartOffers(draftItemsForOfferEval(), state.offers, new Date(), { pricingMode: pricingModeForSelectedTable() });
  const lines = new Map((cart.lines || []).map((line) => [line.index, line]));
  const count = state.draft.reduce((n, d) => n + Number(d.quantity || 0), 0);
  $("draft-drawer-title").textContent = "Draft Order · " + (table?.table_number || table?.table_code || "Table");
  $("draft-drawer-subtitle").textContent = count + " items · Not yet sent to Kitchen / Bar";
  body.innerHTML = state.draft.length ? '<div class="draft-drawer-tools"><strong>Items to send</strong><button type="button" class="btn-ghost danger" data-drawer-clear>Clear draft</button></div><div class="rbd-section">' + state.draft.map((d, idx) => {
    const line = lines.get(idx) || null; const gross = d.price * d.quantity; const disc = line ? line.totalDiscount : 0;
    return '<div class="draft-drawer-row"><div class="draft-drawer-item"><strong>' + esc(d.itemName) + '</strong>' + (d.variantName ? '<div class="muted">' + esc(d.variantName) + '</div>' : "") + '<div class="muted">' + money(gross - disc) + (disc > 0 ? " · Saved " + money(disc) : "") + '</div>' + (d.notes ? '<div class="draft-note-badge">📝 ' + esc(d.notes) + '</div>' : "") + '<button type="button" class="btn-item-note ' + (d.notes ? "has-note" : "") + '" data-drawer-note="' + esc(d.key) + '">📝 ' + (d.notes ? "Edit note" : "Add note") + '</button></div><div class="stepper"><button type="button" class="step-btn" data-drawer-step="' + esc(d.key) + '" data-delta="-1">−</button><strong>' + d.quantity + '</strong><button type="button" class="step-btn" data-drawer-step="' + esc(d.key) + '" data-delta="1">+</button><button type="button" class="step-btn draft-remove-btn" data-drawer-remove="' + esc(d.key) + '" aria-label="Remove item">×</button></div></div>';
  }).join("") + (cart.discountTotal > 0 ? '<div class="draft-offer-summary">Offer savings: −' + money(cart.discountTotal) + '</div>' : "") + '</div><div class="rbd-section"><div class="rbd-section-title">Order note for Kitchen / Bar</div><input id="draft-drawer-note" class="order-note-input" maxlength="200" placeholder="Optional instructions..." value="' + esc(state.orderNote) + '"><div class="rbd-grand-row"><span>Draft Total</span><span>' + money(cart.netSubtotal) + '</span></div></div>' : '<div class="rbd-section"><p class="muted">Your draft is empty. Add dishes or drinks from the menu.</p></div>';
  $("draft-drawer-fire").disabled = state.draft.length === 0;
  if ($("draft-strip-count")) $("draft-strip-count").textContent = count + " items · Not sent"; if ($("draft-strip-total")) $("draft-strip-total").textContent = money(cart.netSubtotal);
}
function openDraftDrawer() { renderDraftDrawer(); $("draft-order-drawer").hidden = false; }
async function openRunningBillDrawer() {
  if (!state.selectedSessionId) return;
  // Pull the latest cashier/session state before rendering the running bill.
  // This prevents a just-settled bill from appearing as unpaid on the tablet.
  try {
    await refreshAll();
  } catch (err) {
    toast(`Could not refresh table status: ${err.message}`);
    return;
  }
  if (!state.selectedSessionId) {
    toast("This table session is already closed. Refresh the floor to see it as available.");
    return;
  }
  const table = state.tables.find((t) => t.id === state.selectedTableId);
  const sess = state.sessions.find((s) => s.id === state.selectedSessionId);
  if (!table || !sess) return;

  $("rbd-title").textContent = `Running Bill · ${table.table_number || table.table_code}`;
  $("rbd-subtitle").textContent = `${sess.guest_count || 2} guests · ${sess.waiter_name || state.staff?.name || "Waiter"} · ${sess.status || "OPEN"}`;
  $("rbd-body").innerHTML = `<div class="muted">Loading itemized bill preview…</div>`;
  const orders = sessionOrders(sess.id);
  const activeItems = countActiveOrderItems(orders);
  const stage = deriveSessionStage(sess, orders, sessionTickets(sess.id));
  const isPaid = stage === "PAID_CLEARING";
  const isWithCashier = stage === "WITH_CASHIER";
  const isLocked = isPaid || isWithCashier;
  $("rbd-subtitle").textContent = `${sess.guest_count || 2} guests · ${sess.waiter_name || state.staff?.name || "Waiter"} · ${isPaid ? "SETTLED" : isWithCashier ? "AWAITING PAYMENT" : String(sess.status || "OPEN").replaceAll("_", " ")}`;
  $("rbd-send-cashier").disabled = activeItems === 0 || isLocked;
  $("rbd-send-cashier").hidden = isLocked;
  $("rbd-close-paid").hidden = !isPaid;
  $("rbd-free-empty").hidden = activeItems > 0 || isLocked;
  $("running-bill-drawer").hidden = false;

  try {
    const preview = await api(`/api/sessions/${encodeURIComponent(sess.id)}/bill?serviceCharge=true`);
    const items = Array.isArray(preview.items) ? preview.items : [];
    const tax = preview.taxResult || {};
    const taxLines = Array.isArray(tax.taxLines) ? tax.taxLines : [];
    const offerRecordsByLine = new Map();
    for (const rec of Array.isArray(preview.discountRecords) ? preview.discountRecords : []) {
      const key = String(rec.lineItemId || rec.lineId || "");
      if (!key) continue;
      const list = offerRecordsByLine.get(key) || [];
      list.push(rec);
      offerRecordsByLine.set(key, list);
    }
    const draftCart = state.draft.length
      ? evaluateCartOffers(draftItemsForOfferEval(), state.offers, new Date(), { pricingMode: pricingModeForSelectedTable() })
      : null;
    const draftByIndex = new Map((draftCart?.lines || []).map((line) => [line.index, line]));
    const draftHtml = state.draft.length ? `
      <div class="rbd-section">
        <div class="rbd-section-title">Unsent Draft (Not Fired Yet)</div>
        ${state.draft.map((d, idx) => {
          const line = draftByIndex.get(idx) || null;
          const gross = d.price * d.quantity;
          const disc = line ? line.totalDiscount : 0;
          return `
          <div class="rbd-line">
            <span>${esc(d.itemName)}${d.variantName ? ` (${esc(d.variantName)})` : ""} × ${d.quantity}${disc > 0 ? `<span class="offer-chip">🏷️ ${esc(line.label)} −${esc(money(disc))}</span>` : ""}</span>
            <strong>${esc(money(gross - disc))}</strong>
          </div>`;
        }).join("")}
      </div>` : "";

    if (!items.length) {
      $("rbd-body").innerHTML = `
        <div class="rbd-section">
          <div class="rbd-section-title">${isPaid ? "Bill Settled" : "Empty Table Session"}</div>
          <div class="muted">${isPaid ? "Payment is settled. Close this session to make the table available." : "There are no fired items on this table. You can free it now."}</div>
        </div>
        ${draftHtml}`;
      return;
    }

    const foodItems = items.filter((it) => !String(it.routing || "").toUpperCase().includes("BAR"));
    const barItems = items.filter((it) => String(it.routing || "").toUpperCase().includes("BAR"));
    const renderItems = (list) => list.map((it) => {
      const lineKey = String(it.lineItemId || it.lineId || it.id || "");
      const recs = offerRecordsByLine.get(lineKey) || [];
      const offerDiscount = recs.reduce((s, r) => s + Number(r.discountAmount || 0), 0);
      const offerLabel = recs.map((r) => r.discountName || r.offerName).filter(Boolean).join(" + ") || it.offerLabel || "";
      const gross = Number(it.lineTotal ?? (Number(it.price || 0) * Number(it.quantity || 1)));
      const net = Math.max(0, gross - offerDiscount);
      return `
      <div class="rbd-line">
        <div>
          <strong>${esc(it.name)}</strong>
          <div class="muted" style="font-size:0.78rem">${it.quantity} × ${money(it.price)}</div>
          ${offerDiscount > 0 ? `<div class="offer-chip">🏷️ ${esc(offerLabel || "Offer")} −${esc(money(offerDiscount))}</div>` : ""}
        </div>
        <div style="text-align:right">
          ${offerDiscount > 0 ? `<div class="muted" style="font-size:0.78rem;text-decoration:line-through">${money(gross)}</div>` : ""}
          <strong>${money(net)}</strong>
        </div>
      </div>`;
    }).join("");

    const subtotal = Number(tax.taxableAmount ?? tax.subtotal ?? items.reduce((s, it) => s + Number(it.lineTotal ?? (it.price * it.quantity)), 0));
    const grossSales = Number(tax.grossSales ?? subtotal);
    const discountsTotal = Number(tax.discountsTotal ?? 0);
    const svc = Number(tax.serviceChargeAmount ?? 0);
    const beforeRound = Number(tax.billTotalBeforeRounding ?? tax.grandTotal ?? subtotal);
    const roundOff = Number(tax.roundOffAmount ?? 0);
    const payable = Number(tax.grandTotalPayable ?? tax.grandTotal ?? beforeRound);

    $("rbd-body").innerHTML = `
      ${foodItems.length ? `<div class="rbd-section"><div class="rbd-section-title">🍽️ Food Items (${foodItems.length})</div>${renderItems(foodItems)}</div>` : ""}
      ${barItems.length ? `<div class="rbd-section"><div class="rbd-section-title">🍸 Bar Items (${barItems.length})</div>${renderItems(barItems)}</div>` : ""}
      <div class="rbd-section">
        <div class="rbd-section-title">Tax &amp; Totals</div>
        ${discountsTotal > 0 ? `<div class="rbd-sum-row"><span>Gross Subtotal</span><span>${money(grossSales)}</span></div>
        <div class="rbd-sum-row" style="color:#86efac"><span>Offer Discounts</span><span>−${money(discountsTotal)}</span></div>` : ""}
        <div class="rbd-sum-row"><span>Subtotal</span><span>${money(subtotal)}</span></div>
        ${taxLines.map((tl) => `<div class="rbd-sum-row muted"><span>${esc(tl.label || tl.name || tl.taxType || "Tax")} (${Number(tl.rate ?? tl.percentage ?? 0)}%)</span><span>${money(tl.amount)}</span></div>`).join("")}
        ${svc > 0 ? `<div class="rbd-sum-row muted"><span>Service Charge</span><span>${money(svc)}</span></div>` : ""}
        ${roundOff > 0 ? `<div class="rbd-sum-row muted"><span>Bill Total</span><span>${money(beforeRound)}</span></div>` : ""}
        ${roundOff > 0 ? `<div class="rbd-sum-row muted"><span>Round Off</span><span>+${money(roundOff)}</span></div>` : ""}
        <div class="rbd-grand-row"><span>Total Payable</span><span>${money(payable)}</span></div>
      </div>
      ${draftHtml}`;
  } catch (err) {
    $("rbd-body").innerHTML = `<div class="rbd-section"><div class="muted">Could not load bill preview: ${esc(err.message)}</div></div>`;
  }
}

function openVariantModal(item) {
  $("var-item-name").textContent = item.item_name;
  $("var-list").innerHTML = (item.variants || []).map((v) => {
    const price = resolveItemPrice(item, v);
    const offer = offerForCaptainItem(item, v);
    const priceHtml = offer
      ? `<span class="price">${esc(money(offer.offerUnitPrice))}</span> <span class="offer-strike">${esc(money(price))}</span>${offer.type === "BOGO" ? `<div class="offer-bundle">${offer.bundleQty} for ₹${offer.bundleAmount}</div>` : ""}`
      : `<span class="price">${esc(money(price))}</span>`;
    return `<button type="button" class="var-btn" data-var-id="${esc(v.id)}">
      <span>${esc(v.name)}${offer ? `<div class="offer-badge">🏷️ ${esc(offerBadgeText(offer))}</div>` : ""}</span>
      <span style="text-align:right">${priceHtml}</span>
    </button>`;
  }).join("");
  $("var-list").dataset.itemCode = item.item_code;
  $("variant-modal").hidden = false;
}

async function fireDraftOrder() {
  if (!state.selectedSessionId || !state.draft.length) return;
  const btn = $("btn-fire-order");
  if (btn.dataset.busy === "true") return;
  btn.dataset.busy = "true";
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.classList.add("is-loading");
  btn.textContent = "Sending order…";
  try {
    const sig = buildDraftSubmissionSignature(state.selectedSessionId, state.draft, state.orderNote);
    if (!state.draftOperationId || state.draftPayloadSignature !== sig) {
      state.draftOperationId = createUuidV4();
      state.draftPayloadSignature = sig;
      saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote, {
        operationId: state.draftOperationId,
        payloadSignature: sig
      });
    }
    await api("/api/orders", {
      method: "POST",
      body: JSON.stringify({
        sessionId: state.selectedSessionId,
        idempotencyKey: state.draftOperationId,
        notes: String(state.orderNote || "").trim(),
        items: state.draft.map((d) => ({
          itemCode: d.itemCode,
          variantId: d.variantId,
          variantName: d.variantName,
          quantity: d.quantity,
          notes: String(d.notes || "").trim()
        }))
      })
    });
    clearDraftForSession(state.selectedSessionId);
    $("draft-order-drawer").hidden = true;
    state.draft = [];
    state.orderNote = "";
    state.draftOperationId = null;
    state.draftPayloadSignature = null;
    updateOrderFloatPills();
    toast("KOT / BOT fired to Kitchen & Bar!");
    // The POST is already accepted. A subsequent refresh/render problem must not
    // misreport a successful order as failed or leave the draft drawer stuck open.
    try {
      await refreshAll();
    } catch (firstRefreshErr) {
      // A brief LAN/API hiccup should not leave the captain with a stale table.
      // Retry only the read refresh; never repeat the successful order POST.
      console.warn("Captain refresh failed once after order submission; retrying:", firstRefreshErr);
      await new Promise((resolve) => setTimeout(resolve, 700));
      try {
        await refreshAll();
      } catch (refreshErr) {
        console.error("Order sent, but Captain refresh failed after retry:", refreshErr);
        toast("Order placed successfully. Table view could not refresh — tap Refresh or return to Floor.");
      }
    }
  } catch (err) {
    toast(`Order failed: ${err.message}`);
  } finally {
    btn.dataset.busy = "false";
    btn.classList.remove("is-loading");
    btn.textContent = originalLabel;
    btn.disabled = state.draft.length === 0;
  }
}

async function markTicketServed(ticketId, lineId = null) {
  try {
    await api(`/api/production/tickets/${encodeURIComponent(ticketId)}/state`, {
      method: "POST",
      body: JSON.stringify(lineId ? { status: "SERVED", lineId } : { status: "SERVED" })
    });
    await refreshAll();
    toast(lineId ? "Item marked Served" : "Order marked Served");
  } catch (err) {
    toast(err.message);
  }
}

async function serveAllTickets(ticketIds) {
  if (!ticketIds.length) return;
  try {
    await Promise.all(ticketIds.map((tid) =>
      api(`/api/production/tickets/${encodeURIComponent(tid)}/state`, {
        method: "POST",
        body: JSON.stringify({ status: "SERVED" })
      })
    ));
    await refreshAll();
    toast(`Marked ${ticketIds.length} ready ticket(s) Served`);
  } catch (err) {
    toast(`Serve all failed: ${err.message}`);
  }
}

async function sendBillToCashier() {
  if (!state.selectedSessionId) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(state.selectedSessionId)}/bill-revisions`, {
      method: "POST",
      body: JSON.stringify({ discountRecords: [], includeServiceCharge: true })
    });
    await api(`/api/sessions/${encodeURIComponent(state.selectedSessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "BILL_GENERATED", billStatus: "GENERATED" })
    });
    const sentSessionId = state.selectedSessionId;
    state.selectedTableId = null;
    state.selectedSessionId = null;
    clearDraftForSession(sentSessionId);
    await refreshAll();
    switchTab("floor");
    toast("Bill sent to Cashier");
  } catch (err) {
    toast(`Bill failed: ${err.message}`);
  }
}

async function closeSessionAndReturnFloor(msg) {
  if (!state.selectedSessionId) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(state.selectedSessionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "CLOSED" })
    });
    const closedSessionId = state.selectedSessionId;
    state.selectedTableId = null;
    state.selectedSessionId = null;
    clearDraftForSession(closedSessionId);
    await refreshAll();
    switchTab("floor");
    toast(msg);
  } catch (err) {
    toast(err.message);
  }
}

function openSwapTableModal() {
  const occupiedIds = new Set(state.sessions.map((s) => s.table_id));
  const avail = state.tables.filter((t) => !occupiedIds.has(t.id));
  const list = $("swap-table-list");
  list.innerHTML = avail.length
    ? avail.map((t) => {
        const area = areaForTable(t);
        return `<button type="button" class="var-btn" data-swap-target="${esc(t.id)}">
          <span>${esc(t.table_number || t.table_code)}</span>
          <span class="muted" style="font-size:.82rem">${esc(area?.area_name || "")} · ${esc(area?.pricing_mode || "AC")}</span>
        </button>`;
      }).join("")
    : `<p class="muted">No available tables right now.</p>`;
  $("swap-table-modal").hidden = false;
}

async function executeSwapTable(targetTableId) {
  $("swap-table-modal").hidden = true;
  if (!state.selectedSessionId || !targetTableId) return;
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(state.selectedSessionId)}/transfer`, {
      method: "POST",
      body: JSON.stringify({ targetTableId })
    });
    state.selectedTableId = targetTableId;
    await refreshAll();
    toast(`Swapped to ${res.transfer?.toTableCode || "new table"}`);
  } catch (err) {
    toast(`Swap failed: ${err.message}`);
  }
}

function openMoveItemModal(orderId, lineId, itemName) {
  state.pendingLineAction = { orderId, lineId, itemName };
  $("move-item-title").textContent = `Move: ${itemName}`;
  const activeTargets = state.sessions.filter((s) => {
    if (s.id === state.selectedSessionId) return false;
    const st = String(s.status || "").toUpperCase();
    const bs = String(s.bill_status || "").toUpperCase();
    return !["CLOSED", "BILL_GENERATED", "PAYMENT_RECEIVED"].includes(st) && !["GENERATED", "PAID"].includes(bs);
  });
  const list = $("move-table-list");
  list.innerHTML = activeTargets.length
    ? activeTargets.map((s) => {
        const tbl = state.tables.find((t) => t.id === s.table_id);
        return `<button type="button" class="var-btn" data-move-sess="${esc(s.id)}">
          <span>${esc(tbl?.table_number || s.table_code || "Table")}</span>
          <span class="muted" style="font-size:.82rem">${s.guest_count || 1} guests</span>
        </button>`;
      }).join("")
    : `<p class="muted">No other active tables available to move to.</p>`;
  $("move-item-modal").hidden = false;
}

async function executeMoveItem(targetSessionId) {
  $("move-item-modal").hidden = true;
  const act = state.pendingLineAction;
  state.pendingLineAction = null;
  if (!act || !targetSessionId) return;
  try {
    const res = await api(`/api/orders/${encodeURIComponent(act.orderId)}/transfer-line`, {
      method: "POST",
      body: JSON.stringify({ lineId: act.lineId, targetSessionId })
    });
    await refreshAll();
    toast(`Moved item to ${res.destinationTableCode || "table"}`);
  } catch (err) {
    toast(`Move failed: ${err.message}`);
  }
}

function openCancelModal(orderId, lineId, itemName, ticketStatus) {
  state.pendingLineAction = { orderId, lineId, itemName, ticketStatus };
  $("cancel-item-title").textContent = `Cancel: ${itemName}`;
  $("cancel-item-note").textContent = ticketStatus === "QUEUED"
    ? "Queued item — cancels immediately on tap:"
    : `Item is ${ticketStatus} — sends cancellation request to Kitchen/Bar:`;
  $("cancel-modal").hidden = false;
}

async function executeCancelItem(reasonCode) {
  $("cancel-modal").hidden = true;
  const act = state.pendingLineAction;
  state.pendingLineAction = null;
  if (!act) return;
  try {
    const res = await api(`/api/orders/${encodeURIComponent(act.orderId)}/cancel-line`, {
      method: "POST",
      body: JSON.stringify({ lineId: act.lineId, reasonCode })
    });
    await refreshAll();
    toast(res.status === "CANCELLED" ? "Item cancelled" : "Cancellation request sent");
  } catch (err) {
    toast(`Cancel failed: ${err.message}`);
  }
}

/* ---------------- EVENTS & BOOT ---------------- */
function bindEvents() {
  $("cap-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tab]");
    if (btn) switchTab(btn.dataset.tab);
  });
  $("cap-desktop-link").addEventListener("click", () => { window.location.href = "/app"; });
  $("cap-logout").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    handleUnauthorized();
  });
  $("area-chips").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-area]");
    if (btn) { state.areaId = btn.dataset.area; renderFloor(); }
  });
  $("floor-grid").addEventListener("click", (e) => {
    const card = e.target.closest("[data-table]");
    if (!card) return;
    const table = state.tables.find((t) => t.id === card.dataset.table);
    if (!table) return;
    const sess = activeSessionForTable(table.id);
    if (!sess) { openSeatModal(table); return; }
    const orders = sessionOrders(sess.id);
    const stage = deriveSessionStage(sess, orders, sessionTickets(sess.id));
    const activeItems = countActiveOrderItems(orders);
    if (stage === "PAID_CLEARING") {
      closeFloorSession(table, sess);
      return;
    }
    if (activeItems === 0) {
      openEmptySessionChoice(table, sess);
      return;
    }
    state.selectedTableId = table.id;
    state.selectedSessionId = sess.id;
    applyLoadedDraft(sess.id);
    switchTab("order");
  });
  $("guest-chips").addEventListener("click", (e) => {
    const g = e.target.closest("[data-g]");
    if (g) seatAndOpenTable(Number(g.dataset.g));
  });
  const submitCustomGuests = () => {
    const val = parseInt($("seat-custom-count")?.value || "", 10);
    if (!Number.isInteger(val) || val < 1 || val > 99) {
      toast("Enter a valid guest count (1–99)");
      return;
    }
    seatAndOpenTable(val);
  };
  $("seat-custom-go")?.addEventListener("click", submitCustomGuests);
  $("seat-custom-count")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); submitCustomGuests(); }
  });
  $("empty-session-continue").addEventListener("click", continueEmptySession);
  $("empty-session-close").addEventListener("click", closeChosenEmptySession);
  $("empty-session-cancel").addEventListener("click", () => { $("empty-session-choice").hidden = true; state.emptySessionChoice = null; });
  $("empty-session-choice").addEventListener("click", (e) => { if (e.target === $("empty-session-choice")) { $("empty-session-choice").hidden = true; state.emptySessionChoice = null; } });
  $("seat-cancel").addEventListener("click", () => { $("seat-modal").hidden = true; });
  $("var-cancel").addEventListener("click", () => { $("variant-modal").hidden = true; });
  $("var-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-var-id]");
    if (!btn) return;
    const item = state.menu.find((m) => m.item_code === $("var-list").dataset.itemCode);
    const variant = item?.variants?.find((v) => String(v.id) === btn.dataset.varId);
    $("variant-modal").hidden = true;
    if (item && variant) addToDraft(item, variant);
  });
  $("menu-search").addEventListener("input", (e) => { state.search = e.target.value; renderOrderPad(); });
  $("search-clear").addEventListener("click", () => { state.search = ""; $("menu-search").value = ""; renderOrderPad(); });
  $("diet-filters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-diet]");
    if (btn) { state.diet = btn.dataset.diet; renderOrderPad(); }
  });
  $("cat-chips").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cat]");
    if (btn) { state.category = btn.dataset.cat; renderOrderPad(); }
  });
  $("menu-grid").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-item]");
    if (!btn) return;
    const item = state.menu.find((m) => m.item_code === btn.dataset.item);
    if (!item) return;
    if (item.has_variants && Array.isArray(item.variants) && item.variants.length > 0) openVariantModal(item);
    else addToDraft(item);
  });
  $("draft-list").addEventListener("click", (e) => {
    const noteBtn = e.target.closest("[data-note-key]");
    if (noteBtn) {
      const item = state.draft.find((d) => d.key === noteBtn.dataset.noteKey);
      if (!item) return;
      state.noteTargetKey = item.key;
      $("note-modal-title").textContent = `Note · ${item.itemName}${item.variantName ? ` (${item.variantName})` : ""}`;
      $("note-modal-input").value = item.notes || "";
      $("note-modal").hidden = false;
      $("note-modal-input").focus();
      return;
    }
    const btn = e.target.closest("[data-step]");
    if (!btn) return;
    const delta = Number(btn.dataset.delta);
    const item = state.draft.find((d) => d.key === btn.dataset.step);
    if (!item) return;
    item.quantity += delta;
    if (item.quantity <= 0) state.draft = state.draft.filter((d) => d.key !== btn.dataset.step);
    saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
    renderOrderPad();
  });
  $("order-note-input")?.addEventListener("input", (e) => {
    state.orderNote = e.target.value;
    saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
  });
  $("note-quick-chips")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-quick-note]");
    if (!chip) return;
    const input = $("note-modal-input");
    const next = chip.dataset.quickNote;
    const cur = String(input.value || "").trim();
    if (!cur) input.value = next;
    else if (!cur.toLowerCase().includes(next.toLowerCase())) input.value = `${cur}, ${next}`;
  });
  $("note-cancel")?.addEventListener("click", () => {
    state.noteTargetKey = null;
    $("note-modal").hidden = true;
  });
  $("note-clear")?.addEventListener("click", () => {
    const item = state.draft.find((d) => d.key === state.noteTargetKey);
    if (item) item.notes = "";
    state.noteTargetKey = null;
    $("note-modal").hidden = true;
    saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
    renderOrderPad();
    if (!$("draft-order-drawer").hidden) renderDraftDrawer();
  });
  $("note-save")?.addEventListener("click", () => {
    const item = state.draft.find((d) => d.key === state.noteTargetKey);
    if (item) item.notes = String($("note-modal-input").value || "").trim();
    state.noteTargetKey = null;
    $("note-modal").hidden = true;
    saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
    renderOrderPad();
    if (!$("draft-order-drawer").hidden) renderDraftDrawer();
  });
  document.addEventListener("click", (e) => {
    const serveBtn = e.target.closest("[data-serve-ticket]");
    if (serveBtn) { markTicketServed(serveBtn.dataset.serveTicket, serveBtn.dataset.serveLine || null); return; }
    const moveBtn = e.target.closest("[data-move-line]");
    if (moveBtn) { openMoveItemModal(moveBtn.dataset.moveOrder, moveBtn.dataset.moveLine, moveBtn.dataset.moveName); return; }
    const cancelBtn = e.target.closest("[data-cancel-line]");
    if (cancelBtn) { openCancelModal(cancelBtn.dataset.cancelOrder, cancelBtn.dataset.cancelLine, cancelBtn.dataset.cancelName, cancelBtn.dataset.cancelStatus); }
  });
  $("btn-serve-all-pickup").addEventListener("click", () => serveAllTickets(readyTickets().map((t) => t.id)));
  $("btn-serve-all-session").addEventListener("click", () => {
    if (!state.selectedSessionId) return;
    const ids = sessionTickets(state.selectedSessionId).filter((t) => t.status === "READY").map((t) => t.id);
    serveAllTickets(ids);
  });
  $("btn-swap-table").addEventListener("click", openSwapTableModal);
  $("swap-cancel").addEventListener("click", () => { $("swap-table-modal").hidden = true; });
  $("swap-table-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-swap-target]");
    if (btn) executeSwapTable(btn.dataset.swapTarget);
  });
  $("move-cancel").addEventListener("click", () => { $("move-item-modal").hidden = true; });
  $("move-table-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-move-sess]");
    if (btn) executeMoveItem(btn.dataset.moveSess);
  });
  $("cancel-close").addEventListener("click", () => { $("cancel-modal").hidden = true; });
  $("cancel-reasons").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-reason]");
    if (btn) executeCancelItem(btn.dataset.reason);
  });
  $("btn-back-floor").addEventListener("click", () => switchTab("floor"));
  $("draft-float-pill").addEventListener("click", openDraftDrawer);
  $("running-float-pill").addEventListener("click", openRunningBillDrawer);
  const floatDock = $("order-float-dock");
  const floatGrip = $("order-float-grip");
  let floatDrag = null;
  try { const saved = JSON.parse(localStorage.getItem("anchor_captain_float_dock") || "null"); if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) { floatDock.style.left = saved.left + "px"; floatDock.style.top = saved.top + "px"; floatDock.style.right = "auto"; floatDock.style.bottom = "auto"; } } catch {}
  floatGrip.addEventListener("pointerdown", (e) => { const rect = floatDock.getBoundingClientRect(); floatDrag = { id:e.pointerId, x:e.clientX, y:e.clientY, left:rect.left, top:rect.top, moved:false }; floatGrip.setPointerCapture(e.pointerId); e.preventDefault(); });
  floatGrip.addEventListener("pointermove", (e) => { if (!floatDrag || floatDrag.id !== e.pointerId) return; const dx=e.clientX-floatDrag.x, dy=e.clientY-floatDrag.y; if (Math.abs(dx)+Math.abs(dy)>4) floatDrag.moved=true; if (!floatDrag.moved) return; const left=Math.max(4,Math.min(window.innerWidth-floatDock.offsetWidth-4,floatDrag.left+dx)); const top=Math.max(4,Math.min(window.innerHeight-floatDock.offsetHeight-4,floatDrag.top+dy)); floatDock.style.left=left+"px"; floatDock.style.top=top+"px"; floatDock.style.right="auto"; floatDock.style.bottom="auto"; });
  floatGrip.addEventListener("pointerup", () => { if (!floatDrag) return; if (floatDrag.moved) { const rect=floatDock.getBoundingClientRect(); try { localStorage.setItem("anchor_captain_float_dock", JSON.stringify({left:rect.left,top:rect.top})); } catch {} } floatDrag=null; });
  floatGrip.addEventListener("pointercancel", () => { floatDrag=null; });
  $("draft-open-strip").addEventListener("click", openDraftDrawer);
  $("draft-drawer-body").addEventListener("click", (e) => {
    const clear = e.target.closest("[data-drawer-clear]");
    if (clear) {
      if (!state.draft.length || !window.confirm("Clear all unsent draft items?")) return;
      clearDraftForSession(state.selectedSessionId);
      renderOrderPad();
      renderDraftDrawer();
      toast("Draft cleared");
      return;
    }
    const remove = e.target.closest("[data-drawer-remove]");
    if (remove) {
      state.draft = state.draft.filter((d) => d.key !== remove.dataset.drawerRemove);
      saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote);
      renderOrderPad();
      renderDraftDrawer();
      return;
    }
    const step = e.target.closest("[data-drawer-step]");
    if (step) { const item = state.draft.find((d) => d.key === step.dataset.drawerStep); if (!item) return; item.quantity += Number(step.dataset.delta); if (item.quantity <= 0) state.draft = state.draft.filter((d) => d.key !== step.dataset.drawerStep); saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote); renderOrderPad(); renderDraftDrawer(); return; }
    const note = e.target.closest("[data-drawer-note]");
    if (note) { const item = state.draft.find((d) => d.key === note.dataset.drawerNote); if (!item) return; state.noteTargetKey = item.key; $("note-modal-title").textContent = "Note · " + item.itemName; $("note-modal-input").value = item.notes || ""; $("note-modal").hidden = false; $("note-modal-input").focus(); }
  });
  $("draft-drawer-body").addEventListener("input", (e) => { if (e.target.id === "draft-drawer-note") { state.orderNote = e.target.value; saveDraftForSession(state.selectedSessionId, state.draft, state.orderNote); if ($("order-note-input")) $("order-note-input").value = state.orderNote; } });
  $("draft-drawer-close").addEventListener("click", () => { $("draft-order-drawer").hidden = true; });
  $("draft-add-more").addEventListener("click", () => {
    $("draft-order-drawer").hidden = true;
    $("view-order").classList.remove("cart-collapsed");
    if (window.innerWidth <= 860) $("view-order").classList.add("cart-collapsed");
  });
  $("draft-drawer-fire").addEventListener("click", fireDraftOrder);
  $("running-bill-strip").addEventListener("click", openRunningBillDrawer);
  $("running-bill-strip").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openRunningBillDrawer(); }
  });
  $("rbd-close").addEventListener("click", () => { $("running-bill-drawer").hidden = true; });
  $("rbd-close-btn").addEventListener("click", () => { $("running-bill-drawer").hidden = true; });
  $("rbd-close-paid").addEventListener("click", () => {
    $("running-bill-drawer").hidden = true;
    closeSessionAndReturnFloor("Payment settled. Table is now free.");
  });
  $("rbd-free-empty").addEventListener("click", () => {
    $("running-bill-drawer").hidden = true;
    closeSessionAndReturnFloor("Empty table session closed. Table is now free.");
  });
  $("running-bill-drawer").addEventListener("click", (e) => {
    if (e.target.id === "running-bill-drawer") $("running-bill-drawer").hidden = true;
  });
  $("rbd-send-cashier").addEventListener("click", () => {
    $("running-bill-drawer").hidden = true;
    sendBillToCashier();
  });
  $("btn-open-cart").addEventListener("click", () => { $("view-order").classList.remove("cart-collapsed"); openRunningBillDrawer(); });
  $("btn-close-cart").addEventListener("click", () => $("view-order").classList.add("cart-collapsed"));
  $("btn-fire-order").addEventListener("click", fireDraftOrder);
  $("btn-send-cashier").addEventListener("click", sendBillToCashier);
  $("btn-clear-table").addEventListener("click", () => closeSessionAndReturnFloor("Table cleared & available"));
  $("btn-close-empty").addEventListener("click", () => closeSessionAndReturnFloor("Table freed"));
}

async function boot() {
  renderPinPad();
  bindEvents();
  if (state.token) {
    try {
      const me = await api("/api/me");
      if (!isWaiterRole(me.staff)) {
        await rejectNonWaiter(state.token);
        return;
      }
      state.staff = me.staff;
      await enterWorkspace();
      return;
    } catch {
      sessionStorage.removeItem(TOKEN_KEY);
      state.token = "";
    }
  }
  showAuth();
}

boot();
