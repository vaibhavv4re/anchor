-- Phase 7 (007): Align operational session, order, and ticket IDs with TEXT domain IDs
-- (e.g. sess_..., ord_..., UUIDs) so frontend-generated IDs persist without 22P02 UUID errors.

ALTER TABLE anchor_local_orders DROP CONSTRAINT IF EXISTS anchor_local_orders_session_id_fkey;
ALTER TABLE anchor_local_bill_revisions DROP CONSTRAINT IF EXISTS anchor_local_bill_revisions_session_id_fkey;
ALTER TABLE anchor_local_invoices DROP CONSTRAINT IF EXISTS anchor_local_invoices_session_id_fkey;
ALTER TABLE anchor_local_payments DROP CONSTRAINT IF EXISTS anchor_local_payments_session_id_fkey;
ALTER TABLE anchor_local_session_audit_logs DROP CONSTRAINT IF EXISTS anchor_local_session_audit_logs_session_id_fkey;
ALTER TABLE anchor_local_cancellation_requests DROP CONSTRAINT IF EXISTS anchor_local_cancellation_requests_session_id_fkey;
ALTER TABLE anchor_local_tickets DROP CONSTRAINT IF EXISTS anchor_local_tickets_order_id_fkey;
ALTER TABLE anchor_local_cancellation_requests DROP CONSTRAINT IF EXISTS anchor_local_cancellation_requests_order_id_fkey;
ALTER TABLE anchor_local_cancellation_requests DROP CONSTRAINT IF EXISTS anchor_local_cancellation_requests_ticket_id_fkey;

ALTER TABLE anchor_local_table_sessions ALTER COLUMN id TYPE TEXT USING id::text;
ALTER TABLE anchor_local_orders ALTER COLUMN id TYPE TEXT USING id::text;
ALTER TABLE anchor_local_orders ALTER COLUMN session_id TYPE TEXT USING session_id::text;
ALTER TABLE anchor_local_tickets ALTER COLUMN id TYPE TEXT USING id::text;
ALTER TABLE anchor_local_tickets ALTER COLUMN order_id TYPE TEXT USING order_id::text;
ALTER TABLE anchor_local_bill_revisions ALTER COLUMN session_id TYPE TEXT USING session_id::text;
ALTER TABLE anchor_local_invoices ALTER COLUMN session_id TYPE TEXT USING session_id::text;
ALTER TABLE anchor_local_payments ALTER COLUMN session_id TYPE TEXT USING session_id::text;
ALTER TABLE anchor_local_session_audit_logs ALTER COLUMN session_id TYPE TEXT USING session_id::text;
ALTER TABLE anchor_local_cancellation_requests ALTER COLUMN session_id TYPE TEXT USING session_id::text;
ALTER TABLE anchor_local_cancellation_requests ALTER COLUMN order_id TYPE TEXT USING order_id::text;
ALTER TABLE anchor_local_cancellation_requests ALTER COLUMN ticket_id TYPE TEXT USING ticket_id::text;
ALTER TABLE anchor_local_prepared_item_holds ALTER COLUMN source_session_id TYPE TEXT USING source_session_id::text;
ALTER TABLE anchor_local_prepared_item_holds ALTER COLUMN source_order_id TYPE TEXT USING source_order_id::text;
ALTER TABLE anchor_local_prepared_item_holds ALTER COLUMN source_ticket_id TYPE TEXT USING source_ticket_id::text;

ALTER TABLE anchor_local_orders ADD CONSTRAINT anchor_local_orders_session_id_fkey FOREIGN KEY (session_id) REFERENCES anchor_local_table_sessions(id);
ALTER TABLE anchor_local_bill_revisions ADD CONSTRAINT anchor_local_bill_revisions_session_id_fkey FOREIGN KEY (session_id) REFERENCES anchor_local_table_sessions(id);
ALTER TABLE anchor_local_invoices ADD CONSTRAINT anchor_local_invoices_session_id_fkey FOREIGN KEY (session_id) REFERENCES anchor_local_table_sessions(id);
ALTER TABLE anchor_local_payments ADD CONSTRAINT anchor_local_payments_session_id_fkey FOREIGN KEY (session_id) REFERENCES anchor_local_table_sessions(id);
ALTER TABLE anchor_local_session_audit_logs ADD CONSTRAINT anchor_local_session_audit_logs_session_id_fkey FOREIGN KEY (session_id) REFERENCES anchor_local_table_sessions(id);
ALTER TABLE anchor_local_cancellation_requests ADD CONSTRAINT anchor_local_cancellation_requests_session_id_fkey FOREIGN KEY (session_id) REFERENCES anchor_local_table_sessions(id);
ALTER TABLE anchor_local_tickets ADD CONSTRAINT anchor_local_tickets_order_id_fkey FOREIGN KEY (order_id) REFERENCES anchor_local_orders(id);
ALTER TABLE anchor_local_cancellation_requests ADD CONSTRAINT anchor_local_cancellation_requests_order_id_fkey FOREIGN KEY (order_id) REFERENCES anchor_local_orders(id);
ALTER TABLE anchor_local_cancellation_requests ADD CONSTRAINT anchor_local_cancellation_requests_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES anchor_local_tickets(id);
