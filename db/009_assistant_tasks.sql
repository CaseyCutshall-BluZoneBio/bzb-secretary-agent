-- =============================================================================
-- 009 · Assistant tasks: employees email Sarah requests, BZB AI does the work
--
-- Additive and idempotent (run after 001–008; running it twice is a no-op).
--
--   * tasks: one request from one employee ("turn these notes into a report",
--     "find the Meridian SOW"). Its own table and state machine, separate from
--     scheduling threads (D29). BZB AI does the work through the portal broker
--     (D28); the "Sarah · Tasks" workflow drives it (task_claim_due / task_report).
--   * task_files: what BZB AI produced (.docx, .pptx, …), kept so Sarah can
--     attach them. Inputs are not copied: they stay on the email in Sarah's
--     mailbox (messages.attachments holds their names and sizes).
--   * match_thread: replies to a task email (same conversation, or [A-123] in
--     the subject) match the task, kind 'task', before any thread.
--   * ingest_message: stores the attachment list (names, sizes; no content).
--   * load_context: adds the matched task and whether each employee has a
--     BZB AI key on file.
--   * apply_plan: plan.task creates / updates / moves a task; outbox items with
--     "task": true belong to it ({{TASK_ID}} in their payload is filled in).
--   * outbox_claim: items whose payload lists attachments get the file bytes.
--   * outbox_report: a delivered task email records its conversation (so the
--     employee's reply finds the task); a finished send closes the task; a
--     failed one hands it back to the employee.
--   * outbox_review: rejecting a task email (shadow mode) hands the task back.
--   * portal_bzbai_keys + portal_bzbai_key_*: each employee's BZB AI API key,
--     encrypted by the portal (same scheme as portal_tokens).
-- =============================================================================
SET search_path = sched, public;
SET client_min_messages = warning;

-- -----------------------------------------------------------------------------
-- tables
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tasks (
  id                       bigserial PRIMARY KEY,
  employee_id              int NOT NULL REFERENCES employees(id),
  parent_task_id           bigint REFERENCES tasks(id) ON DELETE SET NULL,
  source_message_id        bigint REFERENCES messages(id) ON DELETE SET NULL,
  type                     text NOT NULL,                  -- key into the assistant_task_types setting
  state                    text NOT NULL DEFAULT 'NEW' CHECK (state IN (
                             'NEW', 'ASKING', 'WORKING', 'DELIVERED', 'CONFIRM_SEND',
                             'SENDING', 'DONE', 'NEEDS_HUMAN', 'CANCELLED')),
  title                    text NOT NULL DEFAULT '',
  brief                    jsonb NOT NULL DEFAULT '{}',    -- the understood request (src/tasks.js)
  bzbai                    jsonb NOT NULL DEFAULT '{}',    -- chat_id, message id, task id, model, started_at, …
  round                    int  NOT NULL DEFAULT 1 CHECK (round >= 1),
  self_rounds              int  NOT NULL DEFAULT 0,        -- Sarah's own fix-up turns this round
  pending_instruction      text,                           -- edit to send to BZB AI on the next run
  recipients               jsonb NOT NULL DEFAULT '[]',    -- [{address, name, external}] for the send step
  result_text              text,                           -- text answer (find / answer / summary)
  approval_conversation_id text,                           -- conversation of Sarah's latest email about it
  run_at                   timestamptz,                    -- not before (null = now)
  deadline_at              timestamptz,                    -- give up on the current BZB AI run after this
  locked_until             timestamptz,                    -- claimed by a Tasks run until then
  ack_sent_at              timestamptz,
  delivered_at             timestamptz,
  reminded_at              timestamptz,
  needs_human_reason       text,
  closed_reason            text,
  plan_version             int  NOT NULL DEFAULT 0,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CHECK (state <> 'NEEDS_HUMAN' OR needs_human_reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS tasks_due_idx ON tasks (state, run_at) WHERE state IN ('NEW', 'WORKING', 'DELIVERED');
CREATE INDEX IF NOT EXISTS tasks_conversation_idx ON tasks (approval_conversation_id);
CREATE INDEX IF NOT EXISTS tasks_employee_idx ON tasks (employee_id, created_at);
DROP TRIGGER IF EXISTS tasks_touch ON tasks;
CREATE TRIGGER tasks_touch BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE IF NOT EXISTS task_events (
  id          bigserial PRIMARY KEY,
  task_id     bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_state  text,
  to_state    text NOT NULL,
  note        text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_events_task_idx ON task_events (task_id, at);

CREATE TABLE IF NOT EXISTS task_files (
  id            bigserial PRIMARY KEY,
  task_id       bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  round         int NOT NULL,
  name          text NOT NULL,
  content_type  text NOT NULL,
  bytes         bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 26214400),  -- 25 MB
  source_path   text,                                   -- where BZB AI wrote it
  role          text NOT NULL DEFAULT 'output' CHECK (role IN ('output', 'source')),  -- source = the .md behind a doc
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, round, name)
);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]';  -- [{id, name, content_type, size, inline}]
ALTER TABLE messages ADD COLUMN IF NOT EXISTS task_id bigint REFERENCES tasks(id) ON DELETE SET NULL;
ALTER TABLE outbox   ADD COLUMN IF NOT EXISTS task_id bigint REFERENCES tasks(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS outbox_task_idx ON outbox (task_id) WHERE task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS portal_bzbai_keys (
  employee_id  int PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  key_id       text NOT NULL,      -- which PORTAL_TOKEN_KEYS entry encrypted it
  iv           bytea NOT NULL,
  ciphertext   bytea NOT NULL,
  tag          bytea NOT NULL,
  hint         text NOT NULL,      -- last 4 characters, for "ends …1234"
  last_ok_at   timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS portal_bzbai_keys_touch ON portal_bzbai_keys;
CREATE TRIGGER portal_bzbai_keys_touch BEFORE UPDATE ON portal_bzbai_keys
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- -----------------------------------------------------------------------------
-- settings (existing values are kept)
-- -----------------------------------------------------------------------------
INSERT INTO settings (key, value, note) VALUES
  ('assistant_enabled', 'false',
   'Employees can email Sarah assistant requests (reports, decks, lookups). Needs the employee''s BZB AI key in the portal.'),
  ('bzbai_terminal_id', '""', 'Open WebUI terminal used for document work (Workspace → the bzb-docs-and-decks model''s terminal).'),
  ('bzbai_deadline_min', '20', 'Give up on one BZB AI run after this many minutes (the task goes back to the employee).'),
  ('bzbai_ack_after_min', '5', 'If BZB AI hasn''t finished after this many minutes, tell the employee once that it''s in progress.'),
  ('bzbai_max_self_rounds', '1', 'How many times Sarah may send BZB AI her own fixes before delivering.'),
  ('task_idle_close_days', '7', 'A delivered task nobody replied to closes after this many days.'),
  ('task_max_attachment_mb', '20', 'Total size of attachments Sarah will pass to BZB AI for one request.'),
  ('assistant_task_types', $json${
    "document": {
      "label": "Word document", "model": "bzb-docs-and-decks", "tools": ["sharepoint_search", "onedrive_search", "outlook_search"], "terminal": true,
      "output": "file", "ext": ["docx"], "source_ext": ["md"],
      "instruction": "Use the bzb-docx skill. Write the Markdown to {dir}/r{round}.md and build it so the Word file is {dir}/r{round}.docx."
    },
    "deck": {
      "label": "PowerPoint deck", "model": "bzb-docs-and-decks", "tools": ["sharepoint_search", "onedrive_search", "outlook_search"], "terminal": true,
      "output": "file", "ext": ["pptx"], "source_ext": ["md"],
      "instruction": "Use the bzb-pptx skill. Write the Markdown to {dir}/r{round}.md and build it so the deck is {dir}/r{round}.pptx."
    },
    "pdf": {
      "label": "PDF", "model": "bzb-docs-and-decks", "tools": ["sharepoint_search", "onedrive_search", "outlook_search"], "terminal": true,
      "output": "file", "ext": ["pdf"], "source_ext": ["md"],
      "instruction": "Use the bzb-docx skill (or bzb-pdf to convert an existing file). Write any Markdown to {dir}/r{round}.md and save the PDF as {dir}/r{round}.pdf."
    },
    "spreadsheet": {
      "label": "Excel spreadsheet", "model": "general-assistant", "tools": ["generate_xlsx_spreadsheets"], "terminal": false,
      "output": "file", "ext": ["xlsx"], "source_ext": [],
      "instruction": "Use the spreadsheet tool to build one Excel workbook."
    },
    "summary": {
      "label": "Summary", "model": "bzb-docs-and-decks", "tools": [], "terminal": true,
      "output": "text",
      "instruction": "Read the files and reply with the summary as plain text in your message. Do not build a file."
    },
    "find": {
      "label": "Find a document", "model": "general-assistant", "tools": ["sharepoint_search", "onedrive_search"], "terminal": false,
      "output": "text",
      "instruction": "Search SharePoint and OneDrive. Reply with the best matches: file name, where it is, last modified, and its link. Say plainly if nothing matches."
    },
    "answer": {
      "label": "Question", "model": "general-assistant", "tools": ["sharepoint_search", "onedrive_search", "outlook_search", "outlook_calendar"], "terminal": false,
      "output": "text",
      "instruction": "Answer from the company's documents and email. Name your sources with links. If you can't find it, say so; never guess."
    },
    "outlook_draft": {
      "label": "Outlook draft", "model": "general-assistant", "tools": ["outlook_search", "outlook_draft"], "terminal": false,
      "output": "action", "action_tool": "create_outlook_draft",
      "instruction": "Create the draft in my Outlook Drafts folder with exactly the recipients given. Never send it."
    }
  }$json$::jsonb,
   'Assistant request types: BZB AI model, tools, output (file | text | action) and the instruction added to the request.')
ON CONFLICT (key) DO NOTHING;

-- -----------------------------------------------------------------------------
-- ingest_message: + the attachment list (names and sizes; src/poller.js)
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('sched.ingest_message_v002(jsonb)') IS NULL THEN
    ALTER FUNCTION sched.ingest_message(jsonb) RENAME TO ingest_message_v002;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ingest_message(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  res jsonb := sched.ingest_message_v002(p);
BEGIN
  IF coalesce((res->>'inserted')::boolean, false) AND jsonb_typeof(p->'attachments') = 'array' THEN
    UPDATE sched.messages SET attachments = p->'attachments' WHERE id = (res->>'id')::bigint;
  END IF;
  RETURN res;
END $$;

-- -----------------------------------------------------------------------------
-- task state machine
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION task_check_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state NOT IN ('NEW', 'ASKING') THEN
      RAISE EXCEPTION 'tasks must start in NEW or ASKING, got %', NEW.state;
    END IF;
    INSERT INTO sched.task_events (task_id, from_state, to_state, note) VALUES (NEW.id, NULL, NEW.state, 'created');
    RETURN NEW;
  END IF;

  IF NEW.state = OLD.state THEN
    RETURN NEW;
  END IF;
  NEW.plan_version := OLD.plan_version + 1;

  ok := CASE OLD.state
    WHEN 'NEW'          THEN NEW.state IN ('WORKING', 'ASKING', 'NEEDS_HUMAN', 'CANCELLED')
    WHEN 'ASKING'       THEN NEW.state IN ('NEW', 'NEEDS_HUMAN', 'CANCELLED')
    WHEN 'WORKING'      THEN NEW.state IN ('DELIVERED', 'NEEDS_HUMAN', 'CANCELLED')
    WHEN 'DELIVERED'    THEN NEW.state IN ('WORKING', 'CONFIRM_SEND', 'SENDING', 'DONE', 'NEEDS_HUMAN', 'CANCELLED')
    WHEN 'CONFIRM_SEND' THEN NEW.state IN ('SENDING', 'WORKING', 'DELIVERED', 'NEEDS_HUMAN', 'CANCELLED')
    WHEN 'SENDING'      THEN NEW.state IN ('DONE', 'NEEDS_HUMAN')
    WHEN 'DONE'         THEN NEW.state IN ('WORKING', 'CONFIRM_SEND')
    WHEN 'NEEDS_HUMAN'  THEN NEW.state IN ('WORKING', 'DONE', 'CANCELLED')
    WHEN 'CANCELLED'    THEN false
  END;
  IF NOT ok THEN
    RAISE EXCEPTION 'illegal task transition % → % (task %)', OLD.state, NEW.state, OLD.id;
  END IF;

  INSERT INTO sched.task_events (task_id, from_state, to_state, note)
    VALUES (NEW.id, OLD.state, NEW.state,
            CASE NEW.state WHEN 'NEEDS_HUMAN' THEN NEW.needs_human_reason
                           WHEN 'CANCELLED'   THEN NEW.closed_reason
                           WHEN 'DONE'        THEN NEW.closed_reason END);
  RETURN NEW;
END $$;
-- INSERT runs AFTER (task_events references the new row); UPDATE runs BEFORE
-- (it bumps plan_version on the row being written).
DROP TRIGGER IF EXISTS tasks_transition ON tasks;
CREATE TRIGGER tasks_transition BEFORE UPDATE OF state ON tasks
  FOR EACH ROW EXECUTE FUNCTION task_check_transition();
DROP TRIGGER IF EXISTS tasks_created ON tasks;
CREATE TRIGGER tasks_created AFTER INSERT ON tasks
  FOR EACH ROW EXECUTE FUNCTION task_check_transition();

-- Everything the task engine and the processor need about one task (no file bytes).
CREATE OR REPLACE FUNCTION task_json(t tasks) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(t) || jsonb_build_object(
    'files', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'round', f.round, 'name', f.name,
                                                           'content_type', f.content_type, 'role', f.role,
                                                           'size', octet_length(f.bytes), 'source_path', f.source_path)
                                        ORDER BY f.round, f.id), '[]')
                FROM sched.task_files f WHERE f.task_id = t.id))
