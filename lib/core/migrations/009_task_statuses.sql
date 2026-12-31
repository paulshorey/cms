-- Built-in statuses remain implicit. Custom labels outlive their last assignment.
CREATE TABLE workspace_task_statuses (
  workspace_id uuid REFERENCES workspaces,
  label text NOT NULL CHECK (
    char_length(label) BETWEEN 1 AND 64 AND label = btrim(label)
    AND lower(label) NOT IN ('open', 'done', 'no task')
  ),
  PRIMARY KEY (workspace_id, label)
);

-- Commands, bulk restores and guest imports all write items in the workspace
-- transaction. Register the label before assignment, rolling back both together.
CREATE FUNCTION register_task_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR OLD.task_status IS DISTINCT FROM NEW.task_status THEN
    INSERT INTO workspace_task_statuses(workspace_id, label)
    VALUES (NEW.workspace_id, NEW.task_status)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE items DROP CONSTRAINT items_task_status_check;
CREATE TRIGGER register_task_status BEFORE INSERT OR UPDATE OF task_status ON items
  FOR EACH ROW WHEN (NEW.task_status NOT IN ('open', 'done'))
  EXECUTE FUNCTION register_task_status();
