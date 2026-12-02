-- =============================================================
-- Employee document links (15 Nov 2026)
--
-- User: "add document link for existing employees too ... map them for their
-- ESSL code or emp code ... just only document upload, give button on the
-- employee page in front of employee name; if HR presses it, it will create a
-- link that can be sent to that employee and will upload their documents".
--
-- Reuses Joining Forms (20261114_1 + 20261115_3) so the same safety holds:
-- private bucket, token-gated RPCs, nothing deleted after submit, every submit
-- versioned. A row with kind = 'documents':
--   * is tied to an existing employee (profile_id) from the start; name,
--     phone, outlet etc. are copied from the profile by the DB;
--   * gets its own code DOC-0001, DOC-0002 … per company;
--   * has no personal-details form: submit checks only the documents;
--   * never becomes 'Joined' (the person already is an employee);
--   * at most one open link per employee (Sent / Changes Requested).
-- Additive: one column, one index, trigger + 3 RPCs replaced.
-- =============================================================

ALTER TABLE joining_invites
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'joining' CHECK (kind IN ('joining', 'documents'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_joining_invites_open_documents_link
  ON joining_invites(profile_id)
  WHERE kind = 'documents' AND status IN ('Sent', 'Changes Requested');

CREATE OR REPLACE FUNCTION joining_invites_before_write()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_next int;
  v_prefix text;
  p profiles;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
    IF NEW.kind = 'documents' THEN
      SELECT * INTO p FROM profiles WHERE id = NEW.profile_id;
      IF p.id IS NULL OR p.tenant_id IS DISTINCT FROM NEW.tenant_id THEN
        RAISE EXCEPTION 'Pick an employee of this company for a document link.';
      END IF;
      NEW.full_name := coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.middle_name, p.last_name)), ''), 'Employee');
      NEW.phone := coalesce(p.phone, '');
      NEW.email := CASE WHEN p.email LIKE '%.crewcore.internal' THEN '' ELSE coalesce(p.email, '') END;
      NEW.department := coalesce(p.department, '');
      NEW.designation := coalesce(p.designation, '');
      NEW.outlet_id := p.outlet_id;
      NEW.expected_join_date := NULL;
      v_prefix := 'DOC-';
    ELSE
      v_prefix := 'TMP-';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('joining_temp_code:' || NEW.tenant_id::text));
    SELECT coalesce(max(substring(temp_code FROM '^' || v_prefix || '(\d+)$')::int), 0) + 1 INTO v_next
      FROM joining_invites WHERE tenant_id = NEW.tenant_id AND temp_code LIKE v_prefix || '%';
    NEW.temp_code := v_prefix || lpad(v_next::text, 4, '0');
    NEW.full_name := btrim(regexp_replace(NEW.full_name, '\s+', ' ', 'g'));
    NEW.phone := regexp_replace(coalesce(NEW.phone, ''), '\D', '', 'g');
    NEW.email := lower(btrim(coalesce(NEW.email, '')));
    IF current_user IN ('authenticated', 'anon') THEN
      NEW.details := '{}'::jsonb;  -- only the joiner fills details
    END IF;
  ELSE
    -- The link, code, company and kind never change after creation.
    NEW.token := OLD.token;
    NEW.temp_code := OLD.temp_code;
    NEW.tenant_id := OLD.tenant_id;
    NEW.kind := OLD.kind;
    NEW.updated_at := now();
    IF current_user IN ('authenticated', 'anon') THEN
      NEW.details := OLD.details;
      NEW.required_docs := OLD.required_docs;
      NEW.submitted_at := OLD.submitted_at;
      NEW.opened_at := OLD.opened_at;
    END IF;
    IF OLD.kind = 'documents' THEN
      IF NEW.status = 'Joined' THEN
        RAISE EXCEPTION 'A document link is for an existing employee; it cannot be marked Joined.';
      END IF;
      -- stays tied to its employee (NULL only if the employee row is deleted)
      IF NEW.profile_id IS NOT NULL AND NEW.profile_id IS DISTINCT FROM OLD.profile_id THEN
        NEW.profile_id := OLD.profile_id;
      END IF;
    END IF;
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