$$;

-- -----------------------------------------------------------------------------
-- match_thread: a task email's conversation or [A-123] token wins
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION match_task(m messages) RETURNS bigint LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_id  bigint;
  v_tok text;
BEGIN
  IF m.conversation_id IS NOT NULL THEN
    SELECT t.id INTO v_id FROM sched.tasks t
     WHERE t.approval_conversation_id = m.conversation_id
     ORDER BY t.id DESC LIMIT 1;
    IF FOUND THEN RETURN v_id; END IF;
  END IF;
  v_tok := substring(coalesce(m.subject, '') FROM '\[A-(\d+)\]');
  IF v_tok IS NOT NULL THEN
    SELECT t.id INTO v_id FROM sched.tasks t WHERE t.id = v_tok::bigint;
    IF FOUND THEN RETURN v_id; END IF;
  END IF;
  RETURN NULL;
END $$;

DO $$
BEGIN
  IF to_regprocedure('sched.match_thread_v002(sched.messages)') IS NULL THEN
    ALTER FUNCTION sched.match_thread(sched.messages) RENAME TO match_thread_v002;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION match_thread(m messages, OUT thread_id bigint, OUT match_kind text)
LANGUAGE plpgsql AS $$
BEGIN
  IF sched.match_task(m) IS NOT NULL THEN
    thread_id := NULL;
    match_kind := 'task';
    RETURN;
  END IF;
  SELECT x.thread_id, x.match_kind INTO thread_id, match_kind FROM sched.match_thread_v002(m) x;
