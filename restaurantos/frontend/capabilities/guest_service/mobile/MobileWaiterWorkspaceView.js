/**
 * Mobile waiter presentation layer.
 * Reuses the established waiter workspace services and screen renderers while
 * providing a dedicated compact shell and touch-first bottom navigation.
 */
import { WaiterWorkspaceView } from '../ui/WaiterWorkspaceView.js';

export class MobileWaiterWorkspaceView extends WaiterWorkspaceView {
  updateWorkspaceShell(waiterName, waiterId, tenantId, session) {
    const readyItems = this.getReadyItems(tenantId);
    const readyTablesCount = this.getReadyTablesCount(tenantId);
    const mySessions = this.getMyActiveSessions(waiterId, tenantId);
    const tabs = [
      ['floor', '🪑', 'Floor'],
      ['my_tables', '🍽️', 'Sessions'],
      ['service', '🔔', 'Updates'],
      ['menu', '📋', 'Menu'],
      ['attendance', '🕒', 'Shift']
    ];

    this.rootMount.innerHTML = `
      <section class="waiter-mobile-app" aria-label="Waiter mobile workspace">
        <header class="waiter-mobile-header">
          <div class="waiter-mobile-brand">
            <span aria-hidden="true">🍽️</span>
            <div>
              <strong>Anchor Service</strong>
              <small>${waiterName} · Active shift</small>
            </div>
          </div>
          <div class="waiter-mobile-status">
            <span>${mySessions.length} active</span>
            ${readyTablesCount ? `<button type="button" id="btn-ready-alert" aria-label="${readyTablesCount} tables have ready items">🔔 ${readyTablesCount} ready</button>` : ''}
            <button type="button" id="btn-waiter-lock" aria-label="Lock terminal">🔒</button>
          </div>
        </header>
        <main id="waiter-content-mount" class="waiter-mobile-content" tabindex="-1"></main>
        <nav class="waiter-mobile-nav" aria-label="Waiter navigation">
          ${tabs.map(([view, icon, label]) => `
            <button type="button" class="waiter-nav-btn ${this.activeSubView === view ? 'active' : ''}" data-view="${view}" aria-current="${this.activeSubView === view ? 'page' : 'false'}">
              <span aria-hidden="true">${icon}</span><small>${label}</small>
              ${view === 'my_tables' && mySessions.length ? `<b>${mySessions.length}</b>` : ''}
              ${view === 'service' && readyTablesCount ? `<b>${readyTablesCount}</b>` : ''}
            </button>`).join('')}
        </nav>
      </section>
    `;

    this.bindShellEvents(waiterName, waiterId, tenantId, session);
    const readyButton = this.rootMount.querySelector('#btn-ready-alert');
    if (readyButton) {
      readyButton.addEventListener('click', () => {
        this.activeSubView = 'service';
        this.selectedTableSessionId = null;
        this.updateWorkspaceShell(waiterName, waiterId, tenantId, session);
      });
    }
    this.mountActiveSubView(waiterName, waiterId, tenantId, session);
  }
}
