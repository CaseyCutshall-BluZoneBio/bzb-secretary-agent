-- =============================================================================
-- 010 · Assistant tasks: one BZB AI run at a time; more time per run
--
-- Idempotent (run after 001–009; running it twice is a no-op).
--
-- BZB AI's local model answers one request at a time. Two of Sarah's tasks
-- running together each got half the model, and both ran out of time (live,
-- 1 Dec 2026). Now:
--   * task_claim_due starts a run (a NEW task, or an edit round on a WORKING
--     task with no run yet) only when no other task has a run going, oldest
--     first. Runs in progress are always polled.
--   * a task left waiting returns once with why = 'queued' after
--     bzbai_ack_after_min, so Sarah can tell the employee it's in the queue.
--   * bzbai_deadline_min goes from 20 to 60; bzbai_wrapup_min (15) is the
--     extra time BZB AI gets, after the deadline, to write up what it has.
-- =============================================================================
SET search_path = sched, public;
SET client_min_messages = warning;

UPDATE settings SET value = '60',
       note = 'Minutes one BZB AI run may take. Then Sarah stops it, keeps any file it finished, or asks it to write up what it has (bzbai_wrapup_min).'
 WHERE key = 'bzbai_deadline_min' AND (value #>> '{}')::int < 60;

INSERT INTO settings (key, value, note) VALUES
  ('bzbai_wrapup_min', '15', 'After the deadline, minutes BZB AI gets to write up what it already found before the task goes back to the employee.')
ON CONFLICT (key) DO NOTHING;

-- A run is going: the task is WORKING, a BZB AI message was started and isn't done.
CREATE OR REPLACE FUNCTION task_run_live(t sched.tasks) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT t.state = 'WORKING' AND coalesce(t.bzbai->>'message_id', '') <> ''
     AND coalesce((t.bzbai->>'done')::boolean, false) = false
$$;

-- Waiting to start a run: NEW and due, or WORKING with no run yet (an edit round).
CREATE OR REPLACE FUNCTION task_run_waiting(t sched.tasks) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT (t.state = 'NEW' AND (t.run_at IS NULL OR t.run_at <= now()))
      OR (t.state = 'WORKING' AND coalesce(t.bzbai->>'message_id', '') = '')
$$;

CREATE OR REPLACE FUNCTION task_claim_due(p_limit int DEFAULT 5) RETURNS SETOF jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_mode   text := sched.setting_text('mode');
  v_idle   int  := coalesce(sched.setting_int('task_idle_close_days'), 7);
  v_remind int  := coalesce(sched.setting_int('vic_reminder_after_hours'), 24);
  v_ack    int  := coalesce(sched.setting_int('bzbai_ack_after_min'), 5);
  v_next   bigint;
  t        sched.tasks;
  e        sched.employees;
  m        sched.messages;
  v_why    text;
BEGIN
  IF v_mode NOT IN ('shadow', 'live') THEN
    RETURN;
  END IF;

  UPDATE sched.tasks SET closed_reason = 'no reply after delivery'
   WHERE state = 'DELIVERED' AND delivered_at < now() - make_interval(days => v_idle);
  UPDATE sched.tasks SET state = 'DONE'
   WHERE state = 'DELIVERED' AND delivered_at < now() - make_interval(days => v_idle);

  -- The one task allowed to start a run now: the oldest waiting one, and only
  -- when no run is going and no other waiting task is mid-start (claimed).
  IF NOT EXISTS (SELECT 1 FROM sched.tasks x WHERE sched.task_run_live(x))
     AND NOT EXISTS (SELECT 1 FROM sched.tasks x WHERE sched.task_run_waiting(x) AND x.locked_until > now()) THEN
    SELECT x.id INTO v_next FROM sched.tasks x
     WHERE sched.task_run_waiting(x)
       AND NOT EXISTS (SELECT 1 FROM sched.outbox o WHERE o.task_id = x.id
                        AND o.status IN ('pending', 'executing', 'awaiting_approval', 'approved'))
     ORDER BY x.id LIMIT 1;
  END IF;

  FOR t IN
    WITH due AS (
      SELECT x.id FROM sched.tasks x
       WHERE (x.locked_until IS NULL OR x.locked_until < now())
         AND (   x.id = v_next
              OR sched.task_run_live(x)
              -- waiting its turn: tell the employee once
              OR (sched.task_run_waiting(x) AND x.ack_sent_at IS NULL
                  AND x.created_at < now() - make_interval(mins => v_ack))
              OR (x.state = 'DELIVERED' AND x.reminded_at IS NULL
                  AND coalesce((x.brief->>'send_after_approval')::boolean, false)
                  AND x.delivered_at < now() - make_interval(hours => v_remind)))
         AND NOT EXISTS (SELECT 1 FROM sched.outbox o WHERE o.task_id = x.id
                          AND o.status IN ('pending', 'executing', 'awaiting_approval', 'approved'))
       ORDER BY x.id
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE sched.tasks x SET locked_until = now() + interval '5 minutes'
      FROM due WHERE x.id = due.id
    RETURNING x.*
  LOOP
    v_why := CASE
      WHEN t.id = v_next AND t.state = 'NEW' THEN 'start'
      WHEN t.id = v_next THEN 'poll'
      WHEN sched.task_run_live(t) THEN 'poll'
      WHEN sched.task_run_waiting(t) THEN 'queued'
      ELSE 'remind' END;
    SELECT * INTO e FROM sched.employees WHERE id = t.employee_id;
    SELECT * INTO m FROM sched.messages WHERE id = t.source_message_id;
    RETURN NEXT jsonb_build_object(
      'why', v_why,
      'now', now(),
      'task', sched.task_json(t),
      'employee', jsonb_build_object('id', e.id, 'upn', e.upn, 'mail', e.mail, 'display_name', e.display_name,
                                     'first_name', e.first_name, 'timezone', e.timezone, 'paused', e.paused,
                                     'signature_title', e.signature_title, 'calendar_auth', e.calendar_auth,
                                     'calendar_connected_at', e.calendar_connected_at, 'needs_reconnect', e.needs_reconnect,
                                     'bzbai_ready', EXISTS (SELECT 1 FROM sched.portal_bzbai_keys k WHERE k.employee_id = e.id)),
      'source', CASE WHEN m.id IS NULL THEN NULL ELSE jsonb_build_object(
                  'id', m.id, 'graph_message_id', m.graph_message_id, 'conversation_id', m.conversation_id,
                  'subject', m.subject, 'body_text', m.body_text, 'from_address', m.from_address,
                  'to_addresses', m.to_addresses, 'cc_addresses', m.cc_addresses,
                  'recipient_names', m.recipient_names, 'attachments', m.attachments) END,
      'parent', (SELECT sched.task_json(p) FROM sched.tasks p WHERE p.id = t.parent_task_id),
      'replies', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', coalesce(x.event_at, x.created_at),
                                                               'body', left(x.body_text, 3000)) ORDER BY x.id), '[]')
                    FROM sched.messages x WHERE x.task_id = t.id AND x.direction = 'in' AND x.id IS DISTINCT FROM m.id),
      'settings', (SELECT jsonb_object_agg(key, value) FROM sched.settings WHERE key NOT LIKE 'lease:%'));
  END LOOP;
END $$;

DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'sched' AND p.prokind = 'f'
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = sched, public', f.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
  END LOOP;
END $$;

INSERT INTO schema_migrations (version) VALUES ('010_task_queue') ON CONFLICT DO NOTHING;
