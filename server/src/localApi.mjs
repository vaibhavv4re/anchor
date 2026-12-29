import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hashPin, verifyPin, issueToken, tokenHash, generateDeviceSecret, hashSecret, verifySecret } from "./security.mjs";
import { normalizeRoleId } from "../../businessos/platform/authorization/roleCatalog.js";
import { resolveMenuVariant, resolveEffectiveUnitPrice } from "./services/menuPricingService.mjs";
import { normalizeOffer, evaluateLineOffers } from "../../businessos/platform/offers/offerEngine.js";
import { computeSessionBillPreview, generateBillRevision, issueSessionInvoices, settleSessionAndIssueInvoices } from "./services/billingService.mjs";
import {
  postStockOperation,
  consumeInventoryForReadyTicket,
  reverseInventoryForCancelledOrderOrTicket,
  reverseStockConsumptionForOperation,
  waiveStockException,
  recordWastage,
  recordApprovedAdjustment,
  revalueStockBalance,
  reconcileInventoryLedger
} from "./services/inventoryService.mjs";
import {
  enqueueTicketPrintJobs,
  formatTestSlipEscPos,
  sendRawTcp9100,
  claimPendingPrintJobs,
  retryPrintJob,
  enqueueCashierReceiptPrintJobs,
  enqueueCashierDocumentPrintJob,
  dispatchRawTcpJob,
  dispatchRawTcpJobsIfNeeded
} from "./services/printService.mjs";
import { listCollection, upsertCollectionRecord, deleteCollectionRecord, SUPPORTED_COLLECTIONS } from "./services/collectionRouter.mjs";
import { canAccessCollection, isRetailSaleConsumption, isRetailLocationBalance } from "./security/collectionPermissions.mjs";
import { transitionTicketState, mergeOrderPatchTickets, mergeOrderPatchItems, reopenedLineIdsFromTickets, reconcileOrderTicketState } from "./services/ticketStateService.mjs";
import { readSyncConfig } from "./syncConfig.mjs";
import { SYNC_TABLES } from "./syncManifest.mjs";
import { runSyncCycle, runOutboxSyncCycle } from "./syncWorker.mjs";
import { errorLogService } from "./services/errorLogService.mjs";
import { buildDailyChopdiReport } from "./services/chopdiService.mjs";

function normalizeStoredOffers(rows = []) {
  const offers = [];
  for (const row of rows) {
    try {
      const stored = (row.data && typeof row.data === "object") ? row.data : {};
      offers.push(normalizeOffer({
        ...stored,
        id: row.id,
        code: row.code || stored.code || null,
        name: row.name || stored.name || "",
        type: stored.type || row.offer_type,
        offerType: stored.offerType || row.offer_type,
        status: row.status || stored.status || "ACTIVE",
        priority: row.priority ?? stored.priority ?? 0
      }));
    } catch { /* Skip malformed offers; ordering must never fail on bad promo data. */ }
  }
  return offers;
}

const clientLogRate = new Map();
function allowClientLog(key) {
  const now = Date.now();
  const entry = clientLogRate.get(key);
  if (!entry || now - entry.start > 60000) {
    clientLogRate.set(key, { start: now, count: 1 });
    return true;
  }
  if (entry.count >= 30) return false;
  entry.count++;
  return true;
}

const SERVER_PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const SERVER_VERSION = String(SERVER_PKG.version || "0.1.0");
const MIN_AGENT_VERSION = "1.0.0";
const MIN_CLIENT_VERSION = "1.0.0";

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

