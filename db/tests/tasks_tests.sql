-- =============================================================================
-- Assistant task tests (db/009_assistant_tasks.sql). One transaction, rolled
-- back; every line should start with PASS.
-- =============================================================================
BEGIN;
SET search_path = sched, public;
SET client_min_messages = warning;

CREATE TEMP TABLE results (n serial, line text);
CREATE FUNCTION pg_temp.ok(label text, cond boolean, detail text DEFAULT '') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO results (line) VALUES (CASE WHEN coalesce(cond, false) THEN 'PASS ' || label ELSE 'FAIL ' || label || ' ' || coalesce(detail, '') END);
END $$;
CREATE FUNCTION pg_temp.raises(label text, sql text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE sql;
    PERFORM pg_temp.ok(label, false, 'no error');
  EXCEPTION WHEN others THEN
    PERFORM pg_temp.ok(label, true);
  END;
END $$;

UPDATE settings SET value = '"shadow"' WHERE key = 'mode';
UPDATE employees SET enrolled = false WHERE id <> (SELECT min(id) FROM employees);
UPDATE employees SET upn = 'vic@bluzonebio.com', calendar_auth = 'app' WHERE id = (SELECT min(id) FROM employees);
CREATE TEMP TABLE ids AS SELECT (SELECT min(id) FROM employees) AS emp;

SELECT pg_temp.ok('009: recorded', EXISTS (SELECT 1 FROM schema_migrations WHERE version = '009_assistant_tasks'));
SELECT pg_temp.ok('009: task types seeded', (SELECT value ? 'document' AND value ? 'outlook_draft' FROM settings WHERE key = 'assistant_task_types'));
SELECT pg_temp.ok('009: off by default', (SELECT value = 'false'::jsonb FROM settings WHERE key = 'assistant_enabled'));

-- The request email (with an attachment)
INSERT INTO messages (direction, internet_message_id, graph_message_id, conversation_id, from_address, to_addresses,
                      subject, body_text, event_at, attachments)
VALUES ('in', '<req1@bzb>', 'G-REQ1', 'CONV-REQ1', 'vic@bluzonebio.com', ARRAY['sarah@bluzonebio.com'],
        'Meridian notes', 'Sarah, make a report from these notes and send it to everyone who was there.', now(),
        '[{"id":"AT1","name":"notes.docx","content_type":"application/vnd.openxmlformats-officedocument.wordprocessingml.document","size":2048,"inline":false}]');
ALTER TABLE ids ADD COLUMN req bigint;
UPDATE ids SET req = (SELECT id FROM messages WHERE internet_message_id = '<req1@bzb>');

-- A brand-new request matches nothing
SELECT pg_temp.ok('match: new request has no task',
  (SELECT match_kind IS NULL FROM match_thread((SELECT m FROM messages m WHERE id = (SELECT req FROM ids)))));

-- Processor creates the task + an ack in one plan
SELECT pg_temp.ok('apply_plan: creates the task', (apply_plan(jsonb_build_object(
  'message_id', (SELECT req FROM ids),
  'message', jsonb_build_object('disposition', 'assistant_request'),
  'task', jsonb_build_object('create', jsonb_build_object(
      'employee_id', (SELECT emp FROM ids), 'type', 'document', 'title', 'Meridian meeting report',
      'brief', '{"request":"report from notes","send_after_approval":true}'::jsonb,
      'source_message_id', (SELECT req FROM ids))),
  'outbox', jsonb_build_array(jsonb_build_object('ref', 'a1', 'kind', 'new_mail', 'purpose', 'task_ack', 'task', true,
      'payload', jsonb_build_object('to', '[{"address":"vic@bluzonebio.com","name":"Vic"}]'::jsonb,
                                    'subject', 'Meridian meeting report [A-{{TASK_ID}}]', 'body_text', 'On it.')))))->>'task_id') IS NOT NULL);
ALTER TABLE ids ADD COLUMN task bigint;
UPDATE ids SET task = (SELECT id FROM tasks ORDER BY id DESC LIMIT 1);

SELECT pg_temp.ok('task: NEW', (SELECT state = 'NEW' FROM tasks WHERE id = (SELECT task FROM ids)));
SELECT pg_temp.ok('task: event logged', EXISTS (SELECT 1 FROM task_events WHERE task_id = (SELECT task FROM ids) AND to_state = 'NEW'));
SELECT pg_temp.ok('message: linked + closed', (SELECT task_id = (SELECT task FROM ids) AND processed_at IS NOT NULL
                                                 AND disposition = 'assistant_request' FROM messages WHERE id = (SELECT req FROM ids)));
SELECT pg_temp.ok('outbox: task id + token filled',
  (SELECT task_id = (SELECT task FROM ids) AND payload->>'subject' = format('Meridian meeting report [A-%s]', (SELECT task FROM ids))
     FROM outbox WHERE purpose = 'task_ack'));

-- Not claimable while its ack is still queued
SELECT pg_temp.ok('claim: waits for queued mail', NOT EXISTS (SELECT 1 FROM task_claim_due(10)));
UPDATE outbox SET status = 'done' WHERE purpose = 'task_ack';

-- Claim
CREATE TEMP TABLE c1 AS SELECT x FROM task_claim_due(10) x;
SELECT pg_temp.ok('claim: start', (SELECT count(*) = 1 AND min(x->>'why') = 'start' FROM c1));
SELECT pg_temp.ok('claim: source attachments', (SELECT x->'source'->'attachments'->0->>'name' = 'notes.docx' FROM c1));
SELECT pg_temp.ok('claim: employee + settings', (SELECT x->'employee'->>'upn' = 'vic@bluzonebio.com' AND x->'settings' ? 'assistant_task_types' FROM c1));
SELECT pg_temp.ok('claim: locked', NOT EXISTS (SELECT 1 FROM task_claim_due(10)));

-- Engine starts BZB AI
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('id', (SELECT task FROM ids),
  'expected_plan_version', (SELECT (x->'task'->>'plan_version')::int FROM c1),
  'set', jsonb_build_object('bzbai', '{"chat_id":"CH1","task_id":"T1"}'::jsonb, 'deadline_at', now() + interval '30 minutes', 'unlock', true),
  'transitions', '["WORKING"]'::jsonb)));
