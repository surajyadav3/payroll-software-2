-- Raniwala: a regularization request needs at least one punch on the day.
--
-- A mispunch day (one punch, e.g. only the clock-in) can still be regularized.
-- A day with no punch at all can't: the request is refused with
-- "... Please visit HR for the changes." -- HR corrects such days from Mark
-- Attendance.
-- Rule from 30 Oct 2026, for new requests only (BEFORE INSERT, and a
-- request moved to another date). Requests already sent stay as they are and
-- can still be approved or rejected.
-- A punch = any row in punches for the day except a rejected app punch
-- (an app punch still waiting for approval counts).
-- Checked for every signed-in sender (employee app/web and an L1 filing for
-- an employee, which runs as the employee); direct SQL / service jobs
-- (auth.uid() IS NULL) are not touched.
-- Only tenants with tenants.regularize_needs_punch (Raniwala) are touched.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS regularize_needs_punch boolean NOT NULL DEFAULT false;

UPDATE public.tenants SET regularize_needs_punch = true
 WHERE id = '123c949a-329f-4a48-bb25-eed41a390cf4';

CREATE OR REPLACE FUNCTION public.trg_regularize_needs_punch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.date IS NOT DISTINCT FROM OLD.date THEN
    RETURN NEW;
  END IF;
  IF auth.uid() IS NULL
     OR NOT COALESCE((SELECT regularize_needs_punch FROM tenants WHERE id = NEW.tenant_id), false) THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM attendance a
      JOIN punches p ON p.attendance_id = a.id
     WHERE a.profile_id = NEW.profile_id
       AND a.date = NEW.date
       AND p.approval_status IS DISTINCT FROM 'rejected'
  ) THEN
    RAISE EXCEPTION 'There is no punch on %, so a regularization can''t be sent for that day. Please visit HR for the changes.',
      to_char(NEW.date, 'DD Mon YYYY')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_regularize_needs_punch ON public.regularize_requests;
CREATE TRIGGER trg_regularize_needs_punch
  BEFORE INSERT OR UPDATE OF date ON public.regularize_requests
  FOR EACH ROW EXECUTE FUNCTION public.trg_regularize_needs_punch();
