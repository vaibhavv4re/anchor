/**
 * Electron-only local printer configuration for Counter, Kitchen and Bar.
 * No cloud persistence: each desktop terminal owns its printer settings.
 */
export class PrinterSettingsView {
  constructor({ session } = {}) {
    this.session = session || {};
    this.root = null;
    this.config = null;
    this.windowsPrinters = [];
    this.status = '';
  }

  async render(mount) {
    this.root = mount;
    if (!this._allowed()) {
      mount.innerHTML = '<div class="card" style="padding:24px;">You do not have permission to manage printers.</div>';
      return;
    }
    if (!window.anchorDesktop) {
      mount.innerHTML = '<div class="card" style="padding:24px;">Printer settings are available in the Anchor desktop app only.</div>';
      return;
    }
    mount.innerHTML = '<div class="card" style="padding:24px;">Loading local printer settings…</div>';
    try {
      const roleId = this._roleId();
      const [config, printers] = await Promise.all([
        window.anchorDesktop.getPrinterConfig(roleId),
        window.anchorDesktop.getPrinters(roleId)
      ]);
      this.config = config;
      this.windowsPrinters = Array.isArray(printers) ? printers : [];
      this.renderContent();
    } catch (error) {
      mount.innerHTML = '<div class="card" style="padding:24px;color:var(--status-danger);">Could not load printer settings: ' + this._escape(error.message) + '</div>';
    }
  }

