import { sessionModel } from '../../../../../businessos/platform/session/sessionModel.js';
import { billRevisionModel } from '../../../../../businessos/platform/billing/billRevisionModel.js';
import { invoiceModel } from '../../../../../businessos/platform/billing/invoiceModel.js';
import { paymentModel } from '../../../../../businessos/platform/billing/paymentModel.js';
import { menuMasterModel } from '../../../../../businessos/platform/ordering/menuMasterModel.js';
import { tenantModel } from '../../../../../businessos/platform/tenant/tenantModel.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function resolveCashierEditServiceChargeChoice(revision) {
  if (!revision) return true;
  if (typeof revision.serviceChargeApplied === 'boolean') return revision.serviceChargeApplied;
  const amount = revision.serviceChargeAmount ?? revision.service_charge_amount;
  if (amount !== undefined && amount !== null && Number.isFinite(Number(amount))) {
    return Number(amount) > 0;
  }
  // Older cashier-created revisions defaulted to service charge included
  // unless they explicitly stored the choice as false.
  if (String(revision.billingSource || '').toUpperCase().startsWith('CASHIER')) {
    return revision.serviceChargeApplied !== false;
  }
  return true;
}

export class CashierBillEditModal {
  constructor({sessionId,onClose=()=>{},onSaved=()=>{}}={}) {
    this.sessionId=sessionId;this.onClose=onClose;this.onSaved=onSaved;this.root=null;
    const rev=billRevisionModel.getLatestRevisionForSession(sessionId);
    this.items=(rev?.items||[]).map(i=>({...i,quantity:Number(i.quantity||1),price:Number(i.price||0),originalPrice:Number(i.originalPrice??i.price??0)}));
  }
  render() {
    this.root=document.createElement('div');this.root.className='lock-screen-overlay';
    this.root.style.cssText='position:fixed;inset:0;z-index:999999;display:flex;align-items:center;justify-content:center;background:#000b;padding:14px;';
    this.paint();return this.root;
  }
  paint() {
    const menu=menuMasterModel.getAllMenuItems().filter(i=>i.isAvailable!==false);
    const subtotal=this.items.reduce((s,i)=>s+i.price*i.quantity,0);
    this.root.innerHTML=`<section style="width:min(850px,96vw);max-height:92vh;overflow:auto;background:var(--bg-surface-1);color:var(--text-primary);border-radius:12px;padding:18px;">
      <header style="display:flex;justify-content:space-between;align-items:center;"><div><small style="font-weight:800;color:var(--status-warning);">CASHIER EDIT • IMMUTABLE REVISION</small><h2 style="margin:4px 0;">Edit Bill — Session ${esc(this.sessionId)}</h2></div><button id="ce-close" class="btn-secondary">✕</button></header>
      <p style="font-size:12px;color:var(--text-muted);">This creates a new revision. Recall Bill is unchanged. Invoiced, paid, recalled or closed bills are locked.</p>
      <div style="display:grid;grid-template-columns:1fr auto;gap:8px;margin:12px 0;"><select id="ce-menu" class="input-field"><option value="">Add item from menu…</option>${menu.map(i=>`<option value="${esc(i.id)}">${esc(i.name)} — ₹${Number(i.price||0).toFixed(2)}</option>`).join('')}</select><button id="ce-add" class="btn-secondary">＋ Add</button></div>
      <div>${this.items.map((i,n)=>`<div style="display:grid;grid-template-columns:2fr 90px 120px 85px;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--border-subtle);"><div><strong>${esc(i.name)}</strong><div style="font-size:11px;color:var(--text-muted);">${esc(i.taxCategoryCode||i.fiscalClassification||i.category||'Existing item')}</div></div><input class="ce-qty input-field" data-i="${n}" type="number" min="1" value="${i.quantity}"/><input class="ce-price input-field" data-i="${n}" type="number" min="0.01" step=".01" value="${i.price}"/><button class="ce-remove btn-secondary" data-i="${n}">Remove</button></div>`).join('')}</div>
      <div style="display:flex;justify-content:space-between;padding:14px 0;font-size:18px;font-weight:900;"><span>Subtotal</span><span>₹${subtotal.toFixed(2)}</span></div>
      <button id="ce-save" class="btn-primary" style="width:100%;padding:12px;font-weight:900;">Save as New Revision & Print Customer Copy</button></section>`;
    this.root.querySelector('#ce-close').onclick=()=>this.onClose();
    this.root.querySelector('#ce-add').onclick=()=>{const id=this.root.querySelector('#ce-menu').value;const item=menu.find(m=>String(m.id)===id);if(!item)return;const old=this.items.find(x=>x.itemId===item.id);if(old)old.quantity++;else this.items.push({itemId:item.id,itemCode:item.itemCode||item.id,name:item.name,category:item.category,price:Number(item.price)||0,originalPrice:Number(item.price)||0,quantity:1,taxCategoryCode:item.taxCategoryCode||null,fiscalClassification:item.fiscalClassification||null,isLiquor:item.isLiquor===true});this.paint();};
    this.root.querySelectorAll('.ce-qty').forEach(x=>x.onchange=()=>{this.items[Number(x.dataset.i)].quantity=Math.max(1,parseInt(x.value,10)||1);this.paint();});
    this.root.querySelectorAll('.ce-price').forEach(x=>x.onchange=()=>{const p=Number(x.value);if(!Number.isFinite(p)||p<=0){alert('Price must be greater than zero.');this.paint();return;}this.items[Number(x.dataset.i)].price=Math.round(p*100)/100;this.paint();});
    this.root.querySelectorAll('.ce-remove').forEach(x=>x.onclick=()=>{this.items.splice(Number(x.dataset.i),1);this.paint();});
    this.root.querySelector('#ce-save').onclick=()=>this.save();
  }
  save() {
    try {
      const tenant=tenantModel.getPrimaryTenant()||{}, tenantId=tenant.tenantId||tenant.tenant_id||null;
      const session=sessionModel.getSession(this.sessionId,tenantId);
      if(!session)throw new Error('Session not found.');
      if(['WAITER_REVISION_REQUIRED','PAYMENT_RECEIVED','CLOSED'].includes(session.status)||session.billStatus==='PAID')throw new Error('This bill is recalled, settled or closed. Cashier edit is locked.');
      if(invoiceModel.getAllInvoicesForSession(this.sessionId,tenantId).length||paymentModel.getPaymentsForSession(this.sessionId,tenantId).length)throw new Error('Invoiced or paid bills cannot be edited.');
      if(!this.items.length)throw new Error('A bill must contain at least one item.');
      const latest=billRevisionModel.getLatestRevisionForSession(this.sessionId,tenantId);
      if(!latest)throw new Error('Latest bill revision not found.');
      const items=this.items.map(i=>({...i,lineTotal:Math.round(i.price*i.quantity*100)/100,originalPrice:i.originalPrice,priceOverride:i.price!==i.originalPrice?{originalPrice:i.originalPrice,overriddenPrice:i.price,overriddenByRole:'CASHIER',overriddenAt:new Date().toISOString()}:i.priceOverride||null}));
      const includeServiceCharge=resolveCashierEditServiceChargeChoice(latest);
      const revision=billRevisionModel.createRevision({sessionId:this.sessionId,tableNumber:session.tableNumber,tableCode:session.tableCode,items,subtotal:items.reduce((s,i)=>s+i.lineTotal,0),waiterId:latest.waiterId,waiterName:latest.waiterName,tenantId,correlationId:`CASHIER-EDIT-${this.sessionId}-${Date.now()}`,includeServiceCharge,billingSource:'CASHIER_EDIT',createdByRole:'CASHIER'});
      this.root.remove();this.onSaved(session,revision);
    } catch(e){alert(e.message||'Unable to save bill revision.');}
  }
}
