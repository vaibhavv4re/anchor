import { createHash, randomUUID } from "node:crypto";
import { hashPin, verifyPin, issueToken, tokenHash } from "./security.mjs";

const SESSION_HOURS = 12;
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export function buildOrderFingerprint(sessionId, lines) {
  const canonical = { sessionId: String(sessionId), items: (Array.isArray(lines) ? lines : []).map(line => ({
    itemCode: String(line.itemCode || ""), quantity: Number(line.quantity), notes: String(line.notes || "").slice(0, 500)
  })) };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function createLocalApi(database) {
  async function authenticate(request) {
    const header = request.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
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
        staff:{id:match.id,name:match.name,roleId:match.role_id,workspace:match.workspace}});
    }

    const actor=await authenticate(request);
    if(!actor)return send(response,401,{error:"UNAUTHENTICATED"});
    if(request.method==="POST"&&url.pathname==="/api/auth/logout"){
      await database.query("UPDATE anchor_local_sessions SET revoked_at=NOW() WHERE id=$1",[actor.session_id]);
      return send(response,200,{ok:true});
    }
    if(request.method==="GET"&&url.pathname==="/api/me")
      return send(response,200,{staff:{id:actor.staff_id,name:actor.name,roleId:actor.role_id,workspace:actor.workspace},tenantId:actor.tenant_id});
    if(request.method==="GET"&&url.pathname==="/api/floor"){
      const [areas,tables,sessions]=await Promise.all([
        database.query("SELECT id,area_code,area_name,area_type FROM anchor_local_dining_areas WHERE tenant_id=$1 AND status='ACTIVE' ORDER BY sort_order,area_name",[actor.tenant_id]),
        database.query("SELECT id,area_id,table_code,seats,shape FROM anchor_local_tables WHERE tenant_id=$1 AND status='ACTIVE' ORDER BY area_id,sort_order,table_code",[actor.tenant_id]),
        database.query("SELECT id,table_id,status,bill_status,opened_at FROM anchor_local_table_sessions WHERE tenant_id=$1 AND status='OCCUPIED' ORDER BY opened_at",[actor.tenant_id])]);
      return send(response,200,{areas:areas.rows,tables:tables.rows,sessions:sessions.rows});
    }
    if(request.method==="GET"&&url.pathname==="/api/menu"){
      const result=await database.query("SELECT id,item_code,item_name,category,selling_price,tax_profile,dietary_type,routing,availability_status FROM anchor_local_menu_items WHERE tenant_id=$1 AND lifecycle_status='ACTIVE' AND availability_status='AVAILABLE' ORDER BY category,item_name",[actor.tenant_id]);
      return send(response,200,{items:result.rows});
    }
    if(request.method==="POST"&&url.pathname==="/api/sessions"){
      if(!["role-waiter","role-manager","role-admin","role-owner"].includes(actor.role_id))return send(response,403,{error:"FORBIDDEN"});
      const body=await readJson(request);
      if(!body.tableId)return send(response,400,{error:"TABLE_REQUIRED"});
      const result=await database.transaction(async client=>{
        const table=await client.query("SELECT id,table_code FROM anchor_local_tables WHERE id=$1 AND tenant_id=$2 AND status='ACTIVE' FOR UPDATE",[body.tableId,actor.tenant_id]);
        if(!table.rowCount)throw httpError(404,"TABLE_NOT_FOUND");
        const active=await client.query("SELECT id FROM anchor_local_table_sessions WHERE table_id=$1 AND tenant_id=$2 AND status='OCCUPIED' FOR UPDATE",[body.tableId,actor.tenant_id]);
        if(active.rowCount)throw httpError(409,"TABLE_ALREADY_OCCUPIED");
        const id=randomUUID();
        await client.query("INSERT INTO anchor_local_table_sessions (id,tenant_id,table_id,table_code,status,bill_status,opened_by) VALUES ($1,$2,$3,$4,'OCCUPIED','UNBILLED',$5)",[id,actor.tenant_id,body.tableId,table.rows[0].table_code,actor.staff_id]);
        await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id) VALUES ($1,$2,'TABLE_SEATED','table_session',$3)",[actor.tenant_id,actor.staff_id,id]);
        return {id,tableId:body.tableId,tableCode:table.rows[0].table_code,status:"OCCUPIED",billStatus:"UNBILLED"};
      });
      return send(response,201,{session:result});
    }
    if(request.method==="POST"&&url.pathname==="/api/orders"){
      if(!["role-waiter","role-manager","role-admin","role-owner"].includes(actor.role_id))return send(response,403,{error:"FORBIDDEN"});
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
        const session=await client.query("SELECT id,table_code FROM anchor_local_table_sessions WHERE id=$1 AND tenant_id=$2 AND status='OCCUPIED' FOR UPDATE",[body.sessionId,actor.tenant_id]);
        if(!session.rowCount)throw httpError(404,"ACTIVE_SESSION_NOT_FOUND");
        const codes=[...new Set(lines.map(x=>String(x.itemCode||"")))];
        if(codes.some(x=>!x||x.length>80))throw httpError(400,"INVALID_ORDER_ITEM");
        const menu=await client.query("SELECT item_code,item_name,selling_price,routing FROM anchor_local_menu_items WHERE tenant_id=$1 AND item_code=ANY($2::text[]) AND lifecycle_status='ACTIVE' AND availability_status='AVAILABLE'",[actor.tenant_id,codes]);
        const byCode=new Map(menu.rows.map(x=>[x.item_code,x]));
        if(codes.some(x=>!byCode.has(x)))throw httpError(400,"MENU_ITEM_UNAVAILABLE");
        const normalized=lines.map((line,index)=>{
          const item=byCode.get(String(line.itemCode));const qty=Number(line.quantity);
          if(!Number.isFinite(qty)||qty<=0||qty>99)throw httpError(400,"INVALID_QUANTITY");
          return {id:randomUUID(),lineNumber:index+1,itemCode:item.item_code,itemName:item.item_name,quantity:qty,unitPrice:Number(item.selling_price),routing:item.routing||"KITCHEN_LINE",notes:String(line.notes||"").slice(0,500)};
        });
        const subtotal=normalized.reduce((sum,line)=>sum+line.quantity*line.unitPrice,0);
        const id=randomUUID();
        const payload={id,sessionId:body.sessionId,tableCode:session.rows[0].table_code,createdBy:actor.staff_id,items:normalized,subtotal:Number(subtotal.toFixed(2)),status:"CONFIRMED",createdAt:new Date().toISOString()};
        const kot=normalized.filter(x=>!String(x.routing).toUpperCase().includes("BAR"));
        const bot=normalized.filter(x=>String(x.routing).toUpperCase().includes("BAR"));
        const tickets=[];
        if(kot.length)tickets.push({id:randomUUID(),orderId:id,station:"KITCHEN",items:kot,status:"QUEUED"});
        if(bot.length)tickets.push({id:randomUUID(),orderId:id,station:"BAR",items:bot,status:"QUEUED"});
        payload.tickets=tickets;
        await client.query("INSERT INTO anchor_local_orders (id,tenant_id,session_id,idempotency_key,request_hash,payload,subtotal) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)",[id,actor.tenant_id,body.sessionId,correlationId,requestFingerprint,JSON.stringify(payload),subtotal]);
        for(const ticket of tickets)await client.query("INSERT INTO anchor_local_tickets (id,tenant_id,order_id,station,payload,status) VALUES ($1,$2,$3,$4,$5::jsonb,'QUEUED')",[ticket.id,actor.tenant_id,id,ticket.station,JSON.stringify(ticket)]);
        await client.query("INSERT INTO anchor_audit_events (tenant_id,actor_id,action,entity_type,entity_id,correlation_id,details) VALUES ($1,$2,'ORDER_CONFIRMED','order',$3,$4,$5::jsonb)",[actor.tenant_id,actor.staff_id,id,correlationId,JSON.stringify({subtotal,ticketCount:tickets.length})]);
        return payload;
      });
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
      if(!["PREPARING","READY"].includes(next))return send(response,400,{error:"INVALID_TICKET_STATE"});
      const result=await database.transaction(async client=>{
        const found=await client.query("SELECT id,station,status,payload FROM anchor_local_tickets WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[ticketStateMatch[1],actor.tenant_id]);
        if(!found.rowCount)throw httpError(404,"TICKET_NOT_FOUND");
        const ticket=found.rows[0];
        const permitted=actor.role_id==="role-manager"||actor.role_id==="role-admin"||actor.role_id==="role-owner"||
          (ticket.station==="KITCHEN"&&actor.role_id==="role-chef")||
          (ticket.station==="BAR"&&["role-bar","role-bartender"].includes(actor.role_id));
        if(!permitted)throw httpError(403,"FORBIDDEN");
        const valid=(ticket.status==="QUEUED"&&next==="PREPARING")||(ticket.status==="PREPARING"&&next==="READY");
        if(ticket.status!==next&&!valid)throw httpError(409,"INVALID_STATE_TRANSITION");
        if(ticket.status!==next){
          const payload={...ticket.payload,status:next,updatedAt:new Date().toISOString(),updatedBy:actor.staff_id};
          await client.query("UPDATE anchor_local_tickets SET status=$1,payload=$2::jsonb WHERE id=$3",[next,JSON.stringify(payload),ticket.id]);
          await client.query("INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,'production_ticket',$4,$5::jsonb)",[actor.tenant_id,actor.staff_id,"TICKET_"+next,ticket.id,JSON.stringify({station:ticket.station})]);
          return {id:ticket.id,station:ticket.station,status:next,payload};
        }
        return {id:ticket.id,station:ticket.station,status:ticket.status,payload:ticket.payload};
      });
      return send(response,200,{ticket:result});
    }
    return send(response,404,{error:"NOT_FOUND"});
  }
}
function httpError(status,message){const error=new Error(message);error.status=status;return error;}
async function readJson(request){
  let raw="";for await(const chunk of request){raw+=chunk;if(raw.length>1024*1024)throw httpError(413,"PAYLOAD_TOO_LARGE");}
  try{return raw?JSON.parse(raw):{};}catch{throw httpError(400,"INVALID_JSON");}
}
function send(response,status,body){response.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(body));}