  _roleId() { return this.session.roleId || this.session.role_id || ''; }
  _allowed() { return ['role-admin', 'role-owner', 'role-manager'].includes(String(this._roleId()).toLowerCase()); }
  _escape(value) { return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

  renderContent() {
    const stations = [
      ['counter', 'Counter', 'Customer receipts and bills'],
      ['kitchen', 'Kitchen', 'Kitchen order tickets (KOT)'],
      ['bar', 'Bar', 'Beverage order tickets (BOT)']
    ];
    this.root.innerHTML = `
      <section style="padding:24px;max-width:1100px;margin:0 auto;width:100%;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:20px;">
          <div><h2 style="margin:0;">Printer Settings</h2><p style="color:var(--text-muted);margin:4px 0;">Local to this desktop terminal · Admin, Owner and Manager</p></div>
          <button class="btn-secondary" id="printer-refresh">↻ Refresh Windows printers</button>
        </div>
        <div class="card" style="padding:14px 18px;margin-bottom:16px;border-left:4px solid var(--accent-primary);">
          <strong>Station setup</strong><p style="margin:4px 0 0;color:var(--text-muted);font-size:.85rem;">Choose a Windows-installed printer or a network ESC/POS printer for each station. Save changes before testing.</p>
        </div>
        <div id="printer-status" role="status" style="margin-bottom:12px;color:var(--text-muted);">${this._escape(this.status)}</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px;">
          ${stations.map(([id,label,description]) => {
            const s = this.config.stations[id];
            const windowsOptions = this.windowsPrinters.map(p => `<option value="${this._escape(p.name)}" ${s.windowsPrinterName === p.name ? 'selected' : ''}>${this._escape(p.name)}</option>`).join('');
            return `
              <article class="card" style="padding:18px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><h3 style="margin:0;">${label}</h3><label style="font-size:.82rem;"><input type="checkbox" data-field="enabled" data-station="${id}" ${s.enabled ? 'checked' : ''}> Enabled</label></div>
                <p style="margin:4px 0 14px;color:var(--text-muted);font-size:.82rem;">${description}</p>
                <label style="display:block;font-size:.82rem;margin-bottom:5px;">Connection type</label>
                <select data-field="transport" data-station="${id}" style="width:100%;margin-bottom:12px;padding:9px;">
                  <option value="network-escpos" ${s.transport === 'network-escpos' ? 'selected' : ''}>Network ESC/POS (TCP)</option>
                  <option value="windows" ${s.transport === 'windows' ? 'selected' : ''}>Windows installed printer</option>
                </select>
                <div data-network-fields="${id}" style="${s.transport === 'network-escpos' ? '' : 'display:none;'}">
                  <label style="display:block;font-size:.82rem;margin-bottom:5px;">Printer IP / Host</label>
                  <input data-field="host" data-station="${id}" value="${this._escape(s.host)}" placeholder="192.168.1.50" style="width:100%;padding:9px;margin-bottom:10px;">
                  <label style="display:block;font-size:.82rem;margin-bottom:5px;">TCP port</label>
                  <input data-field="port" data-station="${id}" type="number" min="1" max="65535" value="${s.port}" style="width:100%;padding:9px;margin-bottom:10px;">
                </div>
                <div data-windows-fields="${id}" style="${s.transport === 'windows' ? '' : 'display:none;'}">
                  <label style="display:block;font-size:.82rem;margin-bottom:5px;">Windows printer</label>
                  <select data-field="windowsPrinterName" data-station="${id}" style="width:100%;padding:9px;margin-bottom:10px;">
                    <option value="">Select a printer…</option>${windowsOptions}
                  </select>
                  <div style="font-size:.75rem;color:var(--text-muted);">${this.windowsPrinters.length} Windows printer(s) detected</div>
                </div>
                <label style="display:block;font-size:.82rem;margin-bottom:5px;">Paper width</label>
                <select data-field="paperWidth" data-station="${id}" style="width:100%;padding:9px;">
                  <option value="58" ${Number(s.paperWidth) === 58 ? 'selected' : ''}>58 mm</option>
                  <option value="80" ${Number(s.paperWidth) === 80 ? 'selected' : ''}>80 mm</option>
                </select>
                <button class="btn-secondary" data-test-station="${id}" style="margin-top:14px;width:100%;" ${s.transport === 'windows' && id === 'counter' ? 'disabled title="Windows counter test is not included in this release"' : ''}>Test printer</button>
              </article>`;
          }).join('')}
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:18px;"><button class="btn-primary" id="printer-save" style="padding:11px 22px;">Save printer settings</button></div>
      </section>`;
    this.root.querySelectorAll('[data-field="transport"]').forEach(el => el.addEventListener('change', () => {
      const id = el.dataset.station;
      this.root.querySelector('[data-network-fields="' + id + '"]').style.display = el.value === 'network-escpos' ? '' : 'none';
      this.root.querySelector('[data-windows-fields="' + id + '"]').style.display = el.value === 'windows' ? '' : 'none';
      const test = this.root.querySelector('[data-test-station="' + id + '"]');
      test.disabled = el.value === 'windows' && id === 'counter';
      test.title = test.disabled ? 'Windows counter test is not included in this release' : '';
    }));
    this.root.querySelector('#printer-refresh').addEventListener('click', () => this.refreshWindowsPrinters());
    this.root.querySelector('#printer-save').addEventListener('click', () => this.save());
    this.root.querySelectorAll('[data-test-station]').forEach(el => el.addEventListener('click', () => this.test(el.dataset.testStation)));
  }

  async refreshWindowsPrinters() {
    try {
      this.windowsPrinters = await window.anchorDesktop.getPrinters(this._roleId());
      this.status = 'Found ' + this.windowsPrinters.length + ' Windows printer(s).';
      this.renderContent();
    } catch (error) { this.setStatus(error.message, true); }
  }

  collect() {
    const next = JSON.parse(JSON.stringify(this.config));
    this.root.querySelectorAll('[data-field]').forEach(el => {
      const s = next.stations[el.dataset.station], field = el.dataset.field;
      if (field === 'enabled') s.enabled = el.checked;
      else if (field === 'port' || field === 'paperWidth') s[field] = Number(el.value);
      else s[field] = el.value;
    });
    return next;
  }

  async save() {
    try {
      this.config = await window.anchorDesktop.savePrinterConfig(this.collect(), this._roleId());
      this.status = 'Printer settings saved on this terminal.';
      this.renderContent();
      this.setStatus(this.status);
    } catch (error) { this.setStatus(error.message, true); }
  }

  async test(id) {
    const button = this.root && this.root.querySelector('[data-test-station="' + id + '"]');
    if (button) button.disabled = true;
    this.setStatus('Submitting ' + (id === 'kitchen' ? 'Kitchen KOT' : 'Bar BOT') + ' test ticket…');
    try {
      const current = this.collect();
      this.config = await window.anchorDesktop.savePrinterConfig(current, this._roleId());
      const result = await window.anchorDesktop.testPrinter(id, this._roleId());
      this.setStatus(result.printerName
        ? 'Windows accepted the test ticket for: ' + result.printerName + '. Check the printer output.'
        : 'Test ticket submitted to ' + result.host + ':' + result.port + ' (' + result.bytes + ' bytes).');
    } catch (error) {
      this.setStatus('Test failed: ' + (error && error.message ? error.message : String(error)), true);
    } finally {
      if (button && button.isConnected) button.disabled = false;
    }
  }

  setStatus(message, isError = false) {
    const el = this.root && this.root.querySelector('#printer-status');
    if (el) { el.textContent = message; el.style.color = isError ? 'var(--status-danger)' : 'var(--status-success)'; }
  }
}
