-- =============================================================
-- Joining Forms: nothing a joiner gives is ever lost (15 Nov 2026)
--
-- User: "make sure each document and details saves securely and can be
-- checked anytime by the tenant so no risk of losing data for any candidate
-- and employee".
--
-- Before this, data could be lost five ways:
--   1. HR "Delete" on a document removed the file from storage for good.
--   2. The HR policy on joining_invites was FOR ALL, so a joiner record (and,
--      by cascade, its document rows) could be deleted through the API.
--   3. A joiner sent back for changes could remove an already-submitted file
--      for good, and re-saving overwrote the details HR had already received.
--   4. The storage delete policy let HR remove ANY joining file via the API.
--   5. The orphan queue accepted any path from HR, so (with 4) any file.
--
-- Now:
--   * Documents are never deleted once the form has been submitted: they are
--     marked removed (removed_at / removed_by) and HR can see and restore them.
--     Only a joiner's own draft uploads before the first submit are deleted.
--   * Every submit stores a snapshot of the details + document list
--     (joining_invite_submissions); HR reads every version, nobody edits them.
--   * joining_invites rows cannot be deleted by anyone through the API; a
--     Joined record stays Joined; HR cannot overwrite what the joiner typed.
--   * Storage files can only be deleted when the DB itself queued them and no
--     document row points at them.
--
-- Additive: new columns, one new table, policies tightened, RPCs replaced.
-- =============================================================

-- ── 1. Soft remove for documents ───────────────────────────────────────────
ALTER TABLE joining_invite_documents
  ADD COLUMN IF NOT EXISTS removed_at timestamptz,
  ADD COLUMN IF NOT EXISTS removed_by text CHECK (removed_by IN ('joiner', 'hr')),
  ADD COLUMN IF NOT EXISTS removed_by_profile uuid REFERENCES profiles(id) ON DELETE SET NULL;

-- HR loses the API delete on document rows; removing goes through the RPC.
DROP POLICY IF EXISTS "joining_invite_documents: hr delete" ON joining_invite_documents;

-- ── 2. Joiner records cannot be deleted; HR cannot rewrite the joiner's data ─
DROP POLICY IF EXISTS "joining_invites: hr all" ON joining_invites;
DROP POLICY IF EXISTS "joining_invites: hr read" ON joining_invites;
DROP POLICY IF EXISTS "joining_invites: hr insert" ON joining_invites;
DROP POLICY IF EXISTS "joining_invites: hr update" ON joining_invites;
CREATE POLICY "joining_invites: hr read" ON joining_invites FOR SELECT
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));
CREATE POLICY "joining_invites: hr insert" ON joining_invites FOR INSERT
  WITH CHECK (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));
CREATE POLICY "joining_invites: hr update" ON joining_invites FOR UPDATE
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'))
  WITH CHECK (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));
-- (no DELETE policy: a joiner record is kept for good; Cancel is the way out)

