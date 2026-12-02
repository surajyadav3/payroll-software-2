-- Full / half day hours per shift (user, 24 Nov 2026).
--
-- Raniwala emp 229 (Arpita Jain) works 12:00 - 17:30. Her shift "Office
-- Consultant" was saved as 00:00 - 17:30, which the grace scorer treats as
-- "no fixed start" (no late / early left at all), and Present / Half Day went
-- by the company's 8 h full day -- a 5.5 h shift can never reach it, so every
-- normal day was a Half Day.
--
-- 1. shifts.min_full_day_hours / min_half_day_hours: optional, win over the
--    outlet's and the company's. Blank on every other shift, so nobody else
--    changes.
-- 2. Every place that reads the thresholds takes the shift's first.
-- 3. "Office Consultant" becomes 12:00 - 17:30. Its full day follows the
--    company's own 8 h rule: Office 10:20 - 19:15 with 40 min late grace and
--    15 min early left is 11:00 - 19:00 = 8 h; the same on 12:00 - 17:30 is
--    12:40 - 17:15 = 4 h 35 min (half day: half of it). Grace limits
--    start + 90 / end - 90 like the other shifts (20261021_1).
-- 4. Her days from 1 Nov 2026 are re-scored (October payroll is released).

ALTER TABLE shifts ADD COLUMN IF NOT EXISTS min_full_day_hours numeric;
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS min_half_day_hours numeric;

-- 2. Shift first, then outlet, then company -- patched in place, each
--    function must change exactly as many lookups as listed.
DO $$
DECLARE
  f   RECORD;
  v_def text;
  v_new text;
  v_n   int;
BEGIN
  FOR f IN
    SELECT * FROM (VALUES
      -- function, shift lookup (\2 = full|half), lookups expected
      ('apply_approved_regularize_request',     's.min_\2_day_hours', 2),
      ('attendance_rescore_range',              's.min_\2_day_hours', 2),
      ('early_late_grace_score',                's.min_\2_day_hours', 2),
      ('early_late_rescore_month',              's.min_\2_day_hours', 2),
      ('essl_apply_to_attendance',              '(SELECT sx.min_\2_day_hours FROM shifts sx WHERE sx.id = r.shift_id)', 2),
      ('hr_edit_attendance_day',                '(SELECT sx.min_\2_day_hours FROM shifts sx WHERE sx.id = p.shift_id)', 2),
      ('leave_full_day_hours',                  '(SELECT sx.min_\2_day_hours FROM shifts sx WHERE sx.id = p.shift_id)', 1),
      ('trg_recompute_attendance_from_punches', '(SELECT sx.min_\2_day_hours FROM shifts sx WHERE sx.id = v_shift_id)', 2)
    ) AS x(fn, expr, expected)
  LOOP
    v_def := pg_get_functiondef(('public.' || f.fn)::regproc);
    IF v_def ~ '(\ms|sx)\.min_(full|half)_day_hours' THEN
      CONTINUE; -- already patched
    END IF;
    v_n := regexp_count(v_def, 'COALESCE\((o|v_outlet)\.min_(full|half)_day_hours');
    IF v_n <> f.expected THEN
      RAISE EXCEPTION '%: % threshold lookups, expected %', f.fn, v_n, f.expected;
    END IF;
    v_new := regexp_replace(v_def,
      'COALESCE\((o|v_outlet)\.min_(full|half)_day_hours',
      'COALESCE(' || f.expr || ', \1.min_\2_day_hours', 'g');
    EXECUTE v_new;
  END LOOP;
END $$;

-- 3. Office Consultant: 12:00 - 17:30.
UPDATE shifts
   SET start_time = '12:00', end_time = '17:30', total_hours = 5.5,
       min_full_day_hours = 4.58, min_half_day_hours = 2.29,
       late_arrival_allowance_until = '13:30', early_departure_after = '16:00'
 WHERE tenant_id = '123c949a-329f-4a48-bb25-eed41a390cf4'
   AND name = 'Office Consultant';

-- 4. Re-score emp 229 from 1 Nov (hand-edited days stay as HR left them).
SELECT attendance_rescore_range(p.id, '2026-11-01', (now() AT TIME ZONE 'Asia/Kolkata')::date)
  FROM profiles p
 WHERE p.tenant_id = '123c949a-329f-4a48-bb25-eed41a390cf4'
   AND p.shift_id = (SELECT id FROM shifts
                      WHERE tenant_id = '123c949a-329f-4a48-bb25-eed41a390cf4'
                        AND name = 'Office Consultant');
