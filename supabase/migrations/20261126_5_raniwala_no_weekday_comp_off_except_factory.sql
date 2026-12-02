-- =============================================================
-- Raniwala: no weekday comp off at any outlet except Factory Staff,
-- from 1 Nov 2026 onwards (26 Nov 2026).
--
-- User, 26 Nov 2026: "for raniwala all outlets except factory for compoff
-- switch off compoff earning on weekdays only weekoffs and holidays compoff
-- earning is on for those who are eligible from 1 nov remove if anyone
-- earned it in weekdays no compoff for weekdays."
--
-- Uses outlets.comp_off_extra_hours_off_from (20261123_4): from that date a
-- normal working day earns no comp off at the outlet, whatever the hours or
-- punch source. Weekly off / holiday worked still earns for eligible
-- employees, unchanged. B2B SALES already had it (20261123_4); now also
-- Delhi Experience Centre, Gurgaon Laa Polki Stories and Office Staff.
-- Factory Staff stays NULL (unchanged). Office Staff's phone-only rule
-- (20261124_2) is now covered by this and stays set but has no extra effect.
-- No trigger change: trg_comp_off_credit_from_hours (20261124_2) already
-- checks v_extra_stop.
--
-- One-time: weekday credits from 1 Nov at these outlets are taken back
-- (23 days, 16.5 in all; balance floored at 0):
--   Delhi EC: 197 AKASH 4 Nov 1; 367 NEERAJ 5 Nov 1, 6 Nov 0.5;
--     368 RASHMI 5 Nov 1; 372 JASPREET 5 Nov 0.5, 6 Nov 1; 377 KAMAL 6 Nov 1;
--     391 URVASHI 6 Nov 0.5; 392 DEEPANSHI 6 Nov 0.5;
--     409 JAISHRI 5 Nov 1, 6 Nov 0.5; 467 HONEY 6 Nov 0.5
--   Gurgaon: 460 FARHEEN 6 Nov 0.5; 461 PAWAN 5 Nov 0.5, 6 Nov 1
--   Office Staff: 187 SIDDHARTH 5 Nov 0.5; 330 PRAGATI 3 Nov 1;
--     363 MUKESH 14 Nov 0.5; 401 AMAN 13 Nov 0.5, 24 Nov 1;
--     437 TARUN 5 Nov 0.5; 447 VARUN 5 Nov 0.5; 457 ASTHA 2 Nov 1
-- =============================================================

UPDATE public.outlets
SET comp_off_extra_hours_off_from = DATE '2026-11-01'
WHERE id IN (
  'fac9955e-150f-42c8-8882-2d41c61b0a4d',  -- Delhi Experience Centre
  'caf8f319-7aeb-4a9f-86d3-095963f5cbb0',  -- Gurgaon Laa Polki Stories
  'cb798dbe-32c4-467f-bfb4-5fd939cf2b59',  -- Office Staff
  '9a33dd3e-bd76-4bc9-918a-14c01f56e012'   -- B2B SALES (already set)
);

COMMENT ON COLUMN public.outlets.comp_off_extra_hours_off_from IS
  'From this date, a normal working day earns no comp off at this outlet (no 4h+ past the shift credit). Weekly off / holiday worked still earns. NULL = off. Raniwala: every outlet except Factory Staff from 2026-11-01 (20261123_4, 20261126_5).';


-- One-time: re-score weekday credits from 1 Nov at these outlets. The punch
-- recompute trigger skips (app.regularize_apply), so only the comp-off
-- trigger runs; hours and statuses stay as they are.
SELECT set_config('app.regularize_apply', 'on', true);

UPDATE public.attendance a
SET total_hours = a.total_hours
FROM public.profiles p
WHERE p.id = a.profile_id
  AND p.outlet_id IN (
    'fac9955e-150f-42c8-8882-2d41c61b0a4d',
    'caf8f319-7aeb-4a9f-86d3-095963f5cbb0',
    'cb798dbe-32c4-467f-bfb4-5fd939cf2b59',
    '9a33dd3e-bd76-4bc9-918a-14c01f56e012'
  )
  AND NOT COALESCE(a.comp_off_granted, false)
  AND COALESCE(a.comp_off_credit, 0) > 0
  AND a.date >= DATE '2026-11-01';

SELECT set_config('app.regularize_apply', '', true);
