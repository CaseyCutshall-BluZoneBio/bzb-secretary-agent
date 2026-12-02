# Decisions

Newest last. Each entry records what was decided and why, so the next person doesn't have to reverse-engineer it.

### D1 · 2026-09-17 · Four narrow workflows, not one "secretary agent"
The AI secretary for Vic is split into narrow pieces (inbox triage, scheduling, meeting prep, commitment tracking) over shared state. Scheduling is built first because it talks to Vic's clients. The evidence: BZB-EVAL-01 scored open-ended tasks around 37% against about 75% for targeted ones.

### D2 · 2026-09-30 · Sarah is a shared mailbox; the invite comes from Vic's calendar
A shared mailbox needs no license. The only thing that would need one is a Teams meeting organized by Sarah. Instead, the booking is created on Vic's calendar with the client as an attendee: Exchange sends the invite as Vic, and the Teams link works because Vic is licensed. All negotiation email still comes from Sarah. **To confirm with Vic:** "never from my address" covers correspondence, not the invite. If he wants the invite from Sarah, the path is to mint the meeting with `POST /users/{vic}/onlineMeetings` (Teams application access policy + `OnlineMeetings.ReadWrite.All`) and create the event on Sarah's calendar. That isn't built.

### D3 · 2026-09-30 · Vic moves to BCC after the intro
Sarah's first reply moves Vic from CC to BCC, the way a human assistant does. Client replies then come only to Sarah. This is set per employee (`bcc_after_intro`).

