import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const captain = readFileSync(new URL("../captain/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../captain/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../captain/styles.css", import.meta.url), "utf8");

test("Captain recognizes settled cashier sessions and exposes close/free actions", () => {
  assert.match(captain, /PAYMENT_RECEIVED.*PAID.*SETTLED.*PAYMENT_SETTLED.*SETTLEMENT_COMPLETE/s);
  assert.match(captain, /clearPaidBtn\.textContent = "✓ Close & Free Table"/);
  assert.match(captain, /closePaidBtn|rbd-close-paid/);
  assert.match(html, /id="rbd-close-paid"/);
  assert.match(captain, /closeSessionAndReturnFloor\("Payment settled\. Table is now free\."/);
});

test("Captain exposes a safe free-table action for empty sessions", () => {
  assert.match(captain, /closeEmptyBtn\.hidden = activeItems > 0 \|\| isLocked/);
  assert.match(captain, /rbd-free-empty/);
  assert.match(html, /id="rbd-free-empty"/);
  assert.match(captain, /closeSessionAndReturnFloor\("Empty table session closed\. Table is now free\."/);
});

test("Item notes can be edited above the draft drawer without closing it", () => {
  assert.match(captain, /data-drawer-note/);
  assert.match(captain, /if \(!\$\("draft-order-drawer"\)\.hidden\) renderDraftDrawer\(\)/);
  assert.match(css, /#note-modal\s*\{\s*z-index:\s*70/s);
});

test("Landscape footer uses the panel surface instead of a separate dark bar", () => {
  assert.match(css, /\.cart-footer\s*\{[^}]*background:\s*var\(--surface\)/s);
  assert.match(css, /\.cart-footer\s*\{[^}]*background:\s*var\(--surface-2\)/s);
});

test("Successful order submission retries only the table refresh", () => {
  assert.match(captain, /retrying:[\s\S]*await refreshAll\(\)/);
  assert.match(captain, /Order placed successfully\. Table view could not refresh/);
});


test("Captain renderer never writes to removed draft peek elements", () => {
  assert.doesNotMatch(captain, /\$\(["']draft-count-peek["']\)\.textContent/);
  assert.doesNotMatch(captain, /\$\(["']draft-total-peek["']\)\.textContent/);
});


test("Empty table footer presents only the free-table action", () => {
  assert.match(captain, /sendBtn\.hidden = isPaidClearing \|\| activeItems === 0/);
  assert.match(css, /#btn-close-empty:not\(\[hidden\]\)/);
});


test("Settled and empty floor cards offer one-confirmation direct table closure", () => {
  // Floor cards close settled sessions with a single explicit confirmation.
  // Empty sessions intentionally open the choice dialog rather than closing
  // directly, so staff can choose to continue or free the table.
  assert.match(captain, /async function closeFloorSession\(table, sess\)/);
  assert.match(captain, /window\.confirm\(tableLabel \+ " is already settled\. Close the table and make it available\?"\)/);
  assert.match(captain, /if \(stage === "PAID_CLEARING"\)\s*\{\s*closeFloorSession\(table, sess\)/);
  assert.match(captain, /if \(activeItems === 0\)\s*\{\s*openEmptySessionChoice\(table, sess\)/);
  assert.match(captain, /data-session="\$\{esc\(sess\?\.id \|\| ""\)\}"/);
});

test("Captain draft drawer supports removing individual lines and clearing all unsent items", () => {
  assert.match(captain, /data-drawer-remove=/);
  assert.match(captain, /data-drawer-clear/);
  assert.match(captain, /Clear all unsent draft items\?/);
  assert.match(captain, /state\.draft = state\.draft\.filter\(\(d\) => d\.key !== remove\.dataset\.drawerRemove\)/);
});

test("Captain order footer is compact and does not create a dark landscape obstruction", () => {
  assert.match(css, /\.cart-footer\s*\{[^}]*max-height:\s*min\(21vh, 142px\)/s);
  assert.match(css, /background:\s*var\(--surface\) !important/);
  assert.match(css, /max-height:\s*116px/);
});
