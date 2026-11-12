-- =============================================================
-- Messages upgrade (user request 2026-11-05): files & photos, seen / typing /
-- online, notifications + unread badge, search + pin.
--
--   * Files & photos — private bucket chat-files (5 MB a file, images/PDF/Office/
--     text), path <tenant>/<channel>/<uuid>-<name>; storage RLS = whoever can see
--     the conversation. Up to 5 per message in work_messages.attachments. Files
--     are removed after 90 days by edge function chat-files-purge (daily cron);
--     the message keeps a "file expired" stub. Photos are shrunk in the browser
--     before upload (size-lean).
--   * Seen — DMs and private channels return every member's last_read_at
--     (already stored); live updates and "typing…" travel as Realtime BROADCAST
--     on a private topic 'chat-room:<channel>' and "online" as PRESENCE on
--     'chat-presence:<tenant>' — nothing is written to the DB for them. The
--     policies below on realtime.messages let only people who can see the
--     conversation (or the company) listen/send.
--   * Notifications — per member level work_channel_members.notify:
--     'all' | 'mentions' | 'none' (NULL = default: DMs + private channels 'all',
--     public + project channels 'mentions'). @mentions and replies to your
--     thread always notify (unless 'none'). A conversation keeps ONE unread
--     'chat_message' notification per person — later messages update it (no
--     second push; push fires on insert). Reading the conversation clears its
--     chat notifications. GET /work/channels/unread feeds the sidebar badge.
--   * Search — GET /work/messages/search?q=…[&channelId=] over conversations you
--     can see (30 newest). Pin — POST /work/messages/:id/pin {pinned}, GET
--     /work/channels/:id/pins (max 50 a conversation).
--
-- New routes are served by work_chat_route(), which work_api() tries first;
-- the big work_api_route() is untouched. The mobile app has no chat yet, so
-- nothing changes for it. Live 2026-11-05: 1 message in work_messages.
-- Re-runnable.
-- =============================================================

-- ── 1. Columns ────────────────────────────────────────────────────────────
ALTER TABLE work_messages ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE work_messages ADD COLUMN IF NOT EXISTS pinned_at timestamptz;
ALTER TABLE work_messages ADD COLUMN IF NOT EXISTS pinned_by uuid REFERENCES profiles(id) ON DELETE SET NULL;
DO $$ BEGIN
  ALTER TABLE work_messages ADD CONSTRAINT work_messages_attachments_shape
    CHECK (jsonb_typeof(attachments) = 'array' AND jsonb_array_length(attachments) <= 5 AND pg_column_size(attachments) < 8192);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS work_messages_pinned_idx ON work_messages(channel_id, pinned_at DESC) WHERE pinned_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_messages_files_idx ON work_messages(created_at) WHERE attachments <> '[]'::jsonb;