SELECT pg_temp.ok('task: WORKING + bzbai', (SELECT state = 'WORKING' AND bzbai->>'chat_id' = 'CH1' AND locked_until IS NULL
                                              FROM tasks WHERE id = (SELECT task FROM ids)));
SELECT pg_temp.ok('stale plan refused', (apply_plan(jsonb_build_object('task', jsonb_build_object('id', (SELECT task FROM ids),
  'expected_plan_version', 0, 'transitions', '["DELIVERED"]'::jsonb)))->>'stale')::boolean);

-- bzbai is merged, not replaced
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('id', (SELECT task FROM ids),
  'set', '{"bzbai":{"polls":3}}'::jsonb)));
SELECT pg_temp.ok('bzbai merged', (SELECT bzbai->>'chat_id' = 'CH1' AND bzbai->>'polls' = '3' FROM tasks WHERE id = (SELECT task FROM ids)));

-- Files
SELECT task_store_file(jsonb_build_object('task_id', (SELECT task FROM ids), 'round', 1, 'name', 'Meridian report.docx',
  'content_type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'content_base64', encode('PKfake'::bytea, 'base64'), 'source_path', '/home/x/sarah/1/r1.docx'));
SELECT task_store_file(jsonb_build_object('task_id', (SELECT task FROM ids), 'round', 1, 'name', 'r1.md', 'role', 'source',
  'content_type', 'text/markdown', 'content_base64', encode(convert_to('# Report', 'UTF8'), 'base64')));
SELECT task_store_file(jsonb_build_object('task_id', (SELECT task FROM ids), 'round', 1, 'name', 'r1.md', 'role', 'source',
  'content_type', 'text/markdown', 'content_base64', encode(convert_to('# Report v2', 'UTF8'), 'base64')));
SELECT pg_temp.ok('files: same name replaces', (SELECT count(*) = 2 FROM task_files WHERE task_id = (SELECT task FROM ids)));
SELECT pg_temp.ok('files: text', task_file_text((SELECT id FROM task_files WHERE name = 'r1.md')) = '# Report v2');
SELECT pg_temp.ok('task_json: files without bytes', (SELECT jsonb_array_length(task_json(t)->'files') = 2
     AND NOT (task_json(t)->'files'->0 ? 'bytes') FROM tasks t WHERE id = (SELECT task FROM ids)));

-- Deliver: email with the file attached
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('id', (SELECT task FROM ids),
  'set', '{"delivered":true,"unlock":true,"recipients":[{"address":"dana@meridian.com","external":true}]}'::jsonb,
  'transitions', '["DELIVERED"]'::jsonb),
  'outbox', jsonb_build_array(jsonb_build_object('ref', 'd1', 'kind', 'new_mail', 'purpose', 'task_delivery', 'task', true,
      'payload', jsonb_build_object('to', '[{"address":"vic@bluzonebio.com","name":"Vic"}]'::jsonb,
          'subject', 'Meridian meeting report [A-{{TASK_ID}}]', 'body_text', 'Here it is.',
          'attachments', jsonb_build_array(jsonb_build_object('task_file_id',
              (SELECT id FROM task_files WHERE name = 'Meridian report.docx'))))))));