const SESSION_HOURS = 12;
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export function buildOrderFingerprint(sessionId, lines) {
  const canonical = { sessionId: String(sessionId), items: (Array.isArray(lines) ? lines : []).map(line => ({
    itemCode: String(line.itemCode || ""),
    variantId: line.variantId ? String(line.variantId) : null,
    quantity: Number(line.quantity),
    overridePrice: line.overridePrice != null ? Number(line.overridePrice) : null,
    notes: String(line.notes || "").slice(0, 500)
  })) };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function createLocalApi(database, { realtime = null } = {}) {
  if (realtime && typeof realtime.attachDatabase === "function") {
    realtime.attachDatabase(database);
  }
  const printAgents = new Map();
  let syncInProgress = false;
  const AGENT_ONLINE_WINDOW_MS = 35000;
  const emit = (tenantId, eventType, payload) => {
    if (realtime && typeof realtime.publish === "function") {
      realtime.publish(tenantId, eventType, payload);
    }
  };

  async function authenticate(request, url = null) {
    const header = request.headers.authorization || "";
    let token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token && url && url.pathname === "/api/events/stream") {
      const ticket = String(url.searchParams.get("ticket") || "");
      if (ticket) {
        return realtime?.consumeStreamTicket?.(ticket) || null;
      }
      token = String(url.searchParams.get("token") || "");
    }
    if (!token || token.length > 256) return null;
    const hashed = tokenHash(token);
    const result = await database.query(
      `SELECT 'STAFF' AS principal_type, s.id AS session_id, s.tenant_id, s.staff_id, s.expires_at,
              e.name, e.role_id, e.workspace, NULL::text AS device_id, NULL::text AS agent_id
       FROM anchor_local_sessions s JOIN anchor_local_staff e
         ON e.id=s.staff_id AND e.tenant_id=s.tenant_id
       WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW()
         AND e.status='ACTIVE'`, [hashed]);
    if (result.rows[0]) return result.rows[0];

    const devRes = await database.query(
      `SELECT 'PRINT_AGENT' AS principal_type, ds.id AS session_id, ds.tenant_id, d.id AS staff_id, ds.expires_at,
              d.agent_id AS name, 'role-print-agent' AS role_id, 'printing' AS workspace,
              d.device_id, d.agent_id
       FROM anchor_local_device_sessions ds
       JOIN anchor_local_print_agents d ON d.id=ds.device_record_id AND d.tenant_id=ds.tenant_id
       WHERE ds.token_hash=$1 AND ds.revoked_at IS NULL AND ds.expires_at>NOW()
         AND d.status='ACTIVE'`, [hashed]);
    return devRes.rows[0] || null;
  }

  async function route(request, response, url) {
    if (request.method === "POST" && url.pathname === "/api/auth/login") {
      const ip = request.socket?.remoteAddress || "unknown";
      const now = Date.now();
      const prior = loginAttempts.get(ip);
      if (prior && now < prior.resetAt && prior.count >= MAX_LOGIN_ATTEMPTS) {
        return send(response, 429, {error:"LOGIN_TEMPORARILY_BLOCKED"});
      }
      if (!prior || now >= prior.resetAt) loginAttempts.set(ip,{count:0,resetAt:now+LOGIN_WINDOW_MS});
      const body = await readJson(request);
      const pin = String(body.pin || "");
      if (!/^\d{4,8}$/.test(pin)) return send(response, 400, {error:"INVALID_PIN_FORMAT"});
      const result = await database.query(
        "SELECT id,tenant_id,name,role_id,workspace,pin_hash FROM anchor_local_staff WHERE status='ACTIVE'");
      const matches=[];
      for (const staff of result.rows) if (await verifyPin(pin,staff.pin_hash)) matches.push(staff);
      if (matches.length !== 1) {
        const attempt=loginAttempts.get(ip); attempt.count++;
        return send(response,401,{error:"INVALID_CREDENTIALS"});
      }
      loginAttempts.delete(ip);
      const match=matches[0];
      const issued=issueToken();
      const sessionId=randomUUID();
      await database.query(
        `INSERT INTO anchor_local_sessions (id,tenant_id,staff_id,token_hash,expires_at)
         VALUES ($1,$2,$3,$4,NOW()+($5 * INTERVAL '1 hour'))`,
        [sessionId,match.tenant_id,match.id,issued.hash,SESSION_HOURS]);
      await database.query(
        `INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id)
         VALUES ($1,$2,'AUTH_LOGIN','staff_session',$3)`,
        [match.tenant_id,match.id,sessionId]);
      return send(response,200,{token:issued.token,expiresInSeconds:SESSION_HOURS*3600,
        staff:{id:match.id,tenantId:match.tenant_id,name:match.name,roleId:match.role_id,workspace:match.workspace}});
    }

    if (request.method === "POST" && url.pathname === "/api/print-agents/auth") {
      const ip = request.socket?.remoteAddress || "unknown";
      const now = Date.now();
      const prior = loginAttempts.get(`dev:${ip}`);
      if (prior && now < prior.resetAt && prior.count >= MAX_LOGIN_ATTEMPTS) {
        return send(response, 429, { error: "LOGIN_TEMPORARILY_BLOCKED" });
      }
      if (!prior || now >= prior.resetAt) loginAttempts.set(`dev:${ip}`, { count: 0, resetAt: now + LOGIN_WINDOW_MS });
      const body = await readJson(request);
      const deviceId = String(body.deviceId || body.device_id || "").trim();
      const deviceSecret = String(body.deviceSecret || body.secret || "");
      const agentVersion = body.agentVersion ? String(body.agentVersion).trim().slice(0, 32) : null;
      if (agentVersion && compareSemver(agentVersion, MIN_AGENT_VERSION) < 0) {
        return send(response, 426, {
          error: "AGENT_VERSION_UNSUPPORTED",
          agentVersion,
          minAgentVersion: MIN_AGENT_VERSION,
          serverVersion: SERVER_VERSION
        });
      }
      if (!deviceId || deviceSecret.length < 16) {
        const attempt = loginAttempts.get(`dev:${ip}`); attempt.count++;
        return send(response, 400, { error: "INVALID_DEVICE_CREDENTIALS" });
      }
      const res = await database.query(
        "SELECT id, tenant_id, device_id, agent_id, credential_hash, status FROM anchor_local_print_agents WHERE device_id=$1",
        [deviceId]
      );
      if (!res.rowCount) {
        const attempt = loginAttempts.get(`dev:${ip}`); attempt.count++;
        return send(response, 401, { error: "INVALID_DEVICE_CREDENTIALS" });
      }
      const dev = res.rows[0];
      if (dev.status !== "ACTIVE") {
        await database.query(
          "INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,'PRINT_AGENT_AUTH_REJECTED','print_agent',$3,$4::jsonb)",
          [dev.tenant_id, dev.device_id, dev.id, JSON.stringify({ reason: "DEVICE_REVOKED", ip })]
        );
        return send(response, 403, { error: "DEVICE_REVOKED" });
      }
      const ok = await verifySecret(deviceSecret, dev.credential_hash);
      if (!ok) {
        const attempt = loginAttempts.get(`dev:${ip}`); attempt.count++;
        await database.query(
          "INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,'PRINT_AGENT_AUTH_REJECTED','print_agent',$3,$4::jsonb)",
          [dev.tenant_id, dev.device_id, dev.id, JSON.stringify({ reason: "INVALID_SECRET", ip })]
        );
        return send(response, 401, { error: "INVALID_DEVICE_CREDENTIALS" });
      }
      loginAttempts.delete(`dev:${ip}`);
      const issued = issueToken();
      const sessionId = randomUUID();
      await database.query(
        `INSERT INTO anchor_local_device_sessions (id,tenant_id,device_record_id,token_hash,expires_at)
         VALUES ($1,$2,$3,$4,NOW()+($5 * INTERVAL '1 hour'))`,
        [sessionId, dev.tenant_id, dev.id, issued.hash, SESSION_HOURS]
      );
      await database.query(
        "UPDATE anchor_local_print_agents SET last_seen_at=NOW(), last_ip=$2, updated_at=NOW() WHERE id=$1",
        [dev.id, ip]
      );
      await database.query(
        "INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,'PRINT_AGENT_AUTH','print_agent',$3,$4::jsonb)",
        [dev.tenant_id, dev.device_id, dev.id, JSON.stringify({ sessionId, agentId: dev.agent_id, ip })]
      );
      return send(response, 200, {
        token: issued.token,
        expiresInSeconds: SESSION_HOURS * 3600,
        device: { id: dev.id, tenantId: dev.tenant_id, deviceId: dev.device_id, agentId: dev.agent_id, principalType: "PRINT_AGENT" },
        compatibility: { serverVersion: SERVER_VERSION, minAgentVersion: MIN_AGENT_VERSION }
      });
    }

    const actor=await authenticate(request,url);
    if(!actor)return send(response,401,{error:"UNAUTHENTICATED"});
    if(actor.principal_type==="PRINT_AGENT"){
      const isHeartbeat=request.method==="POST"&&url.pathname==="/api/print-agents/heartbeat";
      const isPendingJobs=request.method==="GET"&&url.pathname==="/api/print-jobs/pending";
      const isJobAck=request.method==="POST"&&/^\/api\/print-jobs\/([A-Za-z0-9._:-]+)\/ack$/.test(url.pathname);
      if(!isHeartbeat&&!isPendingJobs&&!isJobAck){
        return send(response,403,{error:"DEVICE_SCOPE_FORBIDDEN",path:url.pathname});
      }
    }
    if(request.method==="POST"&&url.pathname==="/api/events/ticket"){
      if(!realtime||typeof realtime.issueStreamTicket!=="function")return send(response,503,{error:"REALTIME_UNAVAILABLE"});
      const issued=realtime.issueStreamTicket({
        tenantId:actor.tenant_id,
        staffId:actor.staff_id,
        roleId:actor.role_id,
        principalType:actor.principal_type||"STAFF"
      });
      return send(response,201,issued);
    }

    if(request.method==="GET"&&url.pathname==="/api/events/stream"){
      if(!realtime)return send(response,503,{error:"REALTIME_UNAVAILABLE"});
      const lastEventId=request.headers["last-event-id"]||url.searchParams.get("lastEventId")||null;
      realtime.subscribe(actor.tenant_id,actor.staff_id,response,{lastEventId});
      return;
    }
    if(request.method==="POST"&&url.pathname==="/api/auth/logout"){
      await database.query("UPDATE anchor_local_sessions SET revoked_at=NOW() WHERE id=$1",[actor.session_id]);
      return send(response,200,{ok:true});
    }
    if(request.method==="GET"&&url.pathname==="/api/me")
      return send(response,200,{staff:{id:actor.staff_id,name:actor.name,roleId:actor.role_id,workspace:actor.workspace},tenantId:actor.tenant_id});
    if(request.method==="GET"&&url.pathname==="/api/floor"){
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
      const [areas,tables,sessions,allSessions]=await Promise.all([
        database.query("SELECT id,area_code,area_name,area_type,pricing_mode FROM anchor_local_dining_areas WHERE tenant_id=$1 AND status='ACTIVE' ORDER BY sort_order,area_name",[actor.tenant_id]),
        database.query("SELECT id,area_id,table_code,table_number,seats,shape FROM anchor_local_tables WHERE tenant_id=$1 AND status='ACTIVE' ORDER BY area_id,sort_order,table_code",[actor.tenant_id]),
        database.query("SELECT id,table_id,table_code,table_number,status,bill_status,pricing_mode,waiter_id,waiter_name,guest_count,data,opened_at FROM anchor_local_table_sessions WHERE tenant_id=$1 AND status NOT IN ('CLOSED','CANCELLED','ARCHIVED') ORDER BY opened_at",[actor.tenant_id]),
        database.query("SELECT id,table_id,table_code,table_number,status,bill_status,pricing_mode,waiter_id,waiter_name,guest_count,data,opened_at,closed_at FROM anchor_local_table_sessions WHERE tenant_id=$1 ORDER BY opened_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,(page-1)*pageSize])
      ]);
      return send(response,200,{areas:areas.rows,tables:tables.rows,sessions:sessions.rows,allSessions:allSessions.rows.slice(0,pageSize),page,pageSize,hasMore:{allSessions:allSessions.rows.length>pageSize}});
    }
    if(request.method==="GET"&&url.pathname==="/api/menu/catalog"){
      const access=canAccessCollection(actor.role_id,"kitchen_menu_items","GET");
      if(!access.allowed)return send(response,403,{error:access.reason||"FORBIDDEN"});
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
      const result=await database.query(
        `SELECT id,item_code,item_name,category,description,selling_price,selling_price_ac,selling_price_non_ac,
                is_market_price,has_variants,variants,linked_inventory_sku,consumption_mode,recipe_id,
                tax_profile,dietary_type,routing,availability_status,lifecycle_status,data
         FROM anchor_local_menu_items
         WHERE tenant_id=$1
         ORDER BY category,item_name,id LIMIT $2 OFFSET $3`,[actor.tenant_id,pageSize+1,(page-1)*pageSize]);
      return send(response,200,{items:result.rows.slice(0,pageSize),page,pageSize,hasMore:result.rows.length>pageSize});
    }

    if(request.method==="GET"&&url.pathname==="/api/menu"){
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
      const result=await database.query(
        `SELECT id,item_code,item_name,category,description,selling_price,selling_price_ac,selling_price_non_ac,
                is_market_price,has_variants,variants,linked_inventory_sku,consumption_mode,recipe_id,
                tax_profile,dietary_type,routing,availability_status,lifecycle_status,data
         FROM anchor_local_menu_items
         WHERE tenant_id=$1 AND lifecycle_status='ACTIVE' AND availability_status='AVAILABLE'
         ORDER BY category,item_name,id LIMIT $2 OFFSET $3`,[actor.tenant_id,pageSize+1,(page-1)*pageSize]);
      return send(response,200,{items:result.rows.slice(0,pageSize),page,pageSize,hasMore:result.rows.length>pageSize});
    }
    if(request.method==="GET"&&url.pathname==="/api/offers"){
      const offersRes=await database.query(
        "SELECT id,code,name,offer_type,status,priority,data FROM anchor_local_offers WHERE tenant_id=$1 AND COALESCE(status,'ACTIVE')<>'ARCHIVED'",
        [actor.tenant_id]
      );
      return send(response,200,{offers:normalizeStoredOffers(offersRes.rows)});
    }
    if(request.method==="POST"&&url.pathname==="/api/sessions"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-manager","role-admin","role-owner","role-cashier"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      if(!body.tableId)return send(response,400,{error:"TABLE_REQUIRED"});
      const guestCount=Math.max(1,parseInt(body.guestCount||2,10)||2);
      const result=await database.transaction(async client=>{
        const table=await client.query(
          `SELECT t.id,t.table_code,t.table_number,a.pricing_mode
           FROM anchor_local_tables t
           LEFT JOIN anchor_local_dining_areas a ON a.id=t.area_id AND a.tenant_id=t.tenant_id
           WHERE t.id=$1 AND t.tenant_id=$2 AND t.status='ACTIVE' FOR UPDATE OF t`,[body.tableId,actor.tenant_id]);
        if(!table.rowCount)throw httpError(404,"TABLE_NOT_FOUND");
        const active=await client.query("SELECT id FROM anchor_local_table_sessions WHERE table_id=$1 AND tenant_id=$2 AND status NOT IN ('CLOSED','CANCELLED','ARCHIVED') FOR UPDATE",[body.tableId,actor.tenant_id]);
        if(active.rowCount)throw httpError(409,"TABLE_ALREADY_OCCUPIED");
        const id=(body.id&&/^[A-Za-z0-9._:-]{4,80}$/.test(String(body.id)))?String(body.id):randomUUID();
        const tRow=table.rows[0];
        const initialStatus=String(body.status||"GUESTS_SEATED");
        await client.query(
          `INSERT INTO anchor_local_table_sessions
           (id,tenant_id,table_id,table_code,table_number,status,bill_status,opened_by,waiter_id,waiter_name,guest_count,pricing_mode)
           VALUES ($1,$2,$3,$4,$5,$6,'UNBILLED',$7,$7,$8,$9,$10)`,
          [id,actor.tenant_id,body.tableId,tRow.table_code,tRow.table_number,initialStatus,actor.staff_id,actor.name,guestCount,tRow.pricing_mode||null]);
        await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id) VALUES ($1,$2,'TABLE_SEATED','table_session',$3)",[actor.tenant_id,actor.staff_id,id]);
        return {id,tableId:body.tableId,tableCode:tRow.table_code,tableNumber:tRow.table_number,pricingMode:tRow.pricing_mode||null,guestCount,status:initialStatus,billStatus:"UNBILLED"};
      });
      emit(actor.tenant_id,"FLOOR_UPDATED",{action:"SEATED",sessionId:result.id,tableId:result.tableId});
      return send(response,201,{session:result});
    }
    if(request.method==="POST"&&url.pathname==="/api/orders"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-manager","role-admin","role-owner","role-cashier"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const lines=Array.isArray(body.items)?body.items:[];
      if(!body.sessionId||!lines.length||lines.length>100)return send(response,400,{error:"INVALID_ORDER"});
      const correlationId=String(body.idempotencyKey||"");
      if(!/^[A-Za-z0-9._:-]{8,128}$/.test(correlationId))return send(response,400,{error:"IDEMPOTENCY_KEY_REQUIRED"});
      const requestFingerprint=buildOrderFingerprint(body.sessionId,lines);
      const order=await database.transaction(async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[actor.tenant_id+":"+correlationId]);
        const prior=await client.query("SELECT id,payload,request_hash FROM anchor_local_orders WHERE tenant_id=$1 AND idempotency_key=$2",[actor.tenant_id,correlationId]);
        if(prior.rowCount){
          if(prior.rows[0].request_hash && prior.rows[0].request_hash!==requestFingerprint)throw httpError(409,"IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_ORDER");
          return {...prior.rows[0].payload,replayed:true};
        }
        const session=await client.query("SELECT id,table_code,pricing_mode FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('CLOSED','CANCELLED','ARCHIVED') FOR UPDATE",[body.sessionId,actor.tenant_id]);
        if(!session.rowCount)throw httpError(404,"ACTIVE_SESSION_NOT_FOUND");
        const pricingMode=session.rows[0].pricing_mode||null;
        const codes=[...new Set(lines.map(x=>String(x.itemCode||"")))];
        if(codes.some(x=>!x||x.length>80))throw httpError(400,"INVALID_ORDER_ITEM");
        const menu=await client.query(
          `SELECT item_code,item_name,category,selling_price,selling_price_ac,selling_price_non_ac,is_market_price,variants,routing,tax_profile
           FROM anchor_local_menu_items
           WHERE tenant_id=$1 AND item_code=ANY($2::text[]) AND lifecycle_status='ACTIVE' AND availability_status='AVAILABLE'`,[actor.tenant_id,codes]);
        const byCode=new Map(menu.rows.map(x=>[x.item_code,x]));
        if(codes.some(x=>!byCode.has(x)))throw httpError(400,"MENU_ITEM_UNAVAILABLE");
        const offersRes=await client.query(
          "SELECT id,code,name,offer_type,status,priority,data FROM anchor_local_offers WHERE tenant_id=$1 AND COALESCE(status,'ACTIVE')<>'ARCHIVED'",
          [actor.tenant_id]
        );
        const activeOffers=normalizeStoredOffers(offersRes.rows);
        const offerNow=new Date();
        const normalized=lines.map((line,index)=>{
          const item=byCode.get(String(line.itemCode));const qty=Number(line.quantity??line.qty);
          if(!Number.isFinite(qty)||qty<=0||qty>99)throw httpError(400,"INVALID_QUANTITY");
          const variant=resolveMenuVariant(item,line.variantId||line.variantName||null);
          const unitPrice=resolveEffectiveUnitPrice(item,variant,pricingMode,line.overridePrice);
          const lineId=randomUUID();
          const normalizedLine={
            id:lineId,lineItemId:lineId,lineNumber:index+1,itemCode:item.item_code,
            itemName:variant?`${item.item_name} (${variant.name})`:item.item_name,
            category:item.category,taxProfile:item.tax_profile||"GST_5",
            variantId:variant?variant.id:null,variantName:variant?variant.name:null,
            quantity:qty,unitPrice,routing:item.routing||"KITCHEN_LINE",
            pricingMode:pricingMode||null,
            notes:String(line.notes||"").slice(0,500)
          };
          // Evaluate offers at order time and pin snapshots on the line; bills
          // consume these snapshots instead of re-evaluating live offers.
          if(activeOffers.length){
            const evaluation=evaluateLineOffers(
              {...normalizedLine,lineItemId:lineId,quantity:qty,unitPrice,pricingMode:pricingMode||null},
              activeOffers,offerNow,{pricingMode:pricingMode||null}
            );
            if(evaluation.snapshots.length){
              const snapshots=evaluation.snapshots.map(snap=>({...snap,lineItemId:lineId}));
              normalizedLine.offerSnapshots=snapshots;
              normalizedLine.offerSnapshot=snapshots[0];
              normalizedLine.offerLabel=snapshots.map(s=>s.label||s.offerName).filter(Boolean).join(" + ")||null;
              normalizedLine.offerDiscount=evaluation.totalDiscount;
              normalizedLine.offerFinalLineAmount=evaluation.finalLineAmount;
            }
          }
          return normalizedLine;
        });
        const subtotal=normalized.reduce((sum,line)=>sum+line.quantity*line.unitPrice,0);
        const id=(body.id&&/^[A-Za-z0-9._:-]{4,80}$/.test(String(body.id)))?String(body.id):randomUUID();
        const orderNumber=`ORD-${Date.now().toString(36).toUpperCase()}`;
        const orderNotes=String(body.notes||"").trim().slice(0,500);
        const payload={id,orderNumber,sessionId:body.sessionId,tableCode:session.rows[0].table_code,pricingMode,createdBy:actor.staff_id,items:normalized,subtotal:Number(subtotal.toFixed(2)),notes:orderNotes,status:"CONFIRMED",createdAt:new Date().toISOString()};
        const kot=normalized.filter(x=>!String(x.routing).toUpperCase().includes("BAR"));
        const bot=normalized.filter(x=>String(x.routing).toUpperCase().includes("BAR"));
        const tickets=[];
        if(kot.length){const tid=randomUUID();tickets.push({id:tid,ticketId:tid,orderId:id,orderNumber,sessionId:body.sessionId,tableCode:session.rows[0].table_code,station:"KITCHEN",destination:"KITCHEN",items:kot,notes:orderNotes,status:"QUEUED"});}
        if(bot.length){const tid=randomUUID();tickets.push({id:tid,ticketId:tid,orderId:id,orderNumber,sessionId:body.sessionId,tableCode:session.rows[0].table_code,station:"BAR",destination:"BAR",items:bot,notes:orderNotes,status:"QUEUED"});}
        payload.tickets=tickets;
        await client.query("INSERT INTO anchor_local_orders (id,tenant_id,session_id,order_number,order_status,created_by,idempotency_key,request_hash,payload,subtotal) VALUES ($1,$2,$3,$4,'CONFIRMED',$5,$6,$7,$8::jsonb,$9)",[id,actor.tenant_id,body.sessionId,orderNumber,actor.staff_id,correlationId,requestFingerprint,JSON.stringify(payload),subtotal]);
        for(const ticket of tickets)await client.query("INSERT INTO anchor_local_tickets (id,tenant_id,order_id,station,payload,status) VALUES ($1,$2,$3,$4,$5::jsonb,'QUEUED')",[ticket.id,actor.tenant_id,id,ticket.station,JSON.stringify(ticket)]);
        await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,correlation_id,details) VALUES ($1,$2,'ORDER_CONFIRMED','order',$3,$4,$5::jsonb)",[actor.tenant_id,actor.staff_id,id,correlationId,JSON.stringify({subtotal,ticketCount:tickets.length})]);
        payload.printJobs=await enqueueTicketPrintJobs(client,{tenantId:actor.tenant_id,order:{...payload,waiterName:actor.name},tickets});
        return payload;
      });
      if(!order.replayed){
        if(Array.isArray(order.printJobs)&&order.printJobs.length){
          await dispatchRawTcpJobsIfNeeded(database,{tenantId:actor.tenant_id,jobs:order.printJobs}).catch(err=>{
            errorLogService.record({level:"WARN",source:"PRINT",code:"RAW_TCP_DISPATCH_ERROR",message:err.message,actorId:actor.staff_id,tenantId:actor.tenant_id,error:err});
          });
        }
        emit(actor.tenant_id,"ORDER_CONFIRMED",{orderId:order.id,sessionId:order.sessionId,ticketCount:order.tickets?.length||0});
        emit(actor.tenant_id,"TICKET_UPDATED",{action:"CREATED",orderId:order.id});
        if(Array.isArray(order.printJobs)&&order.printJobs.length){
          emit(actor.tenant_id,"PRINT_JOB_QUEUED",{orderId:order.id,count:order.printJobs.length});
        }
      }
      return send(response,201,{order});
    }

    const orderPatchMatch=url.pathname.match(/^\/api\/orders\/([A-Za-z0-9._:-]+)$/);
    if(request.method==="PATCH"&&orderPatchMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-chef","role-bartender","role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const orderId=orderPatchMatch[1];
      const body=await readJson(request);
      const updatedOrder=await database.transaction(async client=>{
        const cur=await client.query("SELECT id,session_id,order_number,order_status,payload,subtotal FROM anchor_local_orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[actor.tenant_id,orderId]);
        if(!cur.rowCount)throw httpError(404,"ORDER_NOT_FOUND");
        const prev=cur.rows[0];
        const prevPayload=(prev.payload&&typeof prev.payload==="object")?prev.payload:{};
        const nextStatus=String(body.orderStatus||body.status||prev.order_status||"CONFIRMED");
        // A PATCH carries a whole-order snapshot from a client cache. Merge it with the
        // persisted ticket rows/items so stale snapshots cannot resurrect SERVED lines,
        // undo CANCELLED lines, or drop ticket copies they have not seen yet.
        const existingTkRows=await client.query("SELECT id,status,payload FROM anchor_local_tickets WHERE tenant_id=$1 AND order_id=$2",[actor.tenant_id,orderId]);
        const incomingTickets=Array.isArray(body.tickets)?body.tickets:(Array.isArray(prevPayload.tickets)?prevPayload.tickets:null);
        const reopenedLineIds=reopenedLineIdsFromTickets(incomingTickets||[]);
        const mergedTickets=mergeOrderPatchTickets({prevPayload,incomingTickets,existingTicketRows:existingTkRows.rows});
        const ticketsForPayload=mergedTickets.length?mergedTickets:(Array.isArray(prevPayload.tickets)?prevPayload.tickets:[]);
        const prevItems=Array.isArray(prevPayload.items)?prevPayload.items:[];
        const hasItems=Array.isArray(prevPayload.items)||Array.isArray(body.items);
        const incomingItems=Array.isArray(body.items)?body.items:(Array.isArray(prevPayload.items)?prevPayload.items:[]);
        const mergedItems=hasItems?mergeOrderPatchItems({prevItems,incomingItems,reopenedLineIds}):prevPayload.items;
        const nextPayload={...prevPayload,...body,id:orderId,orderStatus:nextStatus,status:nextStatus,...(hasItems?{items:mergedItems}:{}),tickets:ticketsForPayload,updatedAt:new Date().toISOString()};
        await client.query(
          "UPDATE anchor_local_orders SET order_status=$1,payload=$2::jsonb,updated_at=NOW() WHERE tenant_id=$3 AND id=$4",
          [nextStatus,JSON.stringify(nextPayload),actor.tenant_id,orderId]
        );
        const tickets=Array.isArray(nextPayload.tickets)?nextPayload.tickets:[];
        if(tickets.length>0){
          const keepIds=[];
          for(const tk of tickets){
            const tid=tk&&(tk.ticketId||tk.id);
            if(!tid)continue;
            keepIds.push(String(tid));
            const tkStatus=String(tk.status||"QUEUED").toUpperCase();
            const station=String(tk.destination||tk.station||(tk.ticketType==="BOT"?"BAR":"KITCHEN")).toUpperCase()==="BAR"?"BAR":"KITCHEN";
            await client.query(
              `INSERT INTO anchor_local_tickets (id,tenant_id,order_id,station,payload,status)
               VALUES ($1,$2,$3,$4,$5::jsonb,$6)
               ON CONFLICT (id) DO UPDATE SET station=EXCLUDED.station,payload=EXCLUDED.payload,status=EXCLUDED.status,updated_at=NOW()`,
              [String(tid),actor.tenant_id,orderId,station,JSON.stringify(tk),tkStatus]
            );
            const hasReadyItem=Array.isArray(tk.items)&&tk.items.some(it=>{const st=String(it?.itemStatus||it?.status||"").toUpperCase();return st==="READY"||st==="SERVED";});
            if(nextStatus.toUpperCase()==="CANCELLED"||tkStatus==="CANCELLED"){
              const tkLineIds=Array.isArray(tk.items)?tk.items.map(it=>String(it?.id||it?.lineItemId||"")).filter(Boolean):null;
              await reverseInventoryForCancelledOrderOrTicket(client,{
                tenantId:actor.tenant_id,
                orderId,
                lineIds:nextStatus.toUpperCase()==="CANCELLED"?null:tkLineIds,
                actorId:actor.staff_id,
                reason:body.reason||"ORDER_CANCELLED"
              });
            }else{
              if(tkStatus==="READY"||tkStatus==="SERVED"||hasReadyItem){
                await consumeInventoryForReadyTicket(client,{tenantId:actor.tenant_id,ticket:{id:String(tid),order_id:orderId,station,status:tkStatus,payload:tk},actorId:actor.staff_id});
              }
              if(tkStatus==="QUEUED"){
                const enq=await enqueueTicketPrintJobs(client,{tenantId:actor.tenant_id,order:{...nextPayload,id:orderId,waiterName:actor.name},tickets:[tk]});
                if(enq.length)nextPayload.printJobs=[...(Array.isArray(nextPayload.printJobs)?nextPayload.printJobs:[]),...enq];
              }
              const cancelledLineIds=Array.isArray(tk.items)
                ?tk.items.filter(it=>String(it?.itemStatus||it?.status||"").toUpperCase()==="CANCELLED"||it?.cancelled).map(it=>String(it?.id||it?.lineItemId||"")).filter(Boolean)
                :[];
              if(cancelledLineIds.length){
                await reverseInventoryForCancelledOrderOrTicket(client,{
                  tenantId:actor.tenant_id,
                  orderId,
                  lineIds:cancelledLineIds,
                  actorId:actor.staff_id,
                  reason:body.reason||"LINE_CANCELLED"
                });
              }
            }
          }
          if(keepIds.length>0){
            await client.query(
              "DELETE FROM anchor_local_tickets WHERE tenant_id=$1 AND order_id=$2 AND NOT (id = ANY($3::text[]))",
              [actor.tenant_id,orderId,keepIds]
            );
          }
        }else if(nextStatus.toUpperCase()==="CANCELLED"){
          await reverseInventoryForCancelledOrderOrTicket(client,{
            tenantId:actor.tenant_id,
            orderId,
            actorId:actor.staff_id,
            reason:body.reason||"ORDER_CANCELLED"
          });
        }
        return nextPayload;
      });
      if(Array.isArray(updatedOrder.printJobs)&&updatedOrder.printJobs.length){
        await dispatchRawTcpJobsIfNeeded(database,{tenantId:actor.tenant_id,jobs:updatedOrder.printJobs}).catch(err=>{
          errorLogService.record({level:"WARN",source:"PRINT",code:"RAW_TCP_DISPATCH_ERROR",message:err.message,actorId:actor.staff_id,tenantId:actor.tenant_id,error:err});
        });
      }
      emit(actor.tenant_id,"ORDER_UPDATED",{orderId,sessionId:updatedOrder.sessionId,orderStatus:updatedOrder.orderStatus});
      emit(actor.tenant_id,"TICKET_UPDATED",{action:"ORDER_SYNCED",orderId});
      return send(response,200,{order:updatedOrder});
    }

    const ticketPatchMatch=url.pathname.match(/^\/api\/tickets\/([A-Za-z0-9._:-]+)$/);
    if(request.method==="PATCH"&&ticketPatchMatch){
      const ticketId=ticketPatchMatch[1];
      const body=await readJson(request);
      const updated=await database.transaction(client=>transitionTicketState(client,{
        tenantId:actor.tenant_id,
        ticketId,
        actor,
        nextStatus:body.status?String(body.status).toUpperCase():null,
        lineId:body.lineId?String(body.lineId):null,
        patchBody:body,
        allowMetadataOnly:true
      }));
      emit(actor.tenant_id,"TICKET_UPDATED",{ticketId:updated.id,orderId:updated.orderId,station:updated.station,status:updated.status});
      if(updated.status==="SERVED")emit(actor.tenant_id,"ORDER_UPDATED",{orderId:updated.orderId,action:"SERVED"});
      return send(response,200,{ticket:updated});
    }

    const batchCompleteMatch=url.pathname.match(/^\/api\/production\/batches\/([A-Za-z0-9._:-]+)\/complete$/i);
    if(request.method==="POST"&&batchCompleteMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-chef","role-inventory","role-inventory-manager","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const batchId=batchCompleteMatch[1];
      const body=await readJson(request);
      const sourceLoc=String(body.sourceLocationCode||"LOC-KITCHEN").toUpperCase();
      const targetLoc=String(body.targetLocationCode||"LOC-KITCHEN").toUpperCase();
      const ings=Array.isArray(body.ingredientsConsumed)?body.ingredientsConsumed:[];
      const movements=[];
      for(const ing of ings){
        const code=String(ing.itemCode||ing.inventoryItemCode||"").trim();
        const qty=Number(ing.quantity??ing.actualQty??0);
        if(code&&Number.isFinite(qty)&&qty>0){
          movements.push({
            itemCode:code,
            itemName:String(ing.itemName||code),
            locationCode:sourceLoc,
            quantity:-Math.abs(qty),
            uom:String(ing.uom||"KG"),
            notes:`Production batch ${batchId} consumption`
          });
        }
      }
      const outputCode=String(body.outputItemCode||"").trim();
      const outputQty=Number(body.actualOutputQty??body.actualPortionsProduced??0);
      if(outputCode&&Number.isFinite(outputQty)&&outputQty>0){
        movements.push({
          itemCode:outputCode,
          itemName:String(body.outputItemName||outputCode),
          locationCode:targetLoc,
          quantity:Math.abs(outputQty),
          uom:String(body.outputUom||"KG"),
          notes:`Production batch ${batchId} output stocked to ${targetLoc}`
        });
      }
      if(movements.length===0&&body.allowZeroMovements!==true){
        return send(response,400,{error:"NO_STOCK_MOVEMENTS_FOR_BATCH"});
      }
      const result=await database.transaction(async client=>{
        let stockResult={duplicate:false,operationId:`prod_batch_${batchId}`,status:"POSTED",transactionCount:0};
        if(movements.length>0){
          stockResult=await postStockOperation(client,{
            tenantId:actor.tenant_id,
            operationId:`prod_batch_${batchId}`,
            operationType:"PRODUCTION_BATCH",
            referenceType:"PRODUCTION_BATCH",
            referenceId:batchId,
            actorId:actor.staff_id,
            movements,
            metadata:{batchNumber:body.batchNumber||batchId,sourceLocationCode:sourceLoc,targetLocationCode:targetLoc,outputItemCode:outputCode||null}
          });
        }
        const batchRecord={
          ...(body.batch&&typeof body.batch==="object"?body.batch:{}),
          id:batchId,
          status:"COMPLETED",
          sourceLocationCode:sourceLoc,
          targetLocationCode:targetLoc,
          outputItemCode:outputCode||null,
          completedBy:actor.name,
          completedAt:new Date().toISOString()
        };
        await client.query(
          `INSERT INTO anchor_local_operational_records (id,tenant_id,collection,data,updated_at)
           VALUES ($1,$2,'production_batches',$3::jsonb,NOW())
           ON CONFLICT (tenant_id,collection,id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()`,
          [batchId,actor.tenant_id,JSON.stringify(batchRecord)]
        );
        return {stockResult,batch:batchRecord};
      });
      emit(actor.tenant_id,"STOCK_UPDATED",{action:"PRODUCTION_BATCH",batchId,targetLocationCode:targetLoc});
      emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:"production_batches",action:"UPDATED",id:batchId});
      return send(response,200,result);
    }

    const sessionPatchMatch=url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9._:-]+)$/);
    if(request.method==="PATCH"&&sessionPatchMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const sessionId=sessionPatchMatch[1];
      const body=await readJson(request);
      const requestedBillStatus=body.billStatus!==undefined?String(body.billStatus).toUpperCase():(body.bill_status!==undefined?String(body.bill_status).toUpperCase():null);
      const updated=await database.transaction(async client=>{
        const cur=await client.query("SELECT * FROM anchor_local_table_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[actor.tenant_id,sessionId]);
        if(!cur.rowCount)throw httpError(404,"SESSION_NOT_FOUND");
        const prev=cur.rows[0];
        const prevStatus=String(prev.status||"OPEN").toUpperCase();
        const prevBillStatus=String(prev.bill_status||"UNBILLED").toUpperCase();
        if(requestedBillStatus&&["PAID","SETTLED"].includes(requestedBillStatus)&&prevBillStatus!==requestedBillStatus){
          throw httpError(403,"BILL_SETTLEMENT_REQUIRED");
        }
        const nextStatus=body.status!==undefined?String(body.status).toUpperCase():prevStatus;
        const nextBillStatus=requestedBillStatus||prevBillStatus;
        if(role==="role-waiter"){
          const isBillGenerated = requestedBillStatus==="GENERATED" && nextStatus==="BILL_GENERATED" && prevBillStatus!=="PAID";
          const isRecalledForWaiter = nextStatus==="WAITER_REVISION_REQUIRED"
            && ["RECALLED","DRAFT"].includes(requestedBillStatus)
            && ["GENERATED","RECALLED","DRAFT"].includes(prevBillStatus);
          if(requestedBillStatus&&requestedBillStatus!==prevBillStatus&&!isBillGenerated&&!isRecalledForWaiter){
            throw httpError(403,"TABLE_SESSION_FORBIDDEN");
          }
          // Waiter /app advances the operational session milestones after an
          // order is confirmed. These states are valid session states; rejecting
          // them here caused a Local DB Update Failed toast even though the
          // authoritative order + tickets had already committed successfully.
          const waiterAllowedStatuses = [
            "OPEN","SEATED","ACTIVE","ORDERS_STARTED","ORDERS_CONFIRMED",
            "KITCHEN_UPDATES","BILL_GENERATED","WAITER_REVISION_REQUIRED","CLOSED"
          ];
          if(nextStatus!==prevStatus&&!waiterAllowedStatuses.includes(nextStatus)){
            throw httpError(403,"TABLE_SESSION_FORBIDDEN");
          }
        }
        if(nextStatus==="CLOSED"&&prevBillStatus!=="PAID"){
          const ordRes=await client.query(
            `SELECT COUNT(*)::int AS cnt FROM anchor_local_orders
             WHERE tenant_id=$1 AND session_id=$2 AND COALESCE(order_status,'')<>'CANCELLED'
               AND (
                 EXISTS (
                   SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'items')='array' THEN payload->'items' ELSE '[]'::jsonb END) it
                   WHERE COALESCE(it->>'status','')<>'CANCELLED' AND COALESCE((it->>'cancelled')::boolean,false)=false
                 )
                 OR (jsonb_typeof(payload->'items') IS DISTINCT FROM 'array' AND COALESCE(subtotal,0)>0)
               )`,
            [actor.tenant_id,sessionId]
          );
          if((ordRes.rows[0]?.cnt||0)>0){
            throw httpError(409,"BILL_SETTLEMENT_REQUIRED");
          }
        }
        const nextGuests=body.guestCount!==undefined?Math.max(1,parseInt(body.guestCount,10)||prev.guest_count):prev.guest_count;
        const nextData={...(prev.data&&typeof prev.data==="object"?prev.data:{}),...body,status:nextStatus,billStatus:nextBillStatus,updatedAt:new Date().toISOString()};
        const res=await client.query(
          `UPDATE anchor_local_table_sessions
           SET status=$1,bill_status=$2,guest_count=$3,data=$4::jsonb,updated_at=NOW(),
               closed_at=CASE WHEN $1='CLOSED' AND closed_at IS NULL THEN NOW() ELSE closed_at END
           WHERE tenant_id=$5 AND id=$6 RETURNING *`,
          [nextStatus,nextBillStatus,nextGuests,JSON.stringify(nextData),actor.tenant_id,sessionId]
        );
        if(nextStatus!==prevStatus||nextBillStatus!==prevBillStatus){
          await client.query(
            "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'SESSION_STATE_UPDATED','table_session',$3,$4::jsonb)",
            [actor.tenant_id,actor.staff_id,sessionId,JSON.stringify({fromStatus:prevStatus,toStatus:nextStatus,fromBillStatus:prevBillStatus,toBillStatus:nextBillStatus,role})]
          );
        }
        return res.rows[0];
      });
      emit(actor.tenant_id,"FLOOR_UPDATED",{action:"UPDATED",sessionId,status:updated.status,billStatus:updated.bill_status});
      return send(response,200,{session:updated});
    }
    if(request.method==="GET"&&url.pathname==="/api/production/queue"){
      const station=String(url.searchParams.get("station")||"").toUpperCase();
      if(!["KITCHEN","BAR"].includes(station))return send(response,400,{error:"INVALID_STATION"});
      const permitted=actor.role_id==="role-manager"||actor.role_id==="role-admin"||actor.role_id==="role-owner"||
        (station==="KITCHEN"&&actor.role_id==="role-chef")||
        (station==="BAR"&&["role-bar","role-bartender"].includes(actor.role_id));
      if(!permitted)return send(response,403,{error:"FORBIDDEN"});
      const result=await database.query("SELECT id,order_id,station,payload,status,created_at FROM anchor_local_tickets WHERE tenant_id=$1 AND station=$2 AND status IN ('QUEUED','PREPARING') ORDER BY created_at",[actor.tenant_id,station]);
      return send(response,200,{tickets:result.rows});
    }
    const ticketStateMatch=url.pathname.match(/^\/api\/production\/tickets\/([A-Za-z0-9._:-]+)\/state$/i);
    if(request.method==="POST"&&ticketStateMatch){
      const body=await readJson(request);
      const next=String(body.status||"").toUpperCase();
      if(!["PREPARING","READY","SERVED"].includes(next))return send(response,400,{error:"INVALID_TICKET_STATE"});
      const lineId=body.lineId?String(body.lineId):null;
      const result=await database.transaction(client=>transitionTicketState(client,{
        tenantId:actor.tenant_id,
        ticketId:ticketStateMatch[1],
        actor,
        nextStatus:next,
        lineId,
        allowMetadataOnly:false
      }));
      emit(actor.tenant_id,"TICKET_UPDATED",{ticketId:result.id,orderId:result.orderId,station:result.station,status:result.status});
      if(next==="SERVED")emit(actor.tenant_id,"ORDER_UPDATED",{orderId:result.orderId,action:"SERVED"});
      return send(response,200,{ticket:result});
    }

    // --- Captain Session & Order Operations (Phase 3) ---
    const sessOrdersMatch=url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9._:-]+)\/orders$/i);
    if(request.method==="GET"&&sessOrdersMatch){
      const res=await database.query(
        "SELECT id,order_number,order_status,subtotal,payload,created_at FROM anchor_local_orders WHERE tenant_id=$1 AND session_id=$2 ORDER BY created_at",[actor.tenant_id,sessOrdersMatch[1]]);
      return send(response,200,{orders:res.rows});
    }

    const transferMatch=url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9._:-]+)\/transfer$/i);
    if(request.method==="POST"&&transferMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-manager","role-admin","role-owner","role-cashier"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      if(!body.targetTableId)return send(response,400,{error:"TARGET_TABLE_REQUIRED"});
      const transferred=await database.transaction(async client=>{
        const sess=await client.query("SELECT id,table_id,table_code,status,bill_status FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 AND status NOT IN ('CLOSED','CANCELLED','ARCHIVED') FOR UPDATE",[transferMatch[1],actor.tenant_id]);
        if(!sess.rowCount)throw httpError(404,"ACTIVE_SESSION_NOT_FOUND");
        const sRow=sess.rows[0];
        if(["BILL_GENERATED","PAYMENT_RECEIVED"].includes(String(sRow.status||"").toUpperCase())||["GENERATED","PAID"].includes(String(sRow.bill_status||"").toUpperCase())){
          throw httpError(409,"SOURCE_SESSION_LOCKED");
        }
        const target=await client.query(
          `SELECT t.id,t.table_code,t.table_number,a.pricing_mode
           FROM anchor_local_tables t
           LEFT JOIN anchor_local_dining_areas a ON a.id=t.area_id AND a.tenant_id=t.tenant_id
           WHERE t.id=$1 AND t.tenant_id=$2 AND t.status='ACTIVE' FOR UPDATE OF t`,[body.targetTableId,actor.tenant_id]);
        if(!target.rowCount)throw httpError(404,"TARGET_TABLE_NOT_FOUND");
        const occ=await client.query("SELECT id FROM anchor_local_table_sessions WHERE table_id=$1 AND tenant_id=$2 AND status NOT IN ('CLOSED','CANCELLED','ARCHIVED') FOR UPDATE",[body.targetTableId,actor.tenant_id]);
        if(occ.rowCount)throw httpError(409,"TARGET_TABLE_ALREADY_OCCUPIED");
        const tRow=target.rows[0];
        await client.query(
          "UPDATE anchor_local_table_sessions SET table_id=$1,table_code=$2,table_number=$3,pricing_mode=$4,data=jsonb_set(jsonb_set(COALESCE(data,'{}'::jsonb),'{tableCode}',to_jsonb($2::text)),'{tableId}',to_jsonb($1::text)),updated_at=NOW() WHERE id=$5",
          [tRow.id,tRow.table_code,tRow.table_number,tRow.pricing_mode||null,sRow.id]);
        await client.query(
          "UPDATE anchor_local_orders SET payload=jsonb_set(COALESCE(payload,'{}'::jsonb),'{tableCode}',to_jsonb($1::text)),updated_at=NOW() WHERE tenant_id=$2 AND session_id=$3",
          [tRow.table_code,actor.tenant_id,sRow.id]);
        await client.query(
          "UPDATE anchor_local_tickets SET payload=jsonb_set(COALESCE(payload,'{}'::jsonb),'{tableCode}',to_jsonb($1::text)),updated_at=NOW() WHERE tenant_id=$2 AND order_id IN (SELECT id FROM anchor_local_orders WHERE tenant_id=$2 AND session_id=$3)",
          [tRow.table_code,actor.tenant_id,sRow.id]);
        await client.query(
          "INSERT INTO anchor_local_session_audit_logs (id,tenant_id,session_id,event_type,data) VALUES ($1,$2,$3,'TABLE_TRANSFERRED',$4::jsonb)",
          [`sal-${randomUUID()}`,actor.tenant_id,sRow.id,JSON.stringify({fromTableCode:sRow.table_code,toTableCode:tRow.table_code,by:actor.staff_id})]);
        return {sessionId:sRow.id,fromTableCode:sRow.table_code,toTableCode:tRow.table_code,pricingMode:tRow.pricing_mode||null};
      });
      emit(actor.tenant_id,"FLOOR_UPDATED",{action:"TRANSFERRED",...transferred});
      return send(response,200,{transfer:transferred});
    }

    const cancelLineMatch=url.pathname.match(/^\/api\/orders\/([A-Za-z0-9._:-]+)\/cancel-line$/i);
    if(request.method==="POST"&&cancelLineMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-manager","role-admin","role-owner","role-cashier","role-chef","role-bartender"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      if(!body.lineId)return send(response,400,{error:"LINE_ID_REQUIRED"});
      const reasonCode=String(body.reasonCode||"GUEST_CHANGED_MIND").slice(0,80);
      const outcome=await database.transaction(async client=>{
        const ordRes=await client.query("SELECT id,session_id,payload FROM anchor_local_orders WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[cancelLineMatch[1],actor.tenant_id]);
        if(!ordRes.rowCount)throw httpError(404,"ORDER_NOT_FOUND");
        const payload=ordRes.rows[0].payload||{};
        const items=Array.isArray(payload.items)?payload.items:[];
        const line=items.find(it=>String(it.id||it.lineItemId||"")===String(body.lineId));
        if(!line)throw httpError(404,"ORDER_LINE_NOT_FOUND");
        if(line.status==="CANCELLED")return {status:"CANCELLED",lineId:line.id,replayed:true};
        const station=String(line.routing||"").toUpperCase().includes("BAR")?"BAR":"KITCHEN";
        const tRes=await client.query("SELECT id,station,status,payload FROM anchor_local_tickets WHERE order_id=$1 AND tenant_id=$2 FOR UPDATE",[ordRes.rows[0].id,actor.tenant_id]);
        const stationRow=tRes.rows.find(r=>String(r.station||"").toUpperCase()===station)||tRes.rows[0]||null;
        const ticketStatus=stationRow?String(stationRow.status||"QUEUED").toUpperCase():"QUEUED";
        if(ticketStatus==="QUEUED"||["role-manager","role-admin","role-owner"].includes(role)){
          line.status="CANCELLED";line.cancelled=true;line.cancelReason=reasonCode;
          const activeLines=items.filter(i=>i.status!=="CANCELLED"&&!i.cancelled);
          const activeSub=activeLines.reduce((s,i)=>s+Number(i.quantity)*Number(i.unitPrice),0);
          const nextOrderStatus=activeLines.length===0?"CANCELLED":(payload.orderStatus||"CONFIRMED");
          // Mirror the cancelled line into the embedded tickets and ticket rows.
          const reconciled=reconcileOrderTicketState({...payload,orderStatus:nextOrderStatus,status:nextOrderStatus,items,subtotal:Number(activeSub.toFixed(2))},new Map(tRes.rows.map(r=>[String(r.id),r])));
          await client.query(
            "UPDATE anchor_local_orders SET order_status=$1,payload=$2::jsonb,subtotal=$3,updated_at=NOW() WHERE id=$4",
            [nextOrderStatus,JSON.stringify(reconciled.payload),activeSub,ordRes.rows[0].id]
          );
          for(const upd of reconciled.ticketRowUpdates){
            await client.query("UPDATE anchor_local_tickets SET status=$1,payload=$2::jsonb,updated_at=NOW() WHERE id=$3 AND tenant_id=$4",[upd.status,JSON.stringify(upd.payload),upd.id,actor.tenant_id]);
          }
          if(activeLines.length===0&&tRes.rowCount){
            await client.query("UPDATE anchor_local_tickets SET status='CANCELLED',updated_at=NOW() WHERE order_id=$1 AND tenant_id=$2 AND status='QUEUED'",[ordRes.rows[0].id,actor.tenant_id]);
          }
          await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,'LINE_CANCELLED','order_line',$3,$4::jsonb)",[actor.tenant_id,actor.staff_id,line.id,JSON.stringify({orderId:ordRes.rows[0].id,reasonCode,orderCancelled:activeLines.length===0})]);
          return {status:"CANCELLED",lineId:line.id,subtotal:Number(activeSub.toFixed(2)),orderStatus:nextOrderStatus};
        }
        const reqId=`cr-${randomUUID()}`;
        await client.query(
          `INSERT INTO anchor_local_cancellation_requests (id,tenant_id,session_id,order_id,order_line_id,ticket_id,station,item_code,item_name,quantity,status,reason_code)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'REQUESTED',$11)`,
          [reqId,actor.tenant_id,ordRes.rows[0].session_id,ordRes.rows[0].id,line.id,stationRow?.id||null,station,line.itemCode,line.itemName,line.quantity,reasonCode]);
        return {status:"CANCELLATION_REQUESTED",requestId:reqId,lineId:line.id,station};
      });
      emit(actor.tenant_id,"ORDER_UPDATED",{orderId:cancelLineMatch[1],...outcome});
      return send(response,200,outcome);
    }

    const transferLineMatch=url.pathname.match(/^\/api\/orders\/([A-Za-z0-9._:-]+)\/transfer-line$/i);
    if(request.method==="POST"&&transferLineMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-manager","role-admin","role-owner","role-cashier"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      if(!body.lineId||!body.targetSessionId)return send(response,400,{error:"TRANSFER_DETAILS_REQUIRED"});
      const reason=String(body.reason||"").slice(0,200);
      const outcome=await database.transaction(async client=>{
        const ordRes=await client.query("SELECT id,session_id,payload FROM anchor_local_orders WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[transferLineMatch[1],actor.tenant_id]);
        if(!ordRes.rowCount)throw httpError(404,"ORDER_NOT_FOUND");
        const srcOrd=ordRes.rows[0];
        if(srcOrd.session_id===body.targetSessionId)throw httpError(400,"SAME_SESSION");
        const srcSessRes=await client.query("SELECT id,table_code,status,bill_status FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[srcOrd.session_id,actor.tenant_id]);
        if(!srcSessRes.rowCount)throw httpError(404,"SOURCE_SESSION_NOT_FOUND");
        const srcSess=srcSessRes.rows[0];
        if(["CLOSED","BILL_GENERATED","PAYMENT_RECEIVED"].includes(String(srcSess.status||"").toUpperCase())||["GENERATED","PAID"].includes(String(srcSess.bill_status||"").toUpperCase())){
          throw httpError(409,"SOURCE_SESSION_LOCKED");
        }
        const dstSessRes=await client.query("SELECT id,table_code,pricing_mode,status,bill_status FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[body.targetSessionId,actor.tenant_id]);
        if(!dstSessRes.rowCount)throw httpError(404,"DESTINATION_SESSION_NOT_FOUND");
        const dstSess=dstSessRes.rows[0];
        if(["CLOSED","CANCELLED","ARCHIVED","BILL_GENERATED","PAYMENT_RECEIVED"].includes(String(dstSess.status||"").toUpperCase())||["GENERATED","PAID"].includes(String(dstSess.bill_status||"").toUpperCase())){
          throw httpError(409,"DESTINATION_SESSION_LOCKED");
        }
        const payload=srcOrd.payload||{};
        const items=Array.isArray(payload.items)?payload.items:[];
        const line=items.find(i=>String(i.id||i.lineItemId)===String(body.lineId));
        if(!line)throw httpError(404,"ORDER_LINE_NOT_FOUND");
        if(line.status==="CANCELLED"||line.cancelled||line.transferStatus==="TRANSFERRED_OUT")throw httpError(409,"LINE_ALREADY_REMOVED");
        const station=String(line.routing||"").toUpperCase().includes("BAR")?"BAR":"KITCHEN";
        const tRes=await client.query("SELECT id,status,payload FROM anchor_local_tickets WHERE order_id=$1 AND tenant_id=$2 AND station=$3 FOR UPDATE",[srcOrd.id,actor.tenant_id,station]);
        const ticketStatus=tRes.rowCount?String(tRes.rows[0].status||"QUEUED").toUpperCase():"QUEUED";
        if(ticketStatus!=="QUEUED")throw httpError(409,"ONLY_QUEUED_ITEMS_CAN_BE_MOVED");

        const transferId=`xfer-${randomUUID().slice(0,8)}`;
        line.status="CANCELLED";line.cancelled=true;line.transferStatus="TRANSFERRED_OUT";
        line.transferredTo={sessionId:dstSess.id,tableCode:dstSess.table_code,transferId};
        const activeSub=items.filter(i=>i.status!=="CANCELLED"&&!i.cancelled).reduce((s,i)=>s+Number(i.quantity)*Number(i.unitPrice),0);
        // Mirror the transferred-out line into the source order's embedded ticket and ticket row.
        const markTransferred=(itemsList)=>(Array.isArray(itemsList)?itemsList:[]).map(ti=>String(ti?.id||ti?.lineItemId||"")===String(line.id||body.lineId)?{...ti,status:"CANCELLED",itemStatus:"CANCELLED",cancelled:true,transferStatus:"TRANSFERRED_OUT"}:ti);
        const srcReconciled=reconcileOrderTicketState({...payload,items,subtotal:Number(activeSub.toFixed(2))},new Map(tRes.rows.map(r=>[String(r.id),r])));
        const srcTickets=(Array.isArray(srcReconciled.payload.tickets)?srcReconciled.payload.tickets:[]).map(tk=>({...tk,items:markTransferred(tk.items)}));
        const srcPayload={...srcReconciled.payload,tickets:srcTickets};
        await client.query("UPDATE anchor_local_orders SET payload=$1::jsonb,subtotal=$2,updated_at=NOW() WHERE id=$3",[JSON.stringify(srcPayload),activeSub,srcOrd.id]);
        for(const upd of srcReconciled.ticketRowUpdates){
          await client.query("UPDATE anchor_local_tickets SET status=$1,payload=$2::jsonb,updated_at=NOW() WHERE id=$3 AND tenant_id=$4",[upd.status,JSON.stringify({...upd.payload,items:markTransferred(upd.payload?.items)}),upd.id,actor.tenant_id]);
        }

        const newOrderId=randomUUID();
        const newOrderNumber=`ORD-${Date.now().toString(36).toUpperCase()}`;
        const newLine={...line,id:randomUUID(),lineNumber:1,status:"CONFIRMED",cancelled:false,transferStatus:"TRANSFERRED_IN",transferId,transferredFrom:{sessionId:srcSess.id,tableCode:srcSess.table_code,orderId:srcOrd.id,lineId:line.id},notes:line.notes||""};
        delete newLine.transferredTo;
        const newSub=Number((Number(newLine.quantity||1)*Number(newLine.unitPrice||0)).toFixed(2));
        const newTicketId=randomUUID();
        const newTicket={id:newTicketId,ticketId:newTicketId,orderId:newOrderId,orderNumber:newOrderNumber,sessionId:dstSess.id,tableCode:dstSess.table_code,station,destination:station,items:[newLine],status:"QUEUED"};
        const newPayload={id:newOrderId,orderNumber:newOrderNumber,sessionId:dstSess.id,tableCode:dstSess.table_code,pricingMode:dstSess.pricing_mode||null,createdBy:actor.staff_id,items:[newLine],tickets:[newTicket],subtotal:newSub,status:"CONFIRMED",notes:`Transferred from ${srcSess.table_code}${reason?` (${reason})`:""}`,createdAt:new Date().toISOString()};
        await client.query("INSERT INTO anchor_local_orders (id,tenant_id,session_id,order_number,order_status,created_by,idempotency_key,request_hash,payload,subtotal) VALUES ($1,$2,$3,$4,'CONFIRMED',$5,$6,$7,$8::jsonb,$9)",[newOrderId,actor.tenant_id,dstSess.id,newOrderNumber,actor.staff_id,`xfer-${transferId}`,`xfer-${transferId}`,JSON.stringify(newPayload),newSub]);
        await client.query("INSERT INTO anchor_local_tickets (id,tenant_id,order_id,station,payload,status) VALUES ($1,$2,$3,$4,$5::jsonb,'QUEUED')",[newTicketId,actor.tenant_id,newOrderId,station,JSON.stringify(newTicket)]);
        await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,'LINE_TRANSFERRED','order_line',$3,$4::jsonb)",[actor.tenant_id,actor.staff_id,String(body.lineId),JSON.stringify({fromSessionId:srcSess.id,toSessionId:dstSess.id,toTableCode:dstSess.table_code,newOrderId})]);
        return {transferId,sourceOrderId:srcOrd.id,destinationOrderId:newOrderId,destinationSessionId:dstSess.id,destinationTableCode:dstSess.table_code};
      });
      emit(actor.tenant_id,"ORDER_UPDATED",{orderId:outcome.sourceOrderId,action:"LINE_TRANSFERRED"});
      emit(actor.tenant_id,"ORDER_CONFIRMED",{orderId:outcome.destinationOrderId,sessionId:outcome.destinationSessionId,ticketCount:1});
      emit(actor.tenant_id,"TICKET_UPDATED",{action:"CREATED",orderId:outcome.destinationOrderId});
      emit(actor.tenant_id,"FLOOR_UPDATED",{action:"LINE_TRANSFERRED",sessionId:outcome.destinationSessionId});
      return send(response,200,outcome);
    }

    // --- Cashier & Billing Endpoints (Phase 2) ---
    const billPreviewMatch=url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9._:-]+)\/bill$/i);
    if(request.method==="GET"&&billPreviewMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-waiter","role-manager","role-admin","role-owner","role-ca"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const includeSvc=url.searchParams.get("serviceCharge")!=="false";
      const preview=await database.transaction(client=>computeSessionBillPreview(client,{tenantId:actor.tenant_id,sessionId:billPreviewMatch[1],includeServiceCharge:includeSvc}));
      return send(response,200,preview);
    }

    const billRevMatch=url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9._:-]+)\/bill-revisions$/i);
    if(request.method==="POST"&&billRevMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      let rev;
      if(body.id&&body.billNumber){
        const revId=String(body.id);
        const billNum=String(body.billNumber);
        const revNum=parseInt(body.revisionNumber||1,10)||1;
        const sub=Number(body.subtotal||0);
        const disc=Number(body.discountsTotal||0);
        const svc=Number(body.serviceChargeAmount||0);
        const tax=Number(body.taxTotal||0);
        const grand=Number(body.grandTotal||0);
        const revStatus=String(body.revisionStatus||"GENERATED");
        const invStatus=String(body.invoiceStatus||"NOT_ISSUED");
        const payStatus=String(body.paymentStatus||"UNPAID");
        const existingRev=await database.query(
          "SELECT id FROM anchor_local_bill_revisions WHERE id=$1 OR (tenant_id=$2 AND bill_number=$3 AND revision_number=$4) LIMIT 1",
          [revId,actor.tenant_id,billNum,revNum]
        );
        const persistedId=existingRev.rowCount?existingRev.rows[0].id:revId;
        if(existingRev.rowCount){
          await database.query(
            `UPDATE anchor_local_bill_revisions
             SET subtotal=$1,discounts_total=$2,service_charge_amount=$3,tax_total=$4,grand_total=$5,
                 revision_status=$6,invoice_status=$7,payment_status=$8,data=$9::jsonb,updated_at=NOW()
             WHERE id=$10 AND tenant_id=$11`,
            [sub,disc,svc,tax,grand,revStatus,invStatus,payStatus,JSON.stringify({...body,id:persistedId}),persistedId,actor.tenant_id]
          );
        }else{
          await database.query(
            `INSERT INTO anchor_local_bill_revisions
             (id,tenant_id,session_id,bill_number,revision_number,subtotal,discounts_total,service_charge_amount,tax_total,grand_total,revision_status,invoice_status,payment_status,data)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
            [persistedId,actor.tenant_id,billRevMatch[1],billNum,revNum,sub,disc,svc,tax,grand,revStatus,invStatus,payStatus,JSON.stringify(body)]
          );
        }
        rev={...body,id:persistedId,sessionId:billRevMatch[1],billNumber:billNum,revisionNumber:revNum,grandTotal:grand};
      }else{
        rev=await database.transaction(client=>generateBillRevision(client,{
          tenantId:actor.tenant_id,actorId:actor.staff_id,sessionId:billRevMatch[1],
          discountRecords:body.discountRecords||[],includeServiceCharge:body.includeServiceCharge!==false
        }));
      }
      emit(actor.tenant_id,"BILL_GENERATED",{sessionId:billRevMatch[1],billNumber:rev.billNumber,grandTotal:rev.grandTotal});
      emit(actor.tenant_id,"FLOOR_UPDATED",{action:"BILL_GENERATED",sessionId:billRevMatch[1]});
      return send(response,201,{billRevision:rev});
    }

    const billRevPatchMatch=url.pathname.match(/^\/api\/bill-revisions\/([A-Za-z0-9._:-]+)$/);
    if(request.method==="PATCH"&&billRevPatchMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const revId=billRevPatchMatch[1];
      const body=await readJson(request);
      const cur=await database.query("SELECT * FROM anchor_local_bill_revisions WHERE tenant_id=$1 AND id=$2",[actor.tenant_id,revId]);
      if(!cur.rowCount)return send(response,404,{error:"BILL_REVISION_NOT_FOUND"});
      const prev=cur.rows[0];
      const merged={...(prev.data&&typeof prev.data==="object"?prev.data:{}),...body,id:revId,updatedAt:new Date().toISOString()};
      await database.query(
        `UPDATE anchor_local_bill_revisions
         SET subtotal=$1,discounts_total=$2,service_charge_amount=$3,tax_total=$4,grand_total=$5,
             revision_status=$6,invoice_status=$7,payment_status=$8,data=$9::jsonb,updated_at=NOW()
         WHERE tenant_id=$10 AND id=$11`,
        [
          Number(merged.subtotal??prev.subtotal),
          Number(merged.discountsTotal??prev.discounts_total),
          Number(merged.serviceChargeAmount??prev.service_charge_amount),
          Number(merged.taxTotal??prev.tax_total),
          Number(merged.grandTotal??prev.grand_total),
          String(merged.revisionStatus||prev.revision_status),
          String(merged.invoiceStatus||prev.invoice_status),
          String(merged.paymentStatus||prev.payment_status),
          JSON.stringify(merged),actor.tenant_id,revId
        ]
      );
      emit(actor.tenant_id,"BILL_GENERATED",{sessionId:prev.session_id,billRevisionId:revId,revisionStatus:merged.revisionStatus});
      return send(response,200,{billRevision:merged});
    }

    const settleMatch=url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9._:-]+)\/settle$/i);
    if(request.method==="POST"&&settleMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const correlationId=String(body.idempotencyKey||"");
      if(!/^[A-Za-z0-9._:-]{8,128}$/.test(correlationId))return send(response,400,{error:"IDEMPOTENCY_KEY_REQUIRED"});
      const settled=await database.transaction(async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[actor.tenant_id+":settle:"+correlationId]);
        return settleSessionAndIssueInvoices(client,{
          tenantId:actor.tenant_id,actorId:actor.staff_id,actorName:actor.name,
          sessionId:settleMatch[1],entries:body.entries,discountRecords:body.discountRecords||[],
          includeServiceCharge:body.includeServiceCharge!==false,correlationId,
          closeSession:Boolean(body.closeSession),
          registerId:body.registerId||body.register_id||null,
          settlementType:body.settlementType||"STANDARD",
          waiver:body.waiver||null,
          complimentaryReason:body.complimentaryReason||""
        });
      });
      let receiptPrint=null;
      if(!settled.replayed){
        emit(actor.tenant_id,"SESSION_SETTLED",{sessionId:settleMatch[1],settlementId:settled.settlementId});
        emit(actor.tenant_id,"FLOOR_UPDATED",{action:"PAYMENT_RECEIVED",sessionId:settleMatch[1]});
        try{
          const nowMs=Date.now();
          const onlineAgents=new Set();
          for(const a of printAgents.values()){
            if(a.tenantId===actor.tenant_id&&nowMs-a.lastSeenMs<AGENT_ONLINE_WINDOW_MS){
              onlineAgents.add(String(a.agentId||"").trim().toLowerCase());
            }
          }
          receiptPrint=await database.transaction(client=>enqueueCashierReceiptPrintJobs(client,{
            tenantId:actor.tenant_id,
            settlementId:settled.settlementId,
            autoPrintOnly:true,
            onlineAgents
          }));
          if(receiptPrint.jobs.length){
            await dispatchRawTcpJobsIfNeeded(database,{tenantId:actor.tenant_id,jobs:receiptPrint.jobs});
            emit(actor.tenant_id,"PRINT_JOB_QUEUED",{count:receiptPrint.jobs.length,station:"CASHIER",settlementId:settled.settlementId});
          }
        }catch(printErr){
          errorLogService.record({level:"WARN",source:"PRINT",code:"SETTLE_RECEIPT_PRINT_ERROR",message:printErr.message,actorId:actor.staff_id,tenantId:actor.tenant_id,error:printErr});
          receiptPrint={jobs:[],fallbackToBrowser:true,reason:printErr.message||"RECEIPT_PRINT_FAILED"};
        }
      }
      return send(response,settled.replayed?200:201,receiptPrint?{...settled,receiptPrint}:settled);
    }

    if(request.method==="GET"&&url.pathname==="/api/invoices"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-waiter","role-manager","role-admin","role-owner","role-ca","role-superadmin"].includes(role))return send(response,200,{invoices:[]});
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
      const res=await database.query("SELECT id,session_id,bill_revision_id,invoice_number,bill_number,bill_class,grand_total,status,data,created_at FROM anchor_local_invoices WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,(page-1)*pageSize]);
      const invoices=res.rows.slice(0,pageSize);
      return send(response,200,{invoices,page,pageSize,hasMore:res.rows.length>pageSize});
    }

    if(request.method==="POST"&&url.pathname==="/api/invoices"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const targetSessionId=body.sessionId||body.session_id||null;
      if(targetSessionId){
        const issued=await database.transaction(client=>issueSessionInvoices(client,{
          tenantId:actor.tenant_id,
          actorId:actor.staff_id,
          actorName:actor.name,
          sessionId:String(targetSessionId),
          discountRecords:Array.isArray(body.discountRecords)?body.discountRecords:null,
          includeServiceCharge:body.includeServiceCharge!==undefined?Boolean(body.includeServiceCharge):null,
          correlationId:body.correlationId||body.idempotencyKey||null
        }));
        emit(actor.tenant_id,"SESSION_SETTLED",{invoiceId:issued.invoices[0]?.id||null,sessionId:String(targetSessionId)});
        return send(response,201,{invoice:issued.invoices[0]||null,invoices:issued.invoices,billRevision:issued.billRevision});
      }
      const invId=String(body.id||body.invoiceId||`inv_${randomUUID().slice(0,8)}`);
      const isRetail=String(body.businessUnit||body.business_unit||"").toUpperCase()==="RETAIL";
      const corrId=body.correlationId||body.correlation_id||null;
      let finalInvNo=String(body.invoiceNumber||body.invoice_number||invId);
      let finalInvData={...body,id:invId};
      if(isRetail){
        const saved=await database.transaction(async client=>{
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[actor.tenant_id+":retail-inv"]);
          if(corrId){
            const existingByCorr=await client.query(
              "SELECT id,invoice_number,data FROM anchor_local_invoices WHERE tenant_id=$1 AND correlation_id=$2 LIMIT 1",
              [actor.tenant_id,String(corrId)]
            );
            if(existingByCorr.rowCount){
              const row=existingByCorr.rows[0];
              return {id:row.id,invoiceNumber:row.invoice_number,data:{...(row.data||{}),id:row.id,invoiceNumber:row.invoice_number}};
            }
          }
          const collision=await client.query(
            "SELECT 1 FROM anchor_local_invoices WHERE tenant_id=$1 AND invoice_number=$2 LIMIT 1",
            [actor.tenant_id,finalInvNo]
          );
          if(collision.rowCount){
            const fyShort=String(body.financialYear||"26-27").replace(/^20/,"").replace("-20","-");
            const maxRes=await client.query(
              `SELECT COALESCE(MAX((regexp_match(invoice_number,'(\\d+)R$'))[1]::int),1000)::int AS max_seq
               FROM anchor_local_invoices
               WHERE tenant_id=$1 AND invoice_number ~ '^INV/.*R$'`,
              [actor.tenant_id]
            );
            finalInvNo=`INV/${fyShort}/${maxRes.rows[0].max_seq+1}R`;
          }
          finalInvData={...body,id:invId,invoiceNumber:finalInvNo,invoice_number:finalInvNo};
          await client.query(
            `INSERT INTO anchor_local_invoices (id,tenant_id,session_id,bill_revision_id,invoice_number,bill_number,bill_class,grand_total,status,correlation_id,data)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
             ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,grand_total=EXCLUDED.grand_total,data=EXCLUDED.data`,
            [invId,actor.tenant_id,null,body.billRevisionId||body.bill_revision_id||null,finalInvNo,body.billNumber||body.bill_number||null,String(body.billClass||body.bill_class||"RETAIL"),Number(body.grandTotal||body.grand_total||0),String(body.status||"ISSUED"),corrId,JSON.stringify(finalInvData)]
          );
          return {id:invId,invoiceNumber:finalInvNo,data:finalInvData};
        });
        emit(actor.tenant_id,"SESSION_SETTLED",{invoiceId:saved.id,sessionId:null});
        return send(response,201,{invoice:saved.data});
      }
      await database.query(
        `INSERT INTO anchor_local_invoices (id,tenant_id,session_id,bill_revision_id,invoice_number,bill_number,bill_class,grand_total,status,correlation_id,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,grand_total=EXCLUDED.grand_total,data=EXCLUDED.data`,
        [invId,actor.tenant_id,null,body.billRevisionId||body.bill_revision_id||null,finalInvNo,body.billNumber||body.bill_number||null,String(body.billClass||body.bill_class||"FOOD"),Number(body.grandTotal||body.grand_total||0),String(body.status||"ISSUED"),corrId,JSON.stringify(finalInvData)]
      );
      emit(actor.tenant_id,"SESSION_SETTLED",{invoiceId:invId,sessionId:null});
      return send(response,201,{invoice:finalInvData});
    }

    const invPatchMatch=url.pathname.match(/^\/api\/invoices\/([A-Za-z0-9._:-]+)$/);
    if(request.method==="PATCH"&&invPatchMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const invId=invPatchMatch[1];
      const body=await readJson(request);
      const cur=await database.query("SELECT * FROM anchor_local_invoices WHERE tenant_id=$1 AND id=$2",[actor.tenant_id,invId]);
      if(!cur.rowCount)return send(response,404,{error:"INVOICE_NOT_FOUND"});
      const prev=cur.rows[0];
      const merged={...(prev.data&&typeof prev.data==="object"?prev.data:{}),...body,id:invId};
      await database.query("UPDATE anchor_local_invoices SET status=$1,grand_total=$2,data=$3::jsonb WHERE tenant_id=$4 AND id=$5",[String(merged.status||prev.status),Number(merged.grandTotal??prev.grand_total),JSON.stringify(merged),actor.tenant_id,invId]);
      emit(actor.tenant_id,"SESSION_SETTLED",{invoiceId:invId});
      return send(response,200,{invoice:merged});
    }

    if(request.method==="POST"&&url.pathname==="/api/payments"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const payId=String(body.id||body.paymentId||`pay_${randomUUID().slice(0,8)}`);
      await database.query(
        `INSERT INTO anchor_local_payments (id,tenant_id,session_id,invoice_id,bill_number,invoice_number,settlement_id,correlation_id,payment_method,amount,reference_no,status,received_by,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,amount=EXCLUDED.amount,reference_no=EXCLUDED.reference_no,data=EXCLUDED.data`,
        [
          payId,actor.tenant_id,body.sessionId||body.session_id||null,body.invoiceId||body.invoice_id||null,
          body.billNumber||body.bill_number||null,body.invoiceNumber||body.invoice_number||null,
          body.settlementId||body.settlement_id||null,body.correlationId||body.correlation_id||null,
          String(body.paymentMethod||body.payment_method||"CASH").toUpperCase(),Number(body.amount||0),
          body.referenceNo||body.reference_no||body.reference||null,String(body.status||"SETTLED"),
          body.receivedBy||body.received_by||actor.staff_id,JSON.stringify(body)
        ]
      );
      emit(actor.tenant_id,"SESSION_SETTLED",{paymentId:payId,sessionId:body.sessionId||body.session_id||null});
      return send(response,201,{payment:{...body,id:payId}});
    }

    if(request.method==="GET"&&url.pathname==="/api/registers"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-manager","role-admin","role-owner","role-ca","role-superadmin"].includes(role))return send(response,200,{cashRegisters:[],registerTransactions:[],hasMore:{cashRegisters:false,registerTransactions:false}});
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
      const offset = (page-1)*pageSize;
      const [regRes,txnRes]=await Promise.all([
        database.query("SELECT * FROM anchor_local_cash_registers WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,offset]),
        database.query("SELECT * FROM anchor_local_register_transactions WHERE tenant_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,offset])
      ]);
      return send(response,200,{
        cashRegisters:regRes.rows.slice(0,pageSize),
        registerTransactions:txnRes.rows.slice(0,pageSize),
        page,pageSize,
        hasMore:{cashRegisters:regRes.rows.length>pageSize,registerTransactions:txnRes.rows.length>pageSize}
      });
    }

    if(request.method==="POST"&&url.pathname==="/api/registers"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const id=String(body.id||`reg_${randomUUID().slice(0,8)}`);
      await database.query(
        `INSERT INTO anchor_local_cash_registers (id,tenant_id,register_id,business_unit,status,operator_name,opening_balance,cash_in,cash_out,refunds,expected_closing,physical_closing,data,opened_at,closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status,cash_in=EXCLUDED.cash_in,cash_out=EXCLUDED.cash_out,refunds=EXCLUDED.refunds,expected_closing=EXCLUDED.expected_closing,physical_closing=EXCLUDED.physical_closing,closed_at=EXCLUDED.closed_at,data=EXCLUDED.data`,
        [
          id,actor.tenant_id,String(body.registerId||body.register_id||id),String(body.businessUnit||body.business_unit||"RESTAURANT"),
          String(body.status||"OPEN"),body.operatorName||body.operator_name||actor.name,
          Number(body.openingBalance||body.opening_balance||0),Number(body.cashIn||body.cash_in||0),
          Number(body.cashOut||body.cash_out||0),Number(body.refunds||0),
          Number(body.expectedClosing||body.expected_closing||0),Number(body.physicalClosing||body.physical_closing||0),
          JSON.stringify(body),body.openedAt||body.opened_at||new Date().toISOString(),body.closedAt||body.closed_at||null
        ]
      );
      return send(response,201,{register:{...body,id}});
    }

    const regPatchMatch=url.pathname.match(/^\/api\/registers\/([A-Za-z0-9._:-]+)$/);
    if(request.method==="PATCH"&&regPatchMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const id=regPatchMatch[1];
      const body=await readJson(request);
      const cur=await database.query("SELECT * FROM anchor_local_cash_registers WHERE tenant_id=$1 AND id=$2",[actor.tenant_id,id]);
      if(!cur.rowCount)return send(response,404,{error:"REGISTER_NOT_FOUND"});
      const prev=cur.rows[0];
      const nextStatus=String(body.status||prev.status).toUpperCase();
      const authCashIn=Number(prev.cash_in||0);
      const authCashOut=Number(prev.cash_out||0);
      const authRefunds=Number(prev.refunds||0);
      const authExpected=Number(prev.expected_closing||0);
      const physicalClosing=Number(body.physicalClosing??body.physical_closing??prev.physical_closing??0);
      const variance=Math.round((physicalClosing-authExpected)*100)/100;
      const closedAt=nextStatus==="CLOSED"?(body.closedAt||body.closed_at||prev.closed_at||new Date().toISOString()):(prev.closed_at||null);
      const merged={
        ...(prev.data&&typeof prev.data==="object"?prev.data:{}),
        ...body,
        id,
        status:nextStatus,
        openingBalance:Number(prev.opening_balance||0),
        cashIn:authCashIn,
        cash_in:authCashIn,
        cashOut:authCashOut,
        cash_out:authCashOut,
        refunds:authRefunds,
        expectedClosing:authExpected,
        expected_closing:authExpected,
        physicalClosing,
        physical_closing:physicalClosing,
        variance,
        closedAt,
        closed_at:closedAt
      };
      await database.query(
        `UPDATE anchor_local_cash_registers SET status=$1,cash_in=$2,cash_out=$3,refunds=$4,expected_closing=$5,physical_closing=$6,closed_at=$7,data=$8::jsonb WHERE tenant_id=$9 AND id=$10`,
        [nextStatus,authCashIn,authCashOut,authRefunds,authExpected,physicalClosing,closedAt,JSON.stringify(merged),actor.tenant_id,id]
      );
      return send(response,200,{register:merged});
    }

    if(request.method==="POST"&&url.pathname==="/api/register-transactions"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-retail-manager","role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const id=String(body.id||`rtxn_${randomUUID().slice(0,8)}`);
      await database.query(
        `INSERT INTO anchor_local_register_transactions (id,tenant_id,register_id,business_unit,transaction_type,payment_method,amount,reference_type,reference_id,correlation_id,performed_by,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,actor.tenant_id,String(body.registerId||body.register_id||"REG-MAIN"),String(body.businessUnit||body.business_unit||"RESTAURANT"),
          String(body.transactionType||body.transaction_type||"SALE"),body.paymentMethod||body.payment_method||null,
          Number(body.amount||0),body.referenceType||body.reference_type||null,body.referenceId||body.reference_id||null,
          body.correlationId||body.correlation_id||id,body.performedBy||body.performed_by||actor.staff_id,JSON.stringify(body)
        ]
      );
      return send(response,201,{transaction:{...body,id}});
    }

    if(request.method==="GET"&&url.pathname==="/api/session-audit-logs"){
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
      const res=await database.query("SELECT * FROM anchor_local_session_audit_logs WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,(page-1)*pageSize]);
      return send(response,200,{logs:res.rows.slice(0,pageSize),page,pageSize,hasMore:res.rows.length>pageSize});
    }

    if(request.method==="POST"&&url.pathname==="/api/session-audit-logs"){
      const body=await readJson(request);
      const id=String(body.id||`alog_${randomUUID().slice(0,8)}`);
      await database.query(
        `INSERT INTO anchor_local_session_audit_logs (id,tenant_id,session_id,event_type,data)
         VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (id) DO NOTHING`,
        [id,actor.tenant_id,body.sessionId||body.session_id||null,String(body.eventType||body.event_type||"AUDIT"),JSON.stringify(body)]
      );
      return send(response,201,{log:{...body,id}});
    }

    // --- Silent Printing & Printer Configuration (Phase 8 + Release 1 Device Identity) ---
    if(request.method==="POST"&&url.pathname==="/api/print-agents/register"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const deviceId=String(body.deviceId||body.device_id||"").trim().slice(0,80);
      const agentId=String(body.agentId||body.agent_id||deviceId).trim().slice(0,80);
      if(!deviceId)return send(response,400,{error:"DEVICE_ID_REQUIRED"});
      const hostname=String(body.hostname||agentId).trim().slice(0,80);
      const secret=generateDeviceSecret();
      const credHash=await hashSecret(secret);
      const id=`dev_${randomUUID().slice(0,12)}`;
      const reg=await database.transaction(async client=>{
        const ins=await client.query(
          `INSERT INTO anchor_local_print_agents
           (id,tenant_id,device_id,agent_id,hostname,credential_hash,status,created_by,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',$7,NOW())
           ON CONFLICT (tenant_id,device_id) DO UPDATE SET
             agent_id=EXCLUDED.agent_id,hostname=EXCLUDED.hostname,credential_hash=EXCLUDED.credential_hash,
             status='ACTIVE',revoked_at=NULL,rotated_at=NOW(),updated_at=NOW()
           RETURNING id,tenant_id,device_id,agent_id,hostname,status,created_at`,
          [id,actor.tenant_id,deviceId,agentId,hostname,credHash,actor.staff_id]
        );
        const row=ins.rows[0];
        await client.query(
          "UPDATE anchor_local_device_sessions SET revoked_at=NOW() WHERE tenant_id=$1 AND device_record_id=$2 AND revoked_at IS NULL",
          [actor.tenant_id,row.id]
        );
        await client.query(
          "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'PRINT_AGENT_REGISTERED','print_agent',$3,$4::jsonb)",
          [actor.tenant_id,actor.staff_id,row.id,JSON.stringify({deviceId,agentId,hostname})]
        );
        return row;
      });
      return send(response,201,{
        device:{id:reg.id,deviceId:reg.device_id,agentId:reg.agent_id,hostname:reg.hostname,status:reg.status},
        deviceSecret:secret
      });
    }

    const agentRotateMatch=url.pathname.match(/^\/api\/print-agents\/([A-Za-z0-9._:-]+)\/rotate$/);
    if(request.method==="POST"&&agentRotateMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const targetDeviceId=agentRotateMatch[1];
      const secret=generateDeviceSecret();
      const credHash=await hashSecret(secret);
      const updated=await database.transaction(async client=>{
        const res=await client.query(
          `UPDATE anchor_local_print_agents
           SET credential_hash=$1,status='ACTIVE',revoked_at=NULL,rotated_at=NOW(),updated_at=NOW()
           WHERE tenant_id=$2 AND device_id=$3
           RETURNING id,device_id,agent_id,hostname,status,rotated_at`,
          [credHash,actor.tenant_id,targetDeviceId]
        );
        if(!res.rowCount)throw httpError(404,"PRINT_AGENT_NOT_FOUND");
        const row=res.rows[0];
        await client.query(
          "UPDATE anchor_local_device_sessions SET revoked_at=NOW() WHERE tenant_id=$1 AND device_record_id=$2 AND revoked_at IS NULL",
          [actor.tenant_id,row.id]
        );
        await client.query(
          "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'PRINT_AGENT_CREDENTIAL_ROTATED','print_agent',$3,$4::jsonb)",
          [actor.tenant_id,actor.staff_id,row.id,JSON.stringify({deviceId:row.device_id,agentId:row.agent_id})]
        );
        return row;
      });
      return send(response,200,{
        device:{id:updated.id,deviceId:updated.device_id,agentId:updated.agent_id,hostname:updated.hostname,status:updated.status},
        deviceSecret:secret
      });
    }

    const agentRevokeMatch=url.pathname.match(/^\/api\/print-agents\/([A-Za-z0-9._:-]+)\/revoke$/);
    if(request.method==="POST"&&agentRevokeMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const targetDeviceId=agentRevokeMatch[1];
      const revoked=await database.transaction(async client=>{
        const res=await client.query(
          `UPDATE anchor_local_print_agents
           SET status='REVOKED',revoked_at=NOW(),updated_at=NOW()
           WHERE tenant_id=$1 AND device_id=$2
           RETURNING id,device_id,agent_id,status`,
          [actor.tenant_id,targetDeviceId]
        );
        if(!res.rowCount)throw httpError(404,"PRINT_AGENT_NOT_FOUND");
        const row=res.rows[0];
        await client.query(
          "UPDATE anchor_local_device_sessions SET revoked_at=NOW() WHERE tenant_id=$1 AND device_record_id=$2 AND revoked_at IS NULL",
          [actor.tenant_id,row.id]
        );
        await client.query(
          "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'PRINT_AGENT_REVOKED','print_agent',$3,$4::jsonb)",
          [actor.tenant_id,actor.staff_id,row.id,JSON.stringify({deviceId:row.device_id,agentId:row.agent_id})]
        );
        return row;
      });
      return send(response,200,{ok:true,device:{id:revoked.id,deviceId:revoked.device_id,agentId:revoked.agent_id,status:revoked.status}});
    }

    if(request.method==="POST"&&url.pathname==="/api/print-agents/heartbeat"){
      const body=await readJson(request);
      const isDevice=actor.principal_type==="PRINT_AGENT";
      const agentId=isDevice?String(actor.agent_id||"").trim():String(body.agentId||"").trim().slice(0,80);
      if(!agentId)return send(response,400,{error:"AGENT_ID_REQUIRED"});
      const printers=Array.isArray(body.printers)
        ?[...new Set(body.printers.map(p=>String(p||"").trim()).filter(Boolean))].slice(0,50)
        :[];
      const key=`${actor.tenant_id}:${agentId.toLowerCase()}`;
      const prev=printAgents.get(key);
      const nowMs=Date.now();
      const entry={
        tenantId:actor.tenant_id,
        agentId,
        agentVersion:body.agentVersion?String(body.agentVersion).trim().slice(0,32):null,
        deviceId:isDevice?actor.device_id:null,
        hostname:String(body.hostname||agentId).trim().slice(0,80),
        printers,
        lastSeenAt:new Date(nowMs).toISOString(),
        lastSeenMs:nowMs,
        ip:request.socket?.remoteAddress||""
      };
      printAgents.set(key,entry);
      if(isDevice){
        await database.query(
          "UPDATE anchor_local_print_agents SET last_seen_at=NOW(),last_ip=$2,hostname=$3,updated_at=NOW() WHERE id=$1",
          [actor.staff_id,entry.ip,entry.hostname]
        );
      }
      const changed=!prev||JSON.stringify(prev.printers)!==JSON.stringify(printers)||nowMs-(prev.lastSeenMs||0)>=AGENT_ONLINE_WINDOW_MS;
      if(changed)emit(actor.tenant_id,"PRINTERS_UPDATED",{agentId,printerCount:printers.length});
      return send(response,200,{ok:true,agentId,printerCount:printers.length});
    }

    if(request.method==="GET"&&url.pathname==="/api/print-agents"){
      const nowMs=Date.now();
      const regRes=await database.query(
        "SELECT id,device_id,agent_id,hostname,status,last_seen_at,last_ip,rotated_at,revoked_at,created_at FROM anchor_local_print_agents WHERE tenant_id=$1 ORDER BY agent_id",
        [actor.tenant_id]
      ).catch(()=>({rows:[]}));
      const agents=[];
      for(const a of printAgents.values()){
        if(a.tenantId!==actor.tenant_id)continue;
        const ageMs=Math.max(0,nowMs-a.lastSeenMs);
        agents.push({
          agentId:a.agentId,
          agentVersion:a.agentVersion||null,
          deviceId:a.deviceId||null,
          hostname:a.hostname,
          printers:a.printers,
          ip:a.ip,
          lastSeenAt:a.lastSeenAt,
          ageSeconds:Math.round(ageMs/1000),
          online:ageMs<AGENT_ONLINE_WINDOW_MS
        });
      }
      agents.sort((x,y)=>(y.online-x.online)||x.agentId.localeCompare(y.agentId));
      return send(response,200,{agents,registeredDevices:regRes.rows});
    }

    if(request.method==="GET"&&url.pathname==="/api/printers"){
      const [printersRes,jobsRes]=await Promise.all([
        database.query("SELECT * FROM anchor_local_printers WHERE tenant_id=$1 ORDER BY station,name",[actor.tenant_id]),
        database.query(
          `SELECT j.id,j.printer_id,p.name AS printer_name,p.target AS printer_target,p.agent_id,
                  j.station,j.document_type,j.reference_id,j.status,j.attempts,j.outcome_uncertain,
                  j.claimed_by_device_id,j.lease_expires_at,j.spooler_accepted_at,j.last_error,j.created_at,j.printed_at
           FROM anchor_local_print_jobs j
           JOIN anchor_local_printers p ON p.id=j.printer_id
           WHERE j.tenant_id=$1 ORDER BY j.created_at DESC LIMIT 50`,
          [actor.tenant_id]
        )
      ]);
      return send(response,200,{printers:printersRes.rows,jobs:jobsRes.rows});
    }

    if(request.method==="POST"&&url.pathname==="/api/printers"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const name=String(body.name||"").trim();
      const station=String(body.station||"").toUpperCase();
      const transport=String(body.transport||"WINDOWS_SPOOLER").toUpperCase();
      const target=String(body.target||"").trim();
      if(!name||!target)return send(response,400,{error:"PRINTER_NAME_AND_TARGET_REQUIRED"});
      if(!["KITCHEN","BAR","CASHIER"].includes(station))return send(response,400,{error:"INVALID_STATION"});
      if(!["WINDOWS_SPOOLER","RAW_TCP_9100"].includes(transport))return send(response,400,{error:"INVALID_TRANSPORT"});
      const id=String(body.id||`prt_${randomUUID().slice(0,8)}`);
      const agentId=body.agentId!=null?String(body.agentId).trim()||null:(body.agent_id!=null?String(body.agent_id).trim()||null:null);
      const width=Number(body.paperWidthMm||body.paper_width_mm)===58?58:80;
      const copies=Math.max(1,Math.min(5,parseInt(body.copies||1,10)||1));
      const autoPrint=body.autoPrint!==false&&body.auto_print!==false;
      const enabled=body.enabled!==false&&body.enabled!=="false";
      const res=await database.query(
        `INSERT INTO anchor_local_printers (id,tenant_id,name,station,transport,target,agent_id,paper_width_mm,copies,auto_print,enabled,data,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,NOW())
         ON CONFLICT (id) DO UPDATE SET
           name=EXCLUDED.name,station=EXCLUDED.station,transport=EXCLUDED.transport,target=EXCLUDED.target,
           agent_id=EXCLUDED.agent_id,paper_width_mm=EXCLUDED.paper_width_mm,copies=EXCLUDED.copies,
           auto_print=EXCLUDED.auto_print,enabled=EXCLUDED.enabled,data=EXCLUDED.data,updated_at=NOW()
         RETURNING *`,
        [id,actor.tenant_id,name,station,transport,target,agentId,width,copies,autoPrint,enabled,JSON.stringify(body)]
      );
      emit(actor.tenant_id,"PRINTERS_UPDATED",{printerId:id});
      return send(response,201,{printer:res.rows[0]});
    }

    const printerMatch=url.pathname.match(/^\/api\/printers\/([A-Za-z0-9._:-]+)$/);
    if(request.method==="DELETE"&&printerMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const del=await database.query("DELETE FROM anchor_local_printers WHERE tenant_id=$1 AND id=$2 RETURNING id",[actor.tenant_id,printerMatch[1]]);
      if(!del.rowCount)return send(response,404,{error:"PRINTER_NOT_FOUND"});
      emit(actor.tenant_id,"PRINTERS_UPDATED",{printerId:printerMatch[1]});
      return send(response,200,{ok:true,id:printerMatch[1]});
    }

    const printerTestMatch=url.pathname.match(/^\/api\/printers\/([A-Za-z0-9._:-]+)\/test$/);
    if(request.method==="POST"&&printerTestMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const pRes=await database.query("SELECT * FROM anchor_local_printers WHERE tenant_id=$1 AND id=$2",[actor.tenant_id,printerTestMatch[1]]);
      if(!pRes.rowCount)return send(response,404,{error:"PRINTER_NOT_FOUND"});
      const printer=pRes.rows[0];
      const escpos=formatTestSlipEscPos(printer);
      const jobId=`pjob_${randomUUID().slice(0,12)}`;
      let status="QUEUED";
      let lastError=null;
      if(printer.transport==="RAW_TCP_9100"){
        try{
          await sendRawTcp9100(printer.target,Buffer.from(escpos,"base64"));
          status="PRINTED";
        }catch(err){
          status="FAILED";
          lastError=err.message;
        }
      }
      const ins=await database.query(
        `INSERT INTO anchor_local_print_jobs
         (id,tenant_id,printer_id,station,document_type,reference_id,idempotency_key,payload,escpos_base64,status,last_error,printed_at)
         VALUES ($1,$2,$3,$4,'TEST',$3,$5,'{}'::jsonb,$6,$7,$8,CASE WHEN $7='PRINTED' THEN NOW() ELSE NULL END)
         RETURNING id,printer_id,station,document_type,status,last_error`,
        [jobId,actor.tenant_id,printer.id,printer.station,`TEST:${printer.id}:${randomUUID().slice(0,8)}`,escpos,status,lastError]
      );
      emit(actor.tenant_id,"PRINT_JOB_QUEUED",{jobId,printerId:printer.id,station:printer.station});
      return send(response,201,{job:ins.rows[0]});
    }

    if(request.method==="GET"&&url.pathname==="/api/print-jobs/pending"){
      const requestedAgentId=String(url.searchParams.get("agentId")||"").trim();
      const isDevice=actor.principal_type==="PRINT_AGENT";
      if(isDevice&&requestedAgentId&&requestedAgentId.toLowerCase()!==String(actor.agent_id||"").toLowerCase()){
        return send(response,403,{error:"AGENT_MISMATCH"});
      }
      const effectiveAgentId=isDevice?String(actor.agent_id||"").trim():requestedAgentId;
      const jobs=await database.transaction(client=>claimPendingPrintJobs(client,{
        tenantId:actor.tenant_id,
        agentId:effectiveAgentId,
        deviceId:isDevice?actor.device_id:null,
        isDevice
      }));
      return send(response,200,{jobs});
    }

    const jobAckMatch=url.pathname.match(/^\/api\/print-jobs\/([A-Za-z0-9._:-]+)\/ack$/);
    if(request.method==="POST"&&jobAckMatch){
      const body=await readJson(request);
      const status=String(body.status||"").toUpperCase();
      if(!["SPOOLER_ACCEPTED","PRINTED","FAILED","OUTCOME_UNCERTAIN","QUEUED"].includes(status)){
        return send(response,400,{error:"INVALID_JOB_STATUS"});
      }
      const jobId=jobAckMatch[1];
      const updatedJob=await database.transaction(async client=>{
        const found=await client.query(
          `SELECT j.id,j.printer_id,p.agent_id
           FROM anchor_local_print_jobs j
           JOIN anchor_local_printers p ON p.id=j.printer_id
           WHERE j.tenant_id=$1 AND j.id=$2 FOR UPDATE OF j`,
          [actor.tenant_id,jobId]
        );
        if(!found.rowCount)throw httpError(404,"PRINT_JOB_NOT_FOUND");
        if(actor.principal_type==="PRINT_AGENT"){
          const assignedAgent=String(found.rows[0].agent_id||"").trim().toLowerCase();
          if(!assignedAgent||assignedAgent!==String(actor.agent_id||"").trim().toLowerCase()){
            throw httpError(403,"PRINTER_NOT_ASSIGNED_TO_DEVICE");
          }
        }
        const isSpoolAccepted=status==="SPOOLER_ACCEPTED"||status==="PRINTED";
        const isUncertain=status==="OUTCOME_UNCERTAIN";
        const upd=await client.query(
          `UPDATE anchor_local_print_jobs
           SET status=$1,
               last_error=$2,
               outcome_uncertain=$3,
               lease_expires_at=NULL,
               spooler_accepted_at=CASE WHEN $4=TRUE THEN COALESCE(spooler_accepted_at,NOW()) ELSE spooler_accepted_at END,
               printed_at=CASE WHEN $1='PRINTED' THEN NOW() ELSE printed_at END,
               updated_at=NOW()
           WHERE tenant_id=$5 AND id=$6 RETURNING id,printer_id,station,status,outcome_uncertain,spooler_accepted_at,last_error`,
          [status,body.error?String(body.error).slice(0,500):null,isUncertain,isSpoolAccepted,actor.tenant_id,jobId]
        );
        await client.query(
          "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'PRINT_JOB_ACK','print_job',$3,$4::jsonb)",
          [actor.tenant_id,actor.device_id||actor.staff_id,jobId,JSON.stringify({status,principalType:actor.principal_type||"STAFF"})]
        );
        return upd.rows[0];
      });
      emit(actor.tenant_id,"PRINT_JOB_UPDATED",updatedJob);
      return send(response,200,{job:updatedJob});
    }

    if(request.method==="POST"&&url.pathname==="/api/print-jobs/reprint"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const orderId=String(body.orderId||"").trim();
      if(!orderId)return send(response,400,{error:"ORDER_ID_REQUIRED"});
      const ordRes=await database.query("SELECT id,payload FROM anchor_local_orders WHERE tenant_id=$1 AND id=$2",[actor.tenant_id,orderId]);
      if(!ordRes.rowCount)return send(response,404,{error:"ORDER_NOT_FOUND"});
      const ord=ordRes.rows[0].payload||{};
      const tickets=Array.isArray(ord.tickets)?ord.tickets:[];
      const filtered=body.ticketId?tickets.filter(t=>(t.ticketId||t.id)===body.ticketId):tickets;
      const jobs=await database.transaction(async client=>{
        const enqueued=await enqueueTicketPrintJobs(client,{tenantId:actor.tenant_id,order:ord,tickets:filtered,reprint:true});
        await client.query(
          "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'PRINT_JOB_REPRINT','order',$3,$4::jsonb)",
          [actor.tenant_id,actor.staff_id,orderId,JSON.stringify({ticketId:body.ticketId||null,jobCount:enqueued.length})]
        );
        return enqueued;
      });
      if(jobs.length){
        await dispatchRawTcpJobsIfNeeded(database,{tenantId:actor.tenant_id,jobs});
        emit(actor.tenant_id,"PRINT_JOB_QUEUED",{orderId,count:jobs.length});
      }
      return send(response,201,{jobs});
    }

    const jobRetryMatch=url.pathname.match(/^\/api\/print-jobs\/([A-Za-z0-9._:-]+)\/retry$/);
    if(request.method==="POST"&&jobRetryMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const retried=await database.transaction(client=>retryPrintJob(client,{
        tenantId:actor.tenant_id,
        jobId:jobRetryMatch[1],
        actorId:actor.staff_id,
        reason:body.reason||"OPERATOR_RETRY"
      }));
      await dispatchRawTcpJobsIfNeeded(database,{tenantId:actor.tenant_id,jobs:[retried]});
      emit(actor.tenant_id,"PRINT_JOB_QUEUED",{jobId:retried.id,station:retried.station});
      return send(response,200,{job:retried});
    }

    if(request.method==="GET"&&url.pathname==="/api/print-jobs/cashier-document/config"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const printers=await database.query(
        "SELECT id,paper_width_mm,transport,agent_id FROM anchor_local_printers WHERE tenant_id=$1 AND station='CASHIER' AND enabled=TRUE ORDER BY created_at ASC",
        [actor.tenant_id]
      );
      if(!printers.rowCount)return send(response,200,{fallbackToBrowser:true,reason:"NO_CASHIER_PRINTER_CONFIGURED",paperWidthMm:80});
      const now=Date.now();
      const eligible=printers.rows.find(printer=>{
        const transport=String(printer.transport||"").toUpperCase();
        if(transport==="RAW_TCP_9100")return true;
        if(transport!=="WINDOWS_SPOOLER")return false;
        const assigned=String(printer.agent_id||"").trim().toLowerCase();
        return Array.from(printAgents.values()).some(agent=>
          agent.tenantId===actor.tenant_id
          && now-agent.lastSeenMs<AGENT_ONLINE_WINDOW_MS
          && (!assigned||String(agent.agentId||"").trim().toLowerCase()===assigned)
        );
      });
      if(!eligible)return send(response,200,{fallbackToBrowser:true,reason:"CASHIER_PRINT_AGENT_OFFLINE",paperWidthMm:80});
      return send(response,200,{fallbackToBrowser:false,paperWidthMm:Number(eligible.paper_width_mm)===58?58:80,printerReady:true});
    }

    if(request.method==="POST"&&url.pathname==="/api/print-jobs/cashier-document"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request),onlineAgents=new Set(),nowMs=Date.now();
      for(const a of printAgents.values()){
        if(a.tenantId===actor.tenant_id&&nowMs-a.lastSeenMs<AGENT_ONLINE_WINDOW_MS){
          onlineAgents.add(String(a.agentId||"").trim().toLowerCase());
        }
      }
      const result=await database.transaction(client=>enqueueCashierDocumentPrintJob(client,{
        tenantId:actor.tenant_id,requestId:body.requestId,rasters:body.rasters,title:body.title,onlineAgents
      }));
      if(result.jobs.length){
        try {
          await dispatchRawTcpJobsIfNeeded(database,{tenantId:actor.tenant_id,jobs:result.jobs});
        } catch(dispatchError) {
          errorLogService.record({level:"WARN",source:"PRINT",code:"CASHIER_DOCUMENT_DISPATCH_DEFERRED",message:String(dispatchError?.message||dispatchError).slice(0,500),tenantId:actor.tenant_id,error:dispatchError});
        }
        emit(actor.tenant_id,"PRINT_JOB_QUEUED",{count:result.jobs.length,station:"CASHIER"});
      }
      return send(response,result.fallbackToBrowser?200:201,result);
    }

    if(request.method==="POST"&&url.pathname==="/api/print-jobs/receipt"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const nowMs=Date.now();
      const onlineAgents=new Set();
      for(const a of printAgents.values()){
        if(a.tenantId===actor.tenant_id&&nowMs-a.lastSeenMs<AGENT_ONLINE_WINDOW_MS){
          onlineAgents.add(String(a.agentId||"").trim().toLowerCase());
        }
      }
      const result=await database.transaction(client=>enqueueCashierReceiptPrintJobs(client,{
        tenantId:actor.tenant_id,
        settlementId:body.settlementId||null,
        sessionId:body.sessionId||null,
        reprint:Boolean(body.reprint),
        onlineAgents
      }));
      if(result.jobs.length){
        await dispatchRawTcpJobsIfNeeded(database,{tenantId:actor.tenant_id,jobs:result.jobs});
        emit(actor.tenant_id,"PRINT_JOB_QUEUED",{count:result.jobs.length,station:"CASHIER"});
      }
      return send(response,result.fallbackToBrowser?200:201,result);
    }

    // --- Cloud Replica Sync Status & Manual Trigger (/sync UI) ---
    if(request.method==="GET"&&url.pathname==="/api/sync/status"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const cfg=readSyncConfig();
      const stateRes=await database.query("SELECT table_name,last_synced_at::text AS last_synced_at,last_row_count,total_synced,last_error,updated_at FROM anchor_local_sync_state");
      const stateMap=new Map(stateRes.rows.map(r=>[r.table_name,r]));
      let outboxSummary={queueDepth:0,oldestUnackedAt:null,oldestUnackedAgeSeconds:0,failedCount:0};
      const outboxByTable=new Map();
      try{
        const obAgg=await database.query(
          `SELECT COUNT(*)::int AS queue_depth,
                  MIN(created_at)::text AS oldest_unacked_at,
                  COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int, 0) AS oldest_age_seconds,
                  COUNT(*) FILTER (WHERE last_error IS NOT NULL)::int AS failed_count
           FROM anchor_local_sync_outbox
           WHERE acked_at IS NULL`
        );
        const aggRow=obAgg.rows[0]||{};
        outboxSummary={
          queueDepth:Number(aggRow.queue_depth||0),
          oldestUnackedAt:aggRow.oldest_unacked_at||null,
          oldestUnackedAgeSeconds:Number(aggRow.oldest_age_seconds||0),
          failedCount:Number(aggRow.failed_count||0)
        };
        const obTbl=await database.query(
          `SELECT table_name, COUNT(*)::int AS pending_count,
                  MAX(last_error) AS last_error
           FROM anchor_local_sync_outbox
           WHERE acked_at IS NULL
           GROUP BY table_name`
        );
        for(const r of obTbl.rows){
          outboxByTable.set(r.table_name,{pendingCount:Number(r.pending_count||0),lastError:r.last_error||null});
        }
      }catch{}
      const tables=[];
      let totalPending=0;
      let errorCount=0;
      let lastSyncedAt=null;
      for(const spec of SYNC_TABLES){
        const st=stateMap.get(spec.table)||null;
        const ob=outboxByTable.get(spec.table)||null;
        const cntRes=await database.query(`SELECT COUNT(*)::int AS cnt FROM "${spec.table}"`);
        const localCount=cntRes.rows[0]?.cnt||0;
        const pendingCount=ob?ob.pendingCount:0;
        if(st?.last_synced_at&&(!lastSyncedAt||new Date(st.last_synced_at)>new Date(lastSyncedAt))){
          lastSyncedAt=st.last_synced_at;
        }
        const effectiveError=ob?.lastError||st?.last_error||null;
        if(effectiveError)errorCount++;
        totalPending+=pendingCount;
        const status=effectiveError?"ERROR":pendingCount>0?"PENDING":localCount===0?"EMPTY":"SYNCED";
        tables.push({
          table:spec.table,
          localCount,
          pendingCount,
          lastRowCount:st?.last_row_count||0,
          totalSynced:Number(st?.total_synced||0),
          lastSyncedAt:st?.last_synced_at||null,
          lastError:effectiveError,
          status
        });
      }
      tables.sort((a,b)=>{
        const rank={ERROR:0,PENDING:1,SYNCED:2,EMPTY:3};
        return (rank[a.status]-rank[b.status])||a.table.localeCompare(b.table);
      });
      return send(response,200,{
        enabled:cfg.enabled,
        configured:cfg.configured,
        targetHost:cfg.targetHost,
        intervalSeconds:cfg.intervalSeconds,
        syncInProgress,
        lastSyncedAt,
        pendingRows:totalPending,
        outboxQueueDepth:outboxSummary.queueDepth,
        oldestUnackedAt:outboxSummary.oldestUnackedAt,
        oldestUnackedAgeSeconds:outboxSummary.oldestUnackedAgeSeconds,
        failedOutboxCount:outboxSummary.failedCount,
        errorCount,
        totalTables:SYNC_TABLES.length,
        tables
      });
    }

    if(request.method==="POST"&&url.pathname==="/api/sync/run"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      if(syncInProgress)return send(response,409,{error:"SYNC_ALREADY_RUNNING"});
      const cfg=readSyncConfig();
      if(!cfg.configured)return send(response,400,{error:"SYNC_NOT_CONFIGURED"});
      const body=await readJson(request).catch(()=>({}));
      const full=Boolean(body?.full);
      syncInProgress=true;
      emit(actor.tenant_id,"SYNC_UPDATED",{syncInProgress:true});
      try{
        const summary=full
          ? await runSyncCycle({
              database,
              supabaseUrl:cfg.supabaseUrl,
              secretKey:cfg.secretKey,
              batchSize:cfg.batchSize,
              full:true,
              dryRun:false
            })
          : await runOutboxSyncCycle({
              database,
              supabaseUrl:cfg.supabaseUrl,
              secretKey:cfg.secretKey,
              batchSize:cfg.batchSize,
              dryRun:false
            });
        emit(actor.tenant_id,"SYNC_UPDATED",{syncInProgress:false,rowsSynced:summary.rowsSynced,errors:summary.errors.length});
        if(Array.isArray(summary.errors)&&summary.errors.length){
          for(const e of summary.errors){
            errorLogService.record({level:"ERROR",source:"SYNC",code:"SYNC_TABLE_ERROR",message:`${e.table}: ${e.error}`,actorId:actor.staff_id,tenantId:actor.tenant_id,context:e});
          }
        }
        return send(response,200,{summary});
      }catch(err){
        errorLogService.record({level:"ERROR",source:"SYNC",code:err.code||"SYNC_FAILED",message:err.message,actorId:actor.staff_id,tenantId:actor.tenant_id,error:err});
        emit(actor.tenant_id,"SYNC_UPDATED",{syncInProgress:false,error:err.message});
        throw err;
      }finally{
        syncInProgress=false;
      }
    }

    // --- Centralized Developer Error & Warning Console (/logs, Admin-only) ---
    if(request.method==="POST"&&url.pathname==="/api/client-logs"){
      const rateKey=`${actor.tenant_id}:${actor.staff_id}`;
      if(!allowClientLog(rateKey))return send(response,429,{error:"RATE_LIMITED"});
      const body=await readJson(request).catch(()=>({}));
      const entry=errorLogService.record({
        level:String(body?.level||"ERROR").toUpperCase()==="WARN"?"WARN":"ERROR",
        source:"CLIENT",
        code:String(body?.code||"CLIENT_ERROR"),
        message:String(body?.message||"Client error"),
        path:body?.url||body?.path||null,
        actorId:actor.staff_id,
        tenantId:actor.tenant_id,
        stack:body?.stack||null,
        context:{role:normalizeRoleId(actor.role_id),...(body?.context&&typeof body.context==="object"?body.context:{})}
      });
      return send(response,201,{id:entry.id});
    }

    if(request.method==="GET"&&url.pathname==="/api/admin/logs"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-admin","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const level=url.searchParams.get("level")||"ALL";
      const source=url.searchParams.get("source")||"ALL";
      const q=url.searchParams.get("q")||"";
      const limit=Number(url.searchParams.get("limit")||200);
      return send(response,200,errorLogService.query({level,source,q,limit}));
    }

    if(request.method==="DELETE"&&url.pathname==="/api/admin/logs"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-admin","role-superadmin"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      return send(response,200,errorLogService.clear());
    }

    // --- Generic Allowlisted Domain Collection Endpoints (Phase 9 Parity + Release 1 RBAC) ---
    const colItemMatch=url.pathname.match(/^\/api\/collections\/([a-z0-9_]+)\/([A-Za-z0-9._:-]+)$/);
    if(colItemMatch){
      const [,colName,recId]=colItemMatch;
      if(!SUPPORTED_COLLECTIONS.has(colName))return send(response,404,{error:"COLLECTION_NOT_SUPPORTED"});
      let access=canAccessCollection(actor.role_id,colName,request.method);
      const retailActor=normalizeRoleId(actor.role_id)==="role-retail-manager";
      if(request.method==="PATCH"){
        const body=await readJson(request);
        if(!access.allowed && retailActor && colName==="stock_balances" && isRetailLocationBalance(body)){
          const current=await database.query(
            "SELECT location_code,item_code FROM anchor_local_stock_balances WHERE tenant_id=$1 AND id=$2",
            [actor.tenant_id,recId]
          );
          const row=current.rows[0];
          const requestedItem=String(body.itemCode||body.item_code||"").trim();
          if(row && row.location_code==="LOC-RETAIL" && row.item_code===requestedItem){
            access={...access,allowed:true,role:"role-retail-manager",sensitive:true,reason:null};
          }
        }
        if(!access.allowed)return send(response,403,{error:access.reason||"FORBIDDEN",collection:colName,action:access.action});
        const saved=await upsertCollectionRecord(database,actor.tenant_id,actor.staff_id,colName,recId,body);
        if(!saved)return send(response,501,{error:"COLLECTION_WRITE_NOT_IMPLEMENTED",collection:colName});
        if(access.sensitive){
          await database.query(
            "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'COLLECTION_UPDATED',$3,$4,$5::jsonb)",
            [actor.tenant_id,actor.staff_id,colName,recId,JSON.stringify({role:access.role})]
          );
        }
        emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:colName,action:"UPDATED",id:recId});
        return send(response,200,{item:saved});
      }
      if(request.method==="DELETE"){
        if(!access.allowed)return send(response,403,{error:access.reason||"FORBIDDEN",collection:colName,action:access.action});
        await deleteCollectionRecord(database,actor.tenant_id,colName,recId);
        if(access.sensitive){
          await database.query(
            "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'COLLECTION_DELETED',$3,$4,$5::jsonb)",
            [actor.tenant_id,actor.staff_id,colName,recId,JSON.stringify({role:access.role})]
          );
        }
        emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:colName,action:"DELETED",id:recId});
        return send(response,200,{ok:true,id:recId});
      }
    }

    const colMatch=url.pathname.match(/^\/api\/collections\/([a-z0-9_]+)$/);
    if(colMatch){
      const colName=colMatch[1];
      if(!SUPPORTED_COLLECTIONS.has(colName))return send(response,404,{error:"COLLECTION_NOT_SUPPORTED"});
      let access=canAccessCollection(actor.role_id,colName,request.method);
      const retailActor=normalizeRoleId(actor.role_id)==="role-retail-manager";
      if(request.method==="GET"){
        if(!access.allowed)return send(response,403,{error:access.reason||"FORBIDDEN",collection:colName,action:access.action});
        const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
        const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
        const rows=await listCollection(database,actor.tenant_id,colName,{limit:pageSize+1,offset:(page-1)*pageSize});
        const items=(rows||[]).slice(0,pageSize);
        return send(response,200,{items,page,pageSize,hasMore:(rows||[]).length>pageSize});
      }
      if(request.method==="POST"){
        const body=await readJson(request);
        if(!access.allowed && retailActor && colName==="stock_transactions" && isRetailSaleConsumption(body)){
          access={...access,allowed:true,role:"role-retail-manager",sensitive:true,reason:null};
        }
        if(!access.allowed)return send(response,403,{error:access.reason||"FORBIDDEN",collection:colName,action:access.action});
        const saved=await upsertCollectionRecord(database,actor.tenant_id,actor.staff_id,colName,null,body);
        if(!saved)return send(response,501,{error:"COLLECTION_WRITE_NOT_IMPLEMENTED",collection:colName});
        if(access.sensitive){
          await database.query(
            "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'COLLECTION_CREATED',$3,$4,$5::jsonb)",
            [actor.tenant_id,actor.staff_id,colName,String(saved?.id||""),JSON.stringify({role:access.role})]
          );
        }
        emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:colName,action:"CREATED",id:saved?.id||null});
        return send(response,201,{item:saved});
      }
    }

    if(request.method==="GET"&&url.pathname==="/api/reports/cashier"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-ca"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const [payRes,invRes,allocRes,roundRes]=await Promise.all([
        database.query("SELECT payment_method,SUM(amount)::numeric(12,2) AS total,COUNT(*)::int AS count FROM anchor_local_payments WHERE tenant_id=$1 AND status='SETTLED' GROUP BY payment_method",[actor.tenant_id]),
        database.query("SELECT bill_class,SUM(grand_total)::numeric(12,2) AS total,COUNT(*)::int AS count FROM anchor_local_invoices i WHERE tenant_id=$1 AND status='ISSUED' AND NOT EXISTS (SELECT 1 FROM anchor_local_settlements s WHERE s.tenant_id=i.tenant_id AND s.session_id=i.session_id AND s.status='REVERSED') GROUP BY bill_class",[actor.tenant_id]),
        database.query("SELECT a.bill_class,a.allocation_type,SUM(a.allocated_amount)::numeric(12,2) AS total,COUNT(*)::int AS count FROM anchor_local_payment_allocations a JOIN anchor_local_settlements s ON s.id=a.settlement_id WHERE a.tenant_id=$1 AND s.status='SETTLED' GROUP BY a.bill_class,a.allocation_type",[actor.tenant_id]),
        database.query("SELECT COALESCE(SUM(bill_total_before_rounding),0)::numeric(12,2) AS total_before_rounding, COALESCE(SUM(round_off_amount),0)::numeric(12,2) AS total_round_off, COALESCE(SUM(grand_total_payable),0)::numeric(12,2) AS total_payable, COUNT(*)::int AS settlement_count FROM anchor_local_settlements WHERE tenant_id=$1 AND status='SETTLED'",[actor.tenant_id])
      ]);
      return send(response,200,{
        paymentsByMethod:payRes.rows,
        invoicesByClass:invRes.rows,
        allocationsByClass:allocRes.rows,
        roundingSummary:roundRes.rows[0]||{total_before_rounding:"0.00",total_round_off:"0.00",total_payable:"0.00",settlement_count:0}
      });
    }

    if(request.method==="GET"&&url.pathname==="/api/tenant"){
      const [tRes,taxRes]=await Promise.all([
        database.query("SELECT id,name,legal_name,profile_version,data,created_at,updated_at FROM anchor_local_tenants WHERE id=$1",[actor.tenant_id]),
        database.query("SELECT id,tenant_id,data,updated_at FROM anchor_local_tax_configurations WHERE tenant_id=$1",[actor.tenant_id])
      ]);
      return send(response,200,{tenants:tRes.rows,taxConfigurations:taxRes.rows});
    }

    if(request.method==="GET"&&url.pathname==="/api/staff"){
      const [staffRes,roleRes]=await Promise.all([
        database.query("SELECT id,tenant_id,name,role_id,workspace,status,employee_code,data,created_at FROM anchor_local_staff WHERE tenant_id=$1 ORDER BY name",[actor.tenant_id]),
        database.query("SELECT id,tenant_id,role_name,workspace,permissions,data,updated_at FROM anchor_local_roles WHERE tenant_id=$1 ORDER BY role_name",[actor.tenant_id])
      ]);
      const employees=staffRes.rows.map(r=>{
        const d=(r.data&&typeof r.data==="object")?r.data:{};
        const identityId=d.identityId||d.identity_id||r.id;
        return {id:r.id,tenant_id:r.tenant_id,identity_id:identityId,name:r.name,role_id:r.role_id,workspace_default:r.workspace,employee_code:r.employee_code,status:r.status,data:d,created_at:r.created_at};
      });
      const identities=staffRes.rows.map(r=>{
        const d=(r.data&&typeof r.data==="object")?r.data:{};
        return {id:d.identityId||d.identity_id||r.id,tenant_id:r.tenant_id,employee_id:r.id,status:r.status,created_at:r.created_at};
      });
      return send(response,200,{employees,identities,roles:roleRes.rows});
    }

    if(request.method==="POST"&&url.pathname==="/api/staff"){
      const actorRole=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-superadmin","role-owner"].includes(actorRole))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const name=String(body.name||"").trim();
      if(!name)return send(response,400,{error:"NAME_REQUIRED"});
      const roleId=normalizeRoleId(body.roleId||body.role_id||"role-waiter");
      const workspace=String(body.workspaceDefault||body.workspace_default||body.workspace||"waiter").trim();
      const staffId=String(body.id||`emp_${randomUUID().slice(0,8)}`);
      const identityId=String(body.identityId||body.identity_id||`id_${randomUUID().slice(0,8)}`);
      let encodedPin=null;
      const rawPin=body.pin!=null?String(body.pin).trim():"";
      const rawHash=body.pinHash||body.pin_hash||"";
      if(rawPin){
        if(!/^\d{4,8}$/.test(rawPin))return send(response,400,{error:"INVALID_PIN_FORMAT"});
        const existing=await database.query("SELECT id,pin_hash FROM anchor_local_staff WHERE status='ACTIVE'");
        for(const s of existing.rows)if(await verifyPin(rawPin,s.pin_hash))return send(response,409,{error:"PIN_ALREADY_IN_USE"});
        encodedPin=await hashPin(rawPin);
      }else if(/^[0-9a-f]{64}$/i.test(rawHash)){
        encodedPin=`sha256$${rawHash.toLowerCase()}`;
        const dup=await database.query("SELECT id FROM anchor_local_staff WHERE status='ACTIVE' AND pin_hash=$1",[encodedPin]);
        if(dup.rows.length>0)return send(response,409,{error:"PIN_ALREADY_IN_USE"});
      }else if(rawHash.startsWith("scrypt$")||rawHash.startsWith("sha256$")){
        encodedPin=rawHash;
      }else{
        return send(response,400,{error:"PIN_REQUIRED"});
      }
      const dataPayload={...(body.data&&typeof body.data==="object"?body.data:{}),identityId,roleId,workspaceDefault:workspace};
      const res=await database.query(
        `INSERT INTO anchor_local_staff (id,tenant_id,name,role_id,workspace,pin_hash,status,employee_code,data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,role_id=EXCLUDED.role_id,workspace=EXCLUDED.workspace,status=EXCLUDED.status,employee_code=EXCLUDED.employee_code,data=EXCLUDED.data
         RETURNING id,tenant_id,name,role_id,workspace,status,employee_code,data,created_at`,
        [staffId,actor.tenant_id,name,roleId,workspace,encodedPin,body.status||"ACTIVE",body.employeeCode||body.employee_code||null,JSON.stringify(dataPayload)]
      );
      await database.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id) VALUES ($1,$2,'STAFF_CREATED','staff',$3)",[actor.tenant_id,actor.staff_id,staffId]);
      emit(actor.tenant_id,"STAFF_UPDATED",{action:"CREATED",staffId});
      const r=res.rows[0];
      return send(response,201,{employee:{id:r.id,tenant_id:r.tenant_id,identity_id:identityId,name:r.name,role_id:r.role_id,workspace_default:r.workspace,employee_code:r.employee_code,status:r.status,data:r.data,created_at:r.created_at}});
    }

    const staffMatch=url.pathname.match(/^\/api\/staff\/([A-Za-z0-9_-]+)$/);
    if(staffMatch&&(request.method==="PATCH"||request.method==="DELETE")){
      const actorRole=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-superadmin","role-owner"].includes(actorRole))return send(response,403,{error:"FORBIDDEN"});
      const targetId=staffMatch[1];
      if(request.method==="DELETE"){
        const res=await database.query("UPDATE anchor_local_staff SET status='ARCHIVED' WHERE tenant_id=$1 AND id=$2 RETURNING id,status",[actor.tenant_id,targetId]);
        if(res.rows.length===0)return send(response,404,{error:"STAFF_NOT_FOUND"});
        await database.query("UPDATE anchor_local_sessions SET revoked_at=NOW() WHERE tenant_id=$1 AND staff_id=$2 AND revoked_at IS NULL",[actor.tenant_id,targetId]);
        await database.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id) VALUES ($1,$2,'STAFF_ARCHIVED','staff',$3)",[actor.tenant_id,actor.staff_id,targetId]);
        emit(actor.tenant_id,"STAFF_UPDATED",{action:"ARCHIVED",staffId:targetId});
        return send(response,200,{ok:true,id:targetId,status:"ARCHIVED"});
      }
      const body=await readJson(request);
      const cur=await database.query("SELECT id,name,role_id,workspace,status,employee_code,data FROM anchor_local_staff WHERE tenant_id=$1 AND id=$2",[actor.tenant_id,targetId]);
      if(cur.rows.length===0)return send(response,404,{error:"STAFF_NOT_FOUND"});
      const prev=cur.rows[0];
      const nextName=body.name!==undefined?String(body.name).trim():prev.name;
      const nextRole=body.roleId||body.role_id?normalizeRoleId(body.roleId||body.role_id):prev.role_id;
      const nextWs=body.workspaceDefault||body.workspace_default||body.workspace||prev.workspace;
      const nextStatus=body.status||prev.status;
      const nextCode=body.employeeCode!==undefined?body.employeeCode:(body.employee_code!==undefined?body.employee_code:prev.employee_code);
      const nextData={...(prev.data&&typeof prev.data==="object"?prev.data:{}),...(body.data&&typeof body.data==="object"?body.data:{}),roleId:nextRole,workspaceDefault:nextWs};
      const upd=await database.query(
        "UPDATE anchor_local_staff SET name=$1,role_id=$2,workspace=$3,status=$4,employee_code=$5,data=$6::jsonb WHERE tenant_id=$7 AND id=$8 RETURNING id,tenant_id,name,role_id,workspace,status,employee_code,data,created_at",
        [nextName,nextRole,nextWs,nextStatus,nextCode,JSON.stringify(nextData),actor.tenant_id,targetId]
      );
      if(nextStatus!=="ACTIVE"){
        await database.query("UPDATE anchor_local_sessions SET revoked_at=NOW() WHERE tenant_id=$1 AND staff_id=$2 AND revoked_at IS NULL",[actor.tenant_id,targetId]);
      }
      await database.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id) VALUES ($1,$2,'STAFF_UPDATED','staff',$3)",[actor.tenant_id,actor.staff_id,targetId]);
      emit(actor.tenant_id,"STAFF_UPDATED",{action:"UPDATED",staffId:targetId});
      const r=upd.rows[0];
      return send(response,200,{employee:{id:r.id,tenant_id:r.tenant_id,identity_id:r.data?.identityId||r.id,name:r.name,role_id:r.role_id,workspace_default:r.workspace,employee_code:r.employee_code,status:r.status,data:r.data,created_at:r.created_at}});
    }

    if(request.method==="POST"&&url.pathname==="/api/auth/reset-pin"){
      const body=await readJson(request);
      const targetRef=String(body.identityId||body.staffId||"").trim();
      const newPin=String(body.newPin||"").trim();
      if(!targetRef)return send(response,400,{error:"IDENTITY_ID_REQUIRED",message:"Staff identity ID is required."});
      if(!/^\d{4,8}$/.test(newPin))return send(response,400,{error:"INVALID_PIN_FORMAT",message:"PIN must be 4 to 8 digits."});
      const targetRes=await database.query(
        "SELECT id,status FROM anchor_local_staff WHERE tenant_id=$1 AND (id=$2 OR data->>'identityId'=$2 OR data->>'identity_id'=$2)",
        [actor.tenant_id,targetRef]
      );
      if(targetRes.rows.length===0||targetRes.rows[0].status!=="ACTIVE"){
        return send(response,404,{error:"IDENTITY_NOT_FOUND",message:"The staff identity could not be found or is inactive."});
      }
      const targetStaffId=targetRes.rows[0].id;
      const actorRole=normalizeRoleId(actor.role_id);
      const isPrivileged=["role-manager","role-admin","role-superadmin","role-owner"].includes(actorRole);
      if(!isPrivileged&&actor.staff_id!==targetStaffId){
        return send(response,403,{error:"FORBIDDEN",message:"You do not have permission to reset this staff PIN."});
      }
      const allActive=await database.query("SELECT id,pin_hash FROM anchor_local_staff WHERE status='ACTIVE' AND id<>$1",[targetStaffId]);
      for(const other of allActive.rows){
        if(await verifyPin(newPin,other.pin_hash)){
          return send(response,409,{error:"PIN_ALREADY_IN_USE",message:"That PIN is already assigned to another active staff member."});
        }
      }
      const newHash=await hashPin(newPin);
      await database.query("UPDATE anchor_local_staff SET pin_hash=$1 WHERE tenant_id=$2 AND id=$3",[newHash,actor.tenant_id,targetStaffId]);
      await database.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id) VALUES ($1,$2,'AUTH_PIN_RESET','staff',$3)",[actor.tenant_id,actor.staff_id,targetStaffId]);
      emit(actor.tenant_id,"STAFF_UPDATED",{action:"PIN_RESET",staffId:targetStaffId});
      return send(response,200,{success:true,staffId:targetStaffId});
    }

    if(request.method==="GET"&&url.pathname==="/api/inventory"){
      const [invRes,recRes,riRes,sbRes]=await Promise.all([
        database.query("SELECT uuid,tenant_id,item_code,item_name,item_type,category_code,base_uom,opening_stock,reorder_level,unit_valuation,default_location_code,default_supplier_code,version,status,data,updated_at FROM anchor_local_inventory WHERE tenant_id=$1 ORDER BY item_name",[actor.tenant_id]),
        database.query("SELECT id,tenant_id,recipe_code,recipe_name,menu_item_id,version,status,yield_quantity,yield_uom,portion_count,total_cost,cost_per_portion,instructions,data,updated_at FROM anchor_local_recipes WHERE tenant_id=$1 ORDER BY recipe_name",[actor.tenant_id]),
        database.query("SELECT id,recipe_id,tenant_id,inventory_item_code,inventory_item_name,item_type,quantity,uom,recipe_wastage_percent,unit_cost_snapshot,line_cost,data FROM anchor_local_recipe_ingredients WHERE tenant_id=$1",[actor.tenant_id]),
        database.query("SELECT id,tenant_id,location_code,item_code,quantity,unit_cost,valuation,data,updated_at FROM anchor_local_stock_balances WHERE tenant_id=$1",[actor.tenant_id])
      ]);
      return send(response,200,{inventory:invRes.rows,recipes:recRes.rows,recipeIngredients:riRes.rows,stockBalances:sbRes.rows});
    }

    if(request.method==="GET"&&url.pathname==="/api/inventory/chopdi"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-inventory-manager","role-manager","role-admin","role-owner","role-superadmin","role-ca","role-bartender","role-retail-manager"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const date=url.searchParams.get("date")||undefined;
      const report=await buildDailyChopdiReport(database,{tenantId:actor.tenant_id,date});
      return send(response,200,report);
    }

    if(request.method==="GET"&&url.pathname==="/api/inventory/exceptions"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-manager","role-admin","role-owner","role-superadmin","role-ca"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const res=await database.query(
        `SELECT operation_id,operation_type,status,reference_type,reference_id,reference_line_id,
                exception_reason,resolved_by,resolved_at,resolution_notes,occurred_at,metadata
         FROM anchor_local_stock_operations
         WHERE tenant_id=$1 AND status IN ('EXCEPTION','WAIVED_WITH_APPROVAL')
         ORDER BY occurred_at DESC LIMIT 200`,
        [actor.tenant_id]
      );
      return send(response,200,{exceptions:res.rows});
    }

    const waiveExcMatch=url.pathname.match(/^\/api\/inventory\/exceptions\/([A-Za-z0-9._:-]+)\/waive$/);
    if(request.method==="POST"&&waiveExcMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const out=await database.transaction(client=>waiveStockException(client,{
        tenantId:actor.tenant_id,
        operationId:waiveExcMatch[1],
        actorId:actor.staff_id,
        reason:body.reason,
        notes:body.notes||""
      }));
      emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:"stock_operations",action:"WAIVED",id:waiveExcMatch[1]});
      return send(response,200,out);
    }

    if(request.method==="POST"&&url.pathname==="/api/inventory/wastage"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-chef","role-bartender","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const out=await database.transaction(client=>recordWastage(client,{
        tenantId:actor.tenant_id,
        actorId:actor.staff_id,
        itemCode:body.itemCode,
        itemName:body.itemName||null,
        locationCode:body.locationCode,
        quantity:body.quantity,
        uom:body.uom||"UNIT",
        reason:body.reason,
        idempotencyKey:body.idempotencyKey||null
      }));
      emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:"stock_balances",action:"WASTAGE",id:out.operationId});
      return send(response,out.duplicate?200:201,out);
    }

    if(request.method==="POST"&&url.pathname==="/api/inventory/adjustments"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const out=await database.transaction(client=>recordApprovedAdjustment(client,{
        tenantId:actor.tenant_id,
        actorId:actor.staff_id,
        itemCode:body.itemCode,
        itemName:body.itemName||null,
        locationCode:body.locationCode,
        quantityDelta:body.quantityDelta,
        uom:body.uom||"UNIT",
        reason:body.reason,
        idempotencyKey:body.idempotencyKey||null
      }));
      emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:"stock_balances",action:"ADJUSTMENT",id:out.operationId});
      return send(response,out.duplicate?200:201,out);
    }

    if(request.method==="POST"&&url.pathname==="/api/inventory/correct-live-stock"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const out=await database.transaction(async client=>{
        const quantityDelta=Number(body.quantityDelta);
        let adjustment=null;
        if(quantityDelta!==0){
          adjustment=await recordApprovedAdjustment(client,{
            tenantId:actor.tenant_id,
            actorId:actor.staff_id,
            itemCode:body.itemCode,
            itemName:body.itemName||null,
            locationCode:body.locationCode,
            quantityDelta,
            uom:body.uom||"UNIT",
            reason:body.reason,
            idempotencyKey:body.idempotencyKey||null
          });
        }
        const revaluation=await revalueStockBalance(client,{
          tenantId:actor.tenant_id,
          actorId:actor.staff_id,
          itemCode:body.itemCode,
          locationCode:body.locationCode,
          newUnitCost:body.newUnitCost,
          reason:body.reason,
          idempotencyKey:body.idempotencyKey||null
        });
        return {adjustment,revaluation};
      });
      emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:"stock_balances",action:"CORRECTION",id:out.revaluation.operationId});
      return send(response,200,out);
    }

    if(request.method==="POST"&&url.pathname==="/api/inventory/revalue"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const out=await database.transaction(client=>revalueStockBalance(client,{
        tenantId:actor.tenant_id,
        actorId:actor.staff_id,
        itemCode:body.itemCode,
        locationCode:body.locationCode,
        newUnitCost:body.newUnitCost,
        reason:body.reason,
        idempotencyKey:body.idempotencyKey||null
      }));
      emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:"stock_balances",action:"REVALUATION",id:out.operationId});
      return send(response,200,out);
    }

    const revOpMatch=url.pathname.match(/^\/api\/inventory\/operations\/([A-Za-z0-9._:-]+)\/reverse$/);
    if(request.method==="POST"&&revOpMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const body=await readJson(request);
      const out=await database.transaction(client=>reverseStockConsumptionForOperation(client,{
        tenantId:actor.tenant_id,
        operationId:revOpMatch[1],
        actorId:actor.staff_id,
        reason:body.reason||"MANUAL_REVERSAL"
      }));
      emit(actor.tenant_id,"COLLECTION_UPDATED",{collection:"stock_balances",action:"REVERSED",id:revOpMatch[1]});
      return send(response,200,out);
    }

    if(request.method==="GET"&&url.pathname==="/api/inventory/reconciliation"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-inventory","role-manager","role-admin","role-owner","role-superadmin","role-ca"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      const report=await database.transaction(client=>reconcileInventoryLedger(client,{tenantId:actor.tenant_id}));
      return send(response,200,report);
    }

    if(request.method==="GET"&&url.pathname==="/api/system/diagnostics"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-manager","role-admin","role-owner","role-superadmin"].includes(role)){
        return send(response,403,{error:"FORBIDDEN"});
      }
      let postgresOk=false;
      let schemaVersion=null;
      try{
        postgresOk=await database.ping();
        const mRes=await database.query("SELECT version FROM anchor_schema_migrations ORDER BY version DESC LIMIT 1");
        schemaVersion=mRes.rows?.[0]?.version||null;
      }catch{
        postgresOk=false;
      }
      const nowMs=Date.now();
      const onlineAgents=[];
      for(const a of printAgents.values()){
        if(a.tenantId===actor.tenant_id&&nowMs-a.lastSeenMs<AGENT_ONLINE_WINDOW_MS){
          onlineAgents.push({agentId:a.agentId,agentVersion:a.agentVersion||null,hostname:a.hostname});
        }
      }
      return send(response,200,{
        serverVersion:SERVER_VERSION,
        schemaVersion,
        minAgentVersion:MIN_AGENT_VERSION,
        minClientVersion:MIN_CLIENT_VERSION,
        host:process.env.HOST||"127.0.0.1",
        port:Number(process.env.PORT||4100),
        postgresOk,
        onlinePrintAgents:onlineAgents,
        recentErrorCount:errorLogService.query({limit:50}).total||0
      });
    }

    if(request.method==="GET"&&url.pathname==="/api/orders"){
      const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
      const pageSize = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "200", 10) || 200));
      const offset = (page-1)*pageSize;
      const [ordRes,tktRes,revRes,payRes]=await Promise.all([
        database.query("SELECT * FROM anchor_local_orders WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,offset]),
        database.query("SELECT * FROM anchor_local_tickets WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,offset]),
        database.query("SELECT * FROM anchor_local_bill_revisions WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,offset]),
        database.query("SELECT * FROM anchor_local_payments WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3",[actor.tenant_id,pageSize+1,offset])
      ]);
      const hasMore = {
        orders: ordRes.rows.length>pageSize,
        tickets: tktRes.rows.length>pageSize,
        billRevisions: revRes.rows.length>pageSize,
        payments: payRes.rows.length>pageSize
      };
      ordRes.rows=ordRes.rows.slice(0,pageSize);
      tktRes.rows=tktRes.rows.slice(0,pageSize);
      revRes.rows=revRes.rows.slice(0,pageSize);
      payRes.rows=payRes.rows.slice(0,pageSize);
      // Self-heal stale embedded tickets/ticket rows against the order lines the
      // waiter served or cancelled, so KDS/BDS/captain stop showing ghost tickets.
      const ticketRowById=new Map(tktRes.rows.map(r=>[String(r.id),{id:r.id,status:r.status,payload:r.payload}]));
      const ticketRowView=new Map(tktRes.rows.map(r=>[String(r.id),r]));
      const orderUpdates=[];
      const ticketUpdates=new Map();
      const nowIso=new Date().toISOString();
      for(let i=0;i<ordRes.rows.length;i++){
        const ord=ordRes.rows[i];
        const rec=reconcileOrderTicketState(ord.payload||{},ticketRowById);
        if(rec.orderChanged){
          ordRes.rows[i]={...ord,payload:rec.payload};
          orderUpdates.push({id:ord.id,payload:rec.payload});
        }
        for(const upd of rec.ticketRowUpdates){
          ticketUpdates.set(String(upd.id),upd);
          const liveRow=ticketRowView.get(String(upd.id));
          if(liveRow){liveRow.status=upd.status;liveRow.payload=upd.payload;liveRow.updated_at=nowIso;}
          ticketRowById.set(String(upd.id),{id:upd.id,status:upd.status,payload:upd.payload});
        }
      }
      if(orderUpdates.length||ticketUpdates.size){
        await database.transaction(async client=>{
          for(const u of orderUpdates){
            await client.query("UPDATE anchor_local_orders SET payload=$1::jsonb,updated_at=NOW() WHERE id=$2 AND tenant_id=$3",[JSON.stringify(u.payload),u.id,actor.tenant_id]);
          }
          for(const u of ticketUpdates.values()){
            await client.query("UPDATE anchor_local_tickets SET status=$1,payload=$2::jsonb,updated_at=NOW() WHERE id=$3 AND tenant_id=$4",[u.status,JSON.stringify(u.payload),u.id,actor.tenant_id]);
          }
        }).catch(err=>{
          errorLogService.record({level:"WARN",source:"ORDERS",code:"RECONCILE_PERSIST_ERROR",message:err.message,actorId:actor.staff_id,tenantId:actor.tenant_id,error:err});
        });
      }
      return send(response,200,{orders:ordRes.rows,tickets:tktRes.rows,billRevisions:revRes.rows,payments:payRes.rows,page,pageSize,hasMore});
    }

    return send(response,404,{error:"NOT_FOUND"});
  }
  return { route };
}
function httpError(status,message){const error=new Error(message);error.status=status;return error;}
async function readJson(request){
  let raw="";for await(const chunk of request){raw+=chunk;if(raw.length>1024*1024)throw httpError(413,"PAYLOAD_TOO_LARGE");}
  try{return raw?JSON.parse(raw):{};}catch{throw httpError(400,"INVALID_JSON");}
}
function send(response,status,body){response.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(body));}
