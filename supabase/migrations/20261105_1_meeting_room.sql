-- =============================================================
-- Meeting Room (user request 2026-11-05).
--
-- HR or a manager invites team members to a meeting built on a FIXED agenda
-- template, holds it online (LiveKit video, edge function meeting-join) or in
-- person (one device in the room listens), and an AI note taker writes the
-- notes (Deepgram live transcript in the host's browser → Claude in edge
-- function meeting-finish). The notes go ONLY to the people who joined.
--
--   * meeting_templates — built-in templates (tenant_id NULL) + company ones (HR).
--   * meetings          — one row per meeting; the agenda is a snapshot of the
--                         template, so editing a template never rewrites history.
--   * meeting_participants — invited people; joined_at = really joined
--                         (online: set when meeting-join mints their token;
--                          in person: the host ticks who was in the room).
--
-- Size/requests (feedback: no load on Supabase): nothing is written while a
-- meeting is live — captions travel over LiveKit's data channel. A meeting is
-- ~5 RPCs + 1 token per join. Transcripts are capped at 400k characters and
-- cleared after 90 days (on the next finish in the same company, no cron).
--
-- Every read/write goes through the SECURITY DEFINER functions below (the
-- tables have RLS on and no client policies), so the mobile app gets the same
-- rules by calling the same RPCs. Premium feature 'meeting_room' (off until the
-- platform admin turns it on — LiveKit, Deepgram and Claude cost money).
-- Re-runnable.
-- =============================================================