CREATE OR REPLACE FUNCTION joining_invites_before_write()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_next int;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
    PERFORM pg_advisory_xact_lock(hashtext('joining_temp_code:' || NEW.tenant_id::text));
    SELECT coalesce(max(substring(temp_code FROM '^TMP-(\d+)$')::int), 0) + 1 INTO v_next
      FROM joining_invites WHERE tenant_id = NEW.tenant_id;
    NEW.temp_code := 'TMP-' || lpad(v_next::text, 4, '0');
    NEW.full_name := btrim(regexp_replace(NEW.full_name, '\s+', ' ', 'g'));
    NEW.phone := regexp_replace(coalesce(NEW.phone, ''), '\D', '', 'g');
    NEW.email := lower(btrim(coalesce(NEW.email, '')));
    IF current_user IN ('authenticated', 'anon') THEN
      NEW.details := '{}'::jsonb;  -- only the joiner fills details
    END IF;
  ELSE
    -- The link, code and company never change after creation.
    NEW.token := OLD.token;
    NEW.temp_code := OLD.temp_code;
    NEW.tenant_id := OLD.tenant_id;
    NEW.updated_at := now();
    -- What the joiner typed and what they were asked for are changed only by
    -- the token RPCs (SECURITY DEFINER, so current_user is the owner there).
    IF current_user IN ('authenticated', 'anon') THEN
      NEW.details := OLD.details;
      NEW.required_docs := OLD.required_docs;
      NEW.submitted_at := OLD.submitted_at;
      NEW.opened_at := OLD.opened_at;
    END IF;
    -- A finished joining stays finished (profile_id may still go NULL if the
    -- employee row itself is deleted: ON DELETE SET NULL).
    IF OLD.status = 'Joined' AND NEW.status <> 'Joined' THEN
      RAISE EXCEPTION 'This joiner has already joined; the joining record cannot be changed.';
    END IF;
    IF OLD.status = 'Joined' AND NEW.profile_id IS NOT NULL AND NEW.profile_id IS DISTINCT FROM OLD.profile_id THEN
      RAISE EXCEPTION 'This joining record is already linked to an employee.';
    END IF;
    IF NEW.status = 'Joined' AND OLD.status <> 'Joined' THEN
      NEW.joined_at := coalesce(NEW.joined_at, now());
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- ── 3. Every submitted version is kept ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS joining_invite_submissions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invite_id    uuid NOT NULL REFERENCES joining_invites(id) ON DELETE CASCADE,
  version      int NOT NULL,
  details      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- [{id, doc_type_id, doc_name, file_name}] — the files as they stood then
  documents    jsonb NOT NULL DEFAULT '[]'::jsonb,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invite_id, version)
);
ALTER TABLE joining_invite_submissions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "joining_invite_submissions: hr read" ON joining_invite_submissions;
CREATE POLICY "joining_invite_submissions: hr read" ON joining_invite_submissions FOR SELECT
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));
-- (no insert/update/delete policies: written only by joining_form_submit)

CREATE OR REPLACE FUNCTION joining__snapshot(p_invite_id uuid, p_details jsonb)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO joining_invite_submissions (tenant_id, invite_id, version, details, documents, submitted_at)
  SELECT i.tenant_id, i.id,
         coalesce((SELECT max(version) FROM joining_invite_submissions s WHERE s.invite_id = i.id), 0) + 1,
         p_details,
         coalesce((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'doc_type_id', d.doc_type_id,
                                                       'doc_name', d.doc_name, 'file_name', d.file_name)
                                    ORDER BY d.uploaded_at)
                     FROM joining_invite_documents d WHERE d.invite_id = i.id AND d.removed_at IS NULL), '[]'::jsonb),
         now()
    FROM joining_invites i WHERE i.id = p_invite_id;
$$;
REVOKE ALL ON FUNCTION joining__snapshot(uuid, jsonb) FROM public, anon, authenticated;

-- Forms already submitted before today get their current state as version 1.
INSERT INTO joining_invite_submissions (tenant_id, invite_id, version, details, documents, submitted_at)
SELECT i.tenant_id, i.id, 1, i.details,
       coalesce((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'doc_type_id', d.doc_type_id,
                                                     'doc_name', d.doc_name, 'file_name', d.file_name)
                                  ORDER BY d.uploaded_at)
                   FROM joining_invite_documents d WHERE d.invite_id = i.id), '[]'::jsonb),
       i.submitted_at
  FROM joining_invites i
 WHERE i.submitted_at IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM joining_invite_submissions s WHERE s.invite_id = i.id);

-- ── 4. Storage: a file can be deleted only when the DB queued it ───────────
-- HR may read and clear the queue, never add to it.
DROP POLICY IF EXISTS "joining_orphan_files: hr all" ON joining_orphan_files;
DROP POLICY IF EXISTS "joining_orphan_files: hr read" ON joining_orphan_files;
DROP POLICY IF EXISTS "joining_orphan_files: hr delete" ON joining_orphan_files;
CREATE POLICY "joining_orphan_files: hr read" ON joining_orphan_files FOR SELECT
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));
CREATE POLICY "joining_orphan_files: hr delete" ON joining_orphan_files FOR DELETE
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));

