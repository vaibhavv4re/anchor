/**
 * Cashier emergency bill builder.
 * Deliberately bypasses waiter order submission, KOT/BOT, and inventory workflows.
 */
import { sessionModel } from '../../../../../businessos/platform/session/sessionModel.js';
import { sessionStateMachine, SessionMilestones } from '../../../../../businessos/platform/session/sessionStateMachine.js';
import { billRevisionModel } from '../../../../../businessos/platform/billing/billRevisionModel.js';
import { menuMasterModel } from '../../../../../businessos/platform/ordering/menuMasterModel.js';
import { tableMasterModel } from '../../../../../businessos/platform/layout/tableMasterModel.js';
import { offlineStore } from '../../../../../businessos/platform/offline_store/offlineStore.js';
import { tenantModel } from '../../../../../businessos/platform/tenant/tenantModel.js';
import { TaxInvoicePrintModal } from './TaxInvoicePrintModal.js';
import { MenuBrowserView } from '../../order_management/ui/MenuBrowserView.js';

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
  if (explicit) return { taxCategoryCode: explicit, fiscalClassification: item.fiscalClassification || item.fiscal_classification || null, isLiquor: item.isLiquor === true || item.is_liquor === true };
  // Preserve the source menu's fiscal metadata and category. The tax engine's
  // configured category mapping is authoritative when no line override exists.
  return {
    ...(item.fiscalClassification || item.fiscal_classification ? { fiscalClassification: item.fiscalClassification || item.fiscal_classification } : {}),
    ...(item.isLiquor === true || item.is_liquor === true ? { isLiquor: true } : {})
  };
}

