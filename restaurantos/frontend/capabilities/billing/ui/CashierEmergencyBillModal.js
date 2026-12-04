/**
 * Cashier emergency bill builder.
 * Deliberately bypasses waiter order submission, KOT/BOT, and inventory workflows.
 */
import { sessionModel } from '../../../../../businessos/platform/session/sessionModel.js';
import { sessionStateMachine, SessionMilestones } from '../../../../../businessos/platform/session/sessionStateMachine.js';
import { billRevisionModel } from '../../../../../businessos/platform/billing/billRevisionModel.js';
import { menuMasterModel } from '../../../../../businessos/platform/menu/menuMasterModel.js';
import { tableMasterModel } from '../../../../../businessos/platform/layout/tableMasterModel.js';
import { offlineStore } from '../../../../../businessos/platform/offline_store/offlineStore.js';
import { tenantModel } from '../../../../../businessos/platform/tenant/tenantModel.js';
import { TaxInvoicePrintModal } from './TaxInvoicePrintModal.js';

const money = n => (Number(n) || 0).toFixed(2);
const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function collection(name) {
  const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
  const rows = dg?.getCachedCollection?.(name) || offlineStore.getCollection(name) || [];
  return Array.isArray(rows) ? rows : [];
}

function activeEmployees() {
  return collection('employees').map(row => {
    const data = row.data && typeof row.data === 'object' ? row.data : row;
    return {
      id: row.id || row.employeeId || row.employee_id,
      name: data.employeeName || data.name || row.employeeName || row.name || row.full_name,
      role: data.role || row.role || 'STAFF',
      status: String(data.status || row.status || 'ACTIVE').toUpperCase()
    };
  }).filter(e => e.id && e.name && e.status === 'ACTIVE')
    .sort((a,b) => a.name.localeCompare(b.name));
}

function fiscalMetadata(item, category) {
  const explicit = String(item.taxCategoryCode || item.tax_category_code || '').toUpperCase();
  if (explicit) return { taxCategoryCode: explicit };
  const fiscal = String(item.fiscalClassification || item.fiscal_classification || '').toUpperCase();
  if (fiscal.includes('ALCOHOL') || item.isLiquor === true || item.is_liquor === true) return { taxCategoryCode: 'ALCOHOL_SPIRITS', fiscalClassification: 'ALCOHOL', isLiquor: true };
  if (fiscal.includes('BEVERAGE') || /MOCKTAIL|BEVERAGE|SOFT DRINK|JUICE|WATER/i.test(category)) return { taxCategoryCode: 'RESTAURANT_BEVERAGE', fiscalClassification: 'NON_ALCOHOLIC_BEVERAGE', isLiquor: false };
  if (fiscal.includes('FOOD')) return { taxCategoryCode: 'RESTAURANT_FOOD', fiscalClassification: 'FOOD', isLiquor: false };
  // Use menu master tax metadata where present. If absent, food is the safe default;
  // emergency custom lines require the operator to select an explicit fiscal class.
  return { taxCategoryCode: 'RESTAURANT_FOOD', fiscalClassification: 'FOOD', isLiquor: false };
}

export class CashierEmergencyBillModal {
  constructor({ onClose = () => {}, onCreated = () => {} } = {}) {
    this.onClose = onClose;
    this.onCreated = onCreated;
    this.root = null;
    this.items = [];
    this.domain = 'FOOD';
    this.category = 'ALL';
    this.search = '';
    this.selectedTableId = '';
    this.selectedEmployeeId = '';
  }

  render() {
    this.root = document.createElement('div');
    this.root.className = 'lock-screen-overlay';
    this.root.style.cssText = 'position:fixed;inset:0;z-index:999999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.72);padding:14px;';
    this.paint();
    return this.root;
  }