-- ── Public page: tells it which kind of link this is ───────────────────────
CREATE OR REPLACE FUNCTION joining_form_get(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i joining_invites;
  v_company text;
  v_state text;
  v_emp_code text;
BEGIN
  i := joining__invite(p_token);
  IF i.id IS NULL THEN RETURN jsonb_build_object('state', 'invalid'); END IF;
  SELECT company_name INTO v_company FROM tenants WHERE id = i.tenant_id;
  IF i.kind = 'documents' THEN
    SELECT employee_id INTO v_emp_code FROM profiles WHERE id = i.profile_id;
  END IF;

  v_state := CASE
    WHEN i.status = 'Cancelled' THEN 'closed'
    WHEN i.status = 'Joined' THEN 'joined'
    WHEN i.status = 'Submitted' THEN 'submitted'
    WHEN i.expires_at <= now() THEN 'expired'
    ELSE 'open' END;

  IF v_state IN ('closed', 'expired') THEN
    RETURN jsonb_build_object('state', v_state, 'kind', i.kind, 'company', v_company,
                              'temp_code', i.temp_code, 'employee_code', v_emp_code);
  END IF;

  IF i.opened_at IS NULL THEN
    UPDATE joining_invites SET opened_at = now() WHERE id = i.id;
  END IF;

  RETURN jsonb_build_object(
    'state', v_state,
    'kind', i.kind,
    'company', v_company,
    'temp_code', i.temp_code,
    'employee_code', v_emp_code,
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
    'details', CASE WHEN i.kind = 'documents' THEN '{}'::jsonb ELSE i.details END,
    'required_docs', i.required_docs,
    'documents', coalesce((
      SELECT jsonb_agg(jsonb_build_object('id', d.id, 'doc_type_id', d.doc_type_id, 'file_name', d.file_name,
                                          'size_bytes', d.size_bytes, 'uploaded_at', d.uploaded_at)
                       ORDER BY d.uploaded_at)
        FROM joining_invite_documents d WHERE d.invite_id = i.id AND d.removed_at IS NULL), '[]'::jsonb)
  );
END $$;

-- Draft save: a document link has no details form, so nothing to save.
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
  IF i.kind = 'joining' THEN
    UPDATE joining_invites SET details = joining__clean_details(p_details) WHERE id = i.id;
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION joining_form_submit(p_token text, p_details jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  i joining_invites;
  d jsonb := joining__clean_details(p_details);
  v_missing text[] := '{}';
  v_doc jsonb;
  v_dob date;
  v_emp_code text;
BEGIN
  i := joining__invite(p_token);
  IF i.id IS NULL THEN RAISE EXCEPTION 'This joining link is not valid.'; END IF;
  IF i.status NOT IN ('Sent', 'Changes Requested') OR i.expires_at <= now() THEN
    RAISE EXCEPTION 'This form can no longer be changed. Please contact HR.';
  END IF;

  IF i.kind = 'joining' THEN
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
  ELSE
    d := '{}'::jsonb;
    IF NOT EXISTS (SELECT 1 FROM joining_invite_documents x WHERE x.invite_id = i.id AND x.removed_at IS NULL) THEN
      RAISE EXCEPTION 'Please upload at least one document.';
    END IF;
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
     SET details = CASE WHEN i.kind = 'joining' THEN d ELSE details END,
         status = 'Submitted', submitted_at = now(), hr_note = ''
   WHERE id = i.id;

  PERFORM joining__snapshot(i.id, d);

  IF i.kind = 'documents' THEN
    SELECT employee_id INTO v_emp_code FROM profiles WHERE id = i.profile_id;
  END IF;
  INSERT INTO app_notifications (tenant_id, profile_id, type, title, body, link_key, related_id)
  SELECT i.tenant_id, p.id, 'joining_form_submitted',
         CASE WHEN i.kind = 'documents' THEN 'Employee documents uploaded' ELSE 'Joining form submitted' END,
         CASE WHEN i.kind = 'documents'
              THEN i.full_name || ' (' || coalesce(nullif(v_emp_code, ''), i.temp_code) || ') has uploaded their documents.'
              ELSE i.full_name || ' (' || i.temp_code || ') has filled the joining form and uploaded documents.' END,
         'joining_forms', i.id
    FROM profiles p
   WHERE p.tenant_id = i.tenant_id AND p.role = 'admin' AND p.status = 'Active';

  RETURN jsonb_build_object('ok', true, 'temp_code', i.temp_code);
END $$;