ALTER TABLE work_channel_members ADD COLUMN IF NOT EXISTS notify text;
DO $$ BEGIN
  ALTER TABLE work_channel_members ADD CONSTRAINT work_channel_members_notify_check CHECK (notify IS NULL OR notify IN ('all','mentions','none'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 2. Storage bucket + policies ──────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('chat-files', 'chat-files', false, 5242880, ARRAY[
  'image/jpeg','image/png','image/webp','image/gif',
  'application/pdf','text/plain','text/csv',
  'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit, allowed_mime_types = EXCLUDED.allowed_mime_types;

-- work_can_hear for a path segment (false, not an error, for anything that is not a uuid).
CREATE OR REPLACE FUNCTION work_can_hear_text(p text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p IS NULL OR p !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN false; END IF;
  RETURN work_can_hear(p::uuid);
END;
$$;
REVOKE EXECUTE ON FUNCTION work_can_hear_text(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION work_can_hear_text(text) TO authenticated;

DROP POLICY IF EXISTS "chat-files: conversation members upload" ON storage.objects;
CREATE POLICY "chat-files: conversation members upload" ON storage.objects FOR INSERT TO authenticated WITH CHECK (
  bucket_id = 'chat-files'
  AND (storage.foldername(name))[1] = (SELECT my_tenant_id())::text
  AND work_can_hear_text((storage.foldername(name))[2]));
DROP POLICY IF EXISTS "chat-files: conversation members read" ON storage.objects;
CREATE POLICY "chat-files: conversation members read" ON storage.objects FOR SELECT TO authenticated USING (
  bucket_id = 'chat-files'
  AND (storage.foldername(name))[1] = (SELECT my_tenant_id())::text
  AND work_can_hear_text((storage.foldername(name))[2]));
DROP POLICY IF EXISTS "chat-files: uploader deletes own" ON storage.objects;
CREATE POLICY "chat-files: uploader deletes own" ON storage.objects FOR DELETE TO authenticated USING (
  bucket_id = 'chat-files' AND owner_id = (SELECT auth.uid())::text);

-- ── 3. Realtime: typing / seen (broadcast) and online (presence) ──────────
DROP POLICY IF EXISTS "crewcore chat: listen" ON realtime.messages;
CREATE POLICY "crewcore chat: listen" ON realtime.messages FOR SELECT TO authenticated USING (
  realtime.messages.extension IN ('broadcast','presence') AND (
    (realtime.topic() LIKE 'chat-room:%' AND public.work_can_hear_text(split_part(realtime.topic(), ':', 2)))
    OR realtime.topic() = 'chat-presence:' || (SELECT public.my_tenant_id())::text));
DROP POLICY IF EXISTS "crewcore chat: send" ON realtime.messages;
CREATE POLICY "crewcore chat: send" ON realtime.messages FOR INSERT TO authenticated WITH CHECK (
  realtime.messages.extension IN ('broadcast','presence') AND (
    (realtime.topic() LIKE 'chat-room:%' AND public.work_can_hear_text(split_part(realtime.topic(), ':', 2)))
    OR realtime.topic() = 'chat-presence:' || (SELECT public.my_tenant_id())::text));

-- ── 4. Shapes ─────────────────────────────────────────────────────────────
-- Effective notification level of a member.
CREATE OR REPLACE FUNCTION work_notify_level(p_kind text, p_notify text, p_muted boolean)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(p_notify, CASE WHEN p_muted THEN 'mentions' WHEN p_kind IN ('direct','private') THEN 'all' ELSE 'mentions' END);
$$;

CREATE OR REPLACE FUNCTION work_channel_json(c work_ctx, ch work_channels, p_counts boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  cm work_channel_members;
  v_people jsonb := '[]'::jsonb;
  v_last jsonb;
  v_unread int := 0;
  v_mentions int := 0;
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
      SELECT count(*) FILTER (WHERE m.thread_root_id IS NULL AND m.author_id IS DISTINCT FROM c.me),
             count(*) FILTER (WHERE c.me = ANY (m.mentions))
        INTO v_unread, v_mentions
      FROM work_messages m WHERE m.channel_id = ch.id AND m.deleted_at IS NULL AND m.created_at > cm.last_read_at;
    END IF;
    SELECT jsonb_build_object('body', CASE WHEN m.body = '' AND m.attachments <> '[]'::jsonb THEN '📎 ' || COALESCE(m.attachments->0->>'name', 'File') ELSE left(m.body, 140) END,
                              'author', work_name(m.author_id), 'at', work_iso(m.created_at), 'system', m.kind = 'system')
      INTO v_last
    FROM work_messages m WHERE m.channel_id = ch.id AND m.thread_root_id IS NULL AND m.deleted_at IS NULL
    ORDER BY m.created_at DESC LIMIT 1;
  END IF;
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
    'people', v_people, 'last', v_last);
END;
$$;

-- + 'readers' (DMs and private channels up to 50 members): when each other member last read it — the ticks.
CREATE OR REPLACE FUNCTION work_channel_get(c work_ctx, p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_id);
  ch work_channels;
BEGIN
  SELECT * INTO ch FROM work_channels WHERE id = p_id;
  RETURN work_channel_json(c, ch, false) || jsonb_build_object(
    'memberList', COALESCE((SELECT jsonb_agg(jsonb_build_object('employeeId', y.profile_id, 'name', y.name, 'role', y.role) ORDER BY (y.role = 'owner') DESC, lower(y.name))
                            FROM (SELECT m.profile_id, COALESCE(work_name(m.profile_id), 'Someone') AS name, m.role
                                  FROM work_channel_members m WHERE m.channel_id = p_id LIMIT 500) y), '[]'::jsonb),
    'readers', CASE WHEN ch.kind IN ('direct','private') AND (SELECT count(*) FROM work_channel_members m WHERE m.channel_id = p_id) <= 50 THEN
      COALESCE((SELECT jsonb_agg(jsonb_build_object('employeeId', m.profile_id, 'name', COALESCE(work_name(m.profile_id), 'Someone'), 'lastReadAt', work_iso(m.last_read_at)))
                FROM work_channel_members m WHERE m.channel_id = p_id AND m.profile_id <> c.me), '[]'::jsonb) END,
    'pinnedCount', (SELECT count(*) FROM work_messages x WHERE x.channel_id = p_id AND x.pinned_at IS NOT NULL AND x.deleted_at IS NULL),
    'project', CASE WHEN a.project_id IS NULL THEN NULL ELSE
      (SELECT jsonb_build_object('id', p.id, 'key', p.key, 'name', p.name) FROM projects p WHERE p.id = a.project_id) END);
END;
$$;

CREATE OR REPLACE FUNCTION work_message_json(c work_ctx, m work_messages)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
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
    'mentioned', COALESCE((SELECT jsonb_agg(jsonb_build_object('employeeId', x, 'name', COALESCE(work_name(x), 'Someone'))) FROM unnest(m.mentions) x), '[]'::jsonb),
    'replyCount', m.reply_count,
    'lastReplyAt', work_iso(m.last_reply_at),
    'reactions', COALESCE((SELECT jsonb_agg(jsonb_build_object('emoji', r.emoji, 'count', r.n, 'mine', r.mine) ORDER BY r.first)
                           FROM (SELECT x.emoji, count(*) AS n, bool_or(x.profile_id = c.me) AS mine, min(x.created_at) AS first
                                 FROM work_message_reactions x WHERE x.message_id = m.id GROUP BY x.emoji) r), '[]'::jsonb),
    'pinned', m.pinned_at IS NOT NULL AND m.deleted_at IS NULL,
    'pinnedBy', CASE WHEN m.pinned_at IS NOT NULL THEN work_name(m.pinned_by) END,
    'createdAt', work_iso(m.created_at),
    'editedAt', work_iso(m.edited_at),
    'mine', COALESCE(m.author_id = c.me, false));
$$;

-- ── 5. Posting: files + notification levels ───────────────────────────────
-- [{path, name, size, type}] → checked against the bucket: the file must be in this
-- conversation's folder and uploaded by this person.
CREATE OR REPLACE FUNCTION work_clean_attachments(c work_ctx, p_channel uuid, p jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v jsonb := '[]'::jsonb;
  e jsonb;
  o record;
  v_prefix text := c.tenant::text || '/' || p_channel::text || '/';
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'array' THEN RETURN v; END IF;
  IF jsonb_array_length(p) > 5 THEN PERFORM work_fail('VALIDATION', 'Up to 5 files a message.'); END IF;
  FOR e IN SELECT x FROM jsonb_array_elements(p) x LOOP
    IF left(COALESCE(e->>'path', ''), char_length(v_prefix)) <> v_prefix THEN
      PERFORM work_fail('VALIDATION', 'That file belongs to another conversation.');
    END IF;
    SELECT so.name, (so.metadata->>'size')::bigint AS size, so.metadata->>'mimetype' AS mime INTO o
    FROM storage.objects so WHERE so.bucket_id = 'chat-files' AND so.name = e->>'path' AND so.owner_id = c.me::text;
    IF o.name IS NULL THEN PERFORM work_fail('VALIDATION', 'A file did not finish uploading. Attach it again.'); END IF;
    v := v || jsonb_build_array(jsonb_build_object(
      'path', o.name,
      'name', left(COALESCE(NULLIF(btrim(e->>'name'), ''), regexp_replace(o.name, '^.*/[0-9a-f-]{36}-', '')), 120),
      'size', COALESCE(o.size, 0),
      'type', COALESCE(o.mime, 'application/octet-stream'),
      'w', CASE WHEN (e->>'w') ~ '^\d{1,5}$' THEN (e->>'w')::int END,
      'h', CASE WHEN (e->>'h') ~ '^\d{1,5}$' THEN (e->>'h')::int END));
  END LOOP;
  RETURN v;
END;
$$;

-- Tell people about a new message, by their level. One unread 'chat_message' notification
-- per conversation and person: later messages update it instead of adding (and pushing) again.
CREATE OR REPLACE FUNCTION work_chat_notify(c work_ctx, a work_channel_access, p_channel uuid, p_root uuid, p_text text, p_mentions uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_who text := COALESCE(work_name(c.me), 'Someone');
  v_where text := CASE WHEN a.kind = 'direct' THEN NULL ELSE '#' || a.name END;
  v_mention uuid[];
  v_reply uuid[] := '{}';
  v_all uuid[];
  v_new uuid[];
BEGIN
  -- @mentions (anyone who can see it, unless they switched the conversation to 'none').
  v_mention := ARRAY(SELECT x FROM unnest(p_mentions) x
                     WHERE x <> c.me AND NOT EXISTS (SELECT 1 FROM work_channel_members m WHERE m.channel_id = p_channel AND m.profile_id = x AND m.notify = 'none'));
  PERFORM work_notify(c.tenant, v_mention, c.me, 'chat_mention',
    CASE WHEN v_where IS NULL THEN format('%s mentioned you', v_who) ELSE format('%s mentioned you in %s', v_who, v_where) END,
    left(p_text, 200), 'messages', p_channel);

  -- A thread reply: whoever started or replied in the thread.
  IF p_root IS NOT NULL THEN
    v_reply := ARRAY(SELECT DISTINCT x.author_id FROM work_messages x
                     WHERE (x.id = p_root OR x.thread_root_id = p_root) AND x.author_id IS NOT NULL AND x.author_id <> c.me
                       AND NOT x.author_id = ANY (v_mention)
                       AND NOT EXISTS (SELECT 1 FROM work_channel_members m WHERE m.channel_id = p_channel AND m.profile_id = x.author_id AND m.notify = 'none'));
    PERFORM work_notify(c.tenant, v_reply, c.me, 'chat_reply',
      format('%s replied to a thread%s', v_who, COALESCE(' in ' || v_where, '')), left(p_text, 200), 'messages', p_channel);
  END IF;

  -- Everyone else whose level is 'all'.
  v_all := ARRAY(SELECT m.profile_id FROM work_channel_members m
                 WHERE m.channel_id = p_channel AND m.profile_id <> c.me
                   AND work_notify_level(a.kind, m.notify, m.muted) = 'all'
                   AND NOT m.profile_id = ANY (v_mention) AND NOT m.profile_id = ANY (v_reply));
  IF cardinality(v_all) = 0 THEN RETURN; END IF;
  UPDATE app_notifications n SET
    title = CASE WHEN v_where IS NULL THEN format('New messages from %s', v_who) ELSE format('New messages in %s', v_where) END,
    body = left(format('%s: %s', v_who, p_text), 600), actor_id = c.me, created_at = now()
  WHERE n.profile_id = ANY (v_all) AND n.type = 'chat_message' AND n.related_id = p_channel AND NOT n.is_read;
  v_new := ARRAY(SELECT x FROM unnest(v_all) x
                 WHERE NOT EXISTS (SELECT 1 FROM app_notifications n WHERE n.profile_id = x AND n.type = 'chat_message' AND n.related_id = p_channel AND NOT n.is_read));
  PERFORM work_notify(c.tenant, v_new, c.me, 'chat_message',
    CASE WHEN v_where IS NULL THEN format('%s sent you a message', v_who) ELSE format('%s posted in %s', v_who, v_where) END,
    left(p_text, 200), 'messages', p_channel);
END;
$$;

CREATE OR REPLACE FUNCTION work_message_post(c work_ctx, p_channel uuid, i jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_channel);
  v_body text := btrim(COALESCE(i->>'body', ''));
  v_root uuid := work_uuid(i->>'threadRootId');
  v_key text := NULLIF(i->>'clientKey', '');
  v_files jsonb;
  v_mentions uuid[];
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
  v_files := work_clean_attachments(c, p_channel, i->'attachments');
  IF v_body = '' AND jsonb_array_length(v_files) = 0 THEN PERFORM work_fail('VALIDATION', 'Write something first.'); END IF;
  PERFORM work_ensure_member(c.tenant, p_channel, c.me);
  IF v_root IS NOT NULL THEN
    r := work_message_row(c, v_root);
    IF r.channel_id <> p_channel THEN PERFORM work_fail('VALIDATION', 'That thread is in another channel.'); END IF;
    IF r.thread_root_id IS NOT NULL THEN PERFORM work_fail('VALIDATION', 'Reply to the first message of the thread.'); END IF;
  END IF;
  v_mentions := work_mentionable(c, a, work_uuids(i->'mentions'));
  INSERT INTO work_messages (tenant_id, channel_id, author_id, kind, body, thread_root_id, mentions, client_key, attachments)
  VALUES (c.tenant, p_channel, c.me, 'text', v_body, v_root, v_mentions, v_key, v_files)
  RETURNING id INTO v_id;
  IF v_root IS NOT NULL THEN
    UPDATE work_messages SET reply_count = reply_count + 1, last_reply_at = now(), bumped_at = now() WHERE id = v_root;
  ELSE
    UPDATE work_channels SET last_message_at = now() WHERE id = p_channel;
  END IF;
  UPDATE work_channel_members SET last_read_at = now() WHERE channel_id = p_channel AND profile_id = c.me;

  PERFORM work_chat_notify(c, a, p_channel, v_root,
    CASE WHEN v_body = '' THEN '📎 ' || CASE WHEN jsonb_array_length(v_files) = 1 THEN v_files->0->>'name' ELSE jsonb_array_length(v_files) || ' files' END ELSE v_body END,
    v_mentions);
  RETURN v_id;
END;
$$;

-- Deleting a message drops its files from the message (the uploader's browser removes them
-- from storage; anything left is cleared by chat-files-purge).
CREATE OR REPLACE FUNCTION work_message_remove(c work_ctx, p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m work_messages := work_message_row(c, p_id);
  a work_channel_access := work_channel_for(c, m.channel_id);
BEGIN
  IF m.author_id IS DISTINCT FROM c.me AND a.role IS DISTINCT FROM 'owner' THEN
    PERFORM work_fail('FORBIDDEN', 'You can only delete your own messages.');
  END IF;
  UPDATE work_messages SET body = '', attachments = '[]'::jsonb, pinned_at = NULL, pinned_by = NULL, deleted_at = now()
  WHERE id = p_id AND deleted_at IS NULL;
END;
$$;

-- + notify: 'all' | 'mentions' | 'none' | 'default'
CREATE OR REPLACE FUNCTION work_channel_update(c work_ctx, p_id uuid, i jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_id);
  v_owner boolean;
  v_archived boolean := (i->>'archived')::boolean;
  v_notify text := NULLIF(i->>'notify', '');
BEGIN
  IF i ? 'muted' THEN
    PERFORM work_ensure_member(c.tenant, p_id, c.me);
    UPDATE work_channel_members SET muted = COALESCE((i->>'muted')::boolean, false),
           notify = CASE WHEN COALESCE((i->>'muted')::boolean, false) THEN 'mentions' ELSE NULL END
    WHERE channel_id = p_id AND profile_id = c.me;
  END IF;
  IF i ? 'notify' THEN
    IF v_notify IS NOT NULL AND v_notify NOT IN ('all','mentions','none','default') THEN
      PERFORM work_fail('VALIDATION', 'Choose all messages, mentions only or nothing.');
    END IF;
    PERFORM work_ensure_member(c.tenant, p_id, c.me);
    UPDATE work_channel_members SET
      notify = CASE WHEN v_notify IN ('all','mentions','none') THEN v_notify END,
      muted = v_notify IN ('mentions','none') AND NOT (v_notify = 'mentions' AND a.kind IN ('public','project'))
    WHERE channel_id = p_id AND profile_id = c.me;
  END IF;
  IF i ? 'name' OR i ? 'topic' OR i ? 'archived' THEN
    v_owner := COALESCE(a.role = 'owner', false) OR (c.overseer AND a.kind = 'public');
    IF NOT v_owner OR a.kind IN ('direct','project') OR (a.is_default AND COALESCE(v_archived, false)) THEN
      PERFORM work_fail('FORBIDDEN', 'Only the channel owner can change this channel.');
    END IF;
    IF i ? 'topic' AND char_length(COALESCE(i->>'topic', '')) > 250 THEN PERFORM work_fail('VALIDATION', 'The topic is too long.'); END IF;
    BEGIN
      UPDATE work_channels SET
        name = CASE WHEN NULLIF(btrim(COALESCE(i->>'name', '')), '') IS NOT NULL THEN work_slug(i->>'name') ELSE name END,
        topic = CASE WHEN i ? 'topic' THEN NULLIF(btrim(COALESCE(i->>'topic', '')), '') ELSE topic END,
        archived_at = CASE WHEN v_archived IS NULL THEN archived_at WHEN v_archived THEN now() END
      WHERE id = p_id;
    EXCEPTION WHEN unique_violation THEN
      PERFORM work_fail('CONFLICT', 'A channel with this name already exists.');
    END;
  END IF;
END;
$$;

-- Reading a conversation also clears its chat notifications (bell + badge agree).
CREATE OR REPLACE FUNCTION work_channel_read(c work_ctx, p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  a work_channel_access := work_channel_for(c, p_id);
BEGIN
  IF a.member THEN UPDATE work_channel_members SET last_read_at = now() WHERE channel_id = p_id AND profile_id = c.me; END IF;
  UPDATE app_notifications SET is_read = true, read_at = now()
  WHERE profile_id = c.me AND related_id = p_id AND type IN ('chat_message','chat_mention','chat_reply') AND NOT is_read;
END;
$$;

-- ── 6. Search, pins, unread total ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION work_message_search(c work_ctx, p_q text, p_channel uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_q text := btrim(COALESCE(p_q, ''));
  v_like text;
BEGIN
  IF char_length(v_q) < 2 THEN PERFORM work_fail('VALIDATION', 'Type at least 2 characters to search.'); END IF;
  IF p_channel IS NOT NULL THEN PERFORM work_channel_for(c, p_channel); END IF;
  v_like := '%' || replace(replace(replace(left(v_q, 100), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  RETURN COALESCE((
    SELECT jsonb_agg(work_message_json(c, y.m) || jsonb_build_object('channelTitle', y.title) ORDER BY (y.m).created_at DESC)
    FROM (SELECT m, CASE WHEN ch.kind = 'direct' THEN NULL ELSE '#' || ch.name END AS title
          FROM work_messages m JOIN work_channels ch ON ch.id = m.channel_id
          WHERE m.tenant_id = c.tenant AND m.deleted_at IS NULL AND m.kind = 'text'
            AND (p_channel IS NULL OR m.channel_id = p_channel)
            AND (m.body ILIKE v_like OR EXISTS (SELECT 1 FROM jsonb_array_elements(m.attachments) f WHERE f->>'name' ILIKE v_like))
            AND work_channel_visible(ch, c.tenant, c.me)
            AND (ch.kind <> 'public' OR p_channel IS NOT NULL OR EXISTS (SELECT 1 FROM work_channel_members cm WHERE cm.channel_id = ch.id AND cm.profile_id = c.me))
          ORDER BY m.created_at DESC
          LIMIT 30) y), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION work_message_pin(c work_ctx, p_id uuid, p_pinned boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m work_messages := work_message_row(c, p_id);
  a work_channel_access := work_channel_for(c, m.channel_id);
BEGIN
  IF NOT a.member THEN PERFORM work_fail('FORBIDDEN', 'Join the conversation to pin messages.'); END IF;
  IF m.deleted_at IS NOT NULL OR m.kind <> 'text' THEN PERFORM work_fail('VALIDATION', 'This message cannot be pinned.'); END IF;
  IF p_pinned THEN
    IF m.pinned_at IS NOT NULL THEN RETURN; END IF;
    IF (SELECT count(*) FROM work_messages x WHERE x.channel_id = m.channel_id AND x.pinned_at IS NOT NULL AND x.deleted_at IS NULL) >= 50 THEN
      PERFORM work_fail('VALIDATION', 'A conversation can have up to 50 pinned messages. Unpin one first.');
    END IF;
    UPDATE work_messages SET pinned_at = now(), pinned_by = c.me, bumped_at = now() WHERE id = p_id;
    PERFORM work_post_system(c.tenant, m.channel_id, format('%s pinned a message: "%s"', COALESCE(work_name(c.me), 'Someone'),
      left(CASE WHEN m.body = '' THEN '📎 file' ELSE m.body END, 80)));
  ELSE
    IF m.pinned_at IS NULL THEN RETURN; END IF;
    UPDATE work_messages SET pinned_at = NULL, pinned_by = NULL, bumped_at = now() WHERE id = p_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION work_channel_pins(c work_ctx, p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM work_channel_for(c, p_id);
  RETURN COALESCE((SELECT jsonb_agg(work_message_json(c, s.m) ORDER BY (s.m).pinned_at DESC)
                   FROM (SELECT m FROM work_messages m WHERE m.channel_id = p_id AND m.pinned_at IS NOT NULL AND m.deleted_at IS NULL
                         ORDER BY m.pinned_at DESC LIMIT 50) s), '[]'::jsonb);
END;
$$;

-- The sidebar badge: unread top-level messages across my conversations (a conversation set to
-- 'none' counts only mentions).
CREATE OR REPLACE FUNCTION work_unread_total(c work_ctx)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'unread', COALESCE(sum(x.unread), 0), 'mentions', COALESCE(sum(x.mentions), 0),
    'conversations', count(*) FILTER (WHERE x.unread > 0 OR x.mentions > 0))
  FROM (SELECT
          count(*) FILTER (WHERE m.thread_root_id IS NULL AND m.author_id IS DISTINCT FROM c.me
                             AND work_notify_level(ch.kind, cm.notify, cm.muted) <> 'none') AS unread,
          count(*) FILTER (WHERE c.me = ANY (m.mentions)) AS mentions
        FROM work_channel_members cm
        JOIN work_channels ch ON ch.id = cm.channel_id AND ch.archived_at IS NULL
        JOIN work_messages m ON m.channel_id = cm.channel_id AND m.created_at > cm.last_read_at AND m.deleted_at IS NULL
        WHERE cm.profile_id = c.me AND cm.tenant_id = c.tenant
        GROUP BY cm.channel_id) x;
$$;


-- ── 7. File clean-up (called by edge function chat-files-purge, service role) ──
-- Files older than p_days: the message keeps a stub {name, size, type, expired:true}; returns
-- the storage paths to delete (through the Storage API — storage rows cannot be deleted in SQL).
CREATE OR REPLACE FUNCTION work_chat_files_expire(p_days int DEFAULT 90, p_limit int DEFAULT 500)
RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_paths text[] := '{}';
  r record;
BEGIN
  FOR r IN SELECT id, attachments FROM work_messages
           WHERE attachments <> '[]'::jsonb AND created_at < now() - make_interval(days => p_days)
             AND EXISTS (SELECT 1 FROM jsonb_array_elements(attachments) f WHERE f ? 'path')
           ORDER BY created_at LIMIT p_limit FOR UPDATE LOOP
    v_paths := v_paths || ARRAY(SELECT f->>'path' FROM jsonb_array_elements(r.attachments) f WHERE f ? 'path');
    UPDATE work_messages
    SET attachments = (SELECT jsonb_agg((f - 'path') || jsonb_build_object('expired', true)) FROM jsonb_array_elements(r.attachments) f)
    WHERE id = r.id;
  END LOOP;
  RETURN v_paths;
END;
$$;

-- Uploads never sent (or whose message was deleted), older than a day.
CREATE OR REPLACE FUNCTION work_chat_files_orphans(p_limit int DEFAULT 500)
RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(array_agg(s.name), '{}') FROM (
    SELECT o.name FROM storage.objects o
    WHERE o.bucket_id = 'chat-files' AND o.created_at < now() - interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM work_messages m
                      WHERE m.attachments <> '[]'::jsonb
                        AND m.channel_id::text = (storage.foldername(o.name))[2]
                        AND m.attachments @> jsonb_build_array(jsonb_build_object('path', o.name)))
    ORDER BY o.created_at LIMIT p_limit) s;
$$;

-- ── 8. Routes ─────────────────────────────────────────────────────────────
-- The new chat routes; NULL = not mine (work_api() then asks work_api_route()).
CREATE OR REPLACE FUNCTION work_chat_route(p_method text, p_path text, p_query jsonb, p_body jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m text := upper(COALESCE(p_method, 'GET'));
  seg text[] := string_to_array(btrim(COALESCE(p_path, ''), '/'), '/');
  n int := COALESCE(array_length(string_to_array(btrim(COALESCE(p_path, ''), '/'), '/'), 1), 0);
  q jsonb := COALESCE(p_query, '{}'::jsonb);
  b jsonb := COALESCE(p_body, '{}'::jsonb);
  c work_ctx;
  v_id uuid;
BEGIN
  IF n < 3 OR seg[1] <> 'work' OR seg[2] NOT IN ('channels','messages') THEN RETURN NULL; END IF;
  IF NOT ((n = 3 AND seg[2] = 'channels' AND seg[3] = 'unread' AND m = 'GET')
       OR (n = 3 AND seg[2] = 'messages' AND seg[3] = 'search' AND m = 'GET')
       OR (n = 4 AND seg[2] = 'channels' AND seg[4] = 'pins' AND m = 'GET')
       OR (n = 4 AND seg[2] = 'messages' AND seg[4] = 'pin' AND m = 'POST')) THEN
    RETURN NULL;
  END IF;
  c := work_ctx_load();
  IF NOT ai_feature_enabled(c.tenant, c.outlet, 'team_chat') THEN
    PERFORM work_fail('FEATURE_DISABLED', 'Messages are switched off for this company.');
  END IF;
  IF seg[3] = 'unread' THEN RETURN work_unread_total(c); END IF;
  IF seg[3] = 'search' THEN
    RETURN jsonb_build_object('data', work_message_search(c, q->>'q', work_uuid(q->>'channelId')));
  END IF;
  v_id := work_uuid(seg[3]);
  IF seg[4] = 'pins' THEN RETURN jsonb_build_object('data', work_channel_pins(c, v_id)); END IF;
  PERFORM work_message_pin(c, v_id, COALESCE((b->>'pinned')::boolean, true));
  RETURN work_message_json(c, work_message_row(c, v_id));
END;
$$;

CREATE OR REPLACE FUNCTION work_api(p_method text, p_path text, p_query jsonb DEFAULT '{}'::jsonb, p_body jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_result jsonb;
BEGIN
  -- The register rules run inside; the legacy triggers on project_tasks step aside for this call only.
  PERFORM set_config('crewcore.work_rpc', 'on', true);
  v_result := work_chat_route(p_method, p_path, p_query, p_body);   -- 20261105_2: search, pins, unread
  IF v_result IS NULL THEN
    v_result := work_api_route(p_method, p_path, p_query, p_body);
  END IF;
  PERFORM set_config('crewcore.work_rpc', 'off', true);
  RETURN v_result;
END;
$$;

-- ── 9. Grants: only the entry points ──────────────────────────────────────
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

-- ── 10. Daily file clean-up (03:40 IST), only when there is something to do ──
DO $$ BEGIN
  PERFORM cron.unschedule('chat-files-purge') WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-files-purge');
END $$;
SELECT cron.schedule('chat-files-purge', '10 22 * * *', $cron$
  SELECT net.http_post(
    url := 'https://yxueywgrqrfgynqknsqs.supabase.co/functions/v1/chat-files-purge',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'functions_anon_key' LIMIT 1)),
    body := '{}'::jsonb, timeout_milliseconds := 60000)
  WHERE EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'chat-files' AND created_at < now() - interval '1 day');
$cron$);