CREATE OR REPLACE FUNCTION joining_file_deletable(p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT my_role() IN ('admin', 'superadmin')
     AND EXISTS (SELECT 1 FROM joining_orphan_files o WHERE o.file_path = p_path AND o.tenant_id = my_tenant_id())
     AND NOT EXISTS (SELECT 1 FROM joining_invite_documents d WHERE d.file_path = p_path);
$$;
REVOKE ALL ON FUNCTION joining_file_deletable(text) FROM public;
GRANT EXECUTE ON FUNCTION joining_file_deletable(text) TO authenticated;

DROP POLICY IF EXISTS "joining-documents: hr delete" ON storage.objects;
CREATE POLICY "joining-documents: hr delete" ON storage.objects FOR DELETE
  USING (bucket_id = 'joining-documents' AND public.joining_file_deletable(name));

-- ── 5. Public-page RPCs: removed files hidden, kept once submitted ─────────
CREATE OR REPLACE FUNCTION joining_form_get(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i joining_invites;
  v_company text;
  v_state text;
BEGIN
  i := joining__invite(p_token);
  IF i.id IS NULL THEN RETURN jsonb_build_object('state', 'invalid'); END IF;
  SELECT company_name INTO v_company FROM tenants WHERE id = i.tenant_id;

  v_state := CASE
    WHEN i.status = 'Cancelled' THEN 'closed'
    WHEN i.status = 'Joined' THEN 'joined'
    WHEN i.status = 'Submitted' THEN 'submitted'
    WHEN i.expires_at <= now() THEN 'expired'
    ELSE 'open' END;

  IF v_state IN ('closed', 'expired') THEN
    RETURN jsonb_build_object('state', v_state, 'company', v_company, 'temp_code', i.temp_code);
  END IF;

  IF i.opened_at IS NULL THEN
    UPDATE joining_invites SET opened_at = now() WHERE id = i.id;
  END IF;

  RETURN jsonb_build_object(
    'state', v_state,
    'company', v_company,
    'temp_code', i.temp_code,
    'full_name', i.full_name,
    'phone', i.phone,
    'email', i.email,
    'department', i.department,
    'designation', i.designation,
    'outlet', (SELECT name FROM outlets WHERE id = i.outlet_id),
    'expected_join_date', i.expected_join_date,
    'expires_at', i.expires_at,
    'status', i.status,
    'hr_note', CASE WHEN i.status = 'Changes Requested' THEN i.hr_note ELSE '' END,
    'details', i.details,
    'required_docs', i.required_docs,
    'documents', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', d.id, 'doc_type_id', d.doc_type_id, 'file_name', d.file_name,
                                          'size_bytes', d.size_bytes, 'uploaded_at', d.uploaded_at)
                       ORDER BY d.uploaded_at)
        FROM joining_invite_documents d WHERE d.invite_id = i.id AND d.removed_at IS NULL), '[]'::jsonb)
  );
END $$;