-- ── 1. Tables ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS meeting_templates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid REFERENCES tenants(id) ON DELETE CASCADE,       -- NULL = built-in
  code            text UNIQUE,                                         -- built-ins only
  name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  purpose         text NOT NULL DEFAULT '' CHECK (char_length(purpose) <= 300),
  -- [{title, minutes, guide}] — guide = what the discussion should cover / what the notes must capture
  agenda          jsonb NOT NULL,
  default_minutes int NOT NULL DEFAULT 30 CHECK (default_minutes BETWEEN 5 AND 480),
  sort_order      int NOT NULL DEFAULT 100,
  archived_at     timestamptz,
  created_by      uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meeting_templates_agenda_shape CHECK (jsonb_typeof(agenda) = 'array'
    AND jsonb_array_length(agenda) BETWEEN 1 AND 15 AND pg_column_size(agenda) < 16384)
);
CREATE INDEX IF NOT EXISTS meeting_templates_tenant_idx ON meeting_templates(tenant_id) WHERE archived_at IS NULL;
ALTER TABLE meeting_templates ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS meetings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title           text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  template_id     uuid REFERENCES meeting_templates(id) ON DELETE SET NULL,
  template_name   text NOT NULL DEFAULT '',
  agenda          jsonb NOT NULL,
  mode            text NOT NULL CHECK (mode IN ('online','in_person')),
  status          text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','live','ended','cancelled')),
  scheduled_at    timestamptz NOT NULL,
  duration_min    int NOT NULL DEFAULT 30 CHECK (duration_min BETWEEN 5 AND 480),
  location        text CHECK (location IS NULL OR char_length(location) <= 200),
  host_id         uuid REFERENCES profiles(id) ON DELETE SET NULL,
  started_at      timestamptz,
  ended_at        timestamptz,
  -- "Name: text" lines, kept for 90 days; the notes stay.
  transcript      text CHECK (transcript IS NULL OR char_length(transcript) <= 400000),
  transcript_chars int NOT NULL DEFAULT 0,
  host_notes      text CHECK (host_notes IS NULL OR char_length(host_notes) <= 20000),
  -- {summary, agenda:[{title, covered, points[], decisions[]}], other_topics[], decisions[], action_items[], open_questions[]}
  notes           jsonb,
  notes_status    text NOT NULL DEFAULT 'none' CHECK (notes_status IN ('none','pending','ready','failed')),
  notes_error     text CHECK (notes_error IS NULL OR char_length(notes_error) <= 500),
  notes_sent_at   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meetings_agenda_shape CHECK (jsonb_typeof(agenda) = 'array'
    AND jsonb_array_length(agenda) BETWEEN 1 AND 15 AND pg_column_size(agenda) < 16384),
  CONSTRAINT meetings_notes_size CHECK (notes IS NULL OR pg_column_size(notes) < 131072)
);
CREATE INDEX IF NOT EXISTS meetings_tenant_time_idx ON meetings(tenant_id, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS meetings_transcript_purge_idx ON meetings(tenant_id, ended_at) WHERE transcript IS NOT NULL;
ALTER TABLE meetings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS meeting_participants (
  meeting_id      uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  profile_id      uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  is_host         boolean NOT NULL DEFAULT false,
  invited_at      timestamptz NOT NULL DEFAULT now(),
  joined_at       timestamptz,          -- first time they really joined
  last_joined_at  timestamptz,
  PRIMARY KEY (meeting_id, profile_id)
);
CREATE INDEX IF NOT EXISTS meeting_participants_profile_idx ON meeting_participants(profile_id);
ALTER TABLE meeting_participants ENABLE ROW LEVEL SECURITY;

-- ── 2. Built-in templates (fixed agendas) ─────────────────────────────────
INSERT INTO meeting_templates (code, tenant_id, name, purpose, default_minutes, sort_order, agenda) VALUES
('team_sync', NULL, 'Weekly Team Sync', 'Keep the team aligned on progress, blockers and the plan until the next sync.', 30, 10, '[
  {"title":"Wins and updates","minutes":5,"guide":"What each person finished since the last sync."},
  {"title":"Progress on priorities","minutes":10,"guide":"Status of key tasks and targets; capture any numbers mentioned."},
  {"title":"Blockers and help needed","minutes":8,"guide":"What is stuck, why, and who needs what from whom."},
  {"title":"Plan until the next sync","minutes":5,"guide":"Who will do what, by when."},
  {"title":"Any other business","minutes":2,"guide":"Anything raised that was not on the agenda."}]'::jsonb),
('one_on_one', NULL, 'One-on-One', 'A private check-in between a manager and a team member.', 30, 20, '[
  {"title":"Check-in and wellbeing","minutes":5,"guide":"How the person is doing; workload and morale."},
  {"title":"Progress on goals","minutes":8,"guide":"Progress against goals/KRAs since the last 1:1."},
  {"title":"Challenges and support needed","minutes":7,"guide":"Problems faced and the support asked for."},
  {"title":"Feedback both ways","minutes":5,"guide":"Feedback given by the manager and by the team member."},
  {"title":"Growth and career","minutes":3,"guide":"Skills, training or career wishes discussed."},
  {"title":"Agreed next steps","minutes":2,"guide":"What each side agreed to do."}]'::jsonb),
('daily_standup', NULL, 'Daily Stand-up', 'A short daily round: done, doing, blocked.', 15, 30, '[
  {"title":"Done since yesterday","minutes":5,"guide":"What each person completed."},
  {"title":"Plan for today","minutes":5,"guide":"What each person will work on today."},
  {"title":"Blockers","minutes":5,"guide":"Anything stopping work, and who will unblock it."}]'::jsonb),
('performance_review', NULL, 'Performance Review Discussion', 'A structured review conversation on results, strengths and development.', 45, 40, '[
  {"title":"Goals and KPI results","minutes":12,"guide":"Results against each goal/KPI, with the numbers stated."},
  {"title":"Strengths shown","minutes":8,"guide":"Specific examples of good work."},
  {"title":"Areas to improve","minutes":10,"guide":"Specific gaps and examples."},
  {"title":"Rating and feedback","minutes":8,"guide":"Ratings discussed and the employee''s response."},
  {"title":"Development plan","minutes":5,"guide":"Training, support and targets for the next period."},
  {"title":"Next steps","minutes":2,"guide":"Follow-ups and dates."}]'::jsonb),
('monthly_review', NULL, 'Monthly Business Review', 'Review the month''s numbers against target and agree the plan for next month.', 60, 50, '[
  {"title":"Numbers vs target","minutes":15,"guide":"Sales/output and other figures against target; capture every number."},
  {"title":"Highlights","minutes":8,"guide":"What went well and why."},
  {"title":"Issues and root causes","minutes":15,"guide":"What went wrong, why, and its impact."},
  {"title":"Customer and staff feedback","minutes":7,"guide":"Feedback from customers or staff that was shared."},
  {"title":"Decisions needed","minutes":7,"guide":"Decisions taken or still pending, and who decides."},
  {"title":"Action plan for next month","minutes":8,"guide":"Owners, actions and deadlines."}]'::jsonb),
('project_kickoff', NULL, 'Project Kick-off', 'Start a project with a shared understanding of scope, owners and timeline.', 45, 60, '[
  {"title":"Objective and scope","minutes":10,"guide":"What the project must achieve and what is out of scope."},
  {"title":"Roles and owners","minutes":8,"guide":"Who owns which part."},
  {"title":"Timeline and milestones","minutes":10,"guide":"Key dates and milestones."},
  {"title":"Risks and dependencies","minutes":10,"guide":"What could go wrong and what the project depends on."},
  {"title":"Next steps","minutes":7,"guide":"First actions with owners and dates."}]'::jsonb),
('hr_briefing', NULL, 'HR Policy Briefing', 'Explain a policy or change to the team and capture their questions.', 30, 70, '[
  {"title":"Purpose and context","minutes":5,"guide":"Why the policy or change is being introduced."},
  {"title":"Policy explained","minutes":12,"guide":"The rules, dates and who is affected."},
  {"title":"Questions and concerns","minutes":10,"guide":"Every question or concern raised, and the answer given."},
  {"title":"Acknowledgement and next steps","minutes":3,"guide":"What employees must do next and by when."}]'::jsonb)
ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, purpose = EXCLUDED.purpose, default_minutes = EXCLUDED.default_minutes,
  sort_order = EXCLUDED.sort_order, agenda = EXCLUDED.agenda, updated_at = now();

-- ── 3. Helpers ────────────────────────────────────────────────────────────
-- Errors use work_fail(): MESSAGE = what to show, DETAIL = machine code (as work_api).
CREATE OR REPLACE FUNCTION meeting_ctx()
RETURNS work_ctx LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := work_ctx_load();
BEGIN
  IF NOT ai_feature_enabled(c.tenant, c.outlet, 'meeting_room') THEN
    PERFORM work_fail('FEATURE_DISABLED', 'Meeting Room is switched off for this company.');
  END IF;
  RETURN c;
END;
$$;

-- HR, managers, HODs and management may host. Everyone may be invited and join.
CREATE OR REPLACE FUNCTION meeting_can_host(c work_ctx)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT c.role IN ('admin','superadmin','manager','hod','management');
$$;

-- Who this host may invite: HR and management anyone in the company; a manager/HOD their
-- reporting tree, plus HR (so HR can sit in on any team meeting).
CREATE OR REPLACE FUNCTION meeting_invitable(c work_ctx, p_ids uuid[])
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(ARRAY(
    SELECT p.id FROM profiles p
    WHERE p.id = ANY (p_ids[1:100]) AND p.id <> c.me AND p.tenant_id = c.tenant AND p.status = 'Active'
      AND (c.overseer OR c.role = 'management' OR p.id = ANY (c.team) OR p.role IN ('admin','superadmin'))), '{}'::uuid[]);
$$;

CREATE OR REPLACE FUNCTION meeting_clean_agenda(p jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v jsonb := '[]'::jsonb;
  e jsonb;
  v_title text;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'array' THEN RAISE EXCEPTION 'Add at least one agenda item.' USING ERRCODE = 'P0001', DETAIL = 'VALIDATION'; END IF;
  FOR e IN SELECT x FROM jsonb_array_elements(p) x LOOP
    v_title := btrim(COALESCE(e->>'title', ''));
    CONTINUE WHEN v_title = '';
    v := v || jsonb_build_array(jsonb_build_object(
      'title', left(v_title, 120),
      'minutes', LEAST(GREATEST(COALESCE(NULLIF(e->>'minutes', '')::int, 5), 1), 120),
      'guide', left(btrim(COALESCE(e->>'guide', '')), 300)));
  END LOOP;
  IF jsonb_array_length(v) = 0 THEN RAISE EXCEPTION 'Add at least one agenda item.' USING ERRCODE = 'P0001', DETAIL = 'VALIDATION'; END IF;
  IF jsonb_array_length(v) > 15 THEN RAISE EXCEPTION 'A template has at most 15 agenda items.' USING ERRCODE = 'P0001', DETAIL = 'VALIDATION'; END IF;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION meeting_when(p timestamptz)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT to_char(p AT TIME ZONE 'Asia/Kolkata', 'Dy DD Mon, HH12:MI AM');
$$;

-- The meeting as this person may see it (NOT_FOUND when they are not part of it).
CREATE OR REPLACE FUNCTION meeting_row(c work_ctx, p_id uuid)
RETURNS meetings LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m meetings;
BEGIN
  SELECT * INTO m FROM meetings
  WHERE id = p_id AND tenant_id = c.tenant
    AND (c.overseer OR host_id = c.me OR EXISTS (SELECT 1 FROM meeting_participants x WHERE x.meeting_id = p_id AND x.profile_id = c.me));
  IF m.id IS NULL THEN PERFORM work_fail('NOT_FOUND', 'Meeting not found.'); END IF;
  RETURN m;
END;
$$;

CREATE OR REPLACE FUNCTION meeting_json(c work_ctx, m meetings, p_full boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  me meeting_participants;
  v_host boolean := m.host_id = c.me;
  v_people jsonb;
  v_see_notes boolean;
BEGIN
  SELECT * INTO me FROM meeting_participants WHERE meeting_id = m.id AND profile_id = c.me;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('employeeId', x.profile_id, 'name', COALESCE(work_name(x.profile_id), 'Someone'),
                                               'isHost', x.is_host, 'joinedAt', work_iso(x.joined_at))
                            ORDER BY x.is_host DESC, lower(COALESCE(work_name(x.profile_id), ''))), '[]'::jsonb)
    INTO v_people
  FROM meeting_participants x WHERE x.meeting_id = m.id;
  -- Notes are for the people who were there (and HR).
  v_see_notes := v_host OR c.overseer OR me.joined_at IS NOT NULL;
  RETURN jsonb_build_object(
    'id', m.id, 'title', m.title, 'templateName', m.template_name, 'mode', m.mode, 'status', m.status,
    'scheduledAt', work_iso(m.scheduled_at), 'durationMin', m.duration_min, 'location', m.location,
    'host', jsonb_build_object('employeeId', m.host_id, 'name', COALESCE(work_name(m.host_id), 'Someone')),
    'isHost', v_host, 'joined', me.joined_at IS NOT NULL,
    'startedAt', work_iso(m.started_at), 'endedAt', work_iso(m.ended_at),
    'participantCount', jsonb_array_length(v_people),
    'notesStatus', m.notes_status,
    'hasNotes', m.notes_status = 'ready' AND v_see_notes)
  || CASE WHEN p_full THEN jsonb_build_object(
    'agenda', m.agenda,
    'participants', v_people,
    'notes', CASE WHEN v_see_notes AND m.notes_status = 'ready' THEN m.notes END,
    'notesError', CASE WHEN v_host OR c.overseer THEN m.notes_error END,
    'notesSentAt', work_iso(m.notes_sent_at),
    'hostNotes', CASE WHEN v_host THEN m.host_notes END,
    'hasTranscript', m.transcript IS NOT NULL AND v_see_notes,
    'transcriptChars', m.transcript_chars,
    'canEdit', (v_host OR c.overseer) AND m.status = 'scheduled')
  ELSE '{}'::jsonb END;
END;
$$;

-- ── 4. Templates ──────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION meeting_templates_list()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'purpose', t.purpose, 'agenda', t.agenda,
                                        'defaultMinutes', t.default_minutes, 'builtIn', t.tenant_id IS NULL,
                                        'canEdit', t.tenant_id IS NOT NULL AND c.overseer)
                     ORDER BY (t.tenant_id IS NULL), t.sort_order, lower(t.name))
    FROM meeting_templates t
    WHERE (t.tenant_id IS NULL OR t.tenant_id = c.tenant) AND t.archived_at IS NULL), '[]'::jsonb);
