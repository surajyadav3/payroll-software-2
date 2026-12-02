-- =============================================================
-- Joining Forms (pre-joining, 14 Nov 2026)
--
-- HR sends a new joiner a private link (/join/<token>). No login: the joiner
-- fills their personal details and uploads the documents HR ticked for them.
-- Every joiner gets a temporary code (TMP-0001, TMP-0002 … per company) so the
-- record can be tracked before they are an employee. When HR finalises the
-- joining, the Add Employee form opens prefilled and HR gives the ESSL code
-- there; the joining record is then linked to the new profile (status Joined).
--
-- Additive only: three new tables, one private bucket, RPCs for the public
-- page (SECURITY DEFINER, gated by the secret token), storage policies.
-- =============================================================

-- ── Preset document list (per company) ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS joining_document_types (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  description      text NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  required_default boolean NOT NULL DEFAULT true,
  active           boolean NOT NULL DEFAULT true,
  sort_order       int NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

-- ── One row per joiner link ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS joining_invites (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token              text NOT NULL UNIQUE,
  temp_code          text NOT NULL,
  full_name          text NOT NULL CHECK (length(btrim(full_name)) BETWEEN 2 AND 120),
  phone              text NOT NULL DEFAULT '',
  email              text NOT NULL DEFAULT '',
  department         text NOT NULL DEFAULT '',
  designation        text NOT NULL DEFAULT '',
  outlet_id          uuid REFERENCES outlets(id) ON DELETE SET NULL,
  expected_join_date date,
  -- Snapshot of what this joiner must upload: [{id, name, description, required}]
  required_docs      jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(required_docs) = 'array'),
  -- What the joiner typed (whitelisted keys only, see joining__clean_details).
  details            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  status             text NOT NULL DEFAULT 'Sent'
                     CHECK (status IN ('Sent', 'Submitted', 'Changes Requested', 'Joined', 'Cancelled')),
  hr_note            text NOT NULL DEFAULT '' CHECK (length(hr_note) <= 1000),
  expires_at         timestamptz NOT NULL DEFAULT (now() + interval '15 days'),
  opened_at          timestamptz,
  submitted_at       timestamptz,
  joined_at          timestamptz,
  profile_id         uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_by         uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, temp_code)
);
CREATE INDEX IF NOT EXISTS idx_joining_invites_tenant  ON joining_invites(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_joining_invites_profile ON joining_invites(profile_id) WHERE profile_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS joining_invite_documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invite_id   uuid NOT NULL REFERENCES joining_invites(id) ON DELETE CASCADE,
  doc_type_id text NOT NULL,
  doc_name    text NOT NULL,
  file_path   text NOT NULL UNIQUE,
  file_name   text NOT NULL,
  mime_type   text NOT NULL DEFAULT '',
  size_bytes  bigint NOT NULL DEFAULT 0,
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_joining_invite_documents_invite ON joining_invite_documents(invite_id);

-- ── Token + temporary code are always made by the DB ───────────────────────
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
  ELSE
    -- The link, code and company never change after creation.
    NEW.token := OLD.token;
    NEW.temp_code := OLD.temp_code;
    NEW.tenant_id := OLD.tenant_id;
    NEW.updated_at := now();
    IF NEW.status = 'Joined' AND OLD.status <> 'Joined' THEN
      NEW.joined_at := coalesce(NEW.joined_at, now());
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_joining_invites_before_write ON joining_invites;
CREATE TRIGGER trg_joining_invites_before_write
  BEFORE INSERT OR UPDATE ON joining_invites
  FOR EACH ROW EXECUTE FUNCTION joining_invites_before_write();

-- ── RLS: HR of the company only; the joiner goes through the RPCs below ────
ALTER TABLE joining_document_types   ENABLE ROW LEVEL SECURITY;
ALTER TABLE joining_invites          ENABLE ROW LEVEL SECURITY;
ALTER TABLE joining_invite_documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "joining_document_types: hr all" ON joining_document_types;
CREATE POLICY "joining_document_types: hr all" ON joining_document_types FOR ALL
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'))
  WITH CHECK (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));

DROP POLICY IF EXISTS "joining_invites: hr all" ON joining_invites;
CREATE POLICY "joining_invites: hr all" ON joining_invites FOR ALL
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'))
  WITH CHECK (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));

