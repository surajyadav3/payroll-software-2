-- =============================================================
-- Employee details stay in sync with the Master Report (23 Nov 2026).
--
-- User, 23 Nov 2026: "whatever is filled in the details of accounts and all
-- personal details should be synced with the Master Report — whatever the
-- employee fills there, the correct details update at the employee's place
-- and also in the Master Report for HR to check", and "change only what's
-- changed, keep the rest as it was".
--
-- Already in sync (nothing to do): bank / PAN / Aadhaar / DOB the employee
-- verifies are written to profiles (Raniwala applies them at once,
-- pvr_raniwala_apply_now); DOB is mirrored both ways between profiles and
-- profile_details; My Profile writes profile_details, which the Master
-- Report reads.
--
-- Gaps closed here:
--   a. HR could not fill personal details (gender, marital status, blood
--      group, nationality, personal email, alternate phone, DOB) for an
--      employee who never opened My Profile — RLS lets HR update a
--      profile_details row but not create one (110 of 278 active Raniwala
--      employees have none). hr_save_profile_details() creates or updates the
--      row, only the columns given, for HR of the tenant (full HR or HR
--      Support) or the superadmin.
--   b. A joiner's joining form (father's name, gender, marital status, blood
--      group, personal email, alternate number, addresses, emergency contact,
--      bank / PAN / Aadhaar / UAN / ESIC no.) was not carried to the employee
--      when HR added them — only a few fields were prefilled on the form. When
--      a joining record becomes Joined, every detail is copied to the
--      employee, filling only what is still empty there (never overwriting
--      what HR or the employee already saved).
-- =============================================================