END $$;

-- -----------------------------------------------------------------------------
-- load_context: + task, + employees[].bzbai_ready
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('sched.load_context_v006(jsonb)') IS NULL THEN
    ALTER FUNCTION sched.load_context(jsonb) RENAME TO load_context_v006;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION load_context(p_event jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  res  jsonb := sched.load_context_v006(p_event);
  m    sched.messages;
  t    sched.tasks;
  v_id bigint;
BEGIN
  IF coalesce((res->>'skip')::boolean, false) THEN
    RETURN res;
  END IF;
  res := res || jsonb_build_object('employees',
    (SELECT coalesce(jsonb_agg(to_jsonb(e) || jsonb_build_object(
              'bzbai_ready', EXISTS (SELECT 1 FROM sched.portal_bzbai_keys k WHERE k.employee_id = e.id))
            ORDER BY e.id), '[]')
       FROM sched.employees e));
  IF res->>'match_kind' = 'task' THEN
    SELECT * INTO m FROM sched.messages WHERE id = (p_event->>'message_id')::bigint;
    v_id := sched.match_task(m);
    SELECT * INTO t FROM sched.tasks WHERE id = v_id;
    IF FOUND THEN
      UPDATE sched.messages SET task_id = t.id WHERE id = m.id;
      res := res || jsonb_build_object('task', sched.task_json(t));
    END IF;
  ELSE
    res := res || jsonb_build_object('task', NULL);
  END IF;
  RETURN res;
END $$;

-- -----------------------------------------------------------------------------
-- apply_plan: + plan.task
--
-- "task": {
--   "id": 7 | null,
--   "create": {employee_id, type, title, brief{}, source_message_id, parent_task_id,
--              state: "NEW" | "ASKING", run_at} | null,
--   "set": {title, brief, bzbai (merged), round, self_rounds, pending_instruction (null clears),
--           recipients, result_text, deadline_at, run_at, needs_human_reason, closed_reason,
--           ack_sent, delivered, reminded (true → now()), unlock (true → locked_until = null)},
--   "transitions": ["WORKING"],
--   "expected_plan_version": 3
-- }
-- Outbox items with "task": true get task_id, and {{TASK_ID}} in their payload.
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('sched.apply_plan_v007(jsonb)') IS NULL THEN
    ALTER FUNCTION sched.apply_plan(jsonb) RENAME TO apply_plan_v007;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION apply_plan(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  pt      jsonb := p->'task';
  v_task  bigint := nullif(pt->>'id', '')::bigint;
  v_cre   jsonb := pt->'create';
  s       jsonb := coalesce(pt->'set', '{}'::jsonb);
  v_ver   int;
  v_state text;
  res     jsonb;
  r       jsonb;
  v_ob    bigint;
BEGIN
  IF pt IS NULL OR jsonb_typeof(pt) <> 'object' THEN
    RETURN sched.apply_plan_v007(p);
  END IF;

  IF v_cre IS NOT NULL AND jsonb_typeof(v_cre) = 'object' THEN
    INSERT INTO sched.tasks (employee_id, type, title, brief, source_message_id, parent_task_id, state, run_at)
    VALUES ((v_cre->>'employee_id')::int, v_cre->>'type', coalesce(v_cre->>'title', ''),
            coalesce(v_cre->'brief', '{}'), nullif(v_cre->>'source_message_id', '')::bigint,
            nullif(v_cre->>'parent_task_id', '')::bigint, coalesce(v_cre->>'state', 'NEW'),
            nullif(v_cre->>'run_at', '')::timestamptz)
    RETURNING id INTO v_task;
  ELSIF v_task IS NOT NULL THEN
    SELECT plan_version INTO v_ver FROM sched.tasks WHERE id = v_task FOR UPDATE;
    IF pt ? 'expected_plan_version' AND (pt->>'expected_plan_version')::int <> v_ver THEN
      IF nullif(p->>'message_id', '') IS NOT NULL THEN
        UPDATE sched.messages SET processing_started_at = NULL
         WHERE id = (p->>'message_id')::bigint AND processed_at IS NULL;
      END IF;
      RETURN jsonb_build_object('stale', true, 'task_id', v_task, 'expected', pt->'expected_plan_version', 'actual', v_ver);
    END IF;
    UPDATE sched.tasks SET plan_version = plan_version + 1 WHERE id = v_task;
  END IF;

  IF v_task IS NOT NULL AND s <> '{}'::jsonb THEN
    UPDATE sched.tasks SET
      title               = coalesce(s->>'title', title),
      brief               = coalesce(s->'brief', brief),
      bzbai               = CASE WHEN jsonb_typeof(s->'bzbai') = 'object' THEN bzbai || (s->'bzbai')
                                 WHEN s ? 'bzbai' AND jsonb_typeof(s->'bzbai') = 'null' THEN '{}'::jsonb
                                 ELSE bzbai END,
      round               = coalesce((s->>'round')::int, round),
      self_rounds         = coalesce((s->>'self_rounds')::int, self_rounds),
      pending_instruction = CASE WHEN s ? 'pending_instruction' THEN s->>'pending_instruction' ELSE pending_instruction END,
      recipients          = coalesce(s->'recipients', recipients),
      result_text         = CASE WHEN s ? 'result_text' THEN s->>'result_text' ELSE result_text END,
      deadline_at         = CASE WHEN s ? 'deadline_at' THEN nullif(s->>'deadline_at', '')::timestamptz ELSE deadline_at END,
      run_at              = CASE WHEN s ? 'run_at' THEN nullif(s->>'run_at', '')::timestamptz ELSE run_at END,
      needs_human_reason  = CASE WHEN s ? 'needs_human_reason' THEN s->>'needs_human_reason' ELSE needs_human_reason END,
      closed_reason       = CASE WHEN s ? 'closed_reason' THEN s->>'closed_reason' ELSE closed_reason END,
      ack_sent_at         = CASE WHEN coalesce((s->>'ack_sent')::boolean, false) THEN now() ELSE ack_sent_at END,
      delivered_at        = CASE WHEN coalesce((s->>'delivered')::boolean, false) THEN now() ELSE delivered_at END,
      reminded_at         = CASE WHEN coalesce((s->>'reminded')::boolean, false) THEN now() ELSE reminded_at END,
      locked_until        = CASE WHEN coalesce((s->>'unlock')::boolean, false) THEN NULL ELSE locked_until END
    WHERE id = v_task;
  END IF;

  FOR v_state IN SELECT jsonb_array_elements_text(coalesce(pt->'transitions', '[]'::jsonb)) LOOP
    UPDATE sched.tasks SET state = v_state WHERE id = v_task;
  END LOOP;

  res := sched.apply_plan_v007(p);
  IF coalesce((res->>'stale')::boolean, false) THEN
    -- the thread half was stale: undo the task half too
    RAISE EXCEPTION 'stale thread in a task plan (thread %)', res->>'thread_id';
  END IF;

  IF v_task IS NOT NULL THEN
    FOR r IN SELECT * FROM jsonb_array_elements(coalesce(p->'outbox', '[]'::jsonb)) LOOP
      IF coalesce((r->>'task')::boolean, false) AND r ? 'ref' THEN
        v_ob := (res->'outbox_ids'->>(r->>'ref'))::bigint;
        UPDATE sched.outbox
           SET task_id = v_task,
               payload = replace(payload::text, '{{TASK_ID}}', v_task::text)::jsonb
         WHERE id = v_ob;
      END IF;
    END LOOP;
    IF nullif(p->>'message_id', '') IS NOT NULL THEN
      UPDATE sched.messages SET task_id = v_task WHERE id = (p->>'message_id')::bigint;
    END IF;
  END IF;

  RETURN res || jsonb_build_object('task_id', v_task);
END $$;

-- -----------------------------------------------------------------------------
-- Task engine: claim → (n8n: broker, model) → apply_plan / task_store_file
-- -----------------------------------------------------------------------------
-- Due work, each claimed for 5 minutes:
--   start   NEW tasks (run_at reached)
--   poll    WORKING tasks
--   remind  DELIVERED tasks that are waiting for "send it" and were never reminded
-- Idle DELIVERED tasks close here first.
CREATE OR REPLACE FUNCTION task_claim_due(p_limit int DEFAULT 5) RETURNS SETOF jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_mode   text := sched.setting_text('mode');
  v_idle   int  := coalesce(sched.setting_int('task_idle_close_days'), 7);
  v_remind int  := coalesce(sched.setting_int('vic_reminder_after_hours'), 24);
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

  FOR t IN
    WITH due AS (
      SELECT x.id FROM sched.tasks x
       WHERE (x.locked_until IS NULL OR x.locked_until < now())
         AND (   (x.state = 'NEW' AND (x.run_at IS NULL OR x.run_at <= now()))
              OR  x.state = 'WORKING'
              OR (x.state = 'DELIVERED' AND x.reminded_at IS NULL
                  AND coalesce((x.brief->>'send_after_approval')::boolean, false)
                  AND x.delivered_at < now() - make_interval(hours => v_remind)))
         -- nothing still on its way out for this task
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
    v_why := CASE t.state WHEN 'NEW' THEN 'start' WHEN 'WORKING' THEN 'poll' ELSE 'remind' END;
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
      -- the employee's replies on this task so far (oldest first), for edits and context
      'replies', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', coalesce(x.event_at, x.created_at),
                                                               'body', left(x.body_text, 3000)) ORDER BY x.id), '[]')
                    FROM sched.messages x WHERE x.task_id = t.id AND x.direction = 'in' AND x.id IS DISTINCT FROM m.id),
      'settings', (SELECT jsonb_object_agg(key, value) FROM sched.settings WHERE key NOT LIKE 'lease:%'));
  END LOOP;