CREATE OR REPLACE FUNCTION joining_form_submit(p_token text, p_details jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i joining_invites;
  d jsonb := joining__clean_details(p_details);
  v_missing text[] := '{}';
  v_doc jsonb;
  v_dob date;
BEGIN
  i := joining__invite(p_token);
  IF i.id IS NULL THEN RAISE EXCEPTION 'This joining link is not valid.'; END IF;
  IF i.status NOT IN ('Sent', 'Changes Requested') OR i.expires_at <= now() THEN
    RAISE EXCEPTION 'This form can no longer be changed. Please contact HR.';
  END IF;

  IF NOT d ? 'first_name'        THEN v_missing := v_missing || 'First name'::text; END IF;
  IF NOT d ? 'father_name'       THEN v_missing := v_missing || 'Father''s name'::text; END IF;
  IF NOT d ? 'gender'            THEN v_missing := v_missing || 'Gender'::text; END IF;
  IF NOT d ? 'date_of_birth'     THEN v_missing := v_missing || 'Date of birth'::text; END IF;
  IF NOT d ? 'phone'             THEN v_missing := v_missing || 'Mobile number'::text; END IF;
  IF NOT d ? 'current_address'   THEN v_missing := v_missing || 'Current address'::text; END IF;
  IF NOT d ? 'permanent_address' THEN v_missing := v_missing || 'Permanent address'::text; END IF;
  IF NOT d ? 'emergency_name'    THEN v_missing := v_missing || 'Emergency contact name'::text; END IF;
  IF NOT d ? 'emergency_phone'   THEN v_missing := v_missing || 'Emergency contact number'::text; END IF;
  IF NOT d ? 'aadhar'            THEN v_missing := v_missing || 'Aadhaar number'::text; END IF;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'Please fill: %', array_to_string(v_missing, ', ');
  END IF;

  BEGIN
    v_dob := (d ->> 'date_of_birth')::date;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Please enter a valid date of birth.';
  END;
  IF v_dob > current_date - interval '14 years' OR v_dob < date '1940-01-01' THEN
    RAISE EXCEPTION 'Please enter a valid date of birth.';
  END IF;
  IF regexp_replace(d ->> 'phone', '\D', '', 'g') !~ '^(91)?[6-9]\d{9}$' THEN
    RAISE EXCEPTION 'Please enter a valid 10-digit mobile number.';
  END IF;
  IF regexp_replace(d ->> 'emergency_phone', '\D', '', 'g') !~ '^(91)?\d{10}$' THEN
    RAISE EXCEPTION 'Please enter a valid emergency contact number.';
  END IF;
  IF regexp_replace(d ->> 'aadhar', '\s', '', 'g') !~ '^\d{12}$' THEN
    RAISE EXCEPTION 'Aadhaar number must be 12 digits.';
  END IF;
  IF d ? 'pan' AND upper(d ->> 'pan') !~ '^[A-Z]{5}[0-9]{4}[A-Z]$' THEN
    RAISE EXCEPTION 'PAN must look like ABCDE1234F.';
  END IF;
  IF d ? 'ifsc_code' AND upper(d ->> 'ifsc_code') !~ '^[A-Z]{4}0[A-Z0-9]{6}$' THEN
    RAISE EXCEPTION 'IFSC code must look like SBIN0001234.';
  END IF;

  v_missing := '{}';
  FOR v_doc IN SELECT * FROM jsonb_array_elements(i.required_docs) LOOP
    IF coalesce((v_doc ->> 'required')::boolean, false) AND NOT EXISTS (
      SELECT 1 FROM joining_invite_documents x
       WHERE x.invite_id = i.id AND x.doc_type_id = v_doc ->> 'id' AND x.removed_at IS NULL
    ) THEN
      v_missing := v_missing || (v_doc ->> 'name');
    END IF;
  END LOOP;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'Please upload: %', array_to_string(v_missing, ', ');
  END IF;

  UPDATE joining_invites
     SET details = d, status = 'Submitted', submitted_at = now(), hr_note = ''
   WHERE id = i.id;

  PERFORM joining__snapshot(i.id, d);

  INSERT INTO app_notifications (tenant_id, profile_id, type, title, body, link_key, related_id)
  SELECT i.tenant_id, p.id, 'joining_form_submitted', 'Joining form submitted',
         i.full_name || ' (' || i.temp_code || ') has filled the joining form and uploaded documents.',
         'joining_forms', i.id
    FROM profiles p
   WHERE p.tenant_id = i.tenant_id AND p.role = 'admin' AND p.status = 'Active';

  RETURN jsonb_build_object('ok', true, 'temp_code', i.temp_code);
END $$;

CREATE OR REPLACE FUNCTION joining_form_add_document(p_token text, p_doc_type_id text, p_path text, p_file_name text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i joining_invites;
  v_doc jsonb;
  v_obj record;
  v_row joining_invite_documents;
BEGIN
  i := joining__invite(p_token);
  IF i.id IS NULL THEN RAISE EXCEPTION 'This joining link is not valid.'; END IF;
  IF i.status NOT IN ('Sent', 'Changes Requested') OR i.expires_at <= now() THEN
    RAISE EXCEPTION 'This form can no longer be changed. Please contact HR.';
  END IF;
  IF p_path IS NULL OR p_path !~ ('^' || i.token || '/[A-Za-z0-9._-]+$') THEN
    RAISE EXCEPTION 'Upload failed. Please try again.';
  END IF;
  SELECT o.metadata INTO v_obj FROM storage.objects o WHERE o.bucket_id = 'joining-documents' AND o.name = p_path;
  IF NOT FOUND THEN RAISE EXCEPTION 'Upload failed. Please try again.'; END IF;
  IF EXISTS (SELECT 1 FROM joining_invite_documents WHERE file_path = p_path) THEN
    RAISE EXCEPTION 'This file is already added.';
  END IF;
  IF EXISTS (SELECT 1 FROM joining_orphan_files WHERE file_path = p_path) THEN
    RAISE EXCEPTION 'Upload failed. Please try again.';
  END IF;

  SELECT x INTO v_doc FROM jsonb_array_elements(i.required_docs) x WHERE x ->> 'id' = p_doc_type_id;
  IF v_doc IS NULL OR (SELECT count(*) FROM joining_invite_documents
                        WHERE invite_id = i.id AND doc_type_id = p_doc_type_id AND removed_at IS NULL) >= 5 THEN
    INSERT INTO joining_orphan_files (file_path, tenant_id) VALUES (p_path, i.tenant_id) ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('error', CASE WHEN v_doc IS NULL THEN 'This document is not asked for.' ELSE 'At most 5 files per document.' END);
  END IF;

  INSERT INTO joining_invite_documents (tenant_id, invite_id, doc_type_id, doc_name, file_path, file_name, mime_type, size_bytes)
  VALUES (i.tenant_id, i.id, p_doc_type_id, v_doc ->> 'name', p_path,
          left(coalesce(nullif(btrim(p_file_name), ''), 'document'), 120),
          coalesce(v_obj.metadata ->> 'mimetype', ''), coalesce((v_obj.metadata ->> 'size')::bigint, 0))
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('id', v_row.id, 'doc_type_id', v_row.doc_type_id, 'file_name', v_row.file_name,
                            'size_bytes', v_row.size_bytes, 'uploaded_at', v_row.uploaded_at);
END $$;

-- Before the first submit a removed file is a draft upload and is deleted.
-- Once HR has received the form, a removed file is only hidden and kept.
CREATE OR REPLACE FUNCTION joining_form_remove_document(p_token text, p_doc_id uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i joining_invites;
  v_path text;
BEGIN
  i := joining__invite(p_token);
  IF i.id IS NULL THEN RAISE EXCEPTION 'This joining link is not valid.'; END IF;
  IF i.status NOT IN ('Sent', 'Changes Requested') OR i.expires_at <= now() THEN
    RAISE EXCEPTION 'This form can no longer be changed. Please contact HR.';
  END IF;
  IF i.submitted_at IS NOT NULL OR EXISTS (SELECT 1 FROM joining_invite_submissions s WHERE s.invite_id = i.id) THEN
    UPDATE joining_invite_documents SET removed_at = now(), removed_by = 'joiner'
     WHERE id = p_doc_id AND invite_id = i.id AND removed_at IS NULL
    RETURNING file_path INTO v_path;
    RETURN v_path IS NOT NULL;
  END IF;
  DELETE FROM joining_invite_documents WHERE id = p_doc_id AND invite_id = i.id RETURNING file_path INTO v_path;
  IF v_path IS NOT NULL THEN
    INSERT INTO joining_orphan_files (file_path, tenant_id) VALUES (v_path, i.tenant_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN v_path IS NOT NULL;
END $$;

-- ── 6. HR remove / restore (kept, never deleted) ───────────────────────────
CREATE OR REPLACE FUNCTION joining_hr_set_document_removed(p_doc_id uuid, p_removed boolean)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid;
BEGIN
  IF my_role() NOT IN ('admin', 'superadmin') THEN RAISE EXCEPTION 'Only HR can change joining documents.'; END IF;
  UPDATE joining_invite_documents
     SET removed_at = CASE WHEN p_removed THEN now() END,
         removed_by = CASE WHEN p_removed THEN 'hr' END,
         removed_by_profile = CASE WHEN p_removed THEN auth.uid() END
   WHERE id = p_doc_id AND tenant_id = my_tenant_id()
     AND (removed_at IS NULL) = p_removed
  RETURNING id INTO v_id;
  RETURN v_id IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION joining_hr_set_document_removed(uuid, boolean) FROM public, anon;
GRANT EXECUTE ON FUNCTION joining_hr_set_document_removed(uuid, boolean) TO authenticated;
