-- =============================================================
-- Two (or more) weekly off days per employee (26 Nov 2026).
--
-- Some Raniwala staff are off two days a week. Employees -> Weekly Holiday
-- now takes several days, stored in profiles.weekly_holiday as a comma list:
-- 'Saturday, Sunday'. One day ('Sunday') and 'Flexible' are stored as before.
--
-- Which weekly off counts (same order in src/lib/helpers.js and the app's
-- lib/helpers.ts getTenantWeeklyOffDays):
--   * outlet with weekly_off_per_employee (Gurgaon): the employee's day(s);
--   * any other outlet: the employee's days when 2 or more are picked --
--     a two-day weekly off is always a deliberate choice, whereas a single
--     'Sunday' is the column default for everybody (Delhi's 14 "Sunday"
--     profiles are really off Monday), so a single day still follows the
--     outlet -> company weekly off there;
--   * else outlet -> company -> legacy single day -> Sunday, as before.
--
-- employee_weekly_off_days() stays the one place the database works this
-- out (comp off, sandwich, late / early grace all call it). As with an
-- outlet transfer (20261014_2), changing someone's weekly off does not
-- re-score days already worked. Nobody has more than one day today, so
-- nothing changes on apply.
-- =============================================================

-- 'Saturday, Sunday' / 'Sat & Sun' / 'saturday' -> {0,6}; 'Flexible' / '' -> NULL.
CREATE OR REPLACE FUNCTION public.weekly_holiday_days(p_text text)
 RETURNS int[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT array_agg(DISTINCT d ORDER BY d)
  FROM (
    SELECT array_position(ARRAY['sun','mon','tue','wed','thu','fri','sat'], left(lower(tok), 3)) - 1 AS d
    FROM regexp_split_to_table(coalesce(p_text, ''), '[^A-Za-z]+') AS tok
  ) x
  WHERE d IS NOT NULL;
$function$;


CREATE OR REPLACE FUNCTION public.employee_weekly_off_days(p_profile_id uuid)
 RETURNS int[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(
           CASE WHEN o.weekly_off_per_employee OR cardinality(h.days) >= 2 THEN h.days END,
           NULLIF(o.weekly_off_days, '{}'::int[]),
           NULLIF(t.weekly_off_days::int[], '{}'::int[]),
           CASE WHEN t.weekly_off_day IS NOT NULL THEN ARRAY[t.weekly_off_day::int] END,
           ARRAY[0]
         )
  FROM profiles p
  JOIN tenants t ON t.id = p.tenant_id
  LEFT JOIN outlets o ON o.id = p.outlet_id
  CROSS JOIN LATERAL (SELECT weekly_holiday_days(p.weekly_holiday) AS days) h
  WHERE p.id = p_profile_id;
$function$;

REVOKE ALL ON FUNCTION public.employee_weekly_off_days(uuid) FROM PUBLIC, anon, authenticated;
