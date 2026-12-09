import { createHash, randomUUID } from "node:crypto";
import { hashPin, verifyPin, issueToken, tokenHash } from "./security.mjs";
import { normalizeRoleId } from "../../businessos/platform/authorization/roleCatalog.js";
import { resolveMenuVariant, resolveEffectiveUnitPrice } from "./services/menuPricingService.mjs";
import { computeSessionBillPreview, generateBillRevision, settleSessionAndIssueInvoices } from "./services/billingService.mjs";
import { consumeInventoryForReadyTicket } from "./services/inventoryService.mjs";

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
  const emit = (tenantId, eventType, payload) => {
    if (realtime && typeof realtime.publish === "function") {
      realtime.publish(tenantId, eventType, payload);
    }
  };

  async function authenticate(request, url = null) {
    const header = request.headers.authorization || "";
    let token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token && url && url.pathname === "/api/events/stream") {
      token = String(url.searchParams.get("token") || "");
    }
    if (!token || token.length > 256) return null;
    const result = await database.query(
      `SELECT s.id AS session_id, s.tenant_id, s.staff_id, s.expires_at,
              e.name, e.role_id, e.workspace
       FROM anchor_local_sessions s JOIN anchor_local_staff e
         ON e.id=s.staff_id AND e.tenant_id=s.tenant_id
       WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW()
         AND e.status='ACTIVE'`, [tokenHash(token)]);
    return result.rows[0] || null;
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

    const actor=await authenticate(request,url);
    if(!actor)return send(response,401,{error:"UNAUTHENTICATED"});
    if(request.method==="GET"&&url.pathname==="/api/events/stream"){
      if(!realtime)return send(response,503,{error:"REALTIME_UNAVAILABLE"});
      realtime.subscribe(actor.tenant_id,actor.staff_id,response);
      return;
    }
    if(request.method==="POST"&&url.pathname==="/api/auth/logout"){
      await database.query("UPDATE anchor_local_sessions SET revoked_at=NOW() WHERE id=$1",[actor.session_id]);
      return send(response,200,{ok:true});
    }
    if(request.method==="GET"&&url.pathname==="/api/me")
      return send(response,200,{staff:{id:actor.staff_id,name:actor.name,roleId:actor.role_id,workspace:actor.workspace},tenantId:actor.tenant_id});
    if(request.method==="GET"&&url.pathname==="/api/floor"){
      const [areas,tables,sessions]=await Promise.all([
        database.query("SELECT id,area_code,area_name,area_type,pricing_mode FROM anchor_local_dining_areas WHERE tenant_id=$1 AND status='ACTIVE' ORDER BY sort_order,area_name",[actor.tenant_id]),
        database.query("SELECT id,area_id,table_code,table_number,seats,shape FROM anchor_local_tables WHERE tenant_id=$1 AND status='ACTIVE' ORDER BY area_id,sort_order,table_code",[actor.tenant_id]),
        database.query("SELECT id,table_id,table_code,status,bill_status,pricing_mode,waiter_id,waiter_name,guest_count,opened_at FROM anchor_local_table_sessions WHERE tenant_id=$1 AND status='OCCUPIED' ORDER BY opened_at",[actor.tenant_id])]);
      return send(response,200,{areas:areas.rows,tables:tables.rows,sessions:sessions.rows});
    }
    if(request.method==="GET"&&url.pathname==="/api/menu"){
      const result=await database.query(
        `SELECT id,item_code,item_name,category,description,selling_price,selling_price_ac,selling_price_non_ac,
                is_market_price,has_variants,variants,linked_inventory_sku,consumption_mode,recipe_id,
                tax_profile,dietary_type,routing,availability_status
         FROM anchor_local_menu_items
         WHERE tenant_id=$1 AND lifecycle_status='ACTIVE' AND availability_status='AVAILABLE'
         ORDER BY category,item_name`,[actor.tenant_id]);
      return send(response,200,{items:result.rows});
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
        const active=await client.query("SELECT id FROM anchor_local_table_sessions WHERE table_id=$1 AND tenant_id=$2 AND status='OCCUPIED' FOR UPDATE",[body.tableId,actor.tenant_id]);
        if(active.rowCount)throw httpError(409,"TABLE_ALREADY_OCCUPIED");
        const id=randomUUID();
        const tRow=table.rows[0];
        await client.query(
          `INSERT INTO anchor_local_table_sessions
           (id,tenant_id,table_id,table_code,table_number,status,bill_status,opened_by,waiter_id,waiter_name,guest_count,pricing_mode)
           VALUES ($1,$2,$3,$4,$5,'OCCUPIED','UNBILLED',$6,$6,$7,$8,$9)`,
          [id,actor.tenant_id,body.tableId,tRow.table_code,tRow.table_number,actor.staff_id,actor.name,guestCount,tRow.pricing_mode||null]);
        await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id) VALUES ($1,$2,'TABLE_SEATED','table_session',$3)",[actor.tenant_id,actor.staff_id,id]);
        return {id,tableId:body.tableId,tableCode:tRow.table_code,tableNumber:tRow.table_number,pricingMode:tRow.pricing_mode||null,guestCount,status:"OCCUPIED",billStatus:"UNBILLED"};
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
        const session=await client.query("SELECT id,table_code,pricing_mode FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 AND status='OCCUPIED' FOR UPDATE",[body.sessionId,actor.tenant_id]);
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
        const normalized=lines.map((line,index)=>{
          const item=byCode.get(String(line.itemCode));const qty=Number(line.quantity);
          if(!Number.isFinite(qty)||qty<=0||qty>99)throw httpError(400,"INVALID_QUANTITY");
          const variant=resolveMenuVariant(item,line.variantId||line.variantName||null);
          const unitPrice=resolveEffectiveUnitPrice(item,variant,pricingMode,line.overridePrice);
          return {
            id:randomUUID(),lineNumber:index+1,itemCode:item.item_code,
            itemName:variant?`${item.item_name} (${variant.name})`:item.item_name,
            category:item.category,taxProfile:item.tax_profile||"GST_5",
            variantId:variant?variant.id:null,variantName:variant?variant.name:null,
            quantity:qty,unitPrice,routing:item.routing||"KITCHEN_LINE",
            notes:String(line.notes||"").slice(0,500)
          };
        });
        const subtotal=normalized.reduce((sum,line)=>sum+line.quantity*line.unitPrice,0);
        const id=randomUUID();
        const orderNumber=`ORD-${Date.now().toString(36).toUpperCase()}`;
        const payload={id,orderNumber,sessionId:body.sessionId,tableCode:session.rows[0].table_code,pricingMode,createdBy:actor.staff_id,items:normalized,subtotal:Number(subtotal.toFixed(2)),status:"CONFIRMED",createdAt:new Date().toISOString()};
        const kot=normalized.filter(x=>!String(x.routing).toUpperCase().includes("BAR"));
        const bot=normalized.filter(x=>String(x.routing).toUpperCase().includes("BAR"));
        const tickets=[];
        if(kot.length)tickets.push({id:randomUUID(),orderId:id,station:"KITCHEN",items:kot,status:"QUEUED"});
        if(bot.length)tickets.push({id:randomUUID(),orderId:id,station:"BAR",items:bot,status:"QUEUED"});
        payload.tickets=tickets;
        await client.query("INSERT INTO anchor_local_orders (id,tenant_id,session_id,order_number,order_status,created_by,idempotency_key,request_hash,payload,subtotal) VALUES ($1,$2,$3,$4,'CONFIRMED',$5,$6,$7,$8::jsonb,$9)",[id,actor.tenant_id,body.sessionId,orderNumber,actor.staff_id,correlationId,requestFingerprint,JSON.stringify(payload),subtotal]);
        for(const ticket of tickets)await client.query("INSERT INTO anchor_local_tickets (id,tenant_id,order_id,station,payload,status) VALUES ($1,$2,$3,$4,$5::jsonb,'QUEUED')",[ticket.id,actor.tenant_id,id,ticket.station,JSON.stringify(ticket)]);
        await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,correlation_id,details) VALUES ($1,$2,'ORDER_CONFIRMED','order',$3,$4,$5::jsonb)",[actor.tenant_id,actor.staff_id,id,correlationId,JSON.stringify({subtotal,ticketCount:tickets.length})]);
        return payload;
      });
      if(!order.replayed){
        emit(actor.tenant_id,"ORDER_CONFIRMED",{orderId:order.id,sessionId:order.sessionId,ticketCount:order.tickets?.length||0});
        emit(actor.tenant_id,"TICKET_UPDATED",{action:"CREATED",orderId:order.id});
      }
      return send(response,201,{order});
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
    const ticketStateMatch=url.pathname.match(/^\/api\/production\/tickets\/([0-9a-f-]{36})\/state$/i);
    if(request.method==="POST"&&ticketStateMatch){
      const body=await readJson(request);
      const next=String(body.status||"").toUpperCase();
      if(!["PREPARING","READY","SERVED"].includes(next))return send(response,400,{error:"INVALID_TICKET_STATE"});
      const role=normalizeRoleId(actor.role_id);
      const result=await database.transaction(async client=>{
        const found=await client.query("SELECT id,order_id,station,status,payload FROM anchor_local_tickets WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[ticketStateMatch[1],actor.tenant_id]);
        if(!found.rowCount)throw httpError(404,"TICKET_NOT_FOUND");
        const ticket=found.rows[0];
        const permitted=role==="role-manager"||role==="role-admin"||role==="role-owner"||
          (ticket.station==="KITCHEN"&&role==="role-chef")||
          (ticket.station==="BAR"&&role==="role-bartender")||
          (next==="SERVED"&&role==="role-waiter");
        if(!permitted)throw httpError(403,"FORBIDDEN");
        const valid=(ticket.status==="QUEUED"&&next==="PREPARING")||(ticket.status==="PREPARING"&&next==="READY")||(ticket.status==="READY"&&next==="SERVED");
        if(ticket.status!==next&&!valid)throw httpError(409,"INVALID_STATE_TRANSITION");
        if(ticket.status!==next){
          const payload={...ticket.payload,status:next,updatedAt:new Date().toISOString(),updatedBy:actor.staff_id};
          await client.query("UPDATE anchor_local_tickets SET status=$1,payload=$2::jsonb,updated_at=NOW() WHERE id=$3",[next,JSON.stringify(payload),ticket.id]);
          await client.query("INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,'production_ticket',$4,$5::jsonb)",[actor.tenant_id,actor.staff_id,"TICKET_"+next,ticket.id,JSON.stringify({station:ticket.station})]);
          let consumption=null;
          if(next==="READY"){
            consumption=await consumeInventoryForReadyTicket(client,{tenantId:actor.tenant_id,ticket,actorId:actor.staff_id});
          }
          return {id:ticket.id,station:ticket.station,status:next,payload,consumption};
        }
        return {id:ticket.id,station:ticket.station,status:ticket.status,payload:ticket.payload};
      });
      emit(actor.tenant_id,"TICKET_UPDATED",{ticketId:result.id,station:result.station,status:result.status});
      return send(response,200,{ticket:result});
    }

    // --- Captain Session & Order Operations (Phase 3) ---
    const sessOrdersMatch=url.pathname.match(/^\/api\/sessions\/([0-9a-f-]{36})\/orders$/i);
    if(request.method==="GET"&&sessOrdersMatch){
      const res=await database.query(
        "SELECT id,order_number,order_status,subtotal,payload,created_at FROM anchor_local_orders WHERE tenant_id=$1 AND session_id=$2 ORDER BY created_at",[actor.tenant_id,sessOrdersMatch[1]]);
      return send(response,200,{orders:res.rows});
    }

    const transferMatch=url.pathname.match(/^\/api\/sessions\/([0-9a-f-]{36})\/transfer$/i);
    if(request.method==="POST"&&transferMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-waiter","role-manager","role-admin","role-owner","role-cashier"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      if(!body.targetTableId)return send(response,400,{error:"TARGET_TABLE_REQUIRED"});
      const transferred=await database.transaction(async client=>{
        const sess=await client.query("SELECT id,table_id,table_code FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 AND status='OCCUPIED' FOR UPDATE",[transferMatch[1],actor.tenant_id]);
        if(!sess.rowCount)throw httpError(404,"ACTIVE_SESSION_NOT_FOUND");
        const target=await client.query(
          `SELECT t.id,t.table_code,t.table_number,a.pricing_mode
           FROM anchor_local_tables t
           LEFT JOIN anchor_local_dining_areas a ON a.id=t.area_id AND a.tenant_id=t.tenant_id
           WHERE t.id=$1 AND t.tenant_id=$2 AND t.status='ACTIVE' FOR UPDATE OF t`,[body.targetTableId,actor.tenant_id]);
        if(!target.rowCount)throw httpError(404,"TARGET_TABLE_NOT_FOUND");
        const occ=await client.query("SELECT id FROM anchor_local_table_sessions WHERE table_id=$1 AND tenant_id=$2 AND status='OCCUPIED' FOR UPDATE",[body.targetTableId,actor.tenant_id]);
        if(occ.rowCount)throw httpError(409,"TARGET_TABLE_ALREADY_OCCUPIED");
        const tRow=target.rows[0];
        await client.query(
          "UPDATE anchor_local_table_sessions SET table_id=$1,table_code=$2,table_number=$3,pricing_mode=$4,updated_at=NOW() WHERE id=$5",
          [tRow.id,tRow.table_code,tRow.table_number,tRow.pricing_mode||null,sess.rows[0].id]);
        await client.query(
          "INSERT INTO anchor_local_session_audit_logs (id,tenant_id,session_id,event_type,data) VALUES ($1,$2,$3,'TABLE_TRANSFERRED',$4::jsonb)",
          [`sal-${randomUUID()}`,actor.tenant_id,sess.rows[0].id,JSON.stringify({fromTableCode:sess.rows[0].table_code,toTableCode:tRow.table_code,by:actor.staff_id})]);
        return {sessionId:sess.rows[0].id,fromTableCode:sess.rows[0].table_code,toTableCode:tRow.table_code,pricingMode:tRow.pricing_mode||null};
      });
      emit(actor.tenant_id,"FLOOR_UPDATED",{action:"TRANSFERRED",...transferred});
      return send(response,200,{transfer:transferred});
    }

    const cancelLineMatch=url.pathname.match(/^\/api\/orders\/([0-9a-f-]{36})\/cancel-line$/i);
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
        const line=items.find(it=>it.id===body.lineId);
        if(!line)throw httpError(404,"ORDER_LINE_NOT_FOUND");
        if(line.status==="CANCELLED")return {status:"CANCELLED",lineId:line.id,replayed:true};
        const station=String(line.routing||"").toUpperCase().includes("BAR")?"BAR":"KITCHEN";
        const tRes=await client.query("SELECT id,status FROM anchor_local_tickets WHERE order_id=$1 AND tenant_id=$2 AND station=$3 FOR UPDATE",[ordRes.rows[0].id,actor.tenant_id,station]);
        const ticketStatus=tRes.rowCount?tRes.rows[0].status:"QUEUED";
        if(ticketStatus==="QUEUED"||["role-manager","role-admin","role-owner"].includes(role)){
          line.status="CANCELLED";line.cancelled=true;line.cancelReason=reasonCode;
          const activeSub=items.filter(i=>i.status!=="CANCELLED"&&!i.cancelled).reduce((s,i)=>s+Number(i.quantity)*Number(i.unitPrice),0);
          await client.query("UPDATE anchor_local_orders SET payload=$1::jsonb,subtotal=$2,updated_at=NOW() WHERE id=$3",[JSON.stringify({...payload,items,subtotal:Number(activeSub.toFixed(2))}),activeSub,ordRes.rows[0].id]);
          await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,details) VALUES ($1,$2,'LINE_CANCELLED','order_line',$3,$4::jsonb)",[actor.tenant_id,actor.staff_id,line.id,JSON.stringify({orderId:ordRes.rows[0].id,reasonCode})]);
          return {status:"CANCELLED",lineId:line.id,subtotal:Number(activeSub.toFixed(2))};
        }
        const reqId=`cr-${randomUUID()}`;
        await client.query(
          `INSERT INTO anchor_local_cancellation_requests (id,tenant_id,session_id,order_id,order_line_id,ticket_id,station,item_code,item_name,quantity,status,reason_code)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'REQUESTED',$11)`,
          [reqId,actor.tenant_id,ordRes.rows[0].session_id,ordRes.rows[0].id,line.id,tRes.rows[0]?.id||null,station,line.itemCode,line.itemName,line.quantity,reasonCode]);
        return {status:"CANCELLATION_REQUESTED",requestId:reqId,lineId:line.id,station};
      });
      emit(actor.tenant_id,"ORDER_UPDATED",{orderId:cancelLineMatch[1],...outcome});
      return send(response,200,outcome);
    }

    // --- Cashier & Billing Endpoints (Phase 2) ---
    const billPreviewMatch=url.pathname.match(/^\/api\/sessions\/([0-9a-f-]{36})\/bill$/i);
    if(request.method==="GET"&&billPreviewMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-waiter","role-manager","role-admin","role-owner","role-ca"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const includeSvc=url.searchParams.get("serviceCharge")!=="false";
      const preview=await database.transaction(client=>computeSessionBillPreview(client,{tenantId:actor.tenant_id,sessionId:billPreviewMatch[1],includeServiceCharge:includeSvc}));
      return send(response,200,preview);
    }

    const billRevMatch=url.pathname.match(/^\/api\/sessions\/([0-9a-f-]{36})\/bill-revisions$/i);
    if(request.method==="POST"&&billRevMatch){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      const rev=await database.transaction(client=>generateBillRevision(client,{
        tenantId:actor.tenant_id,actorId:actor.staff_id,sessionId:billRevMatch[1],
        discountRecords:body.discountRecords||[],includeServiceCharge:body.includeServiceCharge!==false
      }));
      emit(actor.tenant_id,"BILL_GENERATED",{sessionId:billRevMatch[1],billNumber:rev.billNumber,grandTotal:rev.grandTotal});
      return send(response,201,{billRevision:rev});
    }

    const settleMatch=url.pathname.match(/^\/api\/sessions\/([0-9a-f-]{36})\/settle$/i);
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
          includeServiceCharge:body.includeServiceCharge!==false,correlationId
        });
      });
      if(!settled.replayed){
        emit(actor.tenant_id,"SESSION_SETTLED",{sessionId:settleMatch[1],settlementId:settled.settlementId});
        emit(actor.tenant_id,"FLOOR_UPDATED",{action:"CLOSED",sessionId:settleMatch[1]});
      }
      return send(response,settled.replayed?200:201,settled);
    }

    if(request.method==="GET"&&url.pathname==="/api/invoices"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-ca"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const res=await database.query("SELECT id,session_id,invoice_number,bill_number,bill_class,grand_total,status,data,created_at FROM anchor_local_invoices WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 200",[actor.tenant_id]);
      return send(response,200,{invoices:res.rows});
    }

    if(request.method==="GET"&&url.pathname==="/api/reports/cashier"){
      const role=normalizeRoleId(actor.role_id);
      if(!["role-cashier","role-manager","role-admin","role-owner","role-ca"].includes(role))return send(response,403,{error:"FORBIDDEN"});
      const [payRes,invRes]=await Promise.all([
        database.query("SELECT payment_method,SUM(amount)::numeric(12,2) AS total,COUNT(*)::int AS count FROM anchor_local_payments WHERE tenant_id=$1 AND status='SETTLED' GROUP BY payment_method",[actor.tenant_id]),
        database.query("SELECT bill_class,SUM(grand_total)::numeric(12,2) AS total,COUNT(*)::int AS count FROM anchor_local_invoices WHERE tenant_id=$1 AND status='ISSUED' GROUP BY bill_class",[actor.tenant_id])
      ]);
      return send(response,200,{paymentsByMethod:payRes.rows,invoicesByClass:invRes.rows});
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
