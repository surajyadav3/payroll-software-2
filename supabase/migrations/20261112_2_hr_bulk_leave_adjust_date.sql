-- =============================================================
-- Bulk add / deduct on Leave Balances gets a date (12 Nov 2026).
--
-- "Give a date option so the employee can see when it was cut, for what
-- reason and how much."
--
-- HR picks the day the change is for (e.g. the day the leave was taken).
-- That day is what the employee sees:
--   * Earned Leave: leave_ledger.effective_date = the picked day, so the
--     employee's leave statement (web + app) lists the entry on that day
--     with the days and HR's reason, and the payslip's "balance as of" is
--     right for that month.
--   * Comp Off: comp_off_adjustments.effective_date (new, nullable --
--     older rows keep showing their created_at day).
--   * The notice + push says the day too:
--     "HR removed 1 Earned Leave day for 10 Nov 2026. Your Earned Leave
--      balance is now 5. Reason: ...".
--
-- hr_bulk_adjust_leave() (20261112_1, not yet used by any deployed build)
-- is replaced by a 5-argument version with p_date. It now writes the rows
-- itself -- allocate_leave / hr_adjust_comp_off take no date -- with the
-- same rows, checks and notice types as those two functions:
--   'Allocation' ledger row / comp_off_adjustments row + counter, and a
--   'leave_balance_updated' / 'comp_off_updated' notice (link_key NULL).
--
-- p_date NULL = today (IST). Not in the future, not older than a year.
-- Everything else is unchanged: HR only, own tenant, all or none, comp off
-- never below 0 (those employees are skipped and returned).
-- =============================================================

ALTER TABLE public.comp_off_adjustments ADD COLUMN IF NOT EXISTS effective_date date;

DROP FUNCTION IF EXISTS public.hr_bulk_adjust_leave(uuid[], uuid, numeric, text);

CREATE OR REPLACE FUNCTION public.hr_bulk_adjust_leave(
  p_profile_ids   uuid[],
  p_leave_type_id uuid,
  p_days          numeric,
  p_note          text DEFAULT '',
  p_date          date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tenant  uuid;
  v_today   date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_date    date;
  v_note    text := COALESCE(left(trim(p_note), 500), '');
  v_type    text;
  v_verb    text;
  v_tail    text;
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

  v_date := COALESCE(p_date, v_today);
  IF v_date > v_today THEN
    RAISE EXCEPTION 'The date cannot be in the future';
  END IF;
  IF v_date < v_today - 366 THEN
    RAISE EXCEPTION 'The date cannot be more than a year back';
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

  IF p_leave_type_id IS NOT NULL THEN
    SELECT name INTO v_type FROM leave_types WHERE id = p_leave_type_id AND tenant_id = v_tenant;
    IF v_type IS NULL THEN
      RAISE EXCEPTION 'Leave type not found';
    END IF;
  END IF;

  v_verb := CASE WHEN p_days > 0 THEN 'added' ELSE 'removed' END;
  v_tail := CASE WHEN v_note <> '' THEN ' Reason: ' || left(v_note, 200) ELSE '' END;

  -- Fixed order, so two bulk runs at once cannot deadlock on the row locks.
  FOR v_id IN SELECT x FROM unnest(v_ids) x ORDER BY x LOOP
    IF p_leave_type_id IS NULL THEN
      SELECT COALESCE(comp_off_balance, 0) INTO v_balance FROM profiles WHERE id = v_id FOR UPDATE;
      IF v_balance + p_days < 0 THEN
        v_skipped := v_skipped || v_id;
        CONTINUE;
      END IF;
      v_balance := v_balance + p_days;

      UPDATE profiles SET comp_off_balance = v_balance WHERE id = v_id;

      INSERT INTO comp_off_adjustments (tenant_id, profile_id, days, balance_after, note, created_by, effective_date)
      VALUES (v_tenant, v_id, p_days, v_balance, v_note, auth.uid(), v_date);

      INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body)
      VALUES (
        v_tenant, v_id, auth.uid(), 'comp_off_updated',
        'Comp off ' || v_verb,
        format('HR %s %s comp off day%s for %s. Your comp off balance is now %s.%s',
          v_verb, trim_scale(abs(p_days)), CASE WHEN abs(p_days) = 1 THEN '' ELSE 's' END,
          to_char(v_date, 'FMDD Mon YYYY'), trim_scale(v_balance), v_tail)
      );
    ELSE
      INSERT INTO leave_ledger (tenant_id, profile_id, leave_type_id, entry_type, days, effective_date, note, created_by)
      VALUES (v_tenant, v_id, p_leave_type_id, 'Allocation', p_days, v_date, v_note, auth.uid());

      SELECT COALESCE(sum(days), 0) INTO v_balance
      FROM leave_ledger WHERE profile_id = v_id AND leave_type_id = p_leave_type_id;

      INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body)
      VALUES (
        v_tenant, v_id, auth.uid(), 'leave_balance_updated',
        format('%s %s', v_type, v_verb),
        format('HR %s %s %s day%s for %s. Your %s balance is now %s.%s',
          v_verb, trim_scale(abs(p_days)), v_type, CASE WHEN abs(p_days) = 1 THEN '' ELSE 's' END,
          to_char(v_date, 'FMDD Mon YYYY'), v_type, trim_scale(v_balance), v_tail)
      );
    END IF;
    v_applied := v_applied + 1;
  END LOOP;

  RETURN jsonb_build_object('applied', v_applied, 'skipped', to_jsonb(v_skipped));
END;
$$;

REVOKE ALL ON FUNCTION public.hr_bulk_adjust_leave(uuid[], uuid, numeric, text, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_bulk_adjust_leave(uuid[], uuid, numeric, text, date) TO authenticated;