CREATE TEMP TABLE c2 AS SELECT x FROM outbox_claim(10) x;
SELECT pg_temp.ok('outbox_claim: attachment bytes', (SELECT x->'attachments'->0->>'name' = 'Meridian report.docx'
     AND decode(x->'attachments'->0->>'content_base64', 'base64') = 'PKfake'::bytea FROM c2 WHERE x->>'purpose' = 'task_delivery'));
SELECT outbox_report(jsonb_build_object('id', (SELECT (x->>'id')::bigint FROM c2 WHERE x->>'purpose' = 'task_delivery'),
  'outcome', 'done', 'draft_graph_id', 'G-OUT1', 'result', '{"conversation_id":"CONV-TASK1"}'::jsonb));
SELECT pg_temp.ok('report: conversation recorded', (SELECT approval_conversation_id = 'CONV-TASK1' FROM tasks WHERE id = (SELECT task FROM ids)));
SELECT pg_temp.ok('report: out message linked', EXISTS (SELECT 1 FROM messages WHERE direction = 'out' AND graph_message_id = 'G-OUT1'
                                                          AND task_id = (SELECT task FROM ids)));

-- Vic replies in that conversation → task, not a thread
INSERT INTO messages (direction, internet_message_id, graph_message_id, conversation_id, from_address, to_addresses, subject, body_text, event_at)
VALUES ('in', '<rep1@bzb>', 'G-REP1', 'CONV-TASK1', 'vic@bluzonebio.com', ARRAY['sarah@bluzonebio.com'],
        'RE: Meridian meeting report', 'Looks good, send it.', now()),
       ('in', '<rep2@bzb>', 'G-REP2', 'CONV-OTHER', 'vic@bluzonebio.com', ARRAY['sarah@bluzonebio.com'],
        format('RE: Meridian meeting report [A-%s]', (SELECT task FROM ids)), 'Also add Tom.', now());
SELECT pg_temp.ok('match: by conversation', (SELECT match_kind = 'task' FROM match_thread((SELECT m FROM messages m WHERE internet_message_id = '<rep1@bzb>'))));
SELECT pg_temp.ok('match: by [A-n] token', (SELECT match_kind = 'task' FROM match_thread((SELECT m FROM messages m WHERE internet_message_id = '<rep2@bzb>'))));
CREATE TEMP TABLE lc AS SELECT load_context(jsonb_build_object('type', 'message', 'message_id',
  (SELECT id FROM messages WHERE internet_message_id = '<rep1@bzb>'))) AS j;
SELECT pg_temp.ok('load_context: task', (SELECT (j->'task'->>'id')::bigint = (SELECT task FROM ids) AND j->'thread' = 'null'::jsonb FROM lc));
SELECT pg_temp.ok('load_context: bzbai_ready flag', (SELECT j->'employees'->0 ? 'bzbai_ready' FROM lc));
SELECT pg_temp.ok('load_context: reply linked', (SELECT task_id = (SELECT task FROM ids) FROM messages WHERE internet_message_id = '<rep1@bzb>'));

