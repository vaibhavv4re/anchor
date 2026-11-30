/**
 * Inventory Packaging Setup — simple manager-facing editor.
 * Persists supplier-specific CASE -> inner unit -> content definitions in the
 * inventory item's existing JSONB data field; no schema migration required.
 */
import { inventoryItemModel } from '../../../../../businessos/platform/inventory/inventoryItemModel.js';
import { UOM_REGISTRY } from '../../../../../businessos/platform/uom/uomRegistry.js';

export class InventoryPackagingWorkspaceView {
  constructor() { this._definitions = []; }

  async render(mount, items = [], suppliers = [], tenantId = 'tenant_h0qc7wf', session = null, uoms = []) {
    if (!mount) return;
    const activeItems = (items || []).filter(i => i.active !== false && i.isActive !== false);
    const supplierOptions = (suppliers || []).map(s => {
      const id = s.supplierCode || s.supplier_code || s.id;
      return '<option value="' + this._esc(id) + '">' + this._esc(s.supplierName || s.supplier_name || s.name || id) + '</option>';
    }).join('');
    // Use the same canonical registry + tenant rows rendered by the UOM Master.
    const uomMap = new Map(Object.values(UOM_REGISTRY).map(u => [u.code, {
      uomCode: u.code, uomName: u.name, uomFamily: u.family, isContainer: !!u.isContainer,
      status: 'ACTIVE'
    }]));
    (Array.isArray(uoms) ? uoms : []).forEach(u => {
      const code = String(u.uomCode || u.uom_code || u.code || '').toUpperCase().trim();
      if (!code) return;
      const prior = uomMap.get(code) || {};
      uomMap.set(code, { ...prior, ...u, uomCode: code,
        uomFamily: String(u.uomFamily || u.uom_family || u.family || prior.uomFamily || '').toUpperCase(),
        isContainer: u.isContainer !== undefined ? !!u.isContainer : (u.is_container !== undefined ? !!u.is_container : !!prior.isContainer)
      });
    });
    const canonicalUoms = Array.from(uomMap.values()).filter(u => String(u.status || 'ACTIVE').toUpperCase() === 'ACTIVE');
    const unitOptions = family => canonicalUoms
      .filter(u => u.uomFamily === family)
      .sort((a,b) => String(a.uomCode).localeCompare(String(b.uomCode)))
      .map(u => '<option value="' + this._esc(u.uomCode) + '">' + this._esc(u.uomCode + ' — ' + (u.uomName || u.uomCode)) + '</option>').join('');
    const contentOptions = canonicalUoms
      .filter(u => ['WEIGHT','VOLUME'].includes(u.uomFamily) || (u.uomFamily === 'COUNT' && !u.isContainer))
      .sort((a,b) => String(a.uomCode).localeCompare(String(b.uomCode)))
      .map(u => '<option value="' + this._esc(u.uomCode) + '">' + this._esc(u.uomCode + ' — ' + (u.uomName || u.uomCode)) + '</option>').join('');
    mount.innerHTML = `
      <section style="max-width:1100px;margin:auto;display:flex;flex-direction:column;gap:16px;">
        <header><h2 style="margin:0;">📦 Packaging & Unit Setup</h2>
          <p style="color:var(--text-muted);">Tell Anchor how the supplier's pack breaks down into individual units and measurable contents. This changes configuration only; it does not change existing stock.</p></header>
        <div style="background:var(--bg-surface-1);border:1px solid var(--border-subtle);border-radius:10px;padding:18px;">
          <h3 style="margin-top:0;">Add or edit a supplier pack</h3>
          <label>Inventory item</label>
          <select id="pkg-item" style="width:100%;padding:10px;margin:5px 0 12px;background:var(--bg-surface-2);color:var(--text-main);border:1px solid var(--border-subtle);border-radius:6px;">
            <option value="">Choose inventory item</option>
            ${activeItems.map(i => { const c=i.itemCode||i.item_code||i.sku||i.id; return '<option value="'+this._esc(c)+'">'+this._esc((i.itemName||i.item_name||i.name||c)+' ('+c+')')+'</option>'; }).join('')}
          </select>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;">
            <div><label>Supplier</label><select id="pkg-supplier" style="width:100%;padding:9px;"> <option value="">Any / not supplier-specific</option>${supplierOptions}</select></div>
            <div><label>Purchase pack unit</label><select id="pkg-pack" style="width:100%;padding:9px;"><option value="">Choose packaging unit</option>${unitOptions('COUNT')}</select></div>
            <div><label>Units inside one pack</label><input id="pkg-count" type="number" min="0.0001" step="any" value="12" style="width:100%;padding:9px;"></div>
            <div><label>Inner unit</label><select id="pkg-inner" style="width:100%;padding:9px;"><option value="">Choose inner unit</option>${unitOptions('COUNT')}</select></div>
            <div><label>Content per inner unit</label><input id="pkg-content" type="number" min="0.0001" step="any" value="650" style="width:100%;padding:9px;"></div>
            <div><label>Content unit</label><select id="pkg-uom" style="width:100%;padding:9px;"><option value="">Choose content unit</option>${contentOptions}</select></div>
          </div>
          <div style="margin-top:12px;padding:12px;background:var(--bg-surface-2);border-radius:8px;">
            <strong>Preview</strong><div id="pkg-preview" style="margin-top:5px;">1 CASE = 12 BOTTLES = 7,800 ML</div>
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;">
            <button id="pkg-save" class="btn-primary" style="padding:10px 16px;">Save packaging setup</button>
            <button id="pkg-clear" class="btn-secondary" style="padding:10px 16px;">Clear form</button>
          </div>
          <p style="font-size:0.78rem;color:var(--text-muted);margin-bottom:0;">Use the supplier's invoice or product label. A different supplier pack size should be saved as a separate supplier definition for the same SKU.</p>
        </div>
        <div style="background:var(--bg-surface-1);border:1px solid var(--border-subtle);border-radius:10px;padding:18px;">
          <h3 style="margin-top:0;">Existing packaging setups</h3><div id="pkg-existing">Choose an item to see its saved setups.</div>
        </div>
      </section>`;

    const $ = id => mount.querySelector('#'+id);
    const getSelectedItem = () => activeItems.find(i => (i.itemCode||i.item_code||i.sku||i.id) === $('pkg-item').value);
    const readDefinitions = item => (item && (item.packagingDefinitions || item.packaging_definitions || item.data?.packagingDefinitions || item.data?.packaging_definitions)) || [];
    const updatePreview = () => {
      const count=Number($('pkg-count').value), content=Number($('pkg-content').value);
      $('pkg-preview').textContent = count>0 && content>0
        ? ($('pkg-inner').value.trim().toUpperCase() === $('pkg-uom').value.trim().toUpperCase()
          ? '1 '+$('pkg-pack').value.toUpperCase()+' = '+(count*content).toLocaleString()+' '+$('pkg-uom').value.toUpperCase()
          : '1 '+$('pkg-pack').value.toUpperCase()+' = '+count+' '+$('pkg-inner').value.toUpperCase()+' = '+(count*content).toLocaleString()+' '+$('pkg-uom').value.toUpperCase())
        : 'Enter valid positive quantities to preview.';
    };
    const refreshExisting = () => {
      const item=getSelectedItem(), defs=readDefinitions(item);
      $('pkg-existing').innerHTML = defs.length ? defs.map((d,index) => {
        const l=d.levels||[], pack=l[0]||{}, inner=l[1]||{}, base=l[2]||{};
        return '<div style="padding:10px;border:1px solid var(--border-subtle);border-radius:6px;margin:8px 0;display:flex;justify-content:space-between;gap:12px;align-items:center;"><div><strong>'+this._esc(d.supplierId||'Any supplier')+'</strong><div style="font-size:.85rem;color:var(--text-muted);">'+this._esc(pack.unitCode||'')+' → '+this._esc(inner.unitCode||'')+' → '+this._esc(base.unitCode||'')+'</div></div><button type="button" data-edit="'+index+'" class="btn-secondary" style="padding:7px 12px;">Edit</button></div>';
      }).join('') : 'No packaging setup saved for this item yet.';
      $('pkg-existing').querySelectorAll('[data-edit]').forEach(btn => btn.addEventListener('click', () => {
        const d=defs[Number(btn.dataset.edit)], l=d.levels||[];
        $('pkg-supplier').value=d.supplierId||'';
        $('pkg-pack').value=l[0]?.unitCode||'CASE';
        $('pkg-count').value=l[1]?.childQuantity||1;
        $('pkg-inner').value=l[1]?.unitCode||'BOTTLE';
        $('pkg-content').value=l[2]?.childQuantity||1;
        $('pkg-uom').value=l[2]?.unitCode||'ML';
        updatePreview();
      }));
    };
    $('pkg-item').addEventListener('change', refreshExisting);
    ['pkg-pack','pkg-inner','pkg-uom'].forEach(id => $(id).addEventListener('change',updatePreview));
    ['pkg-count','pkg-content'].forEach(id => $(id).addEventListener('input',updatePreview));
    $('pkg-clear').addEventListener('click', () => {
      $('pkg-supplier').value=''; $('pkg-pack').value='CASE'; $('pkg-count').value='12';
      $('pkg-inner').value='BOTTLE'; $('pkg-content').value='650'; $('pkg-uom').value='ML'; updatePreview();
    });
    $('pkg-save').addEventListener('click', async () => {
      try {
        const item=getSelectedItem();
        if (!item) throw new Error('Choose an inventory item first.');
        const pack=$('pkg-pack').value.trim().toUpperCase(), inner=$('pkg-inner').value.trim().toUpperCase(), uom=$('pkg-uom').value.trim().toUpperCase();
        const count=Number($('pkg-count').value), content=Number($('pkg-content').value);
        if (!pack || !inner || !uom || !(count>0) || !(content>0)) throw new Error('Choose all units and enter positive quantities.');
        const selectedPack = canonicalUoms.find(u => u.uomCode === pack);
        const selectedInner = canonicalUoms.find(u => u.uomCode === inner);
        const selectedContent = canonicalUoms.find(u => u.uomCode === uom);
        if (!selectedPack || selectedPack.uomFamily !== 'COUNT' || !selectedPack.isContainer) throw new Error('Purchase pack must be an active packaging unit from the UOM Master.');
        if (!selectedInner || selectedInner.uomFamily !== 'COUNT') throw new Error('Inner unit must be an active count unit from the UOM Master.');
        if (!selectedContent || !(['WEIGHT','VOLUME'].includes(selectedContent.uomFamily) || (selectedContent.uomFamily === 'COUNT' && !selectedContent.isContainer))) throw new Error('Content unit must be a measurable active UOM from the UOM Master.');
        const itemCode=item.itemCode||item.item_code||item.sku||item.id;
        const definitions=readDefinitions(item).map(d=>({...d}));
        const supplierId=$('pkg-supplier').value||null;
        const id='pkg-'+itemCode+'-'+(supplierId||'default')+'-'+Date.now();
        const next={
          id,itemCode,supplierId,isDefault:definitions.length===0,
          contentUom:uom,
          levels: inner === uom
            ? [
                {id:id+'-l1',unitCode:pack,isPurchaseUnit:true,isStockUnit:true},
                {id:id+'-l2',parentId:id+'-l1',unitCode:uom,childQuantity:count*content,isConsumptionUnit:true,isStockUnit:true}
              ]
            : [
                {id:id+'-l1',unitCode:pack,isPurchaseUnit:true,isStockUnit:true},
                {id:id+'-l2',parentId:id+'-l1',unitCode:inner,childQuantity:count,isStockUnit:true,isSaleUnit:true},
                {id:id+'-l3',parentId:id+'-l2',unitCode:uom,childQuantity:content,isConsumptionUnit:true}
              ],
          createdAt:new Date().toISOString(),createdBy:(session&&session.userName)||'Inventory Manager'
        };
        const existingIndex=definitions.findIndex(d=>d.supplierId===supplierId && d.levels?.[0]?.unitCode===pack);
        if(existingIndex>=0) {
          if(!confirm('A setup for this supplier and pack already exists. Replace it for future receipts? Historical receipts will keep their saved conversion.')) return;
          definitions[existingIndex]={...next,id:definitions[existingIndex].id,createdAt:definitions[existingIndex].createdAt,updatedAt:new Date().toISOString()};
        } else definitions.push(next);
        const data={...(item.data||{}),packagingDefinitions:definitions,packaging_definitions:definitions};
        await inventoryItemModel.updateItem(itemCode,{data,packagingDefinitions:definitions,packaging_definitions:definitions},(session&&session.userName)||'Inventory Manager',tenantId);
        alert('Packaging setup saved. It applies to future goods receipts; existing stock and old receipts have not been changed.');
        const refreshed=inventoryItemModel.getItemById(itemCode,tenantId);
        if(refreshed) Object.assign(item,refreshed);
        refreshExisting();
      } catch(error) { alert(error.message||String(error)); }
    });
    $('pkg-pack').value = canonicalUoms.some(u => u.uomCode === 'CASE') ? 'CASE' : '';
    $('pkg-inner').value = canonicalUoms.some(u => u.uomCode === 'BOTTLE') ? 'BOTTLE' : '';
    $('pkg-uom').value = canonicalUoms.some(u => u.uomCode === 'ML') ? 'ML' : '';
    updatePreview();
  }

  _esc(value) {
    return String(value==null?'':value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  }
}
