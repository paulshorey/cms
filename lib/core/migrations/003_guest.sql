ALTER TABLE transfer_jobs ADD COLUMN guest boolean NOT NULL DEFAULT false;

-- One successful claim across all actors and attempts for this device workspace.
-- Only a digest of the device's random secret ever reaches a durable record.
CREATE TABLE guest_claims (
 secret_digest text PRIMARY KEY CHECK (secret_digest ~ '^[0-9a-f]{64}$'),
 actor uuid NOT NULL,
 operation uuid NOT NULL,
 source_revision bigint NOT NULL CHECK(source_revision>0),
 UNIQUE(actor,operation),
 FOREIGN KEY(actor,operation) REFERENCES transfer_receipts(actor,operation)
);
