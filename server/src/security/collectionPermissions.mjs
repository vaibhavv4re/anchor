import { normalizeRoleId } from "../../../businessos/platform/authorization/roleCatalog.js";

const ALL_ROLES = Object.freeze([
  "role-superadmin",
  "role-admin",
  "role-owner",
  "role-manager",
  "role-ca",
  "role-chef",
  "role-bartender",
  "role-inventory",
  "role-cashier",
  "role-waiter",
  "role-retail-manager"
]);

const ADMIN_ROLES = Object.freeze(["role-superadmin", "role-admin", "role-owner"]);
const MANAGER_ROLES = Object.freeze([...ADMIN_ROLES, "role-manager"]);
const INVENTORY_ROLES = Object.freeze([...MANAGER_ROLES, "role-inventory"]);
const FINANCE_READ_ROLES = Object.freeze([...MANAGER_ROLES, "role-cashier", "role-ca"]);
const FLOOR_ROLES = Object.freeze([...MANAGER_ROLES, "role-waiter", "role-cashier"]);
const PRODUCTION_ROLES = Object.freeze([...MANAGER_ROLES, "role-chef", "role-bartender"]);

/**
 * Central RBAC permission registry for generic `/api/collections/:name` endpoints.
 * Unknown collections and unknown HTTP methods are rejected by default.
 */
