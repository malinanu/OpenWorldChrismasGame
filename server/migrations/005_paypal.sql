-- Token packs can also be paid through PayPal (in US dollars). The provider says who took the payment;
-- PayPal's own order and capture ids are kept for look-ups, refunds and support.
ALTER TABLE payments ADD COLUMN provider VARCHAR(16) NOT NULL DEFAULT 'payhere' AFTER user_id;
ALTER TABLE payments ADD COLUMN provider_order_id VARCHAR(64) NULL AFTER provider;
ALTER TABLE payments ADD COLUMN capture_id VARCHAR(64) NULL AFTER provider_order_id;
CREATE UNIQUE INDEX uq_payments_provider_order ON payments (provider, provider_order_id);
CREATE INDEX ix_payments_capture ON payments (capture_id);
