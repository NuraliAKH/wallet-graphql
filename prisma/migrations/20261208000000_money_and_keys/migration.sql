-- Convert transactions.amount from DOUBLE PRECISION to NUMERIC(18,2) and require positive amounts
ALTER TABLE "transactions"
  ALTER COLUMN "amount" TYPE NUMERIC(18,2) USING ROUND("amount"::numeric, 2);

ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_amount_positive_check" CHECK ("amount" > 0);

-- Advance SERIAL sequences past explicit IDs inserted by seed migrations
SELECT setval(
  pg_get_serial_sequence('users', 'id'),
  COALESCE((SELECT MAX("id") FROM "users"), 1),
  EXISTS (SELECT 1 FROM "users")
);

SELECT setval(
  pg_get_serial_sequence('accounts', 'id'),
  COALESCE((SELECT MAX("id") FROM "accounts"), 1),
  EXISTS (SELECT 1 FROM "accounts")
);

SELECT setval(
  pg_get_serial_sequence('transactions', 'id'),
  COALESCE((SELECT MAX("id") FROM "transactions"), 1),
  EXISTS (SELECT 1 FROM "transactions")
);

-- Add nullable unique idempotency_key to transactions
ALTER TABLE "transactions"
  ADD COLUMN "idempotency_key" TEXT;

CREATE UNIQUE INDEX "transactions_idempotency_key_key"
  ON "transactions"("idempotency_key");

-- Add lookup indexes
CREATE INDEX IF NOT EXISTS "transactions_account_from_idx"
  ON "transactions"("account_from");

CREATE INDEX IF NOT EXISTS "transactions_account_to_idx"
  ON "transactions"("account_to");

CREATE INDEX IF NOT EXISTS "transactions_parent_id_idx"
  ON "transactions"("parent_id");

CREATE INDEX IF NOT EXISTS "users_name_idx"
  ON "users"("name");