-- Send → DONE when the send completes
SELECT apply_plan(jsonb_build_object('message_id', (SELECT id FROM messages WHERE internet_message_id = '<rep1@bzb>'),
  'task', jsonb_build_object('id', (SELECT task FROM ids), 'transitions', '["SENDING"]'::jsonb),
  'outbox', jsonb_build_array(jsonb_build_object('ref', 's1', 'kind', 'new_mail', 'purpose', 'task_send', 'task', true,
      'payload', jsonb_build_object('to', '[{"address":"dana@meridian.com","name":"Dana"}]'::jsonb,
          'cc', '[{"address":"vic@bluzonebio.com","name":"Vic"}]'::jsonb, 'subject', 'Meridian meeting report', 'body_text', 'Attached.')))));
CREATE TEMP TABLE c3 AS SELECT x FROM outbox_claim(10) x;
SELECT outbox_report(jsonb_build_object('id', (SELECT (x->>'id')::bigint FROM c3 WHERE x->>'purpose' = 'task_send'),
  'outcome', 'done', 'draft_graph_id', 'G-OUT2', 'result', '{"conversation_id":"CONV-SEND"}'::jsonb));
SELECT pg_temp.ok('send done → DONE', (SELECT state = 'DONE' AND closed_reason = 'sent' FROM tasks WHERE id = (SELECT task FROM ids)));
SELECT pg_temp.ok('send conversation not recorded', (SELECT approval_conversation_id = 'CONV-TASK1' FROM tasks WHERE id = (SELECT task FROM ids)));

-- A failed send hands the task back
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('create', jsonb_build_object(
  'employee_id', (SELECT emp FROM ids), 'type', 'answer', 'title', 'Q'))));
UPDATE ids SET task = (SELECT max(id) FROM tasks);
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('id', (SELECT task FROM ids), 'transitions', '["WORKING","DELIVERED","SENDING"]'::jsonb),
  'outbox', jsonb_build_array(jsonb_build_object('ref', 's2', 'kind', 'new_mail', 'purpose', 'task_send', 'task', true,
      'payload', '{"to":[{"address":"x@y.com","name":""}],"subject":"s","body_text":"b"}'::jsonb))));
CREATE TEMP TABLE c4 AS SELECT x FROM outbox_claim(10) x;
SELECT outbox_report(jsonb_build_object('id', (SELECT (x->>'id')::bigint FROM c4 WHERE x->>'purpose' = 'task_send'),
  'outcome', 'failed', 'error', 'boom'));
SELECT pg_temp.ok('send failed → NEEDS_HUMAN', (SELECT state = 'NEEDS_HUMAN' AND needs_human_reason LIKE '%could not be sent%'
                                                  FROM tasks WHERE id = (SELECT task FROM ids)));

-- State machine
SELECT pg_temp.raises('illegal: NEW → DONE', format('UPDATE sched.tasks SET state = ''DONE'' WHERE id = %s',
  (apply_plan(jsonb_build_object('task', jsonb_build_object('create', jsonb_build_object(
     'employee_id', (SELECT emp FROM ids), 'type', 'find'))))->>'task_id')));
SELECT pg_temp.raises('must start NEW/ASKING', format('INSERT INTO sched.tasks (employee_id, type, state) VALUES (%s, ''x'', ''WORKING'')', (SELECT emp FROM ids)));
SELECT pg_temp.raises('NEEDS_HUMAN needs a reason', format('UPDATE sched.tasks SET state = ''NEEDS_HUMAN'' WHERE id = %s',
  (SELECT max(id) FROM tasks)));
SELECT pg_temp.ok('ASKING start allowed', (apply_plan(('{"task":{"create":{"employee_id":' || (SELECT emp FROM ids)
  || ',"type":"document","state":"ASKING"}}}')::jsonb)->>'task_id') IS NOT NULL);

-- Reminder + idle close
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('create', jsonb_build_object(
  'employee_id', (SELECT emp FROM ids), 'type', 'document', 'brief', '{"send_after_approval":true}'::jsonb))));
UPDATE ids SET task = (SELECT max(id) FROM tasks);
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('id', (SELECT task FROM ids),
  'set', '{"delivered":true}'::jsonb, 'transitions', '["WORKING","DELIVERED"]'::jsonb)));
UPDATE tasks SET delivered_at = now() - interval '2 days' WHERE id = (SELECT task FROM ids);
UPDATE tasks SET locked_until = now() + interval '1 hour' WHERE state IN ('NEW', 'WORKING') AND id <> (SELECT task FROM ids);
SELECT pg_temp.ok('claim: remind', EXISTS (SELECT 1 FROM task_claim_due(10) x WHERE x->>'why' = 'remind'
                                             AND (x->'task'->>'id')::bigint = (SELECT task FROM ids)));