END;
$$;

-- HR only. { id?, name, purpose, defaultMinutes, agenda:[{title, minutes, guide}] } → id
CREATE OR REPLACE FUNCTION meeting_template_save(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
  v_id uuid := work_uuid(p->>'id');
  v_name text := btrim(COALESCE(p->>'name', ''));
  v_agenda jsonb := meeting_clean_agenda(p->'agenda');
  v_minutes int := LEAST(GREATEST(COALESCE(NULLIF(p->>'defaultMinutes', '')::int, 30), 5), 480);
BEGIN
  IF NOT c.overseer THEN PERFORM work_fail('FORBIDDEN', 'Only HR can manage meeting templates.'); END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN PERFORM work_fail('VALIDATION', 'Give the template a name (up to 80 characters).'); END IF;
  IF v_id IS NULL THEN
    INSERT INTO meeting_templates (tenant_id, name, purpose, agenda, default_minutes, created_by)
    VALUES (c.tenant, v_name, left(btrim(COALESCE(p->>'purpose', '')), 300), v_agenda, v_minutes, c.me)
    RETURNING id INTO v_id;
  ELSE
    UPDATE meeting_templates SET name = v_name, purpose = left(btrim(COALESCE(p->>'purpose', '')), 300),
           agenda = v_agenda, default_minutes = v_minutes, updated_at = now()
    WHERE id = v_id AND tenant_id = c.tenant AND archived_at IS NULL;
    IF NOT FOUND THEN PERFORM work_fail('NOT_FOUND', 'Built-in templates cannot be changed; make a copy instead.'); END IF;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION meeting_template_archive(p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
BEGIN
  IF NOT c.overseer THEN PERFORM work_fail('FORBIDDEN', 'Only HR can manage meeting templates.'); END IF;
  UPDATE meeting_templates SET archived_at = now(), updated_at = now() WHERE id = p_id AND tenant_id = c.tenant AND archived_at IS NULL;
  IF NOT FOUND THEN PERFORM work_fail('NOT_FOUND', 'Template not found (built-in templates cannot be removed).'); END IF;
END;
$$;

-- ── 5. Meetings ───────────────────────────────────────────────────────────
-- { title, templateId, mode, scheduledAt?, durationMin?, location?, participantIds[] } → id
CREATE OR REPLACE FUNCTION meeting_create(p jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
  t meeting_templates;
  v_title text := btrim(COALESCE(p->>'title', ''));
  v_mode text := COALESCE(NULLIF(p->>'mode', ''), 'online');
  v_at timestamptz;
  v_wanted uuid[] := array_remove(work_uuids(p->'participantIds'), c.me);
  v_people uuid[];
  v_id uuid;
  v_who text := COALESCE(work_name(c.me), 'Someone');
BEGIN
  IF NOT meeting_can_host(c) THEN PERFORM work_fail('FORBIDDEN', 'Only HR and managers can set up meetings.'); END IF;
  SELECT * INTO t FROM meeting_templates WHERE id = work_uuid(p->>'templateId') AND (tenant_id IS NULL OR tenant_id = c.tenant) AND archived_at IS NULL;
  IF t.id IS NULL THEN PERFORM work_fail('VALIDATION', 'Pick an agenda template.'); END IF;
  IF v_title = '' THEN v_title := t.name; END IF;
  IF char_length(v_title) > 200 THEN PERFORM work_fail('VALIDATION', 'The title is up to 200 characters.'); END IF;
  IF v_mode NOT IN ('online','in_person') THEN PERFORM work_fail('VALIDATION', 'Choose online or in person.'); END IF;
  BEGIN
    v_at := COALESCE(NULLIF(p->>'scheduledAt', '')::timestamptz, now());
  EXCEPTION WHEN OTHERS THEN PERFORM work_fail('VALIDATION', 'The date and time are not valid.');
  END;
  IF v_at < now() - interval '15 minutes' THEN PERFORM work_fail('VALIDATION', 'Pick a time that is not in the past.'); END IF;
  IF cardinality(v_wanted) = 0 THEN PERFORM work_fail('VALIDATION', 'Add at least one person to the meeting.'); END IF;
  IF cardinality(v_wanted) > 100 THEN PERFORM work_fail('VALIDATION', 'A meeting has at most 100 people.'); END IF;
  v_people := meeting_invitable(c, v_wanted);
  IF cardinality(v_people) <> cardinality(ARRAY(SELECT DISTINCT unnest(v_wanted))) THEN
    PERFORM work_fail('VALIDATION', 'You can invite only active people from your team (and HR).');
  END IF;

  INSERT INTO meetings (tenant_id, title, template_id, template_name, agenda, mode, scheduled_at, duration_min, location, host_id)
  VALUES (c.tenant, v_title, t.id, t.name, t.agenda, v_mode, v_at,
          LEAST(GREATEST(COALESCE(NULLIF(p->>'durationMin', '')::int, t.default_minutes), 5), 480),
          NULLIF(left(btrim(COALESCE(p->>'location', '')), 200), ''), c.me)
  RETURNING id INTO v_id;
  INSERT INTO meeting_participants (meeting_id, profile_id, tenant_id, is_host) VALUES (v_id, c.me, c.tenant, true);
  INSERT INTO meeting_participants (meeting_id, profile_id, tenant_id) SELECT v_id, x, c.tenant FROM unnest(v_people) x ON CONFLICT DO NOTHING;

  PERFORM work_notify(c.tenant, v_people, c.me, 'meeting_invite',
    format('%s invited you to "%s"', v_who, v_title),
    format('%s · %s%s', meeting_when(v_at), CASE v_mode WHEN 'online' THEN 'Online' ELSE 'In person' END,
           COALESCE(' · ' || NULLIF(left(btrim(COALESCE(p->>'location', '')), 200), ''), '')),
    'meetings', v_id);
  RETURN v_id;
END;
$$;

-- Host or HR, before the meeting starts: { title?, scheduledAt?, durationMin?, location?, addIds[], removeIds[] }
CREATE OR REPLACE FUNCTION meeting_update(p_id uuid, p jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
  m meetings := meeting_row(c, p_id);
  v_at timestamptz;
  v_add uuid[];
  v_wanted uuid[] := work_uuids(p->'addIds');
  v_all uuid[];
BEGIN
  IF m.host_id IS DISTINCT FROM c.me AND NOT c.overseer THEN PERFORM work_fail('FORBIDDEN', 'Only the host can change this meeting.'); END IF;
  IF m.status <> 'scheduled' THEN PERFORM work_fail('VALIDATION', 'This meeting has already started or ended.'); END IF;
  IF p ? 'scheduledAt' THEN
    BEGIN v_at := (p->>'scheduledAt')::timestamptz;
    EXCEPTION WHEN OTHERS THEN PERFORM work_fail('VALIDATION', 'The date and time are not valid.');
    END;
    IF v_at < now() - interval '15 minutes' THEN PERFORM work_fail('VALIDATION', 'Pick a time that is not in the past.'); END IF;
  END IF;
  IF p ? 'title' AND char_length(btrim(COALESCE(p->>'title', ''))) NOT BETWEEN 1 AND 200 THEN
    PERFORM work_fail('VALIDATION', 'The title is 1–200 characters.');
  END IF;
  UPDATE meetings SET
    title = CASE WHEN p ? 'title' THEN btrim(p->>'title') ELSE title END,
    scheduled_at = COALESCE(v_at, scheduled_at),
    duration_min = CASE WHEN p ? 'durationMin' THEN LEAST(GREATEST(COALESCE(NULLIF(p->>'durationMin', '')::int, duration_min), 5), 480) ELSE duration_min END,
    location = CASE WHEN p ? 'location' THEN NULLIF(left(btrim(COALESCE(p->>'location', '')), 200), '') ELSE location END,
    updated_at = now()
  WHERE id = p_id;

  DELETE FROM meeting_participants WHERE meeting_id = p_id AND NOT is_host AND profile_id = ANY (work_uuids(p->'removeIds'));
  IF cardinality(v_wanted) > 0 THEN
    v_add := meeting_invitable(c, v_wanted);
    IF cardinality(v_add) <> cardinality(ARRAY(SELECT DISTINCT unnest(array_remove(v_wanted, c.me)))) THEN
      PERFORM work_fail('VALIDATION', 'You can invite only active people from your team (and HR).');
    END IF;
    v_add := ARRAY(SELECT x FROM unnest(v_add) x WHERE NOT EXISTS (SELECT 1 FROM meeting_participants y WHERE y.meeting_id = p_id AND y.profile_id = x));
    INSERT INTO meeting_participants (meeting_id, profile_id, tenant_id) SELECT p_id, x, c.tenant FROM unnest(v_add) x ON CONFLICT DO NOTHING;
  END IF;
  IF (SELECT count(*) FROM meeting_participants WHERE meeting_id = p_id) > 101 THEN
    PERFORM work_fail('VALIDATION', 'A meeting has at most 100 people.');
  END IF;

  SELECT * INTO m FROM meetings WHERE id = p_id;
  PERFORM work_notify(c.tenant, v_add, c.me, 'meeting_invite',
    format('%s invited you to "%s"', COALESCE(work_name(c.me), 'Someone'), m.title),
    format('%s · %s', meeting_when(m.scheduled_at), CASE m.mode WHEN 'online' THEN 'Online' ELSE 'In person' END), 'meetings', p_id);
  IF v_at IS NOT NULL THEN
    v_all := ARRAY(SELECT profile_id FROM meeting_participants WHERE meeting_id = p_id AND NOT (profile_id = ANY (COALESCE(v_add, '{}'))));
    PERFORM work_notify(c.tenant, v_all, c.me, 'meeting_update', format('"%s" moved', m.title),
      format('New time: %s', meeting_when(m.scheduled_at)), 'meetings', p_id);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION meeting_cancel(p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
  m meetings := meeting_row(c, p_id);
BEGIN
  IF m.host_id IS DISTINCT FROM c.me AND NOT c.overseer THEN PERFORM work_fail('FORBIDDEN', 'Only the host can cancel this meeting.'); END IF;
  IF m.status <> 'scheduled' THEN PERFORM work_fail('VALIDATION', 'Only a meeting that has not started can be cancelled.'); END IF;
  UPDATE meetings SET status = 'cancelled', updated_at = now() WHERE id = p_id;
  PERFORM work_notify(c.tenant, ARRAY(SELECT profile_id FROM meeting_participants WHERE meeting_id = p_id), c.me, 'meeting_update',
    format('"%s" was cancelled', m.title), format('It was planned for %s.', meeting_when(m.scheduled_at)), 'meetings', p_id);
END;
$$;

-- p_scope: 'upcoming' (scheduled + live), 'past' (ended + cancelled; p_before = cursor), 'company' (HR: everything, newest first)
CREATE OR REPLACE FUNCTION meeting_list(p_scope text DEFAULT 'upcoming', p_before timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
  v_scope text := COALESCE(NULLIF(p_scope, ''), 'upcoming');
BEGIN
  IF v_scope = 'company' AND NOT c.overseer THEN v_scope := 'past'; END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(meeting_json(c, s.m, false) ORDER BY
             CASE WHEN v_scope = 'upcoming' THEN extract(epoch FROM (s.m).scheduled_at) ELSE -extract(epoch FROM (s.m).scheduled_at) END)
    FROM (SELECT m FROM meetings m
          WHERE m.tenant_id = c.tenant
            AND (v_scope = 'company' OR m.host_id = c.me
                 OR EXISTS (SELECT 1 FROM meeting_participants x WHERE x.meeting_id = m.id AND x.profile_id = c.me))
            AND CASE v_scope WHEN 'upcoming' THEN m.status IN ('scheduled','live')
                             WHEN 'past' THEN m.status IN ('ended','cancelled')
                             ELSE true END
            AND (p_before IS NULL OR m.scheduled_at < p_before)
          ORDER BY CASE WHEN v_scope = 'upcoming' THEN m.scheduled_at END ASC, m.scheduled_at DESC
          LIMIT 50) s), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION meeting_get(p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
BEGIN
  RETURN meeting_json(c, meeting_row(c, p_id), true);
END;
$$;

-- The transcript, for the people who were there (and HR). Loaded on demand (it can be large).
CREATE OR REPLACE FUNCTION meeting_transcript(p_id uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
  m meetings := meeting_row(c, p_id);
BEGIN
  IF NOT (m.host_id = c.me OR c.overseer
          OR EXISTS (SELECT 1 FROM meeting_participants x WHERE x.meeting_id = p_id AND x.profile_id = c.me AND x.joined_at IS NOT NULL)) THEN
    PERFORM work_fail('FORBIDDEN', 'The transcript is for the people who attended.');
  END IF;
  RETURN m.transcript;
END;
$$;

-- Host: link an action item of the notes to the task made from it ({index, taskId}).
CREATE OR REPLACE FUNCTION meeting_link_task(p_id uuid, p_index int, p_task uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx := meeting_ctx();
  m meetings := meeting_row(c, p_id);
BEGIN
  IF m.host_id IS DISTINCT FROM c.me AND NOT c.overseer THEN PERFORM work_fail('FORBIDDEN', 'Only the host can do this.'); END IF;
  IF m.notes IS NULL OR p_index < 0 OR p_index >= jsonb_array_length(COALESCE(m.notes->'action_items', '[]')) THEN
    PERFORM work_fail('VALIDATION', 'That action item does not exist.');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM project_tasks t WHERE t.id = p_task AND t.tenant_id = c.tenant) THEN
    PERFORM work_fail('VALIDATION', 'That task does not exist.');
  END IF;
  UPDATE meetings SET notes = jsonb_set(notes, ARRAY['action_items', p_index::text, 'task_id'], to_jsonb(p_task::text)), updated_at = now()
  WHERE id = p_id;
END;
$$;

-- ── 6. Called by the edge functions (service role) ────────────────────────
-- meeting-join: may this person join? Marks them joined; the host's first join starts the meeting.
CREATE OR REPLACE FUNCTION meeting_join_check(p_meeting uuid, p_profile uuid, p_mark boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  pr profiles;
  m meetings;
  x meeting_participants;
BEGIN
  SELECT * INTO pr FROM profiles WHERE id = p_profile AND status = 'Active';
  IF pr.id IS NULL THEN RETURN jsonb_build_object('error', 'Your account is not active.', 'status', 403); END IF;
  IF NOT ai_feature_enabled(pr.tenant_id, pr.outlet_id, 'meeting_room') THEN
    RETURN jsonb_build_object('error', 'Meeting Room is switched off for this company.', 'status', 403, 'code', 'disabled');
  END IF;
  SELECT * INTO m FROM meetings WHERE id = p_meeting AND tenant_id = pr.tenant_id;
  SELECT * INTO x FROM meeting_participants WHERE meeting_id = p_meeting AND profile_id = p_profile;
  IF m.id IS NULL OR x.profile_id IS NULL THEN RETURN jsonb_build_object('error', 'You are not invited to this meeting.', 'status', 404); END IF;
  IF m.status = 'cancelled' THEN RETURN jsonb_build_object('error', 'This meeting was cancelled.', 'status', 409); END IF;
  IF m.status = 'ended' THEN RETURN jsonb_build_object('error', 'This meeting has ended.', 'status', 409); END IF;
  IF m.status = 'scheduled' AND m.host_id IS DISTINCT FROM p_profile THEN
    RETURN jsonb_build_object('error', 'The host has not started the meeting yet.', 'status', 409, 'code', 'not_started');
  END IF;
  IF m.mode = 'in_person' AND m.host_id IS DISTINCT FROM p_profile THEN
    RETURN jsonb_build_object('error', 'This is an in-person meeting; only the host''s device takes the notes.', 'status', 409);
  END IF;
  IF p_mark THEN
    UPDATE meeting_participants SET joined_at = COALESCE(joined_at, now()), last_joined_at = now()
    WHERE meeting_id = p_meeting AND profile_id = p_profile;
    IF m.status = 'scheduled' THEN
      UPDATE meetings SET status = 'live', started_at = now(), updated_at = now() WHERE id = p_meeting;
      PERFORM work_notify(m.tenant_id, ARRAY(SELECT profile_id FROM meeting_participants WHERE meeting_id = p_meeting AND NOT is_host),
        p_profile, 'meeting_started', format('"%s" has started', m.title),
        CASE m.mode WHEN 'online' THEN 'Join now from Meeting Room.' ELSE COALESCE('In person · ' || m.location, 'In person') END,
        'meetings', p_meeting);
    END IF;
  END IF;
  RETURN jsonb_build_object('ok', true, 'mode', m.mode, 'title', m.title, 'isHost', m.host_id = p_profile,
    'room', 'crewcore-' || m.id::text, 'name', COALESCE(work_name(p_profile), pr.email), 'tenantId', m.tenant_id);
END;
$$;

-- meeting-finish, step 1: the host ends the meeting and hands over the transcript.
-- Returns what the AI needs. p_attended (in person): who was in the room.
CREATE OR REPLACE FUNCTION meeting_finish_begin(p_meeting uuid, p_profile uuid, p_transcript text, p_host_notes text, p_attended uuid[], p_retry boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m meetings;
BEGIN
  SELECT * INTO m FROM meetings WHERE id = p_meeting FOR UPDATE;
  IF m.id IS NULL OR m.host_id IS DISTINCT FROM p_profile THEN
    RETURN jsonb_build_object('error', 'Only the host can end the meeting and write the notes.', 'status', 403);
  END IF;
  IF NOT ai_feature_enabled(m.tenant_id, (SELECT outlet_id FROM profiles WHERE id = p_profile), 'meeting_room') THEN
    RETURN jsonb_build_object('error', 'Meeting Room is switched off for this company.', 'status', 403, 'code', 'disabled');
  END IF;
  IF m.status = 'cancelled' THEN RETURN jsonb_build_object('error', 'This meeting was cancelled.', 'status', 409); END IF;
  IF m.notes_status = 'pending' AND m.updated_at > now() - interval '5 minutes' THEN
    RETURN jsonb_build_object('error', 'The notes are already being written.', 'status', 409, 'code', 'pending');
  END IF;
  IF p_retry THEN
    IF m.transcript IS NULL THEN RETURN jsonb_build_object('error', 'There is no saved transcript to write notes from.', 'status', 409); END IF;
  ELSE
    IF m.status = 'ended' AND m.notes_status = 'ready' THEN RETURN jsonb_build_object('error', 'The notes for this meeting are already written.', 'status', 409); END IF;
    UPDATE meetings SET
      transcript = NULLIF(left(COALESCE(p_transcript, ''), 400000), ''),
      transcript_chars = char_length(COALESCE(p_transcript, '')),
      host_notes = NULLIF(left(btrim(COALESCE(p_host_notes, '')), 20000), '')
    WHERE id = p_meeting;
    -- In person: the host says who was in the room (only invited people count).
    IF m.mode = 'in_person' THEN
      UPDATE meeting_participants SET joined_at = COALESCE(joined_at, COALESCE(m.started_at, now()))
      WHERE meeting_id = p_meeting AND (is_host OR profile_id = ANY (COALESCE(p_attended, '{}')));
    END IF;
  END IF;
  UPDATE meetings SET status = 'ended', ended_at = COALESCE(ended_at, now()), started_at = COALESCE(started_at, now()),
         notes_status = 'pending', notes_error = NULL, updated_at = now()
  WHERE id = p_meeting
  RETURNING * INTO m;

  -- Size-lean: transcripts older than 90 days in this company are dropped (the notes stay).
  UPDATE meetings SET transcript = NULL WHERE tenant_id = m.tenant_id AND transcript IS NOT NULL AND ended_at < now() - interval '90 days';

  RETURN jsonb_build_object('ok', true, 'id', m.id, 'tenantId', m.tenant_id, 'title', m.title, 'template', m.template_name,
    'mode', m.mode, 'agenda', m.agenda, 'date', to_char(COALESCE(m.started_at, m.scheduled_at) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'),
    'transcript', m.transcript, 'hostNotes', m.host_notes, 'room', 'crewcore-' || m.id::text,
    'attendees', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.profile_id, 'name', COALESCE(work_name(x.profile_id), 'Someone'), 'isHost', x.is_host))
                           FROM meeting_participants x WHERE x.meeting_id = p_meeting AND x.joined_at IS NOT NULL), '[]'::jsonb));
END;
$$;

-- meeting-finish, step 2: notes are ready → store and tell everyone who joined (in-app + push).
-- Returns the recipients' names and e-mails for the e-mail copy.
CREATE OR REPLACE FUNCTION meeting_finish_save(p_meeting uuid, p_notes jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m meetings;
  v_to uuid[];
BEGIN
  UPDATE meetings SET notes = p_notes, notes_status = 'ready', notes_error = NULL, notes_sent_at = now(), updated_at = now()
  WHERE id = p_meeting RETURNING * INTO m;
  IF m.id IS NULL THEN RETURN jsonb_build_object('error', 'Meeting not found.'); END IF;
  v_to := ARRAY(SELECT profile_id FROM meeting_participants WHERE meeting_id = p_meeting AND joined_at IS NOT NULL);
  PERFORM work_notify(m.tenant_id, v_to, NULL, 'meeting_notes', format('Notes from "%s"', m.title),
    left(COALESCE(p_notes->>'summary', ''), 300), 'meetings', p_meeting);
  RETURN jsonb_build_object('ok', true, 'recipients', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', COALESCE(work_name(p.id), ''), 'email', p.email))
    FROM profiles p WHERE p.id = ANY (v_to) AND p.status = 'Active'), '[]'::jsonb));
END;
$$;

CREATE OR REPLACE FUNCTION meeting_finish_fail(p_meeting uuid, p_error text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE meetings SET notes_status = 'failed', notes_error = left(COALESCE(p_error, 'The notes could not be written.'), 500), updated_at = now()
  WHERE id = p_meeting;
$$;

-- ── 7. Grants ─────────────────────────────────────────────────────────────
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname LIKE 'meeting\_%' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION meeting_templates_list()                   TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_template_save(jsonb)               TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_template_archive(uuid)             TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_create(jsonb)                      TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_update(uuid, jsonb)                TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_cancel(uuid)                       TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_list(text, timestamptz)            TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_get(uuid)                          TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_transcript(uuid)                   TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_link_task(uuid, int, uuid)         TO authenticated;
GRANT EXECUTE ON FUNCTION meeting_join_check(uuid, uuid, boolean)    TO service_role;
GRANT EXECUTE ON FUNCTION meeting_finish_begin(uuid, uuid, text, text, uuid[], boolean) TO service_role;
GRANT EXECUTE ON FUNCTION meeting_finish_save(uuid, jsonb)           TO service_role;
GRANT EXECUTE ON FUNCTION meeting_finish_fail(uuid, text)            TO service_role;

-- ── 8. Premium feature row (featureRegistry.js keeps it in sync too) ──────
INSERT INTO features (key, name, category, description, sort_order, is_premium) VALUES
  ('meeting_room', 'Meeting Room', 'Premium',
   'HR and managers hold online (video) or in-person meetings on fixed agenda templates; an AI note taker transcribes live and sends the notes, decisions and action items to everyone who joined.',
   730, true)
ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category,
  description = EXCLUDED.description, sort_order = EXCLUDED.sort_order, is_premium = EXCLUDED.is_premium;
