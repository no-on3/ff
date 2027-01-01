// The tables the FIFO spike works on: FF's queues and queue_messages as its migrations make them, their indexes
// included, with what a FIFO queue adds, and the triggers: the two they have today, and another way to keep the size.

/** The tables and the indexes; `queue_groups` is there whichever way is measured, and only the way `rows` writes it. */
export const TABLES = `
  CREATE SEQUENCE queue_sequence;
  CREATE TABLE queues (id uuid PRIMARY KEY, size_bytes bigint NOT NULL DEFAULT 0);
  CREATE TABLE queue_messages (
    id bigserial PRIMARY KEY,
    queue_id uuid NOT NULL REFERENCES queues (id) ON DELETE CASCADE,
    function_id uuid,
    message_id uuid NOT NULL,
    body text NOT NULL,
    attributes jsonb,
    size_bytes integer NOT NULL,
    sent_at timestamptz NOT NULL DEFAULT now(),
    visible_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    receive_count integer NOT NULL DEFAULT 0,
    first_received_at timestamptz,
    message_group_id text,
    deduplication_id text,
    sequence_number bigint);
  CREATE INDEX ON queue_messages (visible_at) WHERE function_id IS NOT NULL;
  CREATE INDEX ON queue_messages (expires_at);
  CREATE UNIQUE INDEX ON queue_messages (queue_id, message_id);
  CREATE INDEX ON queue_messages (queue_id, visible_at, id);
  CREATE INDEX queue_messages_in_order ON queue_messages (queue_id, message_group_id, sequence_number) WHERE sequence_number IS NOT NULL;
  CREATE TABLE queue_groups (queue_id uuid NOT NULL, group_id text NOT NULL, free_at timestamptz NOT NULL, PRIMARY KEY (queue_id, group_id));
  CREATE INDEX queue_groups_free ON queue_groups (queue_id, free_at);
  CREATE TABLE queue_deduplications (
    queue_id uuid NOT NULL, scope text NOT NULL, deduplication_id text NOT NULL,
    message_id uuid NOT NULL, sequence_number bigint NOT NULL, ends_at timestamptz NOT NULL,
    PRIMARY KEY (queue_id, scope, deduplication_id));
  CREATE INDEX ON queue_deduplications (ends_at);`;

/**
 * `size` and `notify`, FF's triggers today, at each message written or deleted: the queue's size kept in the queue's
 * row, which every sender and every delete then waits for until the one before has committed; and its readers woken,
 * under a lock that PostgreSQL takes for the whole database at the commit. `slots`, another way for the size: sixteen
 * counters a queue, each connection adding to its own, once a statement, and the size their sum.
 */
export const TRIGGERS = {
  slots: `
    CREATE TABLE queue_sizes (queue_id uuid NOT NULL REFERENCES queues (id) ON DELETE CASCADE, slot smallint NOT NULL, bytes bigint NOT NULL, PRIMARY KEY (queue_id, slot));
    CREATE FUNCTION spike_queue_slots() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO queue_sizes AS s (queue_id, slot, bytes)
      SELECT queue_id, pg_backend_pid() % 16, CASE TG_OP WHEN 'INSERT' THEN sum(size_bytes) ELSE -sum(size_bytes) END
        FROM changed GROUP BY queue_id ORDER BY queue_id
      ON CONFLICT (queue_id, slot) DO UPDATE SET bytes = s.bytes + EXCLUDED.bytes;
      RETURN NULL;
    END $$;
    CREATE TRIGGER queue_messages_written AFTER INSERT ON queue_messages REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION spike_queue_slots();
    CREATE TRIGGER queue_messages_deleted AFTER DELETE ON queue_messages REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION spike_queue_slots();`,
  size: `
    CREATE FUNCTION spike_queue_size() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP IN ('DELETE', 'UPDATE') THEN
        UPDATE queues SET size_bytes = size_bytes - OLD.size_bytes WHERE id = OLD.queue_id;
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') THEN
        UPDATE queues SET size_bytes = size_bytes + NEW.size_bytes WHERE id = NEW.queue_id;
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER queue_messages_size AFTER INSERT OR DELETE ON queue_messages FOR EACH ROW EXECUTE FUNCTION spike_queue_size();`,
  notify: `
    CREATE FUNCTION spike_queue_notify() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_notify('spike_queue', NEW.queue_id::text);
      RETURN NULL;
    END $$;
    CREATE TRIGGER queue_messages_notify AFTER INSERT ON queue_messages FOR EACH ROW EXECUTE FUNCTION spike_queue_notify();`,
};