  paint() {
    const tables = tableMasterModel.getAllMasterTables().filter(t => !['ARCHIVED','INACTIVE'].includes(String(t.status).toUpperCase()));
    const employees = activeEmployees();
    const menu = menuMasterModel.getAllMenuItems().filter(i => i.isAvailable !== false);
    const categories = [...new Set(menu.filter(i => (i.menuDomain || 'FOOD') === this.domain).map(i => i.category).filter(Boolean))];
    const filtered = menu.filter(i => (i.menuDomain || 'FOOD') === this.domain
      && (this.category === 'ALL' || i.category === this.category)
      && (!this.search || String(i.name).toLowerCase().includes(this.search.toLowerCase())));
    const subtotal = this.items.reduce((s,i) => s + i.price * i.quantity, 0);
    this.root.innerHTML = `
      <section style="width:min(1180px,98vw);max-height:94vh;overflow:auto;background:var(--bg-surface-1);color:var(--text-primary);border-radius:12px;padding:18px;box-shadow:0 20px 60px #0008;">
        <header style="display:flex;justify-content:space-between;align-items:center;gap:12px;border-bottom:1px solid var(--border-subtle);padding-bottom:12px;">
          <div><div style="font-size:12px;font-weight:800;color:var(--status-warning);">EMERGENCY CASHIER MODE</div><h2 style="margin:3px 0;">Generate Bill Manually</h2><small>No KOT/BOT • No inventory deduction • No stock consumption</small></div>
          <button id="eb-close" class="btn-secondary">✕ Close</button>
        </header>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:14px 0;">
          <label>Table<select id="eb-table" class="input-field" style="width:100%;padding:10px;"><option value="">Select table…</option>${tables.map(t=>`<option value="${escapeHtml(t.id)}" ${this.selectedTableId===t.id?'selected':''}>${escapeHtml(t.tableCode)} (Table ${t.tableNumber})</option>`).join('')}</select></label>
          <label>Serving employee<select id="eb-employee" class="input-field" style="width:100%;padding:10px;"><option value="">Select employee…</option>${employees.map(e=>`<option value="${escapeHtml(e.id)}" ${this.selectedEmployeeId===e.id?'selected':''}>${escapeHtml(e.name)} — ${escapeHtml(e.role)}</option>`).join('')}</select></label>
        </div>
        <div style="display:grid;grid-template-columns:minmax(0,1.5fr) minmax(300px,1fr);gap:16px;">
          <div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
              <button id="eb-food" class="btn-${this.domain==='FOOD'?'primary':'secondary'}">Food & Non-Alcoholic</button>
              <button id="eb-bar" class="btn-${this.domain==='BAR'?'primary':'secondary'}">Bar & Liquor</button>
              <select id="eb-category" class="input-field"><option value="ALL">All categories</option>${categories.map(c=>`<option value="${escapeHtml(c)}" ${this.category===c?'selected':''}>${escapeHtml(c)}</option>`).join('')}</select>
              <input id="eb-search" class="input-field" placeholder="Search menu…" value="${escapeHtml(this.search)}" style="flex:1;min-width:150px;"/>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(175px,1fr));gap:8px;max-height:42vh;overflow:auto;">
              ${filtered.map(i=>`<button class="eb-menu-item card" data-item="${escapeHtml(i.id)}" style="text-align:left;padding:10px;cursor:pointer;"><strong>${escapeHtml(i.name)}</strong><div style="color:var(--text-muted);font-size:12px;">${escapeHtml(i.category)}</div><div style="font-weight:800;margin-top:5px;">₹${money(i.price)}</div></button>`).join('')}
            </div>
            <div class="card" style="margin-top:12px;padding:12px;">
              <strong>Add custom item</strong>
              <div style="display:grid;grid-template-columns:2fr 1fr 1fr 1fr;gap:7px;margin-top:8px;">
                <input id="eb-custom-name" class="input-field" placeholder="Item name"/>
                <input id="eb-custom-price" class="input-field" type="number" min="0.01" step="0.01" placeholder="Price"/>
                <input id="eb-custom-qty" class="input-field" type="number" min="1" step="1" value="1"/>
                <select id="eb-custom-class" class="input-field"><option value="FOOD">Food</option><option value="BEVERAGE">Non-alcoholic</option><option value="ALCOHOL">Bar/Liquor</option></select>
              </div>
              <button id="eb-add-custom" class="btn-secondary" style="margin-top:8px;">＋ Add custom item</button>
            </div>
          </div>
          <aside class="card" style="padding:12px;">
            <h3 style="margin:0 0 10px;">Bill items (${this.items.length})</h3>
            <div style="max-height:47vh;overflow:auto;">
              ${this.items.length ? this.items.map((i,idx)=>`
                <div style="padding:9px 0;border-bottom:1px solid var(--border-subtle);">
                  <div style="display:flex;justify-content:space-between;gap:8px;"><strong>${escapeHtml(i.name)}</strong><button class="eb-remove" data-index="${idx}" style="color:#ef4444;">✕</button></div>
                  <small>${escapeHtml(i.fiscalLabel)} • Original ₹${money(i.originalPrice)}</small>
                  <div style="display:flex;gap:6px;align-items:center;margin-top:6px;">
                    <label>Qty <input class="eb-qty input-field" data-index="${idx}" type="number" min="1" step="1" value="${i.quantity}" style="width:65px;"/></label>
                    <label>Unit price ₹ <input class="eb-price input-field" data-index="${idx}" type="number" min="0.01" step="0.01" value="${money(i.price)}" style="width:105px;"/></label>
                    <strong style="margin-left:auto;">₹${money(i.price*i.quantity)}</strong>
                  </div>
                  ${i.price!==i.originalPrice?'<small style="color:var(--status-warning);">Price overridden for this bill only</small>':''}
                </div>`).join('') : '<p style="color:var(--text-muted);">Add items from the menu or create a custom item.</p>'}
            </div>
            <div style="display:flex;justify-content:space-between;font-size:18px;font-weight:900;padding:14px 0;"><span>Subtotal</span><span>₹${money(subtotal)}</span></div>
            <p style="font-size:12px;color:var(--text-muted);">Final GST/VAT and service charge are calculated by Anchor’s existing billing engine when the customer copy and invoices are produced.</p>
            <button id="eb-generate" class="btn-primary" style="width:100%;padding:13px;font-weight:900;" ${!this.items.length?'disabled':''}>Generate Bill & Print Customer Copy</button>
          </aside>
        </div>
      </section>`;
    this.bind(tables, employees, menu);
  }