### D4 · 2026-09-30 · Scope the app with Exchange RBAC for Applications, split mail vs calendar
Entra application permissions can't be limited to mailboxes. Code-level limits don't count as a boundary, because anyone holding the secret bypasses the code. So the app has no Entra permissions at all. Mail rights cover Sarah only (`CustomAttribute10`) and calendar rights cover Vic only (`CustomAttribute11`). A stolen secret can't read Vic's inbox or send as him. *(Calendar part superseded by D17: calendars now come through the portal with each employee's own token, and the app gets no calendar rights. `CustomAttribute11` survives only as an optional, temporary step in `docs/02-m365-setup.md`.)*

### D5 · Poll with Graph delta; no webhooks
A 1-minute delay doesn't matter in scheduling. Polling avoids exposing n8n publicly and avoids subscription renewal.

### D6 · The model writes words; code controls every fact
The model classifies into fixed JSON and writes wording around `{{SLOTS}}` / `{{TIME}}` placeholders. It never produces a date, time, recipient or action. Drafts containing any date, time, timezone, link, email address or phone number are replaced with a template. This makes it safe to run on a local model.

### D7 · Transactional outbox + run modes
All side effects go through `sched.outbox`, written in the same transaction as the state change. The mode (`off` / `dry_run` / `shadow` / `live`) is enforced where the outbox is claimed, so no workflow can bypass it. Shadow mode gates exactly the things that leave BZB (external mail and bookings) and lets holds and internal notices run, so shadow behaves like live.

### D8 · Soft back-to-back avoidance
Back-to-back meetings are penalized in scoring, not forbidden. Fallback order: widen the window → offer fewer → include back-to-back, ranked last. A client's own back-to-back but legal proposal is accepted and flagged to Vic rather than refused.

### D9 · v1 scope
Initial booking only. Vic confirms after the client picks. All times are in Vic's timezone with the offset stated. One follow-up, then stop. Anything after booking goes to Vic.

### D10 · Configuration in Postgres, not n8n variables
n8n 2.x blocks `$env` in nodes by default, and Variables are a paid feature. Settings in `sched.settings` apply without redeploying and are visible in one query.

### D11 · Logic in `src/`, generated into the workflows
The routing, slot and validation logic is tested JavaScript, bundled into the Code nodes at build time. The workflow JSON is generated, has fixed IDs, and is reproducible. Nobody edits logic inside the n8n UI.

### D12 · Review links need a POST
Email security scanners follow links. A GET only shows a confirm page, and only the button's POST acts. The token is 256-bit and single-use, and the webhook is tailnet-only.

### D13 · Disclosed AI assistant
The display name is "Sarah Johnson (AI Scheduling Assistant)", and the signature says "(AI)". Clients will eventually ask Sarah something only a person can answer. The disclosure keeps that from looking deceptive, which matters in the biotech and government circles Vic works in.

### D14 · 2026-09-30 · Option numbers are unique per thread
Round 2 offers 4–6, and so on. A client answering an older email is never matched to a newer option with the same number. Their original pick is re-checked and taken if still free.

### D15 · 2026-09-30 · Optimistic concurrency on threads
Every plan records the `plan_version` it was decided on, and `apply_plan` refuses a stale one. The email goes back into the queue and is decided again on fresh state. The rare cost is a few minutes' delay; the alternative was two decisions overwriting each other.

### D16 · 2026-09-30 · When the model is down, don't guess
A keyword fallback for triggers was removed: "Sarah, don't schedule anything yet, I'll call them" matches the same keywords. Casey is alerted instead.

### D17 · 2026-09-30 · Delegated calendars, through a broker that never hands out tokens
Calendar access is now per employee and delegated: each person signs in to the portal and consents to Sarah using their own calendar. Enrolling someone no longer needs PowerShell (`CustomAttribute11`) or SQL, and once everyone is moved over, the app-only secret loses calendar rights entirely and can touch nothing but Sarah's mailbox. Mail stays app-only and RBAC-scoped (D4); nothing ever sends from an employee's mailbox.

Three choices inside that:
- **A separate app ("BZB Sarah Portal").** The app-only app keeps zero Entra permissions (D4's audit rule), and each secret lives in one place: the portal's in the portal, the app-only one in n8n.
- **The broker makes the calendar calls instead of returning tokens.** A returned access token would pass through n8n's item data and be saved in its execution history. A raw delegated `Calendars.ReadWrite` token also reaches every calendar shared *with* that person. So n8n names an employee and one of three operations, and the portal calls Graph on `/me` and passes Graph's answer back unchanged. Tokens never leave the portal, and the executor's error handling didn't change. Every broker call is a POST with a body, which also sidesteps n8n's *Send Body* expression bug.
- **Refresh tokens at rest:** an MSAL cache per employee, AES-256-GCM, key only in the portal's env, ciphertext bound to the employee row. The portal's DB role can run its own functions and read no tables.

Vic's existing app-only path keeps working (`calendar_auth = 'app'`) until he signs in and connects once.

### D18 · 2026-09-30 · Pause affects new requests only; a dead token hands threads back
**Pause** is for "I'm away": new requests from that person are ignored, and Sarah emails them why. Threads already running continue, so no client is left hanging mid-negotiation.

**A dead token** (revoked, consent withdrawn, account disabled, Conditional Access) is detected by a daily refresh, ideally before any client writes. The employee is flagged once and gets one reconnect email. New requests are refused with a notice. A running thread that needs the calendar goes to `NEEDS_VIC` with a specific reason, and the client is told nothing. `NEEDS_VIC` is terminal for Sarah, so after reconnecting the employee finishes those threads by hand. A resumable "paused for reconnect" state was considered and left out: the daily refresh makes the case rare, and handing back follows the rule "when unsure, give it to a person". Two special cases: a disabled account alerts Casey instead of emailing a dead mailbox, and a bad *portal* secret flags nobody, because one expired secret must not email every employee.

### D19 · 2026-09-30 · The portal is public, on Tailscale Funnel :10000
Employees sign in from wherever they are, so the portal is internet-facing at `https://bzb-ai-1.tail9f1964.ts.net:10000`: Open WebUI holds Funnel's 443, and Funnel allows only 443/8443/10000. Being public changes the defaults:
- **Access:** "Assignment required" plus a `Sarah users` group (mandatory), and generic errors.
- **Browser hardening:** `__Host-` cookies (the hostname is shared with Open WebUI), CSRF on every POST, a strict CSP with no script, HSTS.
- **Rate limits** on sign-in, keyed on the socket address.
- **No trusted proxy headers:** every URL is built from `PORTAL_BASE_URL` alone, because TLS ends at tailscaled and the app can't tell a real forwarded header from a forged one. The cost: per-IP rate limiting effectively becomes portal-wide.
- **The broker's port is never published.**

Funnel hostnames appear in certificate-transparency logs, so the portal assumes it will be found. Moving to a branded domain later is a config change (`docs/09-portal.md` §4).

### D20 · 2026-10-05 · More model, same guardrails: {{ASKED}} and one redraft
In shadow testing on the local Qwen model, many client emails fell back to the fixed templates, because the model naturally repeated the client's own words ("Thursday the 8th is full…"), which D6 forbids. Two changes let the model do more of the writing without letting it state a fact:
- **`{{ASKED}}`:** a placeholder for the day or time the client asked about. Code fills it in ("Thursday, October 8"), so the model can say "{{ASKED}} is booked up, but…".
- **One redraft:** a draft that breaks a rule goes back to the model once, with the exact problem quoted. Only a second failure falls back to the template. `draft_source` records `model`, `model_retry` or `template`.

At the same time, the voice guidance became more conversational: respond to what the client said, match their tone, no stock phrases. When the client's window is fully booked, Sarah now offers the closest times after it (`window_unavailable`) instead of handing off. The disclosure (D13) is unchanged.

### D21 · 2026-10-05 · Human-sounding, never deceptive; replies stay instant
Client emails should read like a capable human assistant wrote them: options as bullets with start times and the timezone stated once (no option numbers, no "reply with the number"), a sign-off line, and the conversational voice from D20. The "(AI)" signature line stays (D13). When a client asks whether Sarah is a bot or an AI (`ask_if_ai`), she answers honestly in one line and carries on, instead of handing off. A draft that doesn't plainly say "AI" is rejected, and the template does say it.

Considered and declined for now: delaying replies by a few minutes and holding them to business hours to look more human. Casey prefers instant replies.

### D22 · 2026-10-05 · Sarah reschedules; cancellations stay with the employee
A client who asks to move a booked meeting gets a fresh round of times (or a time they name is accepted). The employee confirms as usual, and Sarah then **moves the existing event** (a Graph PATCH on `booked_event_id`) instead of creating a second one, so the client gets an updated invite. The move is a normal `create_booking` outbox item carrying `move_event_id`, so shadow approval, cancel-on-hand-off, retries and the broker all apply unchanged. The broker's new `update_event` operation can change only an event's start and end. The meeting being moved doesn't block its own slot, and a reschedule starts a fresh count of rounds. `005_reschedule.sql` allows BOOKED → PROPOSED / CLIENT_ACCEPTED. Cancelling is a decision the employee makes, so a cancellation request still hands off.

Also added: simple logistics questions (length, format, location, adding a colleague) are answered from the thread's facts, and a client with no display name is greeted by the name they sign with.

### D23 · 2026-10-30 · The model chooses which times to offer, from a list code has checked
Code still decides what is legal. The model picks among those times using soft preferences the classifier can't express, and writes a one-line reason that goes to the log and the draft. Emails are from outsiders, so a persuasive one can do no worse than select another legal time. It also sees the conversation so far, but only what the client has already seen: `load_context` leaves out the employee's confirmation replies and internal notes, so nothing private can reach a draft.

### D24 · 2026-10-30 · Sarah may name days and times; code checks each one
Placeholders alone made her write around the obvious ("{{ASKED}} is booked"). Drafts may now name a day or time that is an open option or something the client asked about. Code checks weekdays, dates, parts of the day, clock times, and that a clock time belongs to the day it's attached to. Timezones and relative dates stay forbidden: an email can wait in shadow review, so "tomorrow" could go stale. A known limit: code checks that a day is real, not what the sentence says about it, so "Thursday's taken" about a free Thursday would pass. Shadow review is the backstop. `llm_free_dates` restores the strict rule.

### D25 · 2026-10-30 · Vic's persona is used as a voice, not a biography
Vic wrote a persona for Sarah: 26, CU Boulder chemical engineering, master's student, volleyball, skiing, bilingual. The traits shape her voice (energetic, warm, courteous, clear, composed). She doesn't state the biography to clients, because an AI claiming a degree or a ski weekend would be false, and the rule against claiming to be a person still stands; a check rejects drafts that do. She writes in English only for now: the date checks and code-written times are English, so a Spanish email would pass unchecked.


### D26 · 2026-11-02 · Group meetings: everyone on the meeting agrees on one time
Everyone on To/CC is in the meeting (BZB colleagues included) unless Vic names who it's with. Each of them must agree before Vic is asked to confirm: `threads.responders` (set at the start) and `threads.responses` (the open times each person said work, cleared every new round), in `007_group_meetings.sql`. Colleagues answer by email like anyone else; Sarah doesn't read their calendars. That holds for colleagues who use Sarah themselves too: on another employee's thread they're an attendee, and only the thread's own employee can take it over. A partial answer drops the times that person can't make and asks the rest; a counter-proposal that's free for the employee goes to the others as a round of one; no common time means a new round. A reply from someone answering for another person ("Raj and I can do Tuesday", an assistant) counts for them. Partial answers don't touch `last_inbound_at`, so the existing follow-up and stall timers keep running for whoever is silent. When someone is still silent after the follow-up and the others share a time, Vic gets YES (book, everyone invited) or FOLLOW UP (Sarah asks the silent people once more, then comes back). Threads from before 007 have no responders and book on the first pick, as before.

### D27 · 2026-11-09 · Dates to avoid are busy days for the whole thread, not part of the window
"Let's try to avoid 11 Nov" was dropped: constraints only had a window (earliest/latest date, days, time of day), and Sarah offered the 11th. Now the classifier also returns `avoid_dates`, read from the employee's request, client replies and the employee's answer to a confirmation. They're kept in `threads.constraints.avoid_dates` for the life of the thread (never replaced, only added to) and passed to the slot code as hard rules, the same as a busy day. Not as a window filter, because each round replaces the window, and the closest-times fallback and the check of a client's own proposed time don't use the window at all. "Try to avoid" is treated as never: a holiday is the common case, and three other options are always available. The local model tends to write an avoided day as the window (earliest = latest = that day), which would schedule *on* it, so the prompt says so explicitly and the sanitizer drops a one-day window that is itself avoided. A client who only says "I can't do the 11th" gets new times in the same window, instead of the "none of those" shift past the last offered day. The employee's own mid-thread notes ("Sarah: don't schedule the 11th") are still only checked for a take-over; acting on them is the next step.

### D28 · 2026-11-23 · Assistant tasks: BZB AI does the work, as the employee, through the broker
Employees can email Sarah any job, not just scheduling: "turn these notes into a report and send it to everyone who was there", "make this a deck", "find the latest Meridian SOW", "draft a reply to Dana". Sarah doesn't build documents herself. She has **BZB AI** (Open WebUI) do the work, so its templates (`bzbdoc` and the bzb-docx/pptx/pdf skills), its system prompts and every tool added to it later are hers too.
- **Running tools needs a chat, not a plain API call.** A plain `/api/chat/completions` call doesn't run tools: it returns the tool calls to the caller. Sarah instead drives BZB AI the way its own window does: create a chat, start a background task with `chat_id`, `tool_ids` and `terminal_id`, then read the chat. Verified on 0.13.3 with an API key and no browser session: `bzbdoc` builds, SharePoint search with the user's Microsoft token, Outlook drafts, the spreadsheet tool, and a second turn in the same chat. This is an internal Open WebUI interface, so re-check it after every upgrade (runbook).
- **As the employee.** Each employee saves their own BZB AI API key in the portal, encrypted like the calendar tokens. The broker proxies every call and never hands the key out (as in D17). So Sarah sees exactly what that employee could see, and nothing more. n8n never holds a key.
- **The requester sees it first.** The result always goes back to the requesting employee first. Sending it to anyone else needs their explicit "send it", and a recipient list they changed gets one confirmation, with people outside BZB flagged. Recipients are decided in code from addresses Sarah has actually seen (the emails, the matching meeting's attendees). A name she can't match is asked about, never guessed.
- **Sarah's own check.** Her model reads the Markdown source against the request before delivery. It can ask BZB AI for one fix-up, and lists what the employee should check (TBD items). BZB AI is told never to invent names, numbers or dates.
- **Types are a setting.** The request types (`assistant_task_types`: document, deck, pdf, spreadsheet, summary, find, answer, outlook_draft) map each type to a model, tools and an output kind. Adding a type is configuration, not code.

### D29 · 2026-11-23 · Tasks are their own table and workflow, not threads
A task has no clients, duration or location, so it doesn't fit `threads`.
- **Storage** (`009_assistant_tasks.sql`): `sched.tasks` has its own state machine (NEW / ASKING → WORKING → DELIVERED → CONFIRM_SEND → SENDING → DONE, plus NEEDS_HUMAN and CANCELLED, enforced by a trigger). `task_files` keeps what BZB AI produced, so it can be attached. Input attachments are not copied: they stay on the email in Sarah's mailbox and are fetched when the work starts.
- **Matching replies:** they match a task through the conversation of Sarah's latest email about it, or `[A-123]` in the subject, before any thread.
- **The Processor** recognises requests (`request_kind` on the trigger classifier) and replies (`task_reply`). It uses its existing second model call for the brief, so its wiring didn't change.
- **The work itself** runs in **Sarah · Tasks** every minute, one **Task step** per task. `src/tasks.js` is a pure state machine: each step asks for calls of one kind (broker, Graph, LLM or SQL), n8n makes them, and the results come back, until it returns a plan for `apply_plan`. Runs are background tasks polled each minute: BZB AI's local model handles one request at a time, so a run can wait behind someone's chat. Hence the "working on it" email after 5 minutes and a deadline (see D30).
- **Files on email** go inside the draft-creation request, so a retry can't attach twice. The limit is about 2.9 MB in total; a bigger result isn't emailed, and Sarah says where it is.

## D30 · Assistant tasks: one BZB AI run at a time; keep what's finished (Dec 2026)

**What happened (1 Dec 2026, Vic's first real requests).** Two of his tasks ran at once on BZB AI's one-at-a-time model. The panel-prep document finished 70 seconds after its 20-minute deadline and was thrown away; Vic got a one-line "it's over to you". The deck's revision also built the one-page summary he asked for, but Sarah only collected the deck (one file of the task's own type) and sent it with BZB AI's raw working notes, and the missing summary buried under "Worth checking".

**Decisions.**
- **A queue.** `task_claim_due` starts a run only when no other task has one going, oldest first (`010_task_queue.sql`). A task left waiting gets one "next in line" email. The deadline clock starts when the run does.
- **More time, and nothing thrown away.** `bzbai_deadline_min` is 60 (an hour). At the deadline Sarah stops the run and looks in the workspace: a file it already finished is delivered, saying the search was cut short. Otherwise BZB AI gets one wrap-up turn (`bzbai_wrapup_min`, 15): "stop searching; write it from what you found; TBD for the gaps". Only if that fails too does the task go back, with an email that says what happened and what to reply (TRY AGAIN, narrow it down, CANCEL).
- **Every deliverable.** Sarah collects every document BZB AI built in the run (.docx, .pptx, .pdf, .xlsx; never the employee's own files), checks them together, and attaches them all. BZB AI is told to build every file the request asks for.
- **Plain delivery emails.** No raw BZB AI notes. If Sarah's own check finds something missing that one fix-up turn didn't solve, the email says so first ("Not right yet", reply FIX IT), separate from "Worth checking".