UPDATE tasks SET delivered_at = now() - interval '30 days', locked_until = NULL WHERE id = (SELECT task FROM ids);
SELECT count(*) FROM task_claim_due(10);
SELECT pg_temp.ok('idle delivered → DONE', (SELECT state = 'DONE' AND closed_reason = 'no reply after delivery'
                                              FROM tasks WHERE id = (SELECT task FROM ids)));

-- Dry run: nothing is claimed
UPDATE settings SET value = '"dry_run"' WHERE key = 'mode';
UPDATE tasks SET locked_until = NULL;
SELECT pg_temp.ok('dry_run: no claims', NOT EXISTS (SELECT 1 FROM task_claim_due(10)));
UPDATE settings SET value = '"shadow"' WHERE key = 'mode';

-- Portal key functions
SELECT portal_bzbai_key_put((SELECT emp FROM ids), jsonb_build_object('key_id', 'k1', 'iv', encode('iv'::bytea, 'base64'),
  'ciphertext', encode('ct'::bytea, 'base64'), 'tag', encode('tg'::bytea, 'base64'), 'hint', 'ab12'));
SELECT pg_temp.ok('key: info has no secret', (SELECT portal_bzbai_key_info((SELECT emp FROM ids))->>'hint' = 'ab12'
     AND NOT (portal_bzbai_key_info((SELECT emp FROM ids)) ? 'ciphertext')));
SELECT pg_temp.ok('key: get round-trips', (SELECT decode(portal_bzbai_key_get((SELECT emp FROM ids))->>'ciphertext', 'base64') = 'ct'::bytea));
SELECT portal_bzbai_key_status((SELECT emp FROM ids), 'HTTP 401');
SELECT pg_temp.ok('key: status error', (SELECT portal_bzbai_key_info((SELECT emp FROM ids))->>'last_error' = 'HTTP 401'));
SELECT portal_bzbai_key_put((SELECT emp FROM ids), jsonb_build_object('key_id', 'k2', 'iv', encode('iv'::bytea, 'base64'),
  'ciphertext', encode('ct2'::bytea, 'base64'), 'tag', encode('tg'::bytea, 'base64')));
SELECT pg_temp.ok('key: rotation keeps hint + error', (SELECT portal_bzbai_key_info((SELECT emp FROM ids))->>'hint' = 'ab12'
     AND portal_bzbai_key_info((SELECT emp FROM ids))->>'last_error' = 'HTTP 401'));
SELECT pg_temp.ok('key: listed', (SELECT emp FROM ids) IN (SELECT portal_bzbai_key_ids()));
SELECT pg_temp.ok('load_context: bzbai_ready true', (load_context('{"type":"timer","action":"x","thread_id":null}'::jsonb)->'employees'->0->>'bzbai_ready')::boolean);
SELECT portal_bzbai_key_delete((SELECT emp FROM ids));
SELECT pg_temp.ok('key: deleted', portal_bzbai_key_get((SELECT emp FROM ids)) IS NULL);
SELECT pg_temp.ok('key funcs granted to portal', NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sched_portal')
  OR has_function_privilege('sched_portal', 'sched.portal_bzbai_key_get(integer)', 'EXECUTE'));
SELECT pg_temp.ok('engine funcs not granted to portal', NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sched_portal')
  OR NOT has_function_privilege('sched_portal', 'sched.task_claim_due(integer)', 'EXECUTE'));

-- Scheduling still matches threads
SELECT apply_plan(jsonb_build_object('thread', jsonb_build_object(
  'create', jsonb_build_object('conversation_id', 'CONV-THR', 'employee_id', (SELECT emp FROM ids),
     'subject', 'Intro', 'client_addresses', '["dana@client.com"]'::jsonb, 'duration_min', 30,
     'location_type', 'teams', 'trigger_message_id', '<thr@bzb>'))));
INSERT INTO messages (direction, internet_message_id, conversation_id, from_address, subject, event_at)
VALUES ('in', '<thr2@c>', 'CONV-THR', 'dana@client.com', 'RE: Intro', now());
SELECT pg_temp.ok('threads still match', (SELECT match_kind = 'conversation' AND thread_id IS NOT NULL
  FROM match_thread((SELECT m FROM messages m WHERE internet_message_id = '<thr2@c>'))));