export const COLLECTION_PERMISSIONS = Object.freeze({
  // Reference & catalog collections (broad read, restricted write)
  kitchen_menu_items: { read: ALL_ROLES, create: PRODUCTION_ROLES, update: PRODUCTION_ROLES, delete: ADMIN_ROLES, sensitive: true },
  dining_areas: { read: ALL_ROLES, create: ADMIN_ROLES, update: ADMIN_ROLES, delete: ADMIN_ROLES, sensitive: true },
  tables_master: { read: ALL_ROLES, create: ADMIN_ROLES, update: MANAGER_ROLES, delete: ADMIN_ROLES, sensitive: true },
  tax_configurations: { read: ALL_ROLES, create: ADMIN_ROLES, update: ADMIN_ROLES, delete: ADMIN_ROLES, sensitive: true },
  // Offers & Promotions: every role reads the timeline; admin/owner/superadmin and manager author.
  offers: { read: ALL_ROLES, create: MANAGER_ROLES, update: MANAGER_ROLES, delete: MANAGER_ROLES, sensitive: true },
  inventory_categories: { read: ALL_ROLES, create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: false },
  inventory_uoms: { read: ALL_ROLES, create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: false },
  storage_locations: { read: ALL_ROLES, create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },

  // Floor runtime state
  table_runtime_states: { read: ALL_ROLES, create: FLOOR_ROLES, update: FLOOR_ROLES, delete: MANAGER_ROLES, sensitive: false },

  // Cancellation & prepared-item holds
  cancellation_requests: {
    read: ALL_ROLES,
    create: FLOOR_ROLES,
    update: Object.freeze([...PRODUCTION_ROLES, "role-cashier"]),
    delete: ADMIN_ROLES,
    sensitive: true
  },
  prepared_item_holds: {
    read: Object.freeze([...PRODUCTION_ROLES, "role-waiter", "role-cashier"]),
    create: PRODUCTION_ROLES,
    update: Object.freeze([...PRODUCTION_ROLES, "role-waiter"]),
    delete: ADMIN_ROLES,
    sensitive: true
  },
  disposition_policies: {
    read: Object.freeze([...PRODUCTION_ROLES, "role-waiter", "role-cashier"]),
    create: MANAGER_ROLES,
    update: MANAGER_ROLES,
    delete: ADMIN_ROLES,
    sensitive: true
  },

  // Inventory & procurement
  inventory: {
    read: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-retail-manager", "role-cashier", "role-ca"]),
    create: INVENTORY_ROLES,
    update: INVENTORY_ROLES,
    delete: ADMIN_ROLES,
    sensitive: true
  },
  recipes: {
    read: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-ca"]),
    create: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender"]),
    update: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender"]),
    delete: ADMIN_ROLES,
    sensitive: true
  },
  recipe_ingredients: {
    read: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-ca"]),
    create: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender"]),
    update: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender"]),
    delete: ADMIN_ROLES,
    sensitive: true
  },
  stock_balances: {
    read: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-retail-manager", "role-cashier", "role-ca"]),
    create: INVENTORY_ROLES,
    update: INVENTORY_ROLES,
    delete: ADMIN_ROLES,
    sensitive: true
  },
  stock_transactions: {
    read: Object.freeze([...INVENTORY_ROLES, "role-ca", "role-retail-manager"]),
    create: INVENTORY_ROLES,
    update: ADMIN_ROLES,
    delete: ADMIN_ROLES,
    sensitive: true
  },
  stock_adjustments: { read: INVENTORY_ROLES, create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  stock_transfers: { read: INVENTORY_ROLES, create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  stock_issues: { read: INVENTORY_ROLES, create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  stock_counts: { read: INVENTORY_ROLES, create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  production_batches: {
    read: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender"]),
    create: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender"]),
    update: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender"]),
    delete: ADMIN_ROLES,
    sensitive: true
  },
  inventory_requests: {
    read: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-retail-manager"]),
    create: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-retail-manager"]),
    update: INVENTORY_ROLES,
    delete: ADMIN_ROLES,
    sensitive: true
  },
  stock_requisitions: {
    read: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-retail-manager"]),
    create: Object.freeze([...INVENTORY_ROLES, "role-chef", "role-bartender", "role-retail-manager"]),
    update: INVENTORY_ROLES,
    delete: ADMIN_ROLES,
    sensitive: true
  },
  suppliers: { read: Object.freeze([...INVENTORY_ROLES, "role-ca"]), create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  supplier_catalog: { read: Object.freeze([...INVENTORY_ROLES, "role-ca"]), create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  purchase_orders: { read: Object.freeze([...INVENTORY_ROLES, "role-ca"]), create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  goods_receipt_notes: { read: Object.freeze([...INVENTORY_ROLES, "role-ca"]), create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  supplier_invoices: { read: Object.freeze([...INVENTORY_ROLES, "role-ca", "role-cashier"]), create: INVENTORY_ROLES, update: INVENTORY_ROLES, delete: ADMIN_ROLES, sensitive: true },
  supplier_payments: { read: Object.freeze([...INVENTORY_ROLES, "role-ca", "role-cashier"]), create: Object.freeze([...MANAGER_ROLES, "role-cashier"]), update: MANAGER_ROLES, delete: ADMIN_ROLES, sensitive: true },

  // Retail
  retail_products: {
    read: Object.freeze([...INVENTORY_ROLES, "role-retail-manager", "role-cashier", "role-ca"]),
    create: Object.freeze([...INVENTORY_ROLES, "role-retail-manager"]),
    update: Object.freeze([...INVENTORY_ROLES, "role-retail-manager"]),
    delete: ADMIN_ROLES,
    sensitive: true
  },
  retail_categories: {
    read: Object.freeze([...INVENTORY_ROLES, "role-retail-manager", "role-cashier", "role-ca"]),
    create: Object.freeze([...INVENTORY_ROLES, "role-retail-manager"]),
    update: Object.freeze([...INVENTORY_ROLES, "role-retail-manager"]),
    delete: ADMIN_ROLES,
    sensitive: false
  },
  retail_sales: {
    read: Object.freeze([...FINANCE_READ_ROLES, "role-retail-manager"]),
    create: Object.freeze([...MANAGER_ROLES, "role-retail-manager", "role-cashier"]),
    update: Object.freeze([...MANAGER_ROLES, "role-retail-manager", "role-cashier"]),
    delete: ADMIN_ROLES,
    sensitive: true
  },

  // Finance & cash-drawer
  expenses: { read: FINANCE_READ_ROLES, create: Object.freeze([...MANAGER_ROLES, "role-cashier"]), update: MANAGER_ROLES, delete: ADMIN_ROLES, sensitive: true },
  shift_registers: { read: FINANCE_READ_ROLES, create: Object.freeze([...MANAGER_ROLES, "role-cashier"]), update: Object.freeze([...MANAGER_ROLES, "role-cashier"]), delete: ADMIN_ROLES, sensitive: true },
  invoice_corrections: { read: FINANCE_READ_ROLES, create: MANAGER_ROLES, update: MANAGER_ROLES, delete: ADMIN_ROLES, sensitive: true },
  commercial_waivers: { read: FINANCE_READ_ROLES, create: MANAGER_ROLES, update: MANAGER_ROLES, delete: ADMIN_ROLES, sensitive: true },

  // HR & System
  attendance: { read: MANAGER_ROLES, create: MANAGER_ROLES, update: MANAGER_ROLES, delete: ADMIN_ROLES, sensitive: true },
  devices: { read: MANAGER_ROLES, create: ADMIN_ROLES, update: ADMIN_ROLES, delete: ADMIN_ROLES, sensitive: true },
  system_config: { read: MANAGER_ROLES, create: ADMIN_ROLES, update: ADMIN_ROLES, delete: ADMIN_ROLES, sensitive: true }
});

export function methodToCollectionAction(method) {
  switch (String(method || "").toUpperCase()) {
    case "GET": return "read";
    case "POST": return "create";
    case "PATCH":
    case "PUT": return "update";
    case "DELETE": return "delete";
    default: return null;
  }
}

export function canAccessCollection(roleId, collectionName, method) {
  const action = methodToCollectionAction(method);
  if (!action) {
    return { allowed: false, action: null, sensitive: false, reason: "METHOD_NOT_ALLOWED" };
  }
  const policy = COLLECTION_PERMISSIONS[collectionName];
  if (!policy) {
    return { allowed: false, action, sensitive: false, reason: "COLLECTION_POLICY_MISSING" };
  }
  const normalizedRole = normalizeRoleId(roleId);
  const allowedRoles = policy[action];
  const allowed = Array.isArray(allowedRoles) && allowedRoles.includes(normalizedRole);
  return {
    allowed,
    action,
    sensitive: Boolean(policy.sensitive),
    role: normalizedRole,
    reason: allowed ? null : "FORBIDDEN"
  };
}


/** Retail can post only sale-driven stock consumption at its own location. */
export function isRetailSaleConsumption(body = {}) {
  const transactionType = String(body.transactionType || body.transaction_type || body.txnType || body.txn_type || "").toUpperCase();
  const referenceType = String(body.referenceType || body.reference_type || "").toUpperCase();
  const locationCode = String(body.locationCode || body.location_code || "").toUpperCase();
  const itemCode = String(body.itemCode || body.item_code || "").trim();
  const referenceId = String(body.referenceId || body.reference_id || "").trim();
  const operationId = String(body.operationId || body.operation_id || "").trim();
  const correlationId = String(body.correlationId || body.correlation_id || "").trim();
  const quantity = Number(body.quantity ?? body.quantityDelta ?? body.quantity_delta);
  return transactionType === "SALE_CONSUMPTION" &&
    referenceType === "RETAIL_SALE" &&
    locationCode === "LOC-RETAIL" &&
    itemCode.length > 0 && referenceId.length > 0 &&
    operationId.length > 0 && correlationId.length > 0 &&
    Number.isFinite(quantity) && quantity < 0 &&
    String(body.status || "POSTED").toUpperCase() === "POSTED";
}

/** Retail balance projection writes are confined to LOC-RETAIL and a single item. */
export function isRetailLocationBalance(body = {}) {
  const locationCode = String(body.locationCode || body.location_code || "").toUpperCase();
  const itemCode = String(body.itemCode || body.item_code || "").trim();
  const quantity = Number(body.quantity ?? body.currentStock ?? body.current_stock);
  return locationCode === "LOC-RETAIL" && itemCode.length > 0 && Number.isFinite(quantity);
}