  bind(tables, employees, menu) {
    const q = s => this.root.querySelector(s);
    q('#eb-close').onclick = () => this.onClose();
    q('#eb-table').onchange = e => { this.selectedTableId=e.target.value; };
    q('#eb-employee').onchange = e => { this.selectedEmployeeId=e.target.value; };
    q('#eb-food').onclick = () => { this.domain='FOOD';this.category='ALL';this.paint(); };
    q('#eb-bar').onclick = () => { this.domain='BAR';this.category='ALL';this.paint(); };
    q('#eb-category').onchange = e => { this.category=e.target.value;this.paint(); };
    q('#eb-search').oninput = e => { this.search=e.target.value; const pos=e.target.selectionStart;this.paint();q('#eb-search').focus();q('#eb-search').setSelectionRange(pos,pos); };
    this.root.querySelectorAll('.eb-menu-item').forEach(btn=>btn.onclick=()=>{
      const item=menu.find(i=>String(i.id)===btn.dataset.item); if(!item)return;
      const existing=this.items.find(i=>i.itemId===item.id);
      if(existing) existing.quantity++;
      else {
        const fiscal=fiscalMetadata(item,item.category);
        this.items.push({itemId:item.id,itemCode:item.itemCode||item.id,name:item.name,category:item.category,price:Number(item.price)||0,originalPrice:Number(item.price)||0,quantity:1, ...fiscal,fiscalLabel:fiscal.taxCategoryCode});
      }
      this.paint();
    });
    this.root.querySelectorAll('.eb-remove').forEach(btn=>btn.onclick=()=>{this.items.splice(Number(btn.dataset.index),1);this.paint();});
    this.root.querySelectorAll('.eb-qty').forEach(inp=>inp.onchange=()=>{const i=this.items[Number(inp.dataset.index)];i.quantity=Math.max(1,parseInt(inp.value,10)||1);this.paint();});
    this.root.querySelectorAll('.eb-price').forEach(inp=>inp.onchange=()=>{const i=this.items[Number(inp.dataset.index)];const p=Number(inp.value);if(!Number.isFinite(p)||p<=0){alert('Enter a valid unit price greater than zero.');this.paint();return;}i.price=Math.round(p*100)/100;this.paint();});
    q('#eb-add-custom').onclick=()=>{
      const name=q('#eb-custom-name').value.trim(), price=Number(q('#eb-custom-price').value), qty=Math.max(1,parseInt(q('#eb-custom-qty').value,10)||1), cls=q('#eb-custom-class').value;
      if(!name||!Number.isFinite(price)||price<=0){alert('Enter a custom item name and a valid price.');return;}
      const fiscal=cls==='ALCOHOL'?{taxCategoryCode:'ALCOHOL_SPIRITS',fiscalClassification:'ALCOHOL',isLiquor:true}:cls==='BEVERAGE'?{taxCategoryCode:'RESTAURANT_BEVERAGE',fiscalClassification:'NON_ALCOHOLIC_BEVERAGE',isLiquor:false}:{taxCategoryCode:'RESTAURANT_FOOD',fiscalClassification:'FOOD',isLiquor:false};
      this.items.push({itemId:'CUSTOM-'+Date.now(),itemCode:'CUSTOM-'+Date.now(),name,category:cls==='ALCOHOL'?'CUSTOM BAR':cls==='BEVERAGE'?'CUSTOM BEVERAGE':'CUSTOM FOOD',price,originalPrice:price,quantity:qty,isCustom:true,...fiscal,fiscalLabel:fiscal.taxCategoryCode});
      this.paint();
    };
    q('#eb-generate').onclick=()=>this.generate(tables,employees);
  }

