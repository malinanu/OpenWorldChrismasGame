-- Flying now costs a token too (one per flight), like a fight. New accounts start with 10 free
-- tokens to share between the Boxing Ring, the Sword Arena and the airfield. Existing balances are
-- left as they are: this changes only what a new account starts with.
ALTER TABLE users ALTER COLUMN tokens SET DEFAULT 10;

ALTER TABLE token_ledger MODIFY reason ENUM('signup', 'purchase', 'fight', 'flight', 'chargeback', 'admin') NOT NULL;
