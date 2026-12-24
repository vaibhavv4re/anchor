// Explicit replication manifest for local anchor_lan -> Supabase cloud replica.
// Excludes authentication secrets, device credentials, sessions, and local sync/realtime infra.

export const EXCLUDED_FROM_REPLICATION = [
  "anchor_local_sessions",
  "anchor_local_device_sessions",
  "anchor_local_print_agents",
  "anchor_idempotency_keys",
  "anchor_local_sync_state",
  "anchor_local_sync_outbox",
  "anchor_local_realtime_events",
  "anchor_schema_migrations"
];

export const SYNC_TABLES = [
  {
    "table": "anchor_audit_events",
    "pk": [
      "id"
    ],
    "cursorCol": null,
    "omitCols": []
  },
  {
    "table": "anchor_local_attendance",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_bill_revisions",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_cancellation_requests",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_cash_registers",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_commercial_waivers",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_devices",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_dining_areas",
    "pk": [
      "id"
    ],
    "cursorCol": null,
    "omitCols": []
  },
  {
    "table": "anchor_local_disposition_policies",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_goods_receipt_notes",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_inventory",
    "pk": [
      "uuid"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_inventory_categories",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_inventory_requests",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_inventory_uoms",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_invoice_corrections",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_invoice_sequences",
    "pk": [
      "tenant_id",
      "financial_year",
      "prefix"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_invoices",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_menu_items",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_offers",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_operational_records",
    "pk": [
      "tenant_id",
      "collection",
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_orders",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_payment_allocations",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_payments",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_prepared_item_holds",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_print_jobs",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_printers",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_purchase_orders",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_recipe_ingredients",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_recipes",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_register_transactions",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_retail_categories",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_retail_products",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_retail_sales",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_roles",
    "pk": [
      "tenant_id",
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_session_audit_logs",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_settlements",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_shift_registers",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_staff",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": [
      "pin_hash"
    ]
  },
  {
    "table": "anchor_local_stock_adjustments",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_stock_balances",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_stock_counts",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_stock_issues",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_stock_operations",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_stock_transactions",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_stock_transfers",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_storage_locations",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_suppliers",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_system_config",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_table_sessions",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_tables",
    "pk": [
      "id"
    ],
    "cursorCol": null,
    "omitCols": []
  },
  {
    "table": "anchor_local_tax_audit_log",
    "pk": [
      "id"
    ],
    "cursorCol": "created_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_tax_configurations",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_tenants",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_local_tickets",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  },
  {
    "table": "anchor_print_jobs",
    "pk": [
      "id"
    ],
    "cursorCol": "updated_at",
    "omitCols": []
  }
];

export const SYNC_TABLE_MAP = new Map(SYNC_TABLES.map((entry) => [entry.table, entry]));
