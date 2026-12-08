import { readFile } from "node:fs/promises";
import { createDatabase } from "./database.mjs";
import { hashPin } from "./security.mjs";

const file=process.env.ANCHOR_SEED_FILE;
const pin=process.env.ANCHOR_ADMIN_PIN;
const databaseUrl=process.env.DATABASE_URL;
if(!file||!pin||!databaseUrl){
  console.error("Set DATABASE_URL, ANCHOR_SEED_FILE and ANCHOR_ADMIN_PIN before setup.");
  process.exit(2);
}
const seed=JSON.parse(await readFile(file,"utf8"));
if(!seed.tenant?.id||!seed.tenant?.name||!seed.admin?.id||!seed.admin?.name){
  throw new Error("Seed JSON must include tenant {id,name} and admin {id,name}.");
}
const pinHash=await hashPin(pin);
const seededStaff = seed.staff || [];
const staffRows = [];
for (const member of seededStaff) {
  if (!member.id || !member.name || !member.roleId || !member.workspace || !member.pinEnv) throw new Error("Each staff entry requires id, name, roleId, workspace and pinEnv.");
  const memberPin = process.env[member.pinEnv];
  if (!memberPin) throw new Error("Missing environment variable for staff PIN: " + member.pinEnv);
  staffRows.push({ ...member, pinHash: await hashPin(memberPin) });
}
const database=createDatabase(databaseUrl);
try{
  await database.migrate();
  await database.transaction(async client=>{
    const count=await client.query("SELECT COUNT(*)::int AS count FROM anchor_local_staff");
    if(count.rows[0].count>0)throw new Error("Local staff already exists; first-run setup is locked.");
    await client.query("INSERT INTO anchor_local_tenants(id,name) VALUES($1,$2)",[seed.tenant.id,seed.tenant.name]);
    await client.query("INSERT INTO anchor_local_staff(id,tenant_id,name,role_id,workspace,pin_hash) VALUES($1,$2,$3,'role-admin','admin',$4)",[seed.admin.id,seed.tenant.id,seed.admin.name,pinHash]);
    for(const member of staffRows){
      if (member.id === seed.admin.id) throw new Error("Staff IDs must be unique; admin is already provisioned.");
      await client.query("INSERT INTO anchor_local_staff(id,tenant_id,name,role_id,workspace,pin_hash) VALUES($1,$2,$3,$4,$5,$6)",[member.id,seed.tenant.id,member.name,member.roleId,member.workspace,member.pinHash]);
    }
    for(const area of seed.diningAreas||[]){
      await client.query("INSERT INTO anchor_local_dining_areas(id,tenant_id,area_code,area_name,area_type,sort_order) VALUES($1,$2,$3,$4,$5,$6)",[area.id,seed.tenant.id,area.code||null,area.name,area.type||null,area.sortOrder||0]);
    }
    for(const table of seed.tables||[]){
      await client.query("INSERT INTO anchor_local_tables(id,tenant_id,area_id,table_code,seats,shape,sort_order) VALUES($1,$2,$3,$4,$5,$6,$7)",[table.id,seed.tenant.id,table.areaId,table.code,table.seats||4,table.shape||"SQUARE",table.sortOrder||0]);
    }
    for(const item of seed.menuItems||[]){
      await client.query("INSERT INTO anchor_local_menu_items(id,tenant_id,item_code,item_name,category,selling_price,tax_profile,dietary_type,routing,availability_status,lifecycle_status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",[item.id,seed.tenant.id,item.code,item.name,item.category||"GENERAL",item.price||0,item.taxProfile||"GST_5",item.dietaryType||"VEG",item.routing||"KITCHEN_LINE",item.availabilityStatus||"AVAILABLE",item.lifecycleStatus||"ACTIVE"]);
    }
    await client.query("INSERT INTO anchor_audit_events(tenant_id,action,entity_type,entity_id) VALUES($1,'LOCAL_SETUP','tenant',$1)",[seed.tenant.id]);
  });
  console.log("Local tenant and administrator created. PIN hash stored; plaintext PIN was not persisted.");
}finally{await database.close();}