SELECT pg_temp.ok('scheduling load_context: task null', (load_context(jsonb_build_object('type', 'message', 'message_id',
  (SELECT id FROM messages WHERE internet_message_id = '<thr2@c>')))->'task') = 'null'::jsonb);

-- ingest_message keeps the attachment list
UPDATE settings SET value = 'null' WHERE key = 'processing_start_at';
SELECT ingest_message(jsonb_build_object(
  'internet_message_id', '<att1@bzb>', 'graph_message_id', 'G-ATT1', 'conversation_id', 'C-ATT', 'from_address', 'vic@bluzonebio.com',
  'to_addresses', '["sarah@bluzonebio.com"]'::jsonb, 'subject', 'x', 'body_text', 'y', 'event_at', now(),
  'attachments', '[{"id":"A1","name":"deck.pptx","size":10,"inline":false}]'::jsonb));
SELECT ingest_message(jsonb_build_object(
  'internet_message_id', '<att2@bzb>', 'graph_message_id', 'G-ATT2', 'from_address', 'vic@bluzonebio.com',
  'subject', 'x', 'body_text', 'y', 'event_at', now()));
SELECT pg_temp.ok('ingest: attachments stored', (SELECT attachments->0->>'name' = 'deck.pptx' FROM messages WHERE internet_message_id = '<att1@bzb>'));
SELECT pg_temp.ok('ingest: none → []', (SELECT attachments = '[]'::jsonb FROM messages WHERE internet_message_id = '<att2@bzb>'));

