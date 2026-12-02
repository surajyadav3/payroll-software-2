-- =============================================================
-- Joining link corrections (21 Nov 2026). Builds on 20261114_1,
-- 20261115_3 and 20261115_4.
--
-- Raniwala feedback, 20 Nov 2026, on the new-joiner link:
--   1. "HR does not have the option to specify the required documents, and
--      candidates are unable to see any option to attach documents."
--      Raniwala's Document List was empty, so all 8 links went out asking
--      for nothing, and a link's document list could never change after it
--      was sent (the trigger kept OLD.required_docs for HR).
--      Now HR may change which documents a link asks for while it is with
--      the joiner (Sent / Changes Requested), or on a Submitted form when it
--      goes back to the joiner in the same update (status ->
--      Changes Requested). A document that already has files (live or
--      removed-and-kept) cannot be dropped, so no file ever drops out of
--      HR's view.
--   3. "Separate City, State, PIN fields are missing under Current Address."
--      The form keeps three more keys: current_city, current_state,
--      current_pincode. The existing city / state / pincode stay as the
--      permanent address's (what joiners already typed keeps its meaning).
--
-- Items 2 (missing-details visibility) and 4 ("Expected joining" wording)
-- are front-end only.
--
-- Additive: two functions replaced, no data changed.
-- =============================================================

CREATE OR REPLACE FUNCTION joining_invites_before_write()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_next int;
  v_prefix text;
  p profiles;
  v_doc jsonb;
  v_dropped text;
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
      NEW.submitted_at := OLD.submitted_at;
      NEW.opened_at := OLD.opened_at;

      -- HR changes which documents this link asks for (20261121_6).
      IF NEW.required_docs IS DISTINCT FROM OLD.required_docs THEN
        IF OLD.status NOT IN ('Sent', 'Changes Requested', 'Submitted')
           OR NEW.status NOT IN ('Sent', 'Changes Requested') THEN
          RAISE EXCEPTION 'Documents can be changed only while the link is with the joiner (send a submitted form back first).';
        END IF;
        IF jsonb_typeof(NEW.required_docs) <> 'array' OR jsonb_array_length(NEW.required_docs) > 40 THEN
          RAISE EXCEPTION 'Invalid document list.';
        END IF;
        FOR v_doc IN SELECT * FROM jsonb_array_elements(NEW.required_docs) LOOP
          IF jsonb_typeof(v_doc) <> 'object'
             OR coalesce(btrim(v_doc ->> 'id'), '') = ''
             OR coalesce(btrim(v_doc ->> 'name'), '') = ''
             OR length(v_doc ->> 'name') > 80
             OR length(coalesce(v_doc ->> 'description', '')) > 300 THEN
            RAISE EXCEPTION 'Invalid document list.';
          END IF;
        END LOOP;
        SELECT min(x.doc_name) INTO v_dropped
          FROM joining_invite_documents x
         WHERE x.invite_id = OLD.id
           AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.required_docs) e WHERE e ->> 'id' = x.doc_type_id);
        IF v_dropped IS NOT NULL THEN
          RAISE EXCEPTION '"%" already has files, so it cannot be taken off this link.', v_dropped;
        END IF;
      END IF;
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

-- Keeps only the form's own keys (src/lib/joiningFields.js), as trimmed text
-- of a sane length. + current_city, current_state, current_pincode.
CREATE OR REPLACE FUNCTION joining__clean_details(p jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE
  v_out jsonb := '{}'::jsonb;
  v_key text;
  v_val text;
  v_keys text[] := ARRAY[
    'first_name', 'middle_name', 'last_name', 'father_name', 'mother_name', 'gender', 'date_of_birth',
    'marital_status', 'spouse_name', 'blood_group', 'phone', 'alt_phone', 'personal_email',
    'current_address', 'current_city', 'current_state', 'current_pincode',
    'permanent_address', 'city', 'state', 'pincode',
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
REVOKE ALL ON FUNCTION joining__clean_details(jsonb) FROM public;
