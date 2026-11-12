-- =============================================================
-- Bulk add / deduct on People / Leave Balances (12 Nov 2026).
--
-- HR picks many employees (or whole outlets: Delhi, Office, Factory,
-- Gurugram, B2B) and adds or removes the same number of Earned Leave or
-- Comp Off days for all of them in one go.
--
-- hr_bulk_adjust_leave() is one request for the whole list and one
-- transaction: every employee is changed or none is. It does not carry its
-- own rules -- per employee it calls the same functions the single +/-
-- buttons call (allocate_leave for a leave type, hr_adjust_comp_off for
-- comp off), so the ledger / comp_off_adjustments history and the
-- employee's notice + push are exactly the same as a single change.
--
--   p_leave_type_id NULL  = Comp Off, else that leave type (Earned Leave).
--   p_days > 0 adds, < 0 removes.
--
-- Comp off can never go below 0: an employee who has fewer comp off days
-- than the days being removed is left untouched and returned in "skipped"
-- (the page shows HR who they are before saving). Earned Leave may go
-- negative, as with the single minus button.
--
-- HR only (admin incl. HR Support, superadmin), own tenant only.
-- Additive: one new function, nothing existing is changed.
-- =============================================================

CREATE OR REPLACE FUNCTION public.hr_bulk_adjust_leave(
  p_profile_ids   uuid[],
  p_leave_type_id uuid,
  p_days          numeric,
  p_note          text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tenant  uuid;
  v_ids     uuid[];
  v_id      uuid;
  v_balance numeric;
  v_applied int := 0;
  v_skipped uuid[] := '{}';
BEGIN
  IF p_days IS NULL OR p_days = 0 THEN
    RAISE EXCEPTION 'Enter the number of days';
  END IF;
  IF abs(p_days) > 365 THEN
    RAISE EXCEPTION 'At most 365 days in one change';
  END IF;

  SELECT tenant_id INTO v_tenant FROM profiles
  WHERE id = auth.uid() AND role IN ('admin', 'superadmin');
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Only HR can change leave balances';
  END IF;

  SELECT array_agg(DISTINCT x) INTO v_ids FROM unnest(p_profile_ids) x WHERE x IS NOT NULL;
  IF v_ids IS NULL THEN
    RAISE EXCEPTION 'Select at least one employee';
  END IF;
  IF array_length(v_ids, 1) > 2000 THEN
    RAISE EXCEPTION 'At most 2000 employees in one change';
  END IF;
  IF (SELECT count(*) FROM profiles WHERE id = ANY (v_ids) AND tenant_id = v_tenant) <> array_length(v_ids, 1) THEN
    RAISE EXCEPTION 'Some selected employees were not found';
  END IF;

  IF p_leave_type_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM leave_types WHERE id = p_leave_type_id AND tenant_id = v_tenant
  ) THEN
    RAISE EXCEPTION 'Leave type not found';
  END IF;

  -- Fixed order, so two bulk runs at once cannot deadlock on the row locks.
  FOR v_id IN SELECT x FROM unnest(v_ids) x ORDER BY x LOOP
    IF p_leave_type_id IS NULL THEN
      SELECT COALESCE(comp_off_balance, 0) INTO v_balance FROM profiles WHERE id = v_id FOR UPDATE;
      IF v_balance + p_days < 0 THEN
        v_skipped := v_skipped || v_id;
        CONTINUE;
      END IF;
      PERFORM hr_adjust_comp_off(v_id, p_days, p_note);
    ELSE
      PERFORM allocate_leave(v_id, p_leave_type_id, p_days, 'Allocation', COALESCE(p_note, ''));
    END IF;
    v_applied := v_applied + 1;
  END LOOP;

  RETURN jsonb_build_object('applied', v_applied, 'skipped', to_jsonb(v_skipped));
END;
$$;

REVOKE ALL ON FUNCTION public.hr_bulk_adjust_leave(uuid[], uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_bulk_adjust_leave(uuid[], uuid, numeric, text) TO authenticated;