-- task_exec (the Tasks workflow's SQL calls) and task_error (crash counting)
CREATE TEMP TABLE te AS SELECT (apply_plan(jsonb_build_object('task', jsonb_build_object('create', jsonb_build_object(
  'employee_id', (SELECT emp FROM ids), 'type', 'document', 'title', 'Crashy'))))->>'task_id')::bigint AS id;
SELECT pg_temp.ok('task_exec: store + read back', (SELECT task_exec(jsonb_build_object('op', 'file_b64', 'file_id',
  (task_exec(jsonb_build_object('op', 'store_file', 'task_id', (SELECT id FROM te), 'round', 1, 'name', 'a.docx',
     'content_type', 'x', 'content_base64', encode('PK1'::bytea, 'base64')))->>'id')::bigint))->>'content_base64' = encode('PK1'::bytea, 'base64')));
SELECT pg_temp.raises('task_exec: unknown op', 'SELECT sched.task_exec(''{"op":"drop"}''::jsonb)');
SELECT task_error(jsonb_build_object('task_id', (SELECT id FROM te), 'error', 'boom 1'));
SELECT task_error(jsonb_build_object('task_id', (SELECT id FROM te), 'error', 'boom 2'));
SELECT pg_temp.ok('task_error: counted, not yet handed back', (SELECT state = 'NEW' AND (bzbai->>'errors')::int = 2 FROM tasks WHERE id = (SELECT id FROM te)));
SELECT task_error(jsonb_build_object('task_id', (SELECT id FROM te), 'error', 'boom 3'));
SELECT pg_temp.ok('task_error: third → NEEDS_HUMAN + email + alert', (SELECT state = 'NEEDS_HUMAN' FROM tasks WHERE id = (SELECT id FROM te))
  AND EXISTS (SELECT 1 FROM outbox WHERE task_id = (SELECT id FROM te) AND purpose = 'task_notice' AND payload->>'subject' LIKE 'Needs you: Crashy [A-%]')
  AND EXISTS (SELECT 1 FROM outbox WHERE purpose = 'alert' AND payload->>'subject' LIKE '%Task #' || (SELECT id FROM te) || ' failed%'));
SELECT pg_temp.ok('task_error: null is a no-op', task_error(NULL) IS NULL);

-- Shadow review: rejecting a task email hands the task back
CREATE TEMP TABLE rv AS SELECT (apply_plan(jsonb_build_object('task', jsonb_build_object('create', jsonb_build_object(
  'employee_id', (SELECT emp FROM ids), 'type', 'document', 'title', 'Reviewed'))))->>'task_id')::bigint AS id;
SELECT apply_plan(jsonb_build_object('task', jsonb_build_object('id', (SELECT id FROM rv), 'transitions', '["WORKING","DELIVERED","SENDING"]'::jsonb),
  'outbox', jsonb_build_array(jsonb_build_object('ref', 's', 'kind', 'new_mail', 'purpose', 'task_send', 'task', true, 'needs_approval', true,
     'payload', '{"to":[{"address":"x@ext.com","name":""}],"subject":"s","body_text":"b"}'::jsonb))));
UPDATE outbox SET status = 'awaiting_approval', approval_token = 'tok' WHERE task_id = (SELECT id FROM rv);
SELECT pg_temp.ok('review reject: ok', (outbox_review((SELECT id FROM outbox WHERE task_id = (SELECT id FROM rv)), 'tok', 'reject')->>'ok')::boolean);
SELECT pg_temp.ok('review reject: task handed back', (SELECT state = 'NEEDS_HUMAN' AND needs_human_reason LIKE '%held back%' FROM tasks WHERE id = (SELECT id FROM rv)));
SELECT pg_temp.ok('review: bad token still refused', NOT (outbox_review((SELECT id FROM outbox WHERE task_id = (SELECT id FROM rv)), 'nope', 'reject')->>'ok')::boolean);

-- 010: one BZB AI run at a time, oldest first; a waiting task hears once that it's queued
UPDATE tasks SET state = 'CANCELLED' WHERE state IN ('NEW', 'ASKING', 'WORKING', 'DELIVERED', 'CONFIRM_SEND', 'NEEDS_HUMAN');
CREATE TEMP TABLE q AS SELECT (apply_plan(jsonb_build_object('task', jsonb_build_object('create', jsonb_build_object(
  'employee_id', (SELECT emp FROM ids), 'type', 'document', 'title', 'Queue ' || g))))->>'task_id')::bigint AS id
  FROM generate_series(1, 3) g;
SELECT pg_temp.ok('queue: only the oldest starts', (SELECT array_agg(x->>'why') = ARRAY['start'] AND min((x->'task'->>'id')::bigint) = (SELECT min(id) FROM q)
  FROM task_claim_due(10) x));
UPDATE tasks SET state = 'WORKING', locked_until = NULL,
       bzbai = '{"message_id":"M1","chat_id":"C1","done":false}' WHERE id = (SELECT min(id) FROM q);
SELECT pg_temp.ok('queue: a run is going → only it is polled', (SELECT array_agg(x->>'why') = ARRAY['poll'] FROM task_claim_due(10) x));
UPDATE tasks SET locked_until = NULL, created_at = now() - interval '10 minutes' WHERE id IN (SELECT id FROM q);
SELECT pg_temp.ok('queue: waiting ones hear "queued" once their wait passes bzbai_ack_after_min',
  (SELECT array_agg(x->>'why' ORDER BY (x->'task'->>'id')::bigint) = ARRAY['poll', 'queued', 'queued'] FROM task_claim_due(10) x));
UPDATE tasks SET locked_until = NULL, bzbai = bzbai || '{"done":true}', state = 'DELIVERED' WHERE id = (SELECT min(id) FROM q);
UPDATE tasks SET locked_until = NULL, ack_sent_at = now() WHERE id IN (SELECT id FROM q);  -- the "queued" emails went out
SELECT pg_temp.ok('queue: run done → the next oldest starts', (SELECT array_agg(x->>'why') = ARRAY['start']
  AND min((x->'task'->>'id')::bigint) = (SELECT min(id) + 1 FROM q) FROM task_claim_due(10) x));
UPDATE tasks SET locked_until = NULL WHERE id IN (SELECT id FROM q);
UPDATE tasks SET state = 'WORKING', bzbai = '{"message_id":null,"chat_id":"C1"}' WHERE id = (SELECT min(id) FROM q);
SELECT pg_temp.ok('queue: an edit round waits its turn like a new task (oldest first)',
  (SELECT array_agg(x->>'why') = ARRAY['poll'] AND min((x->'task'->>'id')::bigint) = (SELECT min(id) FROM q) FROM task_claim_due(10) x));
SELECT pg_temp.ok('settings: deadline 60, wrap-up 15', setting_int('bzbai_deadline_min') = 60 AND setting_int('bzbai_wrapup_min') = 15);

SELECT line FROM results ORDER BY n;
ROLLBACK;