END $$;

-- A file BZB AI produced. Same round + name again replaces it.
-- p = {task_id, round, name, content_type, content_base64, source_path, role}
CREATE OR REPLACE FUNCTION task_store_file(p jsonb) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO sched.task_files (task_id, round, name, content_type, bytes, source_path, role)
  VALUES ((p->>'task_id')::bigint, (p->>'round')::int, p->>'name', coalesce(p->>'content_type', 'application/octet-stream'),
          decode(p->>'content_base64', 'base64'), p->>'source_path', coalesce(p->>'role', 'output'))
  ON CONFLICT (task_id, round, name) DO UPDATE
     SET bytes = EXCLUDED.bytes, content_type = EXCLUDED.content_type,
         source_path = EXCLUDED.source_path, role = EXCLUDED.role, created_at = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- The Tasks workflow's database calls (src/tasks.js, kind "sql"):
--   {"op":"store_file", task_id, round, name, content_type, content_base64, source_path, role} → {id}
--   {"op":"file_b64", file_id} → {name, content_type, content_base64}
CREATE OR REPLACE FUNCTION task_exec(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  f sched.task_files;
BEGIN
  IF p->>'op' = 'store_file' THEN
    RETURN jsonb_build_object('id', sched.task_store_file(p));
  ELSIF p->>'op' = 'file_b64' THEN
    SELECT * INTO f FROM sched.task_files WHERE id = (p->>'file_id')::bigint;
    IF NOT FOUND THEN RETURN jsonb_build_object('error', 'no such file'); END IF;
    RETURN jsonb_build_object('name', f.name, 'content_type', f.content_type, 'content_base64', encode(f.bytes, 'base64'));
  END IF;
  RAISE EXCEPTION 'task_exec: unknown op %', p->>'op';
END $$;

-- A Tasks run crashed on this task. After 3 in a row it goes back to the
-- employee and Casey is alerted; before that it's retried when the claim expires.
CREATE OR REPLACE FUNCTION task_error(p jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  t     sched.tasks;
  v_n   int;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN RETURN NULL; END IF;
  SELECT * INTO t FROM sched.tasks WHERE id = (p->>'task_id')::bigint FOR UPDATE;
  IF NOT FOUND OR t.state NOT IN ('NEW', 'WORKING', 'DELIVERED') THEN RETURN NULL; END IF;
  v_n := coalesce((t.bzbai->>'errors')::int, 0) + 1;
  UPDATE sched.tasks SET bzbai = bzbai || jsonb_build_object('errors', v_n, 'last_error', left(p->>'error', 500))
   WHERE id = t.id;
  IF v_n >= 3 AND t.state IN ('NEW', 'WORKING') THEN
    UPDATE sched.tasks SET needs_human_reason = 'Sarah hit an error three times: ' || left(p->>'error', 300) WHERE id = t.id;
    UPDATE sched.tasks SET state = 'NEEDS_HUMAN', locked_until = NULL WHERE id = t.id;
    PERFORM sched.enqueue_alert(NULL, format('Task #%s failed', t.id), format(E'Task #%s (%s) failed 3 times.\nLast error: %s', t.id, t.type, p->>'error'));
    INSERT INTO sched.outbox (task_id, kind, purpose, payload, status)
    SELECT t.id, 'new_mail', 'task_notice', jsonb_build_object(
             'to', jsonb_build_array(jsonb_build_object('address', sched.employee_address(e), 'name', e.display_name)),
             'cc', '[]'::jsonb, 'bcc', '[]'::jsonb,
             'subject', format('Needs you: %s [A-%s]', coalesce(nullif(t.title, ''), 'your request'), t.id),
             'body_text', format(E'Hi %s,\n\nSomething went wrong on my side while working on "%s", and I''ve stopped. Casey has been told.\n\nSarah', e.first_name, t.title),
             'body_html', format('<div style="font-family:Calibri,Arial,sans-serif;font-size:11pt">Hi %s,<br><br>Something went wrong on my side while working on "%s", and I''ve stopped. Casey has been told.<br><br>Sarah</div>',
                                 sched.html_escape(e.first_name), sched.html_escape(t.title))),
           sched.initial_outbox_status()
      FROM sched.employees e WHERE e.id = t.employee_id;
  END IF;
  RETURN jsonb_build_object('errors', v_n);
END $$;

-- The .md behind a document, as text (for Sarah's own review).
CREATE OR REPLACE FUNCTION task_file_text(p_file_id bigint) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT convert_from(bytes, 'UTF8') FROM sched.task_files WHERE id = p_file_id
$$;

-- -----------------------------------------------------------------------------
-- outbox: attachments in, task bookkeeping out
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regprocedure('sched.outbox_claim_v004(integer)') IS NULL THEN
    ALTER FUNCTION sched.outbox_claim(integer) RENAME TO outbox_claim_v004;
  END IF;
  IF to_regprocedure('sched.outbox_report_v005(jsonb)') IS NULL THEN
    ALTER FUNCTION sched.outbox_report(jsonb) RENAME TO outbox_report_v005;
  END IF;
END $$;

-- payload.attachments = [{"task_file_id": 12}] → item.attachments = [{name, content_type, content_base64, size}]
CREATE OR REPLACE FUNCTION outbox_claim(p_limit int DEFAULT 10) RETURNS SETOF jsonb LANGUAGE plpgsql AS $$
DECLARE
  i jsonb;
BEGIN
  FOR i IN SELECT * FROM sched.outbox_claim_v004(p_limit) LOOP
    IF jsonb_typeof(i->'payload'->'attachments') = 'array' AND jsonb_array_length(i->'payload'->'attachments') > 0 THEN
      i := i || jsonb_build_object('attachments', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('name', f.name, 'content_type', f.content_type,
                                                     'size', octet_length(f.bytes),
                                                     'content_base64', encode(f.bytes, 'base64')) ORDER BY a.n), '[]')
          FROM jsonb_array_elements(i->'payload'->'attachments') WITH ORDINALITY a(x, n)
          JOIN sched.task_files f ON f.id = (a.x->>'task_file_id')::bigint));
    END IF;
    RETURN NEXT i;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION outbox_report(r jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  o    sched.outbox;
  t    sched.tasks;
  res  jsonb;
  v_st sched.outbox_status;
BEGIN
  SELECT * INTO o FROM sched.outbox WHERE id = (r->>'id')::bigint;
  res := sched.outbox_report_v005(r);
  IF o.id IS NULL OR o.task_id IS NULL OR o.status <> 'executing' THEN
    RETURN res;
  END IF;

  SELECT status INTO v_st FROM sched.outbox WHERE id = o.id;
  SELECT * INTO t FROM sched.tasks WHERE id = o.task_id FOR UPDATE;

  IF v_st = 'done' THEN
    UPDATE sched.messages SET task_id = o.task_id
     WHERE direction = 'out' AND task_id IS NULL
       AND graph_message_id = coalesce(r->>'draft_graph_id', o.draft_graph_id);
    -- Emails to the employee about the task: their reply must find it.
    IF o.purpose IN ('task_delivery', 'task_question', 'task_confirm_send', 'task_reminder', 'task_ack')
       AND r->'result' ? 'conversation_id' THEN
      UPDATE sched.tasks SET approval_conversation_id = r->'result'->>'conversation_id' WHERE id = t.id;
    END IF;
    IF o.purpose = 'task_send' AND t.state = 'SENDING' THEN
      UPDATE sched.tasks SET closed_reason = 'sent' WHERE id = t.id;
      UPDATE sched.tasks SET state = 'DONE' WHERE id = t.id;
    END IF;
  ELSIF v_st IN ('failed', 'cancelled') AND t.state NOT IN ('DONE', 'CANCELLED', 'NEEDS_HUMAN') THEN
    UPDATE sched.tasks SET needs_human_reason = format('email %s (%s) could not be sent', o.id, o.purpose)
     WHERE id = t.id;
    IF t.state IN ('SENDING', 'WORKING', 'DELIVERED', 'CONFIRM_SEND', 'NEW') THEN
      UPDATE sched.tasks SET state = 'NEEDS_HUMAN' WHERE id = t.id;
    END IF;
  END IF;
  RETURN res;
END $$;

-- Shadow review of a task email: rejecting it hands the task back to the
-- employee (it has no thread to escalate).
DO $$
BEGIN
  IF to_regprocedure('sched.outbox_review_v002(bigint,text,text)') IS NULL THEN
    ALTER FUNCTION sched.outbox_review(bigint, text, text) RENAME TO outbox_review_v002;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION outbox_review(p_id bigint, p_token text, p_action text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  o   sched.outbox;
  res jsonb;
  t   sched.tasks;
BEGIN
  SELECT * INTO o FROM sched.outbox WHERE id = p_id;
  res := sched.outbox_review_v002(p_id, p_token, p_action);
  IF o.task_id IS NULL OR p_action <> 'reject' OR NOT coalesce((res->>'ok')::boolean, false) THEN
    RETURN res;
  END IF;
  SELECT * INTO t FROM sched.tasks WHERE id = o.task_id FOR UPDATE;
  IF t.state NOT IN ('DONE', 'CANCELLED', 'NEEDS_HUMAN') THEN
    UPDATE sched.tasks SET needs_human_reason = format('Casey held back the email (%s) in review', o.purpose), locked_until = NULL
     WHERE id = t.id;
    UPDATE sched.tasks SET state = 'NEEDS_HUMAN' WHERE id = t.id;
  END IF;
  RETURN jsonb_build_object('ok', true,
    'message', format('Rejected #%s. Task #%s is handed back to the employee (NEEDS_HUMAN); tell them why. The draft is still in Sarah''s Drafts; delete it there.', o.id, t.id));
END $$;

-- -----------------------------------------------------------------------------
-- Portal: the employee's BZB AI key (encrypted by the portal; base64 in and out)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION portal_bzbai_key_get(p_employee_id int) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT jsonb_build_object('key_id', key_id, 'iv', encode(iv, 'base64'),
                            'ciphertext', encode(ciphertext, 'base64'), 'tag', encode(tag, 'base64'))
    FROM sched.portal_bzbai_keys WHERE employee_id = p_employee_id
$$;

-- What the settings page may show: never the key itself.
CREATE OR REPLACE FUNCTION portal_bzbai_key_info(p_employee_id int) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT jsonb_build_object('hint', hint, 'set_at', created_at, 'updated_at', updated_at,
                            'last_ok_at', last_ok_at, 'last_error', last_error)
    FROM sched.portal_bzbai_keys WHERE employee_id = p_employee_id
$$;

CREATE OR REPLACE FUNCTION portal_bzbai_key_put(p_employee_id int, p jsonb) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
  INSERT INTO sched.portal_bzbai_keys (employee_id, key_id, iv, ciphertext, tag, hint, last_ok_at)
  VALUES (p_employee_id, p->>'key_id', decode(p->>'iv', 'base64'), decode(p->>'ciphertext', 'base64'),
          decode(p->>'tag', 'base64'), coalesce(p->>'hint', ''), nullif(p->>'last_ok_at', '')::timestamptz)
  ON CONFLICT (employee_id) DO UPDATE
     SET key_id = EXCLUDED.key_id, iv = EXCLUDED.iv, ciphertext = EXCLUDED.ciphertext, tag = EXCLUDED.tag,
         hint = CASE WHEN p ? 'hint' THEN EXCLUDED.hint ELSE sched.portal_bzbai_keys.hint END,
         last_ok_at = coalesce(EXCLUDED.last_ok_at, sched.portal_bzbai_keys.last_ok_at),
         last_error = CASE WHEN p ? 'hint' THEN NULL ELSE sched.portal_bzbai_keys.last_error END
$$;

CREATE OR REPLACE FUNCTION portal_bzbai_key_delete(p_employee_id int) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
  DELETE FROM sched.portal_bzbai_keys WHERE employee_id = p_employee_id
$$;

CREATE OR REPLACE FUNCTION portal_bzbai_key_ids() RETURNS SETOF int LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT employee_id FROM sched.portal_bzbai_keys ORDER BY employee_id
$$;

-- A BZB AI call with the key worked (p_error null) or was refused (401/403).
CREATE OR REPLACE FUNCTION portal_bzbai_key_status(p_employee_id int, p_error text) RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE sched.portal_bzbai_keys
     SET last_ok_at = CASE WHEN p_error IS NULL THEN now() ELSE last_ok_at END,
         last_error = p_error
   WHERE employee_id = p_employee_id
$$;

-- -----------------------------------------------------------------------------
-- Pin search_path on every function (new ones included), then grants.
-- -----------------------------------------------------------------------------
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
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'sched' AND p.proname LIKE 'portal\_%' AND p.prosecdef
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sched_portal') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO sched_portal', f.sig);
    END IF;
  END LOOP;
END $$;

INSERT INTO schema_migrations (version) VALUES ('009_assistant_tasks') ON CONFLICT DO NOTHING;