-- ── a. HR fills an employee's personal details ──────────────────────────────
CREATE OR REPLACE FUNCTION public.hr_save_profile_details(p_profile_id uuid, p_patch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tenant uuid;
  v_row    profile_details;
  v_dob    date;
BEGIN
  SELECT tenant_id INTO v_tenant FROM profiles WHERE id = p_profile_id;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;
  IF NOT (my_role() = 'superadmin' OR (my_is_employee_hr() AND my_tenant_id() = v_tenant)) THEN
    RAISE EXCEPTION 'Only HR can change employee details';
  END IF;
  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION 'Nothing to save';
  END IF;
  IF p_patch ? 'date_of_birth' AND nullif(btrim(p_patch->>'date_of_birth'), '') IS NOT NULL THEN
    v_dob := (p_patch->>'date_of_birth')::date;
  END IF;

  INSERT INTO profile_details (profile_id, tenant_id)
  VALUES (p_profile_id, v_tenant)
  ON CONFLICT (profile_id) DO NOTHING;

  -- Only the keys given change; everything else stays as it was.
  UPDATE profile_details d SET
    gender         = CASE WHEN p_patch ? 'gender'         THEN left(btrim(coalesce(p_patch->>'gender', '')), 40)         ELSE d.gender END,
    marital_status = CASE WHEN p_patch ? 'marital_status' THEN left(btrim(coalesce(p_patch->>'marital_status', '')), 40) ELSE d.marital_status END,
    blood_group    = CASE WHEN p_patch ? 'blood_group'    THEN left(btrim(coalesce(p_patch->>'blood_group', '')), 10)    ELSE d.blood_group END,
    nationality    = CASE WHEN p_patch ? 'nationality'    THEN left(btrim(coalesce(p_patch->>'nationality', '')), 60)    ELSE d.nationality END,
    personal_email = CASE WHEN p_patch ? 'personal_email' THEN left(lower(btrim(coalesce(p_patch->>'personal_email', ''))), 150) ELSE d.personal_email END,
    work_number    = CASE WHEN p_patch ? 'work_number'    THEN left(btrim(coalesce(p_patch->>'work_number', '')), 20)    ELSE d.work_number END,
    date_of_birth  = CASE WHEN v_dob IS NOT NULL THEN v_dob ELSE d.date_of_birth END,
    updated_at     = now()
  WHERE d.profile_id = p_profile_id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('profile_id', v_row.profile_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.hr_save_profile_details(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_save_profile_details(uuid, jsonb) TO authenticated;


-- ── b. A joining form carried to the employee ───────────────────────────────
-- Fills only what is empty on the employee. Returns nothing.
CREATE OR REPLACE FUNCTION public.joining_carry_to_employee(p_invite_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  i     joining_invites;
  d     jsonb;
  v_dob date;
  v_cur jsonb;
  v_per jsonb;
  v_em  jsonb;
  t     text;
BEGIN
  SELECT * INTO i FROM joining_invites WHERE id = p_invite_id;
  IF i.id IS NULL OR i.kind <> 'joining' OR i.profile_id IS NULL THEN RETURN; END IF;
  d := coalesce(i.details, '{}'::jsonb);
  IF d = '{}'::jsonb THEN RETURN; END IF;
  t := (SELECT tenant_id FROM profiles WHERE id = i.profile_id)::text;
  IF t IS NULL OR t <> i.tenant_id::text THEN RETURN; END IF;

  BEGIN
    v_dob := nullif(d->>'date_of_birth', '')::date;
  EXCEPTION WHEN others THEN
    v_dob := NULL;
  END;

  v_cur := jsonb_strip_nulls(jsonb_build_object(
    'line1', nullif(d->>'current_address', ''), 'city', nullif(d->>'current_city', ''),
    'state', nullif(d->>'current_state', ''), 'pincode', nullif(d->>'current_pincode', '')));
  v_per := jsonb_strip_nulls(jsonb_build_object(
    'line1', nullif(d->>'permanent_address', ''), 'city', nullif(d->>'city', ''),
    'state', nullif(d->>'state', ''), 'pincode', nullif(d->>'pincode', '')));
  v_em := CASE WHEN coalesce(d->>'emergency_name', '') <> '' OR coalesce(d->>'emergency_phone', '') <> ''
    THEN jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'name', nullif(d->>'emergency_name', ''), 'relation', nullif(d->>'emergency_relation', ''),
      'phone', nullif(d->>'emergency_phone', ''))))
    ELSE '[]'::jsonb END;

  -- Personal details (My Profile).
  INSERT INTO profile_details (profile_id, tenant_id) VALUES (i.profile_id, i.tenant_id)
  ON CONFLICT (profile_id) DO NOTHING;
  UPDATE profile_details p SET
    gender          = CASE WHEN p.gender = ''         THEN coalesce(d->>'gender', '')          ELSE p.gender END,
    marital_status  = CASE WHEN p.marital_status = '' THEN coalesce(d->>'marital_status', '')  ELSE p.marital_status END,
    blood_group     = CASE WHEN p.blood_group = ''    THEN coalesce(d->>'blood_group', '')     ELSE p.blood_group END,
    personal_email  = CASE WHEN p.personal_email = '' THEN lower(coalesce(d->>'personal_email', '')) ELSE p.personal_email END,
    work_number     = CASE WHEN p.work_number = ''    THEN regexp_replace(coalesce(d->>'alt_phone', ''), '\D', '', 'g') ELSE p.work_number END,
    current_address   = CASE WHEN p.current_address = '{}'::jsonb   THEN v_cur ELSE p.current_address END,
    permanent_address = CASE WHEN p.permanent_address = '{}'::jsonb THEN v_per ELSE p.permanent_address END,
    emergency_contacts = CASE WHEN p.emergency_contacts = '[]'::jsonb THEN v_em ELSE p.emergency_contacts END,
    date_of_birth   = coalesce(p.date_of_birth, v_dob),
    updated_at      = now()
  WHERE p.profile_id = i.profile_id;

  -- Bank / IDs on the employee record, where still empty.
  UPDATE profiles p SET
    date_of_birth = coalesce(p.date_of_birth, v_dob),
    pan         = CASE WHEN coalesce(p.pan, '') = ''         THEN coalesce(nullif(upper(coalesce(d->>'pan', '')), ''), p.pan)                             ELSE p.pan END,
    aadhar      = CASE WHEN coalesce(p.aadhar, '') = ''      THEN coalesce(nullif(regexp_replace(coalesce(d->>'aadhar', ''), '\s', '', 'g'), ''), p.aadhar)   ELSE p.aadhar END,
    bank_acc    = CASE WHEN coalesce(p.bank_acc, '') = ''    THEN coalesce(nullif(regexp_replace(coalesce(d->>'bank_acc', ''), '\s', '', 'g'), ''), p.bank_acc) ELSE p.bank_acc END,
    bank_name   = CASE WHEN coalesce(p.bank_name, '') = ''   THEN coalesce(nullif(upper(coalesce(d->>'bank_name', '')), ''), p.bank_name)                       ELSE p.bank_name END,
    ifsc_code   = CASE WHEN coalesce(p.ifsc_code, '') = ''   THEN coalesce(nullif(upper(coalesce(d->>'ifsc_code', '')), ''), p.ifsc_code)                       ELSE p.ifsc_code END,
    pf_number   = CASE WHEN coalesce(p.pf_number, '') = ''   THEN coalesce(nullif(regexp_replace(coalesce(d->>'uan', ''), '\s', '', 'g'), ''), p.pf_number)      ELSE p.pf_number END,
    esic_number = CASE WHEN coalesce(p.esic_number, '') = '' THEN coalesce(nullif(regexp_replace(coalesce(d->>'esic_number', ''), '\s', '', 'g'), ''), p.esic_number) ELSE p.esic_number END
  WHERE p.id = i.profile_id
    AND (p.date_of_birth IS NULL OR coalesce(p.pan, '') = '' OR coalesce(p.aadhar, '') = '' OR coalesce(p.bank_acc, '') = ''
         OR coalesce(p.bank_name, '') = '' OR coalesce(p.ifsc_code, '') = '' OR coalesce(p.pf_number, '') = '' OR coalesce(p.esic_number, '') = '');

  -- Father's name (kept with the payroll settings).
  IF coalesce(d->>'father_name', '') <> '' THEN
    INSERT INTO employee_payroll_settings (profile_id, tenant_id, father_name)
    VALUES (i.profile_id, i.tenant_id, upper(d->>'father_name'))
    ON CONFLICT (profile_id) DO UPDATE
      SET father_name = upper(d->>'father_name')
      WHERE coalesce(employee_payroll_settings.father_name, '') = '';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.joining_carry_to_employee(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_joining_invites_carry_to_employee()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  PERFORM joining_carry_to_employee(NEW.id);
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_joining_invites_carry_to_employee() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS joining_invites_carry_to_employee ON public.joining_invites;
CREATE TRIGGER joining_invites_carry_to_employee
  AFTER UPDATE OF status, profile_id ON public.joining_invites
  FOR EACH ROW
  WHEN (NEW.status = 'Joined' AND NEW.profile_id IS NOT NULL
        AND (OLD.status IS DISTINCT FROM 'Joined' OR OLD.profile_id IS DISTINCT FROM NEW.profile_id))
  EXECUTE FUNCTION public.trg_joining_invites_carry_to_employee();

-- Backfill: joiners already marked Joined (none on 23 Nov 2026; kept for safety).
SELECT public.joining_carry_to_employee(id) FROM public.joining_invites
 WHERE status = 'Joined' AND profile_id IS NOT NULL AND kind = 'joining';
