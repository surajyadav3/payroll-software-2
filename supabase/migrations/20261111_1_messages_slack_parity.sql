-- =============================================================
-- Messages: Slack-style features (user request 2026-11-11: "make the messaging like Slack,
-- all features Slack provides", web + mobile app). Builds on 20261010_23 + 20261105_2.
--
--   * Saved for later (+ reminder)    POST /work/messages/:id/save {saved, remindAt?, done?}
--                                      GET  /work/messages/saved?state=open|done
--   * Scheduled messages              POST /work/channels/:id/messages {…, sendAt}
--                                      GET  /work/messages/scheduled, PATCH/DELETE …/scheduled/:id
--   * @channel / @everyone / @here     notify every member (not in DMs; #general: HR + owners only)
--   * User groups (@hr-team)          GET/POST /work/groups, PATCH/DELETE /work/groups/:id;
--                                      post {groups:[id]} mentions every member
--   * Forward / share a message       POST /work/messages/:id/forward {channelId | employeeIds, comment}
--   * Thread reply "also send to channel"  post {threadRootId, alsoToChannel:true}
--   * Threads inbox + unread threads  GET /work/messages/threads, POST /work/messages/:id/thread-read
--   * Mark unread from here           POST /work/channels/:id/unread {messageId}
--   * Channel files / members         GET /work/channels/:id/files, GET …/members,
--                                      PATCH …/members/:pid {role}, DELETE …/members/:pid
--   * Posting permission              PATCH /work/channels/:id {postPolicy: everyone|admins}
--   * Custom status + Do Not Disturb  GET /work/status, PUT /work/status {emoji, text, clearAt, dndUntil}
--                                      (DND = no chat push; the bell still fills)
--   * Calls (Slack huddles)           POST /work/channels/:id/call -> a live online meeting tied to the
--                                      conversation; anyone who can see the conversation may join
--   * Search filters                  GET /work/messages/search?q&channelId&from&has=file|link|pin&after&before
--   * Push for every chat message     (before: only the first unread message of a conversation pushed)
--   * Voice notes / short videos      chat-files accepts audio + mp4/mov (still 5 MB)
--   * Housekeeping                    one cheap cron a minute: send due scheduled messages, fire saved-
--                                      message reminders, clear expired statuses, end calls left open
--                                      (6 h) and meetings left live (12 h)
--
-- Everything goes through work_api() (new routes in work_chat2_route(), tried first), so the web
-- and the app share one set of rules. Old clients keep working: new message fields are additions.
-- =============================================================

-- ── 1. Columns ─────────────────────────────────────────────────────────────
ALTER TABLE work_messages
  ADD COLUMN IF NOT EXISTS broadcast text,
  ADD COLUMN IF NOT EXISTS also_to_channel boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS shared jsonb,
  ADD COLUMN IF NOT EXISTS meeting_id uuid REFERENCES meetings(id) ON DELETE SET NULL;
DO $$ BEGIN
  ALTER TABLE work_messages ADD CONSTRAINT work_messages_broadcast_check CHECK (broadcast IS NULL OR broadcast IN ('channel','here'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE work_messages ADD CONSTRAINT work_messages_shared_size CHECK (shared IS NULL OR (jsonb_typeof(shared) = 'object' AND pg_column_size(shared) < 8192));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS work_messages_feed_idx ON work_messages (channel_id, created_at DESC, id DESC)
  WHERE thread_root_id IS NULL OR also_to_channel;
CREATE INDEX IF NOT EXISTS work_messages_broadcast_idx ON work_messages (channel_id, created_at DESC) WHERE broadcast IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_messages_meeting_idx ON work_messages (meeting_id) WHERE meeting_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_messages_threads_idx ON work_messages (tenant_id, last_reply_at DESC)
  WHERE thread_root_id IS NULL AND reply_count > 0;

ALTER TABLE work_channels ADD COLUMN IF NOT EXISTS post_policy text NOT NULL DEFAULT 'everyone';
DO $$ BEGIN
  ALTER TABLE work_channels ADD CONSTRAINT work_channels_post_policy_check CHECK (post_policy IN ('everyone','admins'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE meetings
  ADD COLUMN IF NOT EXISTS channel_id uuid REFERENCES work_channels(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_call boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS meetings_live_call_idx ON meetings (channel_id) WHERE is_call AND status = 'live';
CREATE INDEX IF NOT EXISTS meetings_live_idx ON meetings (started_at) WHERE status = 'live';

-- ── 2. Tables ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS work_message_saves (
  profile_id  uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  message_id  uuid NOT NULL REFERENCES work_messages(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  remind_at   timestamptz,
  reminded_at timestamptz,
  done_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (profile_id, message_id)
);
CREATE INDEX IF NOT EXISTS work_message_saves_due_idx ON work_message_saves (remind_at)
  WHERE remind_at IS NOT NULL AND reminded_at IS NULL AND done_at IS NULL;
ALTER TABLE work_message_saves ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS work_scheduled_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id  uuid NOT NULL REFERENCES work_channels(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  payload     jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND pg_column_size(payload) < 40000),
  send_at     timestamptz NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','cancelled','failed')),
  message_id  uuid REFERENCES work_messages(id) ON DELETE SET NULL,
  error       text CHECK (error IS NULL OR char_length(error) <= 300),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS work_scheduled_due_idx ON work_scheduled_messages (send_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS work_scheduled_author_idx ON work_scheduled_messages (author_id, status);
ALTER TABLE work_scheduled_messages ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS work_thread_reads (
  profile_id   uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  root_id      uuid NOT NULL REFERENCES work_messages(id) ON DELETE CASCADE,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  last_read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (profile_id, root_id)
);
ALTER TABLE work_thread_reads ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS work_user_groups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  handle      text NOT NULL CHECK (handle ~ '^[a-z0-9][a-z0-9_-]{1,29}$'),
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description text CHECK (description IS NULL OR char_length(description) <= 250),
  created_by  uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT work_user_groups_handle_uq UNIQUE (tenant_id, handle)
);
ALTER TABLE work_user_groups ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS work_user_group_members (
  group_id   uuid NOT NULL REFERENCES work_user_groups(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, profile_id)
);
CREATE INDEX IF NOT EXISTS work_user_group_members_profile_idx ON work_user_group_members (profile_id);
ALTER TABLE work_user_group_members ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS work_chat_status (
  profile_id uuid PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  emoji      text CHECK (emoji IS NULL OR char_length(emoji) <= 16),
  text       text CHECK (text IS NULL OR char_length(text) <= 100),
  clear_at   timestamptz,
  dnd_until  timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS work_chat_status_tenant_idx ON work_chat_status (tenant_id);
ALTER TABLE work_chat_status ENABLE ROW LEVEL SECURITY;

-- ── 3. Voice notes + short videos in chat-files (size limit unchanged, 5 MB) ──
UPDATE storage.buckets
SET allowed_mime_types = ARRAY(SELECT DISTINCT x FROM unnest(allowed_mime_types || ARRAY[
      'audio/mp4','audio/m4a','audio/x-m4a','audio/aac','audio/mpeg','audio/webm','audio/ogg','audio/wav',
      'video/mp4','video/quicktime']) x ORDER BY x)
WHERE id = 'chat-files';

-- ── 4. Small helpers ───────────────────────────────────────────────────────
-- Channel admin: an owner of the channel, or HR (admin) in a non-direct conversation.
CREATE OR REPLACE FUNCTION work_channel_admin(c work_ctx, a work_channel_access)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT a.kind <> 'direct' AND (COALESCE(a.role = 'owner', false) OR c.overseer);
$$;

-- A work_ctx for someone other than the caller (scheduled messages are posted as their author).
CREATE OR REPLACE FUNCTION work_ctx_for(p_profile uuid)
RETURNS work_ctx LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c work_ctx;
  v_status text;
BEGIN
  SELECT p.id, p.tenant_id, p.role, p.outlet_id, p.status INTO c.me, c.tenant, c.role, c.outlet, v_status
  FROM profiles p WHERE p.id = p_profile;
  IF c.me IS NULL OR c.tenant IS NULL OR v_status IS DISTINCT FROM 'Active' THEN
    PERFORM work_fail('FORBIDDEN', 'The author is no longer an active employee.');
  END IF;
  c.overseer := c.role IN ('admin','superadmin');
  c.team := work_team_ids(c.me);
  c.today := task_today();
  RETURN c;
END;
$$;

-- Like work_mentionable, for the (bigger) member list of user groups.
CREATE OR REPLACE FUNCTION work_mentionable_many(c work_ctx, a work_channel_access, p_ids uuid[])
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(ARRAY(
    SELECT e.id FROM profiles e
    WHERE e.id = ANY (p_ids[1:500]) AND e.tenant_id = c.tenant AND e.status = 'Active'
      AND (a.kind = 'public'
           OR EXISTS (SELECT 1 FROM work_channel_members m WHERE m.channel_id = a.id AND m.profile_id = e.id)
           OR (a.kind = 'project' AND EXISTS (SELECT 1 FROM projects p WHERE p.id = a.project_id AND (p.visibility = 'company'
                 OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.profile_id = e.id)))))), '{}'::uuid[]);
$$;

CREATE OR REPLACE FUNCTION work_channel_title(p_channel uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN ch.kind = 'direct' THEN NULL ELSE '#' || ch.name END FROM work_channels ch WHERE ch.id = p_channel;
$$;

-- ── 5. Posting a message (replaces 20261105_2's): posting policy, @channel/@here,
--       user groups, "also send to channel", my own thread read mark ──
CREATE OR REPLACE FUNCTION public.work_message_post(c work_ctx, p_channel uuid, i jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
  v_body text := btrim(COALESCE(i->>'body', ''));
  v_root uuid := work_uuid(i->>'threadRootId');
  v_key text := NULLIF(i->>'clientKey', '');
  v_also boolean := COALESCE((i->>'alsoToChannel')::boolean, false);
  v_files jsonb;
  v_mentions uuid[];
  v_group_people uuid[] := '{}';
  v_bcast text;
  v_bcast_ids uuid[] := '{}';
  v_policy text;
  v_id uuid;
  r work_messages;
BEGIN
  IF char_length(v_body) > 8000 THEN PERFORM work_fail('VALIDATION', 'A message is up to 8,000 characters.'); END IF;
  IF v_key IS NOT NULL AND char_length(v_key) > 80 THEN v_key := left(v_key, 80); END IF;
  IF a.archived THEN PERFORM work_fail('CHANNEL_ARCHIVED', 'This channel is archived.'); END IF;
  IF v_key IS NOT NULL THEN
    SELECT id INTO v_id FROM work_messages WHERE author_id = c.me AND client_key = v_key;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;   -- a retried send: already posted
  END IF;
  SELECT post_policy INTO v_policy FROM work_channels WHERE id = p_channel;
  IF v_root IS NULL AND v_policy = 'admins' AND NOT work_channel_admin(c, a) THEN
    PERFORM work_fail('FORBIDDEN', 'Only channel admins can post here. You can still reply in threads.');
  END IF;
  v_files := work_clean_attachments(c, p_channel, i->'attachments');
  IF v_body = '' AND jsonb_array_length(v_files) = 0 THEN PERFORM work_fail('VALIDATION', 'Write something first.'); END IF;
  IF a.kind <> 'direct' THEN
    v_bcast := CASE WHEN v_body ~* '(^|[^[:alnum:]_])@(channel|everyone)([^[:alnum:]_]|$)' THEN 'channel'
                    WHEN v_body ~* '(^|[^[:alnum:]_])@here([^[:alnum:]_]|$)' THEN 'here' END;
    IF v_bcast IS NOT NULL AND a.is_default AND NOT work_channel_admin(c, a) THEN
      PERFORM work_fail('FORBIDDEN', 'Only HR can notify everyone in #general. Remove @channel / @here and send again.');
    END IF;
  END IF;
  PERFORM work_ensure_member(c.tenant, p_channel, c.me);
  IF v_root IS NOT NULL THEN
    r := work_message_row(c, v_root);
    IF r.channel_id <> p_channel THEN PERFORM work_fail('VALIDATION', 'That thread is in another channel.'); END IF;
    IF r.thread_root_id IS NOT NULL THEN PERFORM work_fail('VALIDATION', 'Reply to the first message of the thread.'); END IF;
  END IF;
  v_mentions := work_mentionable(c, a, work_uuids(i->'mentions'));
  IF jsonb_typeof(i->'groups') = 'array' AND jsonb_array_length(i->'groups') > 0 THEN
    v_group_people := work_mentionable_many(c, a, ARRAY(
      SELECT DISTINCT gm.profile_id FROM work_user_group_members gm JOIN work_user_groups g ON g.id = gm.group_id
      WHERE g.id = ANY ((work_uuids(i->'groups'))[1:10]) AND g.tenant_id = c.tenant AND g.archived_at IS NULL));
    v_mentions := ARRAY(SELECT DISTINCT x FROM unnest(v_mentions || v_group_people) x);
  END IF;
  INSERT INTO work_messages (tenant_id, channel_id, author_id, kind, body, thread_root_id, mentions, client_key, attachments,
                             broadcast, also_to_channel)
  VALUES (c.tenant, p_channel, c.me, 'text', v_body, v_root, v_mentions, v_key, v_files, v_bcast, v_root IS NOT NULL AND v_also)
  RETURNING id INTO v_id;
  IF v_root IS NOT NULL THEN
    UPDATE work_messages SET reply_count = reply_count + 1, last_reply_at = now(), bumped_at = now() WHERE id = v_root;
    INSERT INTO work_thread_reads (profile_id, root_id, tenant_id, last_read_at) VALUES (c.me, v_root, c.tenant, now())
    ON CONFLICT (profile_id, root_id) DO UPDATE SET last_read_at = now();
    IF v_also THEN UPDATE work_channels SET last_message_at = now() WHERE id = p_channel; END IF;
  ELSE
    UPDATE work_channels SET last_message_at = now() WHERE id = p_channel;
  END IF;
  UPDATE work_channel_members SET last_read_at = now() WHERE channel_id = p_channel AND profile_id = c.me;

  IF v_bcast IS NOT NULL THEN
    v_bcast_ids := ARRAY(SELECT m.profile_id FROM work_channel_members m
                         WHERE m.channel_id = p_channel AND m.profile_id <> c.me AND m.notify IS DISTINCT FROM 'none');
  END IF;
  PERFORM work_chat_notify(c, a, p_channel, v_root,
    CASE WHEN v_body = '' THEN '📎 ' || CASE WHEN jsonb_array_length(v_files) = 1 THEN v_files->0->>'name' ELSE jsonb_array_length(v_files) || ' files' END ELSE v_body END,
    ARRAY(SELECT DISTINCT x FROM unnest(v_mentions || v_bcast_ids) x));
  RETURN v_id;
END;
$function$;

-- ── 6. Reading: channel feed (thread replies sent to the channel too), message JSON, channel JSON,
--       unread totals and mentions count @channel / @here ──
CREATE OR REPLACE FUNCTION public.work_messages_list(c work_ctx, p_channel uuid, q jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
  v_limit int := LEAST(GREATEST(COALESCE(NULLIF(q->>'limit', '')::int, 50), 1), 100);
  v_before_at timestamptz;
  v_before_id uuid;
  v_after timestamptz := NULLIF(q->>'after', '')::timestamptz;
  v_rows work_messages[];
  v_more boolean;
  v_last work_messages;
BEGIN
  IF NULLIF(q->>'before', '') IS NOT NULL THEN
    BEGIN
      v_before_at := split_part(q->>'before', '|', 1)::timestamptz;
      v_before_id := split_part(q->>'before', '|', 2)::uuid;
    EXCEPTION WHEN OTHERS THEN
      PERFORM work_fail('VALIDATION', 'That page marker is not valid.');
    END;
  END IF;
  -- v_rows is newest first; the page is returned oldest first.
  SELECT array_agg(s.x ORDER BY (s.x).created_at DESC, (s.x).id DESC) INTO v_rows
  FROM (SELECT x FROM work_messages x
        WHERE x.channel_id = p_channel AND (x.thread_root_id IS NULL OR x.also_to_channel)
          AND (v_before_at IS NULL OR (x.created_at, x.id) < (v_before_at, v_before_id))
          AND (v_after IS NULL OR x.created_at > v_after OR x.edited_at > v_after OR x.deleted_at > v_after
               OR x.last_reply_at > v_after OR x.bumped_at > v_after)
        ORDER BY x.created_at DESC, x.id DESC
        LIMIT v_limit + 1) s;
  v_more := COALESCE(cardinality(v_rows), 0) > v_limit;
  IF v_more THEN v_rows := v_rows[1:v_limit]; END IF;
  v_last := v_rows[cardinality(v_rows)];
  RETURN jsonb_build_object(
    'data', COALESCE((SELECT jsonb_agg(work_message_json(c, v_rows[i]) ORDER BY i DESC) FROM generate_subscripts(v_rows, 1) i), '[]'::jsonb),
    'hasMore', v_more,
    'nextCursor', CASE WHEN v_more THEN to_char(v_last.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || v_last.id END,
    'serverTime', work_iso(now() - interval '3 seconds'));
END;
$function$;

CREATE OR REPLACE FUNCTION public.work_message_json(c work_ctx, m work_messages)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT jsonb_build_object(
    'id', m.id, 'channelId', m.channel_id,
    'author', CASE WHEN m.author_id IS NULL THEN NULL ELSE jsonb_build_object('employeeId', m.author_id, 'name', work_name(m.author_id)) END,
    'kind', m.kind,
    'body', CASE WHEN m.deleted_at IS NULL THEN m.body ELSE '' END,
    'attachments', CASE WHEN m.deleted_at IS NULL THEN m.attachments ELSE '[]'::jsonb END,
    'deleted', m.deleted_at IS NOT NULL,
    'threadRootId', m.thread_root_id,
    'task', CASE WHEN m.task_id IS NULL THEN NULL ELSE (
      SELECT jsonb_build_object('id', t.id, 'key', COALESCE(p.key, 'T') || '-' || t.number, 'title', t.title, 'status', t.stage, 'assignee', work_name(t.assigned_to))
      FROM project_tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = m.task_id AND t.deleted_at IS NULL) END,
    'mentioned', COALESCE((SELECT jsonb_agg(jsonb_build_object('employeeId', x, 'name', COALESCE(work_name(x), 'Someone'))) FROM unnest(m.mentions[1:30]) x), '[]'::jsonb),
    'mentionedMe', c.me = ANY (m.mentions) OR (m.broadcast IS NOT NULL AND m.author_id IS DISTINCT FROM c.me),
    'replyCount', m.reply_count,
    'lastReplyAt', work_iso(m.last_reply_at),
    'reactions', COALESCE((SELECT jsonb_agg(jsonb_build_object('emoji', r.emoji, 'count', r.n, 'mine', r.mine, 'names', r.names) ORDER BY r.first)
                           FROM (SELECT x.emoji, count(*) AS n, bool_or(x.profile_id = c.me) AS mine, min(x.created_at) AS first,
                                        (array_agg(COALESCE(work_name(x.profile_id), 'Someone') ORDER BY x.created_at))[1:10] AS names
                                 FROM work_message_reactions x WHERE x.message_id = m.id GROUP BY x.emoji) r), '[]'::jsonb),
    'pinned', m.pinned_at IS NOT NULL AND m.deleted_at IS NULL,
    'pinnedBy', CASE WHEN m.pinned_at IS NOT NULL THEN work_name(m.pinned_by) END,
    'broadcast', m.broadcast,
    'alsoToChannel', m.also_to_channel,
    'shared', CASE WHEN m.deleted_at IS NULL THEN m.shared END,
    'call', CASE WHEN m.meeting_id IS NULL THEN NULL ELSE (
      SELECT jsonb_build_object('meetingId', mt.id, 'status', mt.status, 'title', mt.title,
                                'startedAt', work_iso(mt.started_at), 'endedAt', work_iso(mt.ended_at),
                                'joined', (SELECT count(*) FROM meeting_participants p WHERE p.meeting_id = mt.id AND p.joined_at IS NOT NULL))
      FROM meetings mt WHERE mt.id = m.meeting_id) END,
    'saved', EXISTS (SELECT 1 FROM work_message_saves s WHERE s.profile_id = c.me AND s.message_id = m.id AND s.done_at IS NULL),
    'createdAt', work_iso(m.created_at),
    'editedAt', work_iso(m.edited_at),
    'mine', COALESCE(m.author_id = c.me, false));
$function$;

CREATE OR REPLACE FUNCTION public.work_channel_json(c work_ctx, ch work_channels, p_counts boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  cm work_channel_members;
  v_people jsonb := '[]'::jsonb;
  v_last jsonb;
  v_unread int := 0;
  v_mentions int := 0;
  v_admin boolean;
BEGIN
  SELECT * INTO cm FROM work_channel_members WHERE channel_id = ch.id AND profile_id = c.me;
  IF ch.kind = 'direct' THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('employeeId', x.profile_id, 'name', COALESCE(work_name(x.profile_id), 'Someone'))
                              ORDER BY COALESCE(work_name(x.profile_id), '')), '[]'::jsonb)
      INTO v_people
    FROM work_channel_members x WHERE x.channel_id = ch.id AND x.profile_id <> c.me;
  END IF;
  IF p_counts THEN
    IF cm.profile_id IS NOT NULL THEN
      SELECT count(*) FILTER (WHERE (m.thread_root_id IS NULL OR m.also_to_channel) AND m.author_id IS DISTINCT FROM c.me),
             count(*) FILTER (WHERE c.me = ANY (m.mentions) OR (m.broadcast IS NOT NULL AND m.author_id IS DISTINCT FROM c.me))
        INTO v_unread, v_mentions
      FROM work_messages m WHERE m.channel_id = ch.id AND m.deleted_at IS NULL AND m.created_at > cm.last_read_at;
    END IF;
    SELECT jsonb_build_object('body', CASE WHEN m.body = '' AND m.attachments <> '[]'::jsonb THEN '📎 ' || COALESCE(m.attachments->0->>'name', 'File')
                                           WHEN m.body = '' AND m.shared IS NOT NULL THEN '↪ Shared a message' ELSE left(m.body, 140) END,
                              'author', work_name(m.author_id), 'at', work_iso(m.created_at), 'system', m.kind = 'system')
      INTO v_last
    FROM work_messages m WHERE m.channel_id = ch.id AND (m.thread_root_id IS NULL OR m.also_to_channel) AND m.deleted_at IS NULL
    ORDER BY m.created_at DESC LIMIT 1;
  END IF;
  v_admin := ch.kind <> 'direct' AND (COALESCE(cm.role = 'owner', false) OR c.overseer);
  RETURN jsonb_build_object(
    'id', ch.id, 'kind', ch.kind, 'name', ch.name,
    'title', CASE WHEN ch.kind = 'direct'
                  THEN COALESCE(NULLIF((SELECT string_agg(p->>'name', ', ') FROM jsonb_array_elements(v_people) p), ''), 'Just you')
                  ELSE '#' || ch.name END,
    'topic', ch.topic, 'projectId', ch.project_id, 'isDefault', ch.is_default, 'archived', ch.archived_at IS NOT NULL,
    'lastMessageAt', work_iso(ch.last_message_at), 'member', cm.profile_id IS NOT NULL, 'role', cm.role, 'muted', COALESCE(cm.muted, false),
    'notify', work_notify_level(ch.kind, cm.notify, COALESCE(cm.muted, false)), 'notifyCustom', cm.notify IS NOT NULL,
    'unread', v_unread, 'mentions', v_mentions,
    'memberCount', (SELECT count(*) FROM work_channel_members x WHERE x.channel_id = ch.id),
    'postPolicy', ch.post_policy, 'isAdmin', v_admin,
    'canPost', ch.archived_at IS NULL AND (ch.post_policy = 'everyone' OR v_admin),
    'liveCall', (SELECT jsonb_build_object('meetingId', mt.id, 'startedAt', work_iso(mt.started_at), 'host', work_name(mt.host_id))
                 FROM meetings mt WHERE mt.channel_id = ch.id AND mt.is_call AND mt.status = 'live' ORDER BY mt.started_at DESC LIMIT 1),
    'people', v_people, 'last', v_last);
END;
$function$;

-- Threads I am in: I started it, replied, or was mentioned in it (last 60 days of activity).
CREATE OR REPLACE FUNCTION work_my_threads(c work_ctx, p_limit int)
RETURNS TABLE (root_id uuid, unread boolean, last_reply_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.id,
         EXISTS (SELECT 1 FROM work_messages x
                 WHERE x.thread_root_id = r.id AND x.author_id IS DISTINCT FROM c.me AND x.deleted_at IS NULL
                   AND x.created_at > COALESCE(
                         (SELECT tr.last_read_at FROM work_thread_reads tr WHERE tr.profile_id = c.me AND tr.root_id = r.id),
                         (SELECT max(y.created_at) FROM work_messages y WHERE (y.id = r.id OR y.thread_root_id = r.id) AND y.author_id = c.me),
                         '-infinity'::timestamptz)),
         r.last_reply_at
  FROM work_messages r JOIN work_channels ch ON ch.id = r.channel_id
  WHERE r.tenant_id = c.tenant AND r.thread_root_id IS NULL AND r.reply_count > 0
    AND r.last_reply_at > now() - interval '60 days'
    AND (r.author_id = c.me
         OR EXISTS (SELECT 1 FROM work_messages x WHERE x.thread_root_id = r.id AND (x.author_id = c.me OR c.me = ANY (x.mentions))))
    AND work_channel_visible(ch, c.tenant, c.me)
  ORDER BY r.last_reply_at DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
$$;

CREATE OR REPLACE FUNCTION public.work_unread_total(c work_ctx)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT jsonb_build_object(
    'unread', COALESCE(sum(x.unread), 0), 'mentions', COALESCE(sum(x.mentions), 0),
    'conversations', count(*) FILTER (WHERE x.unread > 0 OR x.mentions > 0),
    'threads', (SELECT count(*) FROM work_my_threads(c, 100) t WHERE t.unread))
  FROM (SELECT
          count(*) FILTER (WHERE (m.thread_root_id IS NULL OR m.also_to_channel) AND m.author_id IS DISTINCT FROM c.me
                             AND work_notify_level(ch.kind, cm.notify, cm.muted) <> 'none') AS unread,
          count(*) FILTER (WHERE c.me = ANY (m.mentions) OR (m.broadcast IS NOT NULL AND m.author_id IS DISTINCT FROM c.me)) AS mentions
        FROM work_channel_members cm
        JOIN work_channels ch ON ch.id = cm.channel_id AND ch.archived_at IS NULL
        JOIN work_messages m ON m.channel_id = cm.channel_id AND m.created_at > cm.last_read_at AND m.deleted_at IS NULL
        WHERE cm.profile_id = c.me AND cm.tenant_id = c.tenant
        GROUP BY cm.channel_id) x;
$function$;

CREATE OR REPLACE FUNCTION public.work_mentions(c work_ctx, p_limit integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(jsonb_agg(work_message_json(c, y.m) || jsonb_build_object('channelId', (y.m).channel_id,
           'channelName', CASE WHEN y.kind = 'direct' THEN NULL ELSE y.name END) ORDER BY (y.m).created_at DESC), '[]'::jsonb)
  FROM (SELECT m, ch.kind, ch.name FROM work_messages m JOIN work_channels ch ON ch.id = m.channel_id
        WHERE m.tenant_id = c.tenant AND m.deleted_at IS NULL AND work_channel_visible(ch, c.tenant, c.me)
          AND (c.me = ANY (m.mentions)
               OR (m.broadcast IS NOT NULL AND m.author_id IS DISTINCT FROM c.me
                   AND EXISTS (SELECT 1 FROM work_channel_members cm WHERE cm.channel_id = m.channel_id AND cm.profile_id = c.me
                               AND cm.joined_at <= m.created_at)))
        ORDER BY m.created_at DESC
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)) y;
$function$;

-- Editing: a call card cannot be edited into something else.
CREATE OR REPLACE FUNCTION public.work_message_edit(c work_ctx, p_id uuid, p_body text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  m work_messages := work_message_row(c, p_id);
  v_body text := btrim(COALESCE(p_body, ''));
BEGIN
  IF m.author_id IS DISTINCT FROM c.me OR m.deleted_at IS NOT NULL THEN PERFORM work_fail('FORBIDDEN', 'You can only edit your own messages.'); END IF;
  IF m.meeting_id IS NOT NULL THEN PERFORM work_fail('VALIDATION', 'A call message cannot be edited.'); END IF;
  IF char_length(v_body) > 8000 THEN PERFORM work_fail('VALIDATION', 'A message is up to 8,000 characters.'); END IF;
  IF v_body = '' AND m.attachments = '[]'::jsonb AND m.shared IS NULL THEN PERFORM work_fail('VALIDATION', 'A message is 1–8,000 characters.'); END IF;
  UPDATE work_messages SET body = v_body, edited_at = now() WHERE id = p_id;
END;
$function$;

-- ── 7. Saved for later + reminders ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION work_message_save(c work_ctx, p_id uuid, b jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m work_messages := work_message_row(c, p_id);
  v_saved boolean := COALESCE((b->>'saved')::boolean, true);
  v_done boolean := (b->>'done')::boolean;
  v_remind timestamptz;
BEGIN
  IF m.id IS NULL THEN PERFORM work_fail('NOT_FOUND', 'Message not found.'); END IF;
  IF NOT v_saved THEN
    DELETE FROM work_message_saves WHERE profile_id = c.me AND message_id = p_id;
    RETURN jsonb_build_object('saved', false);
  END IF;
  IF NULLIF(b->>'remindAt', '') IS NOT NULL THEN
    BEGIN
      v_remind := (b->>'remindAt')::timestamptz;
    EXCEPTION WHEN OTHERS THEN PERFORM work_fail('VALIDATION', 'The reminder time is not valid.');
    END;
    IF v_remind < now() - interval '1 minute' OR v_remind > now() + interval '366 days' THEN
      PERFORM work_fail('VALIDATION', 'Pick a reminder time in the next year.');
    END IF;
  END IF;
  INSERT INTO work_message_saves (profile_id, message_id, tenant_id, remind_at)
  VALUES (c.me, p_id, c.tenant, v_remind)
  ON CONFLICT (profile_id, message_id) DO UPDATE SET
    remind_at = CASE WHEN b ? 'remindAt' THEN v_remind ELSE work_message_saves.remind_at END,
    reminded_at = CASE WHEN b ? 'remindAt' THEN NULL ELSE work_message_saves.reminded_at END,
    -- {done:true|false} marks it; a reminder change keeps the state; a plain save brings it back to "open".
    done_at = CASE WHEN b ? 'done' THEN CASE WHEN v_done THEN now() END
                   WHEN b ? 'remindAt' THEN work_message_saves.done_at
                   ELSE NULL END;
  RETURN (SELECT jsonb_build_object('saved', true, 'remindAt', work_iso(s.remind_at), 'done', s.done_at IS NOT NULL)
          FROM work_message_saves s WHERE s.profile_id = c.me AND s.message_id = p_id);
END;
$$;

CREATE OR REPLACE FUNCTION work_saved_list(c work_ctx, p_state text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(work_message_json(c, y.m) || jsonb_build_object(
           'channelTitle', y.title, 'savedAt', work_iso(y.created_at), 'remindAt', work_iso(y.remind_at), 'done', y.done_at IS NOT NULL)
           ORDER BY COALESCE(y.remind_at, y.created_at) DESC), '[]'::jsonb)
  FROM (SELECT m, s.created_at, s.remind_at, s.done_at, CASE WHEN ch.kind = 'direct' THEN NULL ELSE '#' || ch.name END AS title
        FROM work_message_saves s
        JOIN work_messages m ON m.id = s.message_id
        JOIN work_channels ch ON ch.id = m.channel_id
        WHERE s.profile_id = c.me AND work_channel_visible(ch, c.tenant, c.me)
          AND CASE WHEN p_state = 'done' THEN s.done_at IS NOT NULL ELSE s.done_at IS NULL END
        ORDER BY s.created_at DESC LIMIT 200) y;
$$;

-- ── 8. Scheduled messages ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION work_scheduled_json(s work_scheduled_messages)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object('id', s.id, 'channelId', s.channel_id,
    'channelTitle', COALESCE(work_channel_title(s.channel_id),
                             (SELECT string_agg(COALESCE(work_name(x.profile_id), 'Someone'), ', ') FROM work_channel_members x
                              WHERE x.channel_id = s.channel_id AND x.profile_id <> s.author_id)),
    'body', s.payload->>'body', 'attachments', COALESCE(s.payload->'attachments', '[]'::jsonb),
    'threadRootId', s.payload->>'threadRootId',
    'sendAt', work_iso(s.send_at), 'status', s.status, 'error', s.error, 'messageId', s.message_id,
    'createdAt', work_iso(s.created_at));
$$;

CREATE OR REPLACE FUNCTION work_schedule_message(c work_ctx, p_channel uuid, b jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
  v_at timestamptz;
  v_body text := btrim(COALESCE(b->>'body', ''));
  s work_scheduled_messages;
BEGIN
  BEGIN
    v_at := (b->>'sendAt')::timestamptz;
  EXCEPTION WHEN OTHERS THEN PERFORM work_fail('VALIDATION', 'The send time is not valid.');
  END;
  IF v_at < now() + interval '1 minute' THEN PERFORM work_fail('VALIDATION', 'Pick a send time at least a minute from now.'); END IF;
  IF v_at > now() + interval '120 days' THEN PERFORM work_fail('VALIDATION', 'Messages can be scheduled up to 120 days ahead.'); END IF;
  IF a.archived THEN PERFORM work_fail('CHANNEL_ARCHIVED', 'This channel is archived.'); END IF;
  IF char_length(v_body) > 8000 THEN PERFORM work_fail('VALIDATION', 'A message is up to 8,000 characters.'); END IF;
  IF v_body = '' AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(b->'attachments') = 'array' THEN b->'attachments' END), 0) = 0 THEN
    PERFORM work_fail('VALIDATION', 'Write something first.');
  END IF;
  PERFORM work_clean_attachments(c, p_channel, b->'attachments');   -- files must already be uploaded
  IF (SELECT count(*) FROM work_scheduled_messages WHERE author_id = c.me AND status = 'pending') >= 100 THEN
    PERFORM work_fail('VALIDATION', 'You have 100 scheduled messages already. Send or delete some first.');
  END IF;
  INSERT INTO work_scheduled_messages (tenant_id, channel_id, author_id, payload, send_at)
  VALUES (c.tenant, p_channel, c.me, (b - 'sendAt' - 'clientKey'), v_at)
  RETURNING * INTO s;
  RETURN work_scheduled_json(s);
END;
$$;

CREATE OR REPLACE FUNCTION work_scheduled_list(c work_ctx)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(work_scheduled_json(s) ORDER BY s.send_at), '[]'::jsonb)
  FROM (SELECT * FROM work_scheduled_messages WHERE author_id = c.me AND tenant_id = c.tenant
          AND (status = 'pending' OR (status = 'failed' AND updated_at > now() - interval '7 days'))
        ORDER BY send_at LIMIT 200) s;
$$;

CREATE OR REPLACE FUNCTION work_scheduled_change(c work_ctx, p_id uuid, b jsonb, p_cancel boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s work_scheduled_messages;
  v_at timestamptz;
BEGIN
  SELECT * INTO s FROM work_scheduled_messages WHERE id = p_id AND author_id = c.me FOR UPDATE;
  IF s.id IS NULL THEN PERFORM work_fail('NOT_FOUND', 'Scheduled message not found.'); END IF;
  IF s.status NOT IN ('pending','failed') THEN PERFORM work_fail('VALIDATION', 'This message was already sent.'); END IF;
  IF p_cancel THEN
    UPDATE work_scheduled_messages SET status = 'cancelled', updated_at = now() WHERE id = p_id;
    RETURN jsonb_build_object('id', p_id, 'cancelled', true);
  END IF;
  IF b ? 'sendAt' THEN
    BEGIN v_at := (b->>'sendAt')::timestamptz;
    EXCEPTION WHEN OTHERS THEN PERFORM work_fail('VALIDATION', 'The send time is not valid.');
    END;
    IF v_at < now() + interval '1 minute' OR v_at > now() + interval '120 days' THEN
      PERFORM work_fail('VALIDATION', 'Pick a send time between a minute and 120 days from now.');
    END IF;
  END IF;
  IF b ? 'body' AND char_length(btrim(COALESCE(b->>'body', ''))) > 8000 THEN PERFORM work_fail('VALIDATION', 'A message is up to 8,000 characters.'); END IF;
  UPDATE work_scheduled_messages SET
    send_at = COALESCE(v_at, send_at),
    payload = CASE WHEN b ? 'body' THEN jsonb_set(payload, '{body}', to_jsonb(btrim(COALESCE(b->>'body', '')))) ELSE payload END,
    status = 'pending', error = NULL, updated_at = now()
  WHERE id = p_id RETURNING * INTO s;
  RETURN work_scheduled_json(s);
END;
$$;

-- Called by cron: post what is due, as its author, through the normal rules.
CREATE OR REPLACE FUNCTION work_send_due_scheduled()
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s work_scheduled_messages;
  c work_ctx;
  v_id uuid;
  v_n int := 0;
  v_err text;
BEGIN
  FOR s IN SELECT * FROM work_scheduled_messages WHERE status = 'pending' AND send_at <= now()
           ORDER BY send_at LIMIT 100 FOR UPDATE SKIP LOCKED LOOP
    BEGIN
      c := work_ctx_for(s.author_id);
      IF NOT ai_feature_enabled(c.tenant, c.outlet, 'team_chat') THEN
        PERFORM work_fail('FEATURE_DISABLED', 'Messages are switched off for this company.');
      END IF;
      v_id := work_message_post(c, s.channel_id, s.payload || jsonb_build_object('clientKey', 'sched-' || s.id));
      UPDATE work_scheduled_messages SET status = 'sent', message_id = v_id, updated_at = now() WHERE id = s.id;
      v_n := v_n + 1;
    EXCEPTION WHEN OTHERS THEN
      v_err := left(SQLERRM, 300);
      UPDATE work_scheduled_messages SET status = 'failed', error = v_err, updated_at = now() WHERE id = s.id;
      PERFORM work_notify(s.tenant_id, ARRAY[s.author_id], NULL, 'chat_scheduled_failed',
        'A scheduled message was not sent', v_err, 'messages', s.channel_id);
    END;
  END LOOP;
  RETURN v_n;
END;
$$;

-- ── 9. Forward / share ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION work_message_forward(c work_ctx, p_id uuid, b jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  src work_messages := work_message_row(c, p_id);
  v_target uuid := work_uuid(b->>'channelId');
  v_comment text := btrim(COALESCE(b->>'comment', ''));
  a work_channel_access;
  v_policy text;
  v_snap jsonb;
  v_id uuid;
BEGIN
  IF src.id IS NULL OR src.deleted_at IS NOT NULL OR src.kind <> 'text' THEN PERFORM work_fail('VALIDATION', 'This message cannot be shared.'); END IF;
  IF v_target IS NULL AND jsonb_typeof(b->'employeeIds') = 'array' AND jsonb_array_length(b->'employeeIds') > 0 THEN
    v_target := work_channel_direct(c, work_uuids(b->'employeeIds'));
  END IF;
  IF v_target IS NULL THEN PERFORM work_fail('VALIDATION', 'Choose where to share it.'); END IF;
  a := work_channel_for(c, v_target);
  IF a.archived THEN PERFORM work_fail('CHANNEL_ARCHIVED', 'This channel is archived.'); END IF;
  SELECT post_policy INTO v_policy FROM work_channels WHERE id = v_target;
  IF v_policy = 'admins' AND NOT work_channel_admin(c, a) THEN PERFORM work_fail('FORBIDDEN', 'Only channel admins can post there.'); END IF;
  IF char_length(v_comment) > 8000 THEN PERFORM work_fail('VALIDATION', 'A message is up to 8,000 characters.'); END IF;
  v_snap := jsonb_build_object(
    'messageId', src.id, 'channelId', src.channel_id, 'channelTitle', work_channel_title(src.channel_id),
    'author', CASE WHEN src.author_id IS NULL THEN NULL ELSE jsonb_build_object('employeeId', src.author_id, 'name', work_name(src.author_id)) END,
    'body', left(src.body, 1500),
    'files', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', f->>'name', 'type', f->>'type')) FROM jsonb_array_elements(src.attachments) f), '[]'::jsonb),
    'createdAt', work_iso(src.created_at));
  PERFORM work_ensure_member(c.tenant, v_target, c.me);
  INSERT INTO work_messages (tenant_id, channel_id, author_id, kind, body, shared)
  VALUES (c.tenant, v_target, c.me, 'text', v_comment, v_snap) RETURNING id INTO v_id;
  UPDATE work_channels SET last_message_at = now() WHERE id = v_target;
  UPDATE work_channel_members SET last_read_at = now() WHERE channel_id = v_target AND profile_id = c.me;
  PERFORM work_chat_notify(c, a, v_target, NULL,
    CASE WHEN v_comment = '' THEN '↪ ' || left(COALESCE(NULLIF(src.body, ''), '📎 file'), 180) ELSE v_comment END, '{}'::uuid[]);
  RETURN work_message_json(c, work_message_row(c, v_id));
END;
$$;

-- ── 10. Threads inbox, mark unread, files, members, posting policy ─────────
CREATE OR REPLACE FUNCTION work_threads_list(c work_ctx)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(work_message_json(c, r) || jsonb_build_object(
           'channelTitle', work_channel_title(r.channel_id), 'threadUnread', t.unread,
           'latestReplies', COALESCE((SELECT jsonb_agg(work_message_json(c, z.x) ORDER BY (z.x).created_at)
                                      FROM (SELECT x FROM work_messages x WHERE x.thread_root_id = r.id
                                            ORDER BY x.created_at DESC LIMIT 2) z), '[]'::jsonb))
           ORDER BY t.last_reply_at DESC), '[]'::jsonb)
  FROM work_my_threads(c, 50) t JOIN work_messages r ON r.id = t.root_id;
$$;

CREATE OR REPLACE FUNCTION work_thread_mark_read(c work_ctx, p_root uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r work_messages := work_message_row(c, p_root);
BEGIN
  IF r.id IS NULL OR r.thread_root_id IS NOT NULL THEN PERFORM work_fail('VALIDATION', 'That is not a thread.'); END IF;
  INSERT INTO work_thread_reads (profile_id, root_id, tenant_id, last_read_at) VALUES (c.me, p_root, c.tenant, now())
  ON CONFLICT (profile_id, root_id) DO UPDATE SET last_read_at = now();
  UPDATE app_notifications SET is_read = true, read_at = now()
  WHERE profile_id = c.me AND related_id = r.channel_id AND type = 'chat_reply' AND NOT is_read;
  RETURN jsonb_build_object('read', true);
END;
$$;

CREATE OR REPLACE FUNCTION work_channel_mark_unread(c work_ctx, p_channel uuid, p_message uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
  m work_messages := work_message_row(c, p_message);
BEGIN
  IF m.channel_id IS DISTINCT FROM p_channel THEN PERFORM work_fail('VALIDATION', 'That message is in another conversation.'); END IF;
  IF NOT a.member THEN PERFORM work_ensure_member(c.tenant, p_channel, c.me); END IF;
  UPDATE work_channel_members SET last_read_at = m.created_at - interval '1 millisecond'
  WHERE channel_id = p_channel AND profile_id = c.me;
  RETURN jsonb_build_object('unread', true);
END;
$$;

CREATE OR REPLACE FUNCTION work_channel_files(c work_ctx, p_channel uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM work_channel_for(c, p_channel);
  RETURN COALESCE((SELECT jsonb_agg(work_message_json(c, s.m) ORDER BY (s.m).created_at DESC)
                   FROM (SELECT m FROM work_messages m WHERE m.channel_id = p_channel AND m.deleted_at IS NULL
                           AND m.attachments <> '[]'::jsonb ORDER BY m.created_at DESC LIMIT 100) s), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION work_channel_members_list(c work_ctx, p_channel uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM work_channel_for(c, p_channel);
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object(
           'employeeId', p.id, 'name', COALESCE(work_name(p.id), p.email), 'role', cm.role,
           'designation', NULLIF(p.designation, ''), 'department', NULLIF(p.department, ''),
           'status', CASE WHEN s.profile_id IS NOT NULL AND (s.clear_at IS NULL OR s.clear_at > now()) AND (s.emoji IS NOT NULL OR s.text IS NOT NULL)
                          THEN jsonb_build_object('emoji', s.emoji, 'text', s.text) END,
           'dnd', COALESCE(s.dnd_until > now(), false))
           ORDER BY cm.role = 'owner' DESC, lower(COALESCE(work_name(p.id), ''))), '[]'::jsonb)
    FROM work_channel_members cm JOIN profiles p ON p.id = cm.profile_id AND p.status = 'Active'
    LEFT JOIN work_chat_status s ON s.profile_id = p.id
    WHERE cm.channel_id = p_channel);
END;
$$;

CREATE OR REPLACE FUNCTION work_channel_member_change(c work_ctx, p_channel uuid, p_profile uuid, p_role text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
BEGIN
  IF NOT work_channel_admin(c, a) OR a.kind IN ('direct','project') THEN
    PERFORM work_fail('FORBIDDEN', 'Only channel admins can manage members here.');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM work_channel_members WHERE channel_id = p_channel AND profile_id = p_profile) THEN
    PERFORM work_fail('NOT_FOUND', 'That person is not in this channel.');
  END IF;
  IF p_role IS NULL THEN
    IF a.is_default THEN PERFORM work_fail('DEFAULT_CHANNEL', 'Everyone stays in #general.'); END IF;
    DELETE FROM work_channel_members WHERE channel_id = p_channel AND profile_id = p_profile;
    PERFORM work_post_system(c.tenant, p_channel, format('%s removed %s', COALESCE(work_name(c.me), 'Someone'), COALESCE(work_name(p_profile), 'someone')));
  ELSE
    IF p_role NOT IN ('owner','member') THEN PERFORM work_fail('VALIDATION', 'Choose admin or member.'); END IF;
    IF p_role = 'member' AND (SELECT count(*) FROM work_channel_members WHERE channel_id = p_channel AND role = 'owner' AND profile_id <> p_profile) = 0
       AND NOT c.overseer THEN
      PERFORM work_fail('VALIDATION', 'A channel needs at least one admin.');
    END IF;
    UPDATE work_channel_members SET role = p_role WHERE channel_id = p_channel AND profile_id = p_profile;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION work_channel_set_policy(c work_ctx, p_channel uuid, p_policy text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
BEGIN
  IF p_policy NOT IN ('everyone','admins') THEN PERFORM work_fail('VALIDATION', 'Choose everyone or admins only.'); END IF;
  IF NOT work_channel_admin(c, a) THEN PERFORM work_fail('FORBIDDEN', 'Only channel admins can change who may post.'); END IF;
  UPDATE work_channels SET post_policy = p_policy WHERE id = p_channel;
  PERFORM work_post_system(c.tenant, p_channel, CASE p_policy WHEN 'admins'
    THEN format('%s set this channel so only admins can post', COALESCE(work_name(c.me), 'Someone'))
    ELSE format('%s let everyone post in this channel', COALESCE(work_name(c.me), 'Someone')) END);
END;
$$;

-- ── 11. User groups ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION work_group_json(g work_user_groups, p_me uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object('id', g.id, 'handle', g.handle, 'name', g.name, 'description', g.description,
    'archived', g.archived_at IS NOT NULL, 'createdBy', work_name(g.created_by),
    'members', COALESCE((SELECT jsonb_agg(jsonb_build_object('employeeId', m.profile_id, 'name', COALESCE(work_name(m.profile_id), 'Someone'))
                                          ORDER BY lower(COALESCE(work_name(m.profile_id), '')))
                         FROM work_user_group_members m JOIN profiles p ON p.id = m.profile_id AND p.status = 'Active'
                         WHERE m.group_id = g.id), '[]'::jsonb),
    'mine', EXISTS (SELECT 1 FROM work_user_group_members m WHERE m.group_id = g.id AND m.profile_id = p_me));
$$;

CREATE OR REPLACE FUNCTION work_group_save(c work_ctx, p_id uuid, b jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  g work_user_groups;
  v_handle text;
  v_ids uuid[];
BEGIN
  IF NOT (c.overseer OR c.role IN ('manager','hod','management')) THEN
    PERFORM work_fail('FORBIDDEN', 'Only HR and managers can manage groups.');
  END IF;
  IF p_id IS NOT NULL THEN
    SELECT * INTO g FROM work_user_groups WHERE id = p_id AND tenant_id = c.tenant FOR UPDATE;
    IF g.id IS NULL THEN PERFORM work_fail('NOT_FOUND', 'Group not found.'); END IF;
    IF NOT c.overseer AND g.created_by IS DISTINCT FROM c.me THEN PERFORM work_fail('FORBIDDEN', 'Only HR or the person who made this group can change it.'); END IF;
  END IF;
  IF b ? 'handle' OR p_id IS NULL THEN
    v_handle := lower(regexp_replace(btrim(COALESCE(b->>'handle', '')), '^@', ''));
    IF v_handle !~ '^[a-z0-9][a-z0-9_-]{1,29}$' THEN PERFORM work_fail('VALIDATION', 'The handle is 2–30 lowercase letters, digits, - or _.'); END IF;
    IF v_handle IN ('channel','here','everyone') THEN PERFORM work_fail('VALIDATION', 'That handle is reserved.'); END IF;
  END IF;
  IF (b ? 'name' OR p_id IS NULL) AND char_length(btrim(COALESCE(b->>'name', ''))) NOT BETWEEN 1 AND 80 THEN
    PERFORM work_fail('VALIDATION', 'A group needs a name of up to 80 characters.');
  END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO work_user_groups (tenant_id, handle, name, description, created_by)
      VALUES (c.tenant, v_handle, btrim(b->>'name'), NULLIF(left(btrim(COALESCE(b->>'description', '')), 250), ''), c.me)
      RETURNING * INTO g;
    ELSE
      UPDATE work_user_groups SET
        handle = COALESCE(v_handle, handle),
        name = CASE WHEN b ? 'name' THEN btrim(b->>'name') ELSE name END,
        description = CASE WHEN b ? 'description' THEN NULLIF(left(btrim(COALESCE(b->>'description', '')), 250), '') ELSE description END,
        archived_at = CASE WHEN b ? 'archived' THEN CASE WHEN (b->>'archived')::boolean THEN now() END ELSE archived_at END
      WHERE id = p_id RETURNING * INTO g;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    PERFORM work_fail('CONFLICT', 'Another group already uses this handle.');
  END;
  IF jsonb_typeof(b->'memberIds') = 'array' THEN
    v_ids := work_active_ids(c, (work_uuids(b->'memberIds'))[1:500]);
    DELETE FROM work_user_group_members WHERE group_id = g.id AND NOT profile_id = ANY (v_ids);
    INSERT INTO work_user_group_members (group_id, profile_id, tenant_id) SELECT g.id, x, c.tenant FROM unnest(v_ids) x ON CONFLICT DO NOTHING;
  END IF;
  RETURN work_group_json(g, c.me);
END;
$$;

-- ── 12. Custom status + Do Not Disturb ─────────────────────────────────────
CREATE OR REPLACE FUNCTION work_status_list(c work_ctx)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'employeeId', s.profile_id,
           'emoji', CASE WHEN s.clear_at IS NULL OR s.clear_at > now() THEN s.emoji END,
           'text', CASE WHEN s.clear_at IS NULL OR s.clear_at > now() THEN s.text END,
           'clearAt', work_iso(s.clear_at),
           'dndUntil', CASE WHEN s.dnd_until > now() THEN work_iso(s.dnd_until) END)), '[]'::jsonb)
  FROM work_chat_status s
  WHERE s.tenant_id = c.tenant
    AND (((s.emoji IS NOT NULL OR s.text IS NOT NULL) AND (s.clear_at IS NULL OR s.clear_at > now())) OR s.dnd_until > now());
$$;

CREATE OR REPLACE FUNCTION work_status_set(c work_ctx, b jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_clear timestamptz;
  v_dnd timestamptz;
  s work_chat_status;
BEGIN
  BEGIN
    v_clear := NULLIF(b->>'clearAt', '')::timestamptz;
    v_dnd := NULLIF(b->>'dndUntil', '')::timestamptz;
  EXCEPTION WHEN OTHERS THEN PERFORM work_fail('VALIDATION', 'The time is not valid.');
  END;
  IF v_dnd IS NOT NULL AND v_dnd > now() + interval '31 days' THEN PERFORM work_fail('VALIDATION', 'Pause notifications for up to a month.'); END IF;
  IF char_length(COALESCE(b->>'text', '')) > 100 THEN PERFORM work_fail('VALIDATION', 'A status is up to 100 characters.'); END IF;
  IF char_length(COALESCE(b->>'emoji', '')) > 16 THEN PERFORM work_fail('VALIDATION', 'Choose one emoji.'); END IF;
  INSERT INTO work_chat_status (profile_id, tenant_id, emoji, text, clear_at, dnd_until, updated_at)
  VALUES (c.me, c.tenant, NULLIF(btrim(COALESCE(b->>'emoji', '')), ''), NULLIF(btrim(COALESCE(b->>'text', '')), ''), v_clear, v_dnd, now())
  ON CONFLICT (profile_id) DO UPDATE SET
    emoji = CASE WHEN b ? 'emoji' THEN EXCLUDED.emoji ELSE work_chat_status.emoji END,
    text = CASE WHEN b ? 'text' THEN EXCLUDED.text ELSE work_chat_status.text END,
    clear_at = CASE WHEN b ? 'clearAt' THEN EXCLUDED.clear_at ELSE work_chat_status.clear_at END,
    dnd_until = CASE WHEN b ? 'dndUntil' THEN EXCLUDED.dnd_until ELSE work_chat_status.dnd_until END,
    updated_at = now()
  RETURNING * INTO s;
  RETURN jsonb_build_object('emoji', s.emoji, 'text', s.text, 'clearAt', work_iso(s.clear_at),
                            'dndUntil', CASE WHEN s.dnd_until > now() THEN work_iso(s.dnd_until) END);
END;
$$;

-- ── 13. Calls from a conversation (Slack huddles) ──────────────────────────
CREATE OR REPLACE FUNCTION work_channel_call(c work_ctx, p_channel uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
  v_live uuid;
  v_id uuid;
  v_title text;
  v_who text := COALESCE(work_name(c.me), 'Someone');
  v_ring uuid[] := '{}';
BEGIN
  IF NOT ai_feature_enabled(c.tenant, c.outlet, 'meeting_room') THEN
    PERFORM work_fail('FEATURE_DISABLED', 'Calls need Meeting Room, which is switched off for this company.');
  END IF;
  IF a.archived THEN PERFORM work_fail('CHANNEL_ARCHIVED', 'This channel is archived.'); END IF;
  SELECT id INTO v_live FROM meetings WHERE channel_id = p_channel AND is_call AND status = 'live' ORDER BY started_at DESC LIMIT 1;
  IF v_live IS NOT NULL THEN
    INSERT INTO meeting_participants (meeting_id, profile_id, tenant_id) VALUES (v_live, c.me, c.tenant) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('meetingId', v_live, 'existing', true);
  END IF;
  PERFORM work_ensure_member(c.tenant, p_channel, c.me);
  v_title := CASE WHEN a.kind = 'direct'
    THEN left('Call with ' || COALESCE((SELECT string_agg(COALESCE(work_name(x.profile_id), 'Someone'), ', ')
                                       FROM work_channel_members x WHERE x.channel_id = p_channel AND x.profile_id <> c.me), 'you'), 200)
    ELSE left('Call in #' || a.name, 200) END;
  INSERT INTO meetings (tenant_id, title, template_name, agenda, mode, status, scheduled_at, started_at, duration_min, host_id, channel_id, is_call)
  VALUES (c.tenant, v_title, 'Call', '[{"title":"Call","minutes":30,"guide":""}]'::jsonb, 'online', 'live', now(), now(), 60, c.me, p_channel, true)
  RETURNING id INTO v_id;
  INSERT INTO meeting_participants (meeting_id, profile_id, tenant_id, is_host) VALUES (v_id, c.me, c.tenant, true);
  -- DMs and private channels ring everyone; bigger channels just show the call card (anyone may join).
  IF a.kind IN ('direct','private') THEN
    v_ring := ARRAY(SELECT m.profile_id FROM work_channel_members m WHERE m.channel_id = p_channel AND m.profile_id <> c.me
                    AND m.notify IS DISTINCT FROM 'none');
    INSERT INTO meeting_participants (meeting_id, profile_id, tenant_id) SELECT v_id, x, c.tenant FROM unnest(v_ring) x ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO work_messages (tenant_id, channel_id, author_id, kind, body, meeting_id)
  VALUES (c.tenant, p_channel, c.me, 'text', '📞 Started a call', v_id);
  UPDATE work_channels SET last_message_at = now() WHERE id = p_channel;
  UPDATE work_channel_members SET last_read_at = now() WHERE channel_id = p_channel AND profile_id = c.me;
  PERFORM work_notify(c.tenant, v_ring, c.me, 'chat_call',
    CASE WHEN a.kind = 'direct' THEN format('%s is calling you', v_who) ELSE format('%s started a call in #%s', v_who, a.name) END,
    'Tap to open the conversation and join.', 'messages', p_channel);
  RETURN jsonb_build_object('meetingId', v_id, 'existing', false);
END;
$$;

-- Joining (replaces 20261105_1's): a call tied to a conversation may be joined by anyone who can see it.
CREATE OR REPLACE FUNCTION public.meeting_join_check(p_meeting uuid, p_profile uuid, p_mark boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  IF m.id IS NOT NULL AND x.profile_id IS NULL AND m.is_call AND m.status = 'live' AND m.channel_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM work_channels ch WHERE ch.id = m.channel_id AND work_channel_visible(ch, pr.tenant_id, pr.id)) THEN
    INSERT INTO meeting_participants (meeting_id, profile_id, tenant_id) VALUES (p_meeting, p_profile, pr.tenant_id) ON CONFLICT DO NOTHING;
    SELECT * INTO x FROM meeting_participants WHERE meeting_id = p_meeting AND profile_id = p_profile;
  END IF;
  IF m.id IS NULL OR x.profile_id IS NULL THEN RETURN jsonb_build_object('error', 'You are not invited to this meeting.', 'status', 404); END IF;
  IF m.status = 'cancelled' THEN RETURN jsonb_build_object('error', 'This meeting was cancelled.', 'status', 409); END IF;
  IF m.status = 'ended' THEN RETURN jsonb_build_object('error', CASE WHEN m.is_call THEN 'This call has ended.' ELSE 'This meeting has ended.' END, 'status', 409); END IF;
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
    IF m.is_call AND m.channel_id IS NOT NULL THEN
      UPDATE work_messages SET bumped_at = now() WHERE meeting_id = p_meeting;   -- the call card's "N joined" refreshes
    END IF;
  END IF;
  RETURN jsonb_build_object('ok', true, 'mode', m.mode, 'title', m.title, 'isHost', m.host_id = p_profile,
    'room', 'crewcore-' || m.id::text, 'name', COALESCE(work_name(p_profile), pr.email), 'tenantId', m.tenant_id,
    'isCall', m.is_call, 'channelId', m.channel_id);
END;
$function$;

-- End a call from the conversation (the host, or HR). AI notes are only for Meeting Room meetings.
CREATE OR REPLACE FUNCTION work_call_end(c work_ctx, p_meeting uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m meetings;
BEGIN
  SELECT * INTO m FROM meetings WHERE id = p_meeting AND tenant_id = c.tenant AND is_call FOR UPDATE;
  IF m.id IS NULL THEN PERFORM work_fail('NOT_FOUND', 'Call not found.'); END IF;
  IF m.host_id IS DISTINCT FROM c.me AND NOT c.overseer THEN PERFORM work_fail('FORBIDDEN', 'Only the person who started the call can end it for everyone.'); END IF;
  IF m.status = 'live' THEN
    UPDATE meetings SET status = 'ended', ended_at = now(), updated_at = now() WHERE id = p_meeting;
    UPDATE work_messages SET bumped_at = now() WHERE meeting_id = p_meeting;
  END IF;
  RETURN jsonb_build_object('ended', true);
END;
$$;

-- ── 14. Search with filters ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION work_message_search_q(c work_ctx, q jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_q text := btrim(COALESCE(q->>'q', ''));
  v_channel uuid := work_uuid(q->>'channelId');
  v_from uuid := work_uuid(q->>'from');
  v_has text := NULLIF(q->>'has', '');
  v_after date;
  v_before date;
  v_like text;
BEGIN
  BEGIN
    v_after := NULLIF(q->>'after', '')::date;
    v_before := NULLIF(q->>'before', '')::date;
  EXCEPTION WHEN OTHERS THEN PERFORM work_fail('VALIDATION', 'The dates are not valid.');
  END;
  IF char_length(v_q) < 2 AND v_from IS NULL AND v_has IS NULL AND v_channel IS NULL THEN
    PERFORM work_fail('VALIDATION', 'Type at least 2 characters to search.');
  END IF;
  IF v_has IS NOT NULL AND v_has NOT IN ('file','link','pin') THEN PERFORM work_fail('VALIDATION', 'Unknown filter.'); END IF;
  IF v_channel IS NOT NULL THEN PERFORM work_channel_for(c, v_channel); END IF;
  v_like := CASE WHEN char_length(v_q) >= 2 THEN '%' || replace(replace(replace(left(v_q, 100), '\', '\\'), '%', '\%'), '_', '\_') || '%' END;
  RETURN COALESCE((
    SELECT jsonb_agg(work_message_json(c, y.m) || jsonb_build_object('channelTitle', y.title) ORDER BY (y.m).created_at DESC)
    FROM (SELECT m, CASE WHEN ch.kind = 'direct' THEN NULL ELSE '#' || ch.name END AS title
          FROM work_messages m JOIN work_channels ch ON ch.id = m.channel_id
          WHERE m.tenant_id = c.tenant AND m.deleted_at IS NULL AND m.kind = 'text'
            AND (v_channel IS NULL OR m.channel_id = v_channel)
            AND (v_from IS NULL OR m.author_id = v_from)
            AND (v_like IS NULL OR m.body ILIKE v_like OR EXISTS (SELECT 1 FROM jsonb_array_elements(m.attachments) f WHERE f->>'name' ILIKE v_like))
            AND (v_has IS NULL OR (v_has = 'file' AND m.attachments <> '[]'::jsonb)
                               OR (v_has = 'pin' AND m.pinned_at IS NOT NULL)
                               OR (v_has = 'link' AND m.body ~* 'https?://'))
            AND (v_after IS NULL OR m.created_at >= v_after)
            AND (v_before IS NULL OR m.created_at < v_before + 1)
            AND work_channel_visible(ch, c.tenant, c.me)
            AND (ch.kind <> 'public' OR v_channel IS NOT NULL OR EXISTS (SELECT 1 FROM work_channel_members cm WHERE cm.channel_id = ch.id AND cm.profile_id = c.me))
          ORDER BY m.created_at DESC
          LIMIT LEAST(GREATEST(COALESCE(NULLIF(q->>'limit', '')::int, 30), 1), 50)) y), '[]'::jsonb);
END;
$$;

-- ── 15. Router for everything above (work_api tries it first) ──────────────
CREATE OR REPLACE FUNCTION work_chat2_route(p_method text, p_path text, p_query jsonb, p_body jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m text := upper(COALESCE(p_method, 'GET'));
  seg text[] := string_to_array(btrim(COALESCE(p_path, ''), '/'), '/');
  n int := COALESCE(array_length(string_to_array(btrim(COALESCE(p_path, ''), '/'), '/'), 1), 0);
  q jsonb := COALESCE(p_query, '{}'::jsonb);
  b jsonb := COALESCE(p_body, '{}'::jsonb);
  a text; x text; y text; z text;
  c work_ctx;
  v_id uuid;
  v_hit boolean := false;
BEGIN
  IF n < 2 OR seg[1] <> 'work' OR seg[2] NOT IN ('channels','messages','groups','status','calls') THEN RETURN NULL; END IF;
  a := seg[2]; x := seg[3]; y := seg[4]; z := seg[5];
  -- Only claim the routes this function serves; everything else falls through unchanged.
  v_hit := CASE
    WHEN a = 'groups' OR a = 'status' THEN true
    WHEN a = 'calls' AND n = 4 AND m = 'POST' AND y = 'end' THEN true
    WHEN a = 'channels' AND n = 4 AND m = 'POST' AND y = 'messages' THEN NULLIF(b->>'sendAt', '') IS NOT NULL
    WHEN a = 'channels' AND n = 4 AND m = 'POST' AND y IN ('unread','call') THEN true
    WHEN a = 'channels' AND n = 4 AND m = 'GET' AND y IN ('files','members') THEN true
    WHEN a = 'channels' AND n = 5 AND y = 'members' AND m IN ('PATCH','DELETE') THEN true
    WHEN a = 'channels' AND n = 3 AND m = 'PATCH' THEN b ? 'postPolicy'
    WHEN a = 'messages' AND n = 3 AND m = 'GET' AND x IN ('search','saved','scheduled','threads') THEN true
    WHEN a = 'messages' AND n = 4 AND x = 'scheduled' AND m IN ('PATCH','DELETE') THEN true
    WHEN a = 'messages' AND n = 4 AND m = 'POST' AND y IN ('save','forward','thread-read') THEN true
    ELSE false END;
  IF NOT v_hit THEN RETURN NULL; END IF;

  c := work_ctx_load();
  IF NOT ai_feature_enabled(c.tenant, c.outlet, 'team_chat') THEN
    PERFORM work_fail('FEATURE_DISABLED', 'Messages are switched off for this company.');
  END IF;

  IF a = 'status' THEN
    IF n = 2 AND m = 'GET' THEN RETURN jsonb_build_object('data', work_status_list(c)); END IF;
    IF n = 2 AND m = 'PUT' THEN RETURN work_status_set(c, b); END IF;
  ELSIF a = 'groups' THEN
    IF n = 2 AND m = 'GET' THEN
      RETURN jsonb_build_object('data', COALESCE((SELECT jsonb_agg(work_group_json(g, c.me) ORDER BY g.handle)
        FROM work_user_groups g WHERE g.tenant_id = c.tenant AND (g.archived_at IS NULL OR COALESCE(q->>'includeArchived', '') = 'true')), '[]'::jsonb));
    ELSIF n = 2 AND m = 'POST' THEN RETURN work_group_save(c, NULL, b);
    ELSIF n = 3 AND m = 'PATCH' THEN RETURN work_group_save(c, work_uuid(x), b);
    ELSIF n = 3 AND m = 'DELETE' THEN RETURN work_group_save(c, work_uuid(x), jsonb_build_object('archived', true));
    END IF;
  ELSIF a = 'channels' THEN
    v_id := work_uuid(x);
    IF n = 4 AND y = 'messages' THEN RETURN work_schedule_message(c, v_id, b);
    ELSIF n = 4 AND y = 'unread' THEN RETURN work_channel_mark_unread(c, v_id, work_uuid(b->>'messageId'));
    ELSIF n = 4 AND y = 'call' THEN RETURN work_channel_call(c, v_id);
    ELSIF n = 4 AND y = 'files' THEN RETURN jsonb_build_object('data', work_channel_files(c, v_id));
    ELSIF n = 4 AND y = 'members' THEN RETURN jsonb_build_object('data', work_channel_members_list(c, v_id));
    ELSIF n = 5 AND m = 'PATCH' THEN
      PERFORM work_channel_member_change(c, v_id, work_uuid(z), COALESCE(NULLIF(b->>'role', ''), 'member'));
      RETURN jsonb_build_object('data', work_channel_members_list(c, v_id));
    ELSIF n = 5 AND m = 'DELETE' THEN
      PERFORM work_channel_member_change(c, v_id, work_uuid(z), NULL);
      RETURN jsonb_build_object('data', work_channel_members_list(c, v_id));
    ELSIF n = 3 THEN
      PERFORM work_channel_set_policy(c, v_id, b->>'postPolicy');
      IF (b - 'postPolicy') <> '{}'::jsonb THEN PERFORM work_channel_update(c, v_id, b - 'postPolicy'); END IF;
      RETURN work_channel_get(c, v_id);
    END IF;
  ELSIF a = 'messages' THEN
    IF n = 3 AND x = 'search' THEN RETURN jsonb_build_object('data', work_message_search_q(c, q));
    ELSIF n = 3 AND x = 'saved' THEN RETURN jsonb_build_object('data', work_saved_list(c, COALESCE(q->>'state', 'open')));
    ELSIF n = 3 AND x = 'scheduled' THEN RETURN jsonb_build_object('data', work_scheduled_list(c));
    ELSIF n = 3 AND x = 'threads' THEN RETURN jsonb_build_object('data', work_threads_list(c));
    ELSIF n = 4 AND x = 'scheduled' THEN RETURN work_scheduled_change(c, work_uuid(y), b, m = 'DELETE');
    END IF;
    v_id := work_uuid(x);
    IF y = 'save' THEN RETURN work_message_save(c, v_id, b);
    ELSIF y = 'forward' THEN RETURN work_message_forward(c, v_id, b);
    ELSIF y = 'thread-read' THEN RETURN work_thread_mark_read(c, v_id);
    END IF;
  ELSIF a = 'calls' THEN
    RETURN work_call_end(c, work_uuid(x));
  END IF;
  PERFORM work_fail('NOT_FOUND', 'Not found.');
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.work_api(p_method text, p_path text, p_query jsonb DEFAULT '{}'::jsonb, p_body jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  -- The register rules run inside; the legacy triggers on project_tasks step aside for this call only.
  PERFORM set_config('crewcore.work_rpc', 'on', true);
  v_result := work_chat2_route(p_method, p_path, p_query, p_body);    -- 20261111_1: Slack-style features
  IF v_result IS NULL THEN
    v_result := work_chat_route(p_method, p_path, p_query, p_body);   -- 20261105_2: search, pins, unread
  END IF;
  IF v_result IS NULL THEN
    v_result := work_api_route(p_method, p_path, p_query, p_body);
  END IF;
  PERFORM set_config('crewcore.work_rpc', 'off', true);
  RETURN v_result;
END;
$function$;

-- ── 16. Push: every chat message, and Do Not Disturb ───────────────────────
CREATE OR REPLACE FUNCTION public.trg_push_app_notification()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_key text;
BEGIN
  -- Every notification type is pushed (20261017_2), except rows the
  -- send-notification Edge Function writes (service role, no link/actor/
  -- related id): it already pushed them itself.
  IF auth.role() = 'service_role'
     AND NEW.link_key IS NULL AND NEW.actor_id IS NULL AND NEW.related_id IS NULL THEN
    RETURN NULL;
  END IF;
  -- Messages: Do Not Disturb holds chat pushes (the bell still fills). Calls still ring. (20261111_1)
  IF NEW.type IN ('chat_message','chat_reply','chat_mention')
     AND EXISTS (SELECT 1 FROM work_chat_status s WHERE s.profile_id = NEW.profile_id AND s.dnd_until > now()) THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM push_tokens WHERE profile_id = NEW.profile_id) THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'functions_anon_key' LIMIT 1;
    IF v_key IS NULL THEN
      RAISE WARNING 'Vault secret functions_anon_key missing - push skipped';
      RETURN NULL;
    END IF;
    PERFORM net.http_post(
      url := 'https://yxueywgrqrfgynqknsqs.supabase.co/functions/v1/push-app-notification',
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
      body := jsonb_build_object('type', 'INSERT', 'table', 'app_notifications', 'schema', 'public', 'record', to_jsonb(NEW)),
      timeout_milliseconds := 10000
    );
  EXCEPTION WHEN OTHERS THEN
    -- A push is best effort; it must never block the notification itself.
    RAISE WARNING 'push-app-notification call failed: %', SQLERRM;
  END;
  RETURN NULL;
END;
$function$;

-- A conversation keeps one unread chat_message notification that later messages update (20261105_2);
-- each of those updates is a new message, so it pushes too.
DROP TRIGGER IF EXISTS zz_push_app_notification_chat_update ON app_notifications;
CREATE TRIGGER zz_push_app_notification_chat_update
  AFTER UPDATE OF created_at ON app_notifications
  FOR EACH ROW
  WHEN (NEW.type = 'chat_message' AND NEW.created_at > OLD.created_at AND NOT NEW.is_read)
  EXECUTE FUNCTION trg_push_app_notification();

-- ── 17. Housekeeping, once a minute (each step is an indexed no-op when idle) ──
CREATE OR REPLACE FUNCTION work_chat_minutely()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM work_scheduled_messages WHERE status = 'pending' AND send_at <= now()) THEN
    PERFORM work_send_due_scheduled();
  END IF;

  WITH due AS (
    UPDATE work_message_saves s SET reminded_at = now()
    WHERE s.remind_at <= now() AND s.reminded_at IS NULL AND s.done_at IS NULL
    RETURNING s.profile_id, s.message_id, s.tenant_id)
  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  SELECT d.tenant_id, d.profile_id, NULL, 'chat_reminder',
         left(format('Reminder: message from %s%s', COALESCE(work_name(m.author_id), 'someone'), COALESCE(' in ' || work_channel_title(m.channel_id), '')), 200),
         left(CASE WHEN m.deleted_at IS NOT NULL THEN 'This message was deleted.' WHEN m.body = '' THEN '📎 file' ELSE m.body END, 600),
         'messages', m.channel_id
  FROM due d JOIN work_messages m ON m.id = d.message_id
  JOIN profiles p ON p.id = d.profile_id AND p.status = 'Active';

  UPDATE meetings SET status = 'ended', ended_at = now(), updated_at = now()
  WHERE status = 'live' AND ((is_call AND started_at < now() - interval '6 hours')
                          OR (NOT is_call AND started_at < now() - interval '12 hours'));
END;
$$;

DO $$ BEGIN
  PERFORM cron.unschedule('work-chat-minutely') WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'work-chat-minutely');
END $$;
SELECT cron.schedule('work-chat-minutely', '* * * * *', $cron$ SELECT work_chat_minutely(); $cron$);

-- ── 18. Grants: only the entry points (same rule as 20261105_2) ────────────
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname LIKE 'work\_%'
             AND p.proname NOT IN ('work_api','work_can_hear','work_can_hear_text') LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION work_api(text, text, jsonb, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION work_can_hear(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION work_can_hear_text(text) TO authenticated;
GRANT EXECUTE ON FUNCTION work_chat_files_expire(int, int) TO service_role;
GRANT EXECUTE ON FUNCTION work_chat_files_orphans(int) TO service_role;
REVOKE EXECUTE ON FUNCTION meeting_join_check(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION meeting_join_check(uuid, uuid, boolean) TO service_role;