DROP POLICY IF EXISTS "joining_invite_documents: hr read" ON joining_invite_documents;
CREATE POLICY "joining_invite_documents: hr read" ON joining_invite_documents FOR SELECT
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));
DROP POLICY IF EXISTS "joining_invite_documents: hr delete" ON joining_invite_documents;
CREATE POLICY "joining_invite_documents: hr delete" ON joining_invite_documents FOR DELETE
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));

-- ── Private bucket: PDF / images, 5 MB each ────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('joining-documents', 'joining-documents', false, 5242880,
        ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE
  SET public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- Path convention: {token}/{random}.{ext}. The token is the secret, so the
-- joiner can only ever touch their own folder, and only while it is editable.
CREATE OR REPLACE FUNCTION joining_folder_editable(p_folder text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM joining_invites i
     WHERE i.token = p_folder
       AND i.status IN ('Sent', 'Changes Requested')
       AND i.expires_at > now()
       AND (SELECT count(*) FROM joining_invite_documents d WHERE d.invite_id = i.id) < 40
  );
$$;

CREATE OR REPLACE FUNCTION joining_folder_hr_visible(p_folder text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM joining_invites i
     WHERE i.token = p_folder
       AND i.tenant_id = my_tenant_id()
       AND my_role() IN ('admin', 'superadmin')
  );
$$;

REVOKE ALL ON FUNCTION joining_folder_editable(text)   FROM public;
REVOKE ALL ON FUNCTION joining_folder_hr_visible(text) FROM public;
GRANT EXECUTE ON FUNCTION joining_folder_editable(text)   TO anon, authenticated;
GRANT EXECUTE ON FUNCTION joining_folder_hr_visible(text) TO anon, authenticated;

DROP POLICY IF EXISTS "joining-documents: joiner upload" ON storage.objects;
CREATE POLICY "joining-documents: joiner upload" ON storage.objects FOR INSERT
  WITH CHECK (bucket_id = 'joining-documents' AND public.joining_folder_editable((storage.foldername(name))[1]));

-- Read and delete are HR-only. A joiner read rule keyed on "folder is an open
-- token" would let anyone LIST the bucket and learn every open token, so the
-- joiner never reads files back; a file they remove is queued in
-- joining_orphan_files and HR's page deletes it from storage.
DROP POLICY IF EXISTS "joining-documents: hr read" ON storage.objects;
CREATE POLICY "joining-documents: hr read" ON storage.objects FOR SELECT
  USING (bucket_id = 'joining-documents' AND public.joining_folder_hr_visible((storage.foldername(name))[1]));

DROP POLICY IF EXISTS "joining-documents: hr delete" ON storage.objects;
CREATE POLICY "joining-documents: hr delete" ON storage.objects FOR DELETE
  USING (bucket_id = 'joining-documents' AND public.joining_folder_hr_visible((storage.foldername(name))[1]));

CREATE TABLE IF NOT EXISTS joining_orphan_files (
  file_path  text PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE joining_orphan_files ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "joining_orphan_files: hr all" ON joining_orphan_files;
CREATE POLICY "joining_orphan_files: hr all" ON joining_orphan_files FOR ALL
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'))
  WITH CHECK (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin', 'superadmin'));

-- ── Public-page RPCs (token-gated) ─────────────────────────────────────────

-- Keeps only the form's own keys, as trimmed text of a sane length.
CREATE OR REPLACE FUNCTION joining__clean_details(p jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE
  v_out jsonb := '{}'::jsonb;
  v_key text;
  v_val text;
  v_keys text[] := ARRAY[
    'first_name', 'middle_name', 'last_name', 'father_name', 'mother_name', 'gender', 'date_of_birth',
    'marital_status', 'spouse_name', 'blood_group', 'phone', 'alt_phone', 'personal_email',
    'current_address', 'permanent_address', 'city', 'state', 'pincode',
    'emergency_name', 'emergency_relation', 'emergency_phone',
    'aadhar', 'pan', 'uan', 'esic_number',
    'bank_name', 'account_holder', 'bank_acc', 'ifsc_code',
    'qualification', 'institute', 'passing_year',
    'prev_employer', 'prev_designation', 'experience_years', 'languages',
    'nominee_name', 'nominee_relation'];
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN RETURN v_out; END IF;
  FOREACH v_key IN ARRAY v_keys LOOP
    IF p ? v_key AND jsonb_typeof(p -> v_key) IN ('string', 'number') THEN
      v_val := btrim(p ->> v_key);
      IF v_val <> '' THEN
        v_out := v_out || jsonb_build_object(v_key,
          left(v_val, CASE WHEN v_key IN ('current_address', 'permanent_address') THEN 500 ELSE 150 END));
      END IF;
    END IF;
  END LOOP;
  RETURN v_out;
END $$;

-- The invite behind a token, locked for update; NULL when not found.
CREATE OR REPLACE FUNCTION joining__invite(p_token text)
RETURNS joining_invites LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM joining_invites WHERE token = p_token AND p_token ~ '^[0-9a-f]{64}$' FOR UPDATE;
$$;

-- Everything the public page shows. state: open | submitted | joined | expired | closed | invalid.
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
        FROM joining_invite_documents d WHERE d.invite_id = i.id), '[]'::jsonb)
  );
END $$;

-- Draft save (any time the link is editable).
CREATE OR REPLACE FUNCTION joining_form_save(p_token text, p_details jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i joining_invites;
BEGIN
  i := joining__invite(p_token);
  IF i.id IS NULL THEN RAISE EXCEPTION 'This joining link is not valid.'; END IF;
  IF i.status NOT IN ('Sent', 'Changes Requested') OR i.expires_at <= now() THEN
    RAISE EXCEPTION 'This form can no longer be changed. Please contact HR.';
  END IF;
  UPDATE joining_invites SET details = joining__clean_details(p_details) WHERE id = i.id;
  RETURN jsonb_build_object('ok', true);
END $$;

-- Final submit: checks the required fields and documents, then tells HR.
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
      SELECT 1 FROM joining_invite_documents x WHERE x.invite_id = i.id AND x.doc_type_id = v_doc ->> 'id'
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

  INSERT INTO app_notifications (tenant_id, profile_id, type, title, body, link_key, related_id)
  SELECT i.tenant_id, p.id, 'joining_form_submitted', 'Joining form submitted',
         i.full_name || ' (' || i.temp_code || ') has filled the joining form and uploaded documents.',
         'joining_forms', i.id
    FROM profiles p
   WHERE p.tenant_id = i.tenant_id AND p.role = 'admin' AND p.status = 'Active';

  RETURN jsonb_build_object('ok', true, 'temp_code', i.temp_code);
END $$;

-- Records a file the joiner just uploaded to {token}/… (checked against storage).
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

  -- The file is already in storage: a soft refusal queues it for HR's cleanup
  -- (a RAISE would roll the queue row back too).
  SELECT x INTO v_doc FROM jsonb_array_elements(i.required_docs) x WHERE x ->> 'id' = p_doc_type_id;
  IF v_doc IS NULL OR (SELECT count(*) FROM joining_invite_documents WHERE invite_id = i.id AND doc_type_id = p_doc_type_id) >= 5 THEN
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

-- Removes a file record; the file itself is queued for HR's page to delete.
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
  DELETE FROM joining_invite_documents WHERE id = p_doc_id AND invite_id = i.id RETURNING file_path INTO v_path;
  IF v_path IS NOT NULL THEN
    INSERT INTO joining_orphan_files (file_path, tenant_id) VALUES (v_path, i.tenant_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN v_path IS NOT NULL;
END $$;

REVOKE ALL ON FUNCTION joining__clean_details(jsonb) FROM public;
REVOKE ALL ON FUNCTION joining__invite(text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION joining_form_get(text) FROM public;
REVOKE ALL ON FUNCTION joining_form_save(text, jsonb) FROM public;
REVOKE ALL ON FUNCTION joining_form_submit(text, jsonb) FROM public;
REVOKE ALL ON FUNCTION joining_form_add_document(text, text, text, text) FROM public;
REVOKE ALL ON FUNCTION joining_form_remove_document(text, uuid) FROM public;
GRANT EXECUTE ON FUNCTION joining_form_get(text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION joining_form_save(text, jsonb) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION joining_form_submit(text, jsonb) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION joining_form_add_document(text, text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION joining_form_remove_document(text, uuid) TO anon, authenticated;

-- Toggle Services entry (the web registry also syncs it).
INSERT INTO features (key, name, category, description, sort_order) VALUES
  ('joining_forms', 'Joining Forms', 'General',
   'Send a new joiner a link to fill personal details and upload documents before joining, with a temporary code until HR gives the ESSL code.', 91)
ON CONFLICT (key) DO UPDATE
  SET name = excluded.name, category = excluded.category, description = excluded.description;
