-- =============================================================
-- A manager change made anywhere shows everywhere (13 Nov 2026).
--
-- User: "any change in structure or need to assign an employee to another
-- manager must be synced across the system. Edit anywhere should reflect
-- correctly everywhere in org structure and in add employee manager
-- reporting name."
--
-- The reporting manager lives in two places:
--   * profiles.manager_id            -- read by the Org Structure chart, the
--     Add / Edit Employee form, My Team, the Master Report, the app;
--   * reporting_relationships        -- the dated DIRECT_MANAGER links read by
--     get_reporting_chain / resolve_scope_profile_ids / can() and by
--     set_direct_manager's own cycle check.
-- Only the Org Structure screen (set_direct_manager) wrote both. The Employee
-- form, the employee import, the Master Report import and the edge functions
-- write profiles.manager_id alone, so the links went stale (29 Raniwala
-- employees and 5 Demo ones on 13 Nov 2026).
--
-- Now the database keeps them in step whoever writes:
--   1. BEFORE: a manager change is refused when it makes someone their own
--      manager or closes a loop (A -> B -> A); the chart cannot draw a loop.
--      Picking a real manager / HOD clears the typed stand-in name
--      (manager_display_name / hod_display_name), so no old name lingers.
--   2. AFTER: the DIRECT_MANAGER link follows profiles.manager_id (old link
--      closed today, new one opened). A no-op when the link already matches,
--      so set_direct_manager keeps working unchanged.
--   3. One-time: links rebuilt from profiles.manager_id for everyone whose
--      link differs.
--
-- No new table or column. Pending leave requests keep the approver they were
-- filed with (not changed here).
-- =============================================================

CREATE OR REPLACE FUNCTION public.trg_profiles_manager_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_cur  uuid;
  v_hops int := 0;
BEGIN
  IF NEW.manager_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.manager_id IS DISTINCT FROM OLD.manager_id) THEN
    IF NEW.manager_id = NEW.id THEN
      RAISE EXCEPTION 'An employee cannot be their own reporting manager';
    END IF;
    -- Walk up from the new manager: reaching this employee means a loop.
    v_cur := NEW.manager_id;
    WHILE v_cur IS NOT NULL AND v_hops < 100 LOOP
      SELECT manager_id INTO v_cur FROM profiles WHERE id = v_cur;
      IF v_cur = NEW.id THEN
        RAISE EXCEPTION 'This reporting manager already reports to this employee (directly or through others) - pick someone else';
      END IF;
      v_hops := v_hops + 1;
    END LOOP;
    -- A real manager replaces the typed stand-in name.
    NEW.manager_display_name := NULL;
  END IF;

  IF NEW.hod_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.hod_id IS DISTINCT FROM OLD.hod_id) THEN
    NEW.hod_display_name := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_manager_guard ON public.profiles;
CREATE TRIGGER profiles_manager_guard
  BEFORE INSERT OR UPDATE OF manager_id, hod_id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.trg_profiles_manager_guard();

CREATE OR REPLACE FUNCTION public.trg_profiles_manager_link_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_linked uuid;
  v_found  boolean;
BEGIN
  SELECT related_profile_id, true INTO v_linked, v_found
    FROM reporting_relationships
   WHERE profile_id = NEW.id AND relationship_type = 'DIRECT_MANAGER'
     AND is_primary AND valid_to IS NULL;

  IF COALESCE(v_found, false) AND v_linked IS NOT DISTINCT FROM NEW.manager_id THEN
    RETURN NULL;   -- already in step (e.g. set_direct_manager wrote both)
  END IF;

  IF COALESCE(v_found, false) THEN
    UPDATE reporting_relationships
       SET valid_to = GREATEST(valid_from, current_date)
     WHERE profile_id = NEW.id AND relationship_type = 'DIRECT_MANAGER'
       AND is_primary AND valid_to IS NULL;
  END IF;

  IF NEW.manager_id IS NOT NULL THEN
    INSERT INTO reporting_relationships
      (tenant_id, profile_id, related_profile_id, relationship_type, is_primary, valid_from)
    VALUES (NEW.tenant_id, NEW.id, NEW.manager_id, 'DIRECT_MANAGER', true, current_date);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS profiles_manager_link_sync ON public.profiles;
CREATE TRIGGER profiles_manager_link_sync
  AFTER INSERT OR UPDATE OF manager_id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.trg_profiles_manager_link_sync();

-- One-time: bring the links in step with profiles.manager_id.
DO $$
DECLARE
  v_closed int;
  v_opened int;
BEGIN
  UPDATE reporting_relationships r
     SET valid_to = GREATEST(r.valid_from, current_date)
    FROM profiles p
   WHERE p.id = r.profile_id
     AND r.relationship_type = 'DIRECT_MANAGER' AND r.is_primary AND r.valid_to IS NULL
     AND r.related_profile_id IS DISTINCT FROM p.manager_id;
  GET DIAGNOSTICS v_closed = ROW_COUNT;

  INSERT INTO reporting_relationships
    (tenant_id, profile_id, related_profile_id, relationship_type, is_primary, valid_from)
  SELECT p.tenant_id, p.id, p.manager_id, 'DIRECT_MANAGER', true, current_date
    FROM profiles p
   WHERE p.manager_id IS NOT NULL AND p.manager_id <> p.id
     AND NOT EXISTS (SELECT 1 FROM reporting_relationships r
                      WHERE r.profile_id = p.id AND r.relationship_type = 'DIRECT_MANAGER'
                        AND r.is_primary AND r.valid_to IS NULL);
  GET DIAGNOSTICS v_opened = ROW_COUNT;

  RAISE NOTICE 'Manager links brought in step: % stale link(s) closed, % link(s) opened', v_closed, v_opened;
END $$;
