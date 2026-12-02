-- =============================================================
-- Raniwala Factory, 11 Nov 2026: a Half Day, not a half-day Earned Leave
-- (18 Nov 2026; changes what 20261115_2 did for 11 Nov).
--
-- 20261115_2 gave every Factory employee an approved first-half Earned
-- Leave on Wed 11 Nov (-0.5 EL, the other half unpaid). A half-day leave
-- writes no attendance row (the other half is expected to be worked), and
-- the factory was closed, so the day had no row and every screen - Employee
-- Calendar, My Attendance, the mobile app - showed 11 Nov as Absent.
--
-- User (18 Nov): "11 Nov says absent but it should have been Half Day, so
-- the 0.5 working is clearly seen to every employee." Chosen: the day is a
-- Half Day and the half-day Earned Leave is cancelled, i.e. the 0.5 EL goes
-- back to each employee. Pay for 11 Nov is unchanged: Half Day with no leave
-- = 0.5 paid, 0.5 unpaid (paidDays.js). Status 'Half Day' WITH the leave kept
-- would have paid a full day, so the leave is cancelled first.
--
-- Done per employee through HR's own functions, run as the Raniwala HR
-- account (e2a0476b, as 20261115_2), so it is exactly what HR's buttons do:
--   1. hr_change_approved_leave('cancel'): request -> Cancelled, its ledger
--      deduction removed (+0.5 EL), change recorded in
--      leave_request_hr_changes, employee notified.
--   2. hr_edit_attendance_day('Half Day'): 11 Nov written as an HR hand
--      edit ('Office (Manual)', audit row, employee notified). It raises,
--      and so aborts this whole migration, if any rule would store anything
--      other than Half Day.
-- Covers the 106 requests 20261115_2 created (105 active + 732 Avijit Dey,
-- inactive since, last worked 7 Nov). Untouched: 87 and 711 (their own full
-- leave on 11 Nov), 676 (pending Earned Leave 3-22 Nov) and the six Factory
-- staff with no November work day, all left out by 20261115_2 too.
-- =============================================================

DO $$
DECLARE
  v_hr     constant uuid := 'e2a0476b-c353-485f-9964-6ceba8b726e7';
  v_note   constant text := 'Diwali, 11 Nov: the factory day is marked Half Day instead of a half-day Earned Leave, so your 0.5 Earned Leave is given back. Pay for the day is unchanged (half day).';
  r        RECORD;
  v_n      int := 0;
  v_expect int;
BEGIN
  SELECT count(*) INTO v_expect
    FROM leave_requests
   WHERE start_date = '2026-11-11' AND end_date = '2026-11-11' AND half_day = 'first_half'
     AND status = 'Approved' AND reason LIKE 'Diwali: factory closed on 11 Nov%';
  IF v_expect <> 106 THEN
    RAISE EXCEPTION 'Expected 106 approved 11 Nov half-day leaves from 20261115_2, found % -- aborting, nothing changed', v_expect;
  END IF;

  -- Act as the Raniwala HR account for this transaction only.
  PERFORM set_config('request.jwt.claim.sub', v_hr::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_hr, 'role', 'authenticated')::text, true);

  FOR r IN
    SELECT id, profile_id
      FROM leave_requests
     WHERE start_date = '2026-11-11' AND end_date = '2026-11-11' AND half_day = 'first_half'
       AND status = 'Approved' AND reason LIKE 'Diwali: factory closed on 11 Nov%'
     ORDER BY profile_id
  LOOP
    PERFORM hr_change_approved_leave(r.id, 'cancel', v_note, NULL, NULL, NULL, NULL);
    PERFORM hr_edit_attendance_day(r.profile_id, '2026-11-11', 'Half Day', NULL, NULL,
                                   'Diwali, 11 Nov: factory half day', NULL, false);
    v_n := v_n + 1;
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);

  RAISE NOTICE 'Raniwala Factory 11 Nov: % half-day Earned Leave(s) cancelled (+0.5 EL each), % day(s) marked Half Day', v_n, v_n;
END $$;