export class CashierEmergencyBillModal {
  constructor({ onClose = () => {}, onCreated = () => {} } = {}) {
    this.onClose = onClose;
    this.onCreated = onCreated;
    this.root = null;
    this.sessionOperationId = 'CASHIER-EMERGENCY-' + (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
    this.sessionId = null;
    this.items = [];
    this.domain = 'FOOD';
    this.category = 'ALL';
    this.search = '';
    this.selectedTableId = '';
    this.selectedEmployeeId = '';
    this.menuState = { domain: 'FOOD', activeCategoryId: 'ALL', searchQuery: '' };
  }

  render() {
    this.root = document.createElement('div');
    this.root.className = 'lock-screen-overlay';
    this.root.style.cssText = 'position:fixed;inset:0;z-index:999999;display:flex;align-items:stretch;justify-content:stretch;background:var(--bg-app);padding:0;';
    this.paint();
    return this.root;
  }

  paint() {
    const tables = tableMasterModel.getAllMasterTables().filter(t => !['ARCHIVED','INACTIVE'].includes(String(t.status).toUpperCase()));
    const employees = activeEmployees();
    this.root.innerHTML = `
      <section style="width:100vw;height:100vh;max-height:none;overflow:hidden;background:var(--bg-surface-1);color:var(--text-primary);display:flex;flex-direction:column;">
        <header style="display:flex;justify-content:space-between;align-items:center;gap:16px;padding:14px 22px;border-bottom:1px solid var(--border-subtle);flex-wrap:wrap;">
          <div><div style="font-size:12px;font-weight:800;color:var(--status-warning);">EMERGENCY CASHIER MODE</div><h2 style="margin:3px 0;">Generate Bill Manually</h2><small>No KOT/BOT • No inventory deduction • No stock consumption</small></div>
          <div style="display:flex;gap:12px;align-items:end;flex-wrap:wrap;">
            <label>Table<select id="eb-table" class="input-field" style="display:block;min-width:150px;padding:9px;"><option value="">Select table…</option>${tables.map(t=>`<option value="${escapeHtml(t.id)}" ${this.selectedTableId===t.id?'selected':''}>${escapeHtml(t.tableCode)}</option>`).join('')}</select></label>
            <label>Serving employee<select id="eb-employee" class="input-field" style="display:block;min-width:190px;padding:9px;"><option value="">Select employee…</option>${employees.map(e=>`<option value="${escapeHtml(e.id)}" ${this.selectedEmployeeId===e.id?'selected':''}>${escapeHtml(e.name)} — ${escapeHtml(e.role)}</option>`).join('')}</select></label>
            <button id="eb-close" class="btn-secondary" style="padding:10px 16px;">✕ Exit</button>
          </div>
        </header>
        <div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(340px,420px);gap:0;flex:1;min-height:0;overflow:hidden;">
          <main style="min-width:0;min-height:0;overflow:auto;padding:16px 20px;border-right:1px solid var(--border-subtle);">
            <div style="font-weight:800;margin-bottom:10px;">Select Food or Bar items — choose a variant where available</div>
            <div id="eb-menu-mount"></div>
          </main>
          <aside style="min-width:0;min-height:0;overflow:auto;padding:16px;background:var(--bg-surface-2);">
            <h3 style="margin:0 0 12px;">Bill items (${this.items.length})</h3>
            <div>
              ${this.items.length ? this.items.map((i,idx)=>`
                <div style="padding:9px 0;border-bottom:1px solid var(--border-subtle);">
                  <div style="display:flex;justify-content:space-between;gap:8px;"><strong>${escapeHtml(i.name)}</strong><button class="eb-remove" data-index="${idx}" style="color:#ef4444;">✕</button></div>
                  <small>${escapeHtml(i.fiscalLabel || i.taxCategoryCode || i.fiscalClassification || i.category || 'Menu item')} • Original ₹${money(i.originalPrice)}</small>
                  <div style="display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap;">
                    <label>Qty <input class="eb-qty input-field" data-index="${idx}" type="number" min="1" step="1" value="${i.quantity}" style="width:65px;"/></label>
                    <label>Unit price ₹ <input class="eb-price input-field" data-index="${idx}" type="number" min="0.01" step="0.01" value="${money(i.price)}" style="width:105px;"/></label>
                    <strong style="margin-left:auto;">₹${money(i.price*i.quantity)}</strong>
                  </div>
                  ${i.price!==i.originalPrice?'<small style="color:var(--status-warning);">Price overridden for this bill only</small>':''}
                </div>`).join('') : '<p style="color:var(--text-muted);">Choose items from Food or Bar to build the bill.</p>'}
            </div>
            <div class="card" style="padding:12px;margin-top:14px;background:var(--bg-surface-1);">
              <strong>Add custom item</strong>
              <label style="display:block;margin-top:8px;">Item name<input id="eb-custom-name" class="input-field" placeholder="Custom item name" style="width:100%;margin-top:4px;"/></label>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px;">
                <label>Billing category<select id="eb-custom-class" class="input-field" style="width:100%;margin-top:4px;">
                  <option value="FOOD">Food</option><option value="BEVERAGE">Non-alcoholic beverage</option><option value="ALCOHOL">Bar / Liquor</option>
                </select></label>
                <label>Unit price<input id="eb-custom-price" class="input-field" type="number" min="0.01" step="0.01" placeholder="₹" style="width:100%;margin-top:4px;"/></label>
              </div>
              <label style="display:block;margin-top:8px;">Quantity<input id="eb-custom-qty" class="input-field" type="number" min="1" step="1" value="1" style="width:100%;margin-top:4px;"/></label>
              <button id="eb-add-custom" class="btn-secondary" style="margin-top:10px;width:100%;">＋ Add custom item</button>
            </div>
            <div style="display:flex;justify-content:space-between;font-size:19px;font-weight:900;padding:16px 0;"><span>Subtotal</span><span>₹${money(this.items.reduce((s,i)=>s+i.price*i.quantity,0))}</span></div>
            <p style="font-size:12px;color:var(--text-muted);">GST/VAT and service charge use Anchor’s existing billing engine.</p>
            <button id="eb-generate" class="btn-primary" style="width:100%;padding:14px;font-weight:900;" ${!this.items.length?'disabled':''}>Generate Bill & Print Customer Copy</button>
          </aside>
        </div>
      </section>`;
    const menuMount = this.root.querySelector('#eb-menu-mount');
    if (menuMount) {
      const menuBrowser = new MenuBrowserView({
        initialState: this.menuState,
        onStateChange: state => { this.menuState = state; },
        onSelectItem: item => this.addMenuItem(item)
      });
      menuMount.appendChild(menuBrowser.render());
    }
    this.bind(tables, employees);
  }

  addMenuItem(item) {
    const variantId = item.selectedVariantId || item.variantId || null;
    const key = `${item.id || item.itemId || item.itemCode}::${variantId || 'BASE'}`;
    const existing = this.items.find(i => i.cartKey === key);
    if (existing) existing.quantity += 1;
    else {
      const fiscal = fiscalMetadata(item, item.category);
      const price = Number(item.price || item.sellingPrice) || 0;
      this.items.push({
        ...item,
        cartKey: key,
        itemId: item.id || item.itemId || item.itemCode,
        itemCode: item.itemCode || item.id || item.itemId,
        name: item.name,
        price,
        originalPrice: price,
        quantity: 1,
        selectedVariantId: variantId,
        selectedVariantName: item.selectedVariantName || item.variantName || null,
        isCustom: false,
        ...fiscal,
        fiscalLabel: fiscal.taxCategoryCode || fiscal.fiscalClassification || item.category || 'Menu item'
      });
    }
    this.paint();
  }

  bind(tables, employees) {
    const q = selector => this.root.querySelector(selector);
    q('#eb-close').onclick = () => this.onClose();
    q('#eb-table').onchange = e => { this.selectedTableId = e.target.value; };
    q('#eb-employee').onchange = e => { this.selectedEmployeeId = e.target.value; };
    this.root.querySelectorAll('.eb-remove').forEach(btn => btn.onclick = () => { this.items.splice(Number(btn.dataset.index),1); this.paint(); });
    this.root.querySelectorAll('.eb-qty').forEach(inp => inp.onchange = () => {
      const item=this.items[Number(inp.dataset.index)];
      item.quantity=Math.max(1,parseInt(inp.value,10)||1);this.paint();
    });
    this.root.querySelectorAll('.eb-price').forEach(inp => inp.onchange = () => {
      const item=this.items[Number(inp.dataset.index)], price=Number(inp.value);
      if(!Number.isFinite(price)||price<=0){alert('Enter a valid unit price greater than zero.');this.paint();return;}
      item.price=Math.round(price*100)/100;this.paint();
    });
    q('#eb-add-custom').onclick = () => {
      const name=q('#eb-custom-name').value.trim(), price=Number(q('#eb-custom-price').value);
      const quantity=Math.max(1,parseInt(q('#eb-custom-qty').value,10)||1), category=q('#eb-custom-class').value;
      if(!name||!Number.isFinite(price)||price<=0){alert('Enter a custom item name and a valid price.');return;}
      const fiscal=category==='ALCOHOL'
        ? {taxCategoryCode:'ALCOHOL_SPIRITS',fiscalClassification:'ALCOHOL',isLiquor:true}
        : category==='BEVERAGE'
          ? {taxCategoryCode:'RESTAURANT_BEVERAGE',fiscalClassification:'NON_ALCOHOLIC_BEVERAGE',isLiquor:false}
          : {taxCategoryCode:'RESTAURANT_FOOD',fiscalClassification:'FOOD',isLiquor:false};
      const id=`CUSTOM-${Date.now()}`;
      this.items.push({itemId:id,itemCode:id,name,category:category==='ALCOHOL'?'CUSTOM BAR':category==='BEVERAGE'?'CUSTOM BEVERAGE':'CUSTOM FOOD',price,originalPrice:price,quantity,isCustom:true,...fiscal,fiscalLabel:category==='ALCOHOL'?'BAR & LIQUOR':category==='BEVERAGE'?'NON-ALCOHOLIC BEVERAGES':'FOOD'});
      this.paint();
    };
    q('#eb-generate').onclick = () => this.generate(tables, employees);
  }

  async generate(tables, employees) {
    try {
      if(!this.selectedTableId) throw new Error('Select a table.');
      if(!this.selectedEmployeeId) throw new Error('Select the serving employee.');
      if(!this.items.length) throw new Error('Add at least one bill item.');
      const table=tables.find(t=>t.id===this.selectedTableId);
      const employee=employees.find(e=>e.id===this.selectedEmployeeId);
      if(!table||!employee) throw new Error('The selected table or employee is no longer available. Refresh and retry.');
      const tenant=tenantModel.getPrimaryTenant()||{};
      const tenantId=tenant.tenantId||tenant.tenant_id||null;
      const dg=typeof window!=='undefined'?window.__APP__?.platform?.dataGateway:null;
      let session=this.sessionId&&dg?.authoritativeMode?await dg.getById('table_sessions',this.sessionId,tenantId):null;
      if(!session&&dg?.authoritativeMode){
        await dg.getCollection('table_sessions',tenantId);
        session=(offlineStore.getCollection('table_sessions')||[]).find(row=>(row.operationId||row.operation_id)===this.sessionOperationId)||null;
      }
      if(!session){
        const existing=sessionModel.getActiveSessionForTable(table.id,tenantId);
        if(existing) throw new Error(`Table ${table.tableCode} already has an active session (${existing.id}). Use Edit Bill or Recall Bill for that session; emergency billing will not overwrite it.`);
        session=await sessionModel.createSession({tableNumber:table.tableNumber,guestCount:1,assignedWaiterId:employee.id,tenantId,guestNotes:'Cashier emergency/manual bill; no waiter order or kitchen ticket.',operationId:this.sessionOperationId});
      }
      this.sessionId=session.id||session.sessionId;
      await sessionModel.updateSession(session.id,{assignedWaiterName:employee.name,createdByRole:'CASHIER',billingSource:'CASHIER_EMERGENCY',noKitchenProduction:true,noInventoryConsumption:true},tenantId);
      const items=this.items.map(i=>({...i,lineTotal:Math.round(i.price*i.quantity*100)/100,priceOverride:i.price!==i.originalPrice?{originalPrice:i.originalPrice,overriddenPrice:i.price,overriddenByRole:'CASHIER',overriddenAt:new Date().toISOString()}:null}));
      const revision=await billRevisionModel.createRevision({sessionId:session.id,tableNumber:table.tableNumber,tableCode:table.tableCode,items,subtotal:items.reduce((s,i)=>s+i.lineTotal,0),waiterId:employee.id,waiterName:employee.name,tenantId,billingSource:'CASHIER_EMERGENCY',createdByRole:'CASHIER',createdById:this.selectedEmployeeId,createdByName:employee.name,operationId:this.sessionOperationId+'-BILL',correlationId:this.sessionOperationId+'-BILL'});
      const transition=await sessionStateMachine.transitionMilestone(session.id,SessionMilestones.BILL_GENERATED,'CASHIER');
      if(!transition.success) throw new Error(`Bill snapshot saved, but table lifecycle transition failed: ${transition.error}. Do not create another bill; refresh and inspect session ${session.id}.`);
      this.root.remove();
      this.onCreated(session,revision);
    } catch(error) {
      alert(error.message||'Unable to generate the emergency bill.');
    }
  }
}
