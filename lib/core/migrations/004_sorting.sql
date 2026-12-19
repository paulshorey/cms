CREATE DOMAIN tree_order AS text CHECK (VALUE IN
 ('manual','manual-desc','name','name-desc','created','created-desc','modified','modified-desc'));
ALTER TABLE workspaces ADD COLUMN root_sort tree_order NOT NULL DEFAULT 'manual',
 ADD COLUMN sort_version bigint NOT NULL DEFAULT 1 CHECK(sort_version>0);
ALTER TABLE items ADD COLUMN child_sort tree_order, ADD COLUMN sort_date numeric;

-- Keep previous moves and imports in their current order, including archived
-- siblings. Only advance the clock where creation times tie or run backwards.
WITH ranked AS (
 SELECT id, workspace_id, parent_id,
 row_number() OVER (PARTITION BY workspace_id,parent_id ORDER BY sort_key,id) n,
 floor(extract(epoch FROM created_at)*1000) ms FROM items
), positioned AS (
 SELECT id,n+max(ms-n) OVER (PARTITION BY workspace_id,parent_id ORDER BY n) ms FROM ranked
)
UPDATE items i SET sort_date=p.ms FROM positioned p WHERE i.id=p.id;
-- Complete the deferred content checks before altering the populated table.
SET CONSTRAINTS item_content IMMEDIATE;
SET CONSTRAINTS item_content DEFERRED;
ALTER TABLE items ALTER COLUMN sort_date SET NOT NULL,
 ALTER COLUMN sort_date SET DEFAULT floor(extract(epoch FROM clock_timestamp())*1000);
CREATE INDEX ON items(workspace_id,parent_id,sort_date,id);