  generate(tables, employees) {
    try {
      if(!this.selectedTableId) throw new Error('Select a table.');
      if(!this.selectedEmployeeId) throw new Error('Select the serving employee.');
      if(!this.items.length) throw new Error('Add at least one bill item.');
      const table=tables.find(t=>t.id===this.selectedTableId);
      const employee=employees.find(e=>e.id===this.selectedEmployeeId);
      if(!table||!employee) throw new Error('The selected table or employee is no longer available. Refresh and retry.');
      const existing=sessionModel.getActiveSessionForTable(table.id);
      if(existing) throw new Error(`Table ${table.tableCode} already has an active session (${existing.id}). Use Edit Bill or Recall Bill for that session; emergency billing will not overwrite it.`);
      const tenant=tenantModel.getPrimaryTenant()||{};
      const tenantId=tenant.tenantId||tenant.tenant_id||null;
      const session=sessionModel.createSession({tableNumber:table.tableNumber,guestCount:1,assignedWaiterId:employee.id,tenantId,guestNotes:'Cashier emergency/manual bill; no waiter order or kitchen ticket.'});
      sessionModel.updateSession(session.id,{assignedWaiterName:employee.name,createdByRole:'CASHIER',billingSource:'CASHIER_EMERGENCY',noKitchenProduction:true,noInventoryConsumption:true},tenantId);
      const items=this.items.map(i=>({...i,lineTotal:Math.round(i.price*i.quantity*100)/100,priceOverride:i.price!==i.originalPrice?{originalPrice:i.originalPrice,overriddenPrice:i.price,overriddenByRole:'CASHIER',overriddenAt:new Date().toISOString()}:null}));
      const revision=billRevisionModel.createRevision({sessionId:session.id,tableNumber:table.tableNumber,tableCode:table.tableCode,items,subtotal:items.reduce((s,i)=>s+i.lineTotal,0),waiterId:employee.id,waiterName:employee.name,tenantId,correlationId:`CASHIER-MANUAL-${session.id}`});
      const transition=sessionStateMachine.transitionMilestone(session.id,SessionMilestones.BILL_GENERATED,'CASHIER');
      if(!transition.success) throw new Error(`Bill snapshot saved, but table lifecycle transition failed: ${transition.error}. Do not create another bill; refresh and inspect session ${session.id}.`);
      this.root.remove();
      this.onCreated(session,revision);
    } catch(error) {
      alert(error.message||'Unable to generate the emergency bill.');
    }
  }
}
