-- =============================================================
-- Resume Screening (ATS): rank a job's candidates by how well their
-- resume fits the job, so HR can shortlist from a pile of CVs.
--
--   * ats_job_criteria — one row per job posting: must-have / good-to-have
--     skills, experience range, minimum education, locations, must-pass
--     rules, shortlist score and weights (jsonb, read by
--     src/lib/ats/atsEngine.js normalizeCriteria()). Kept off job_postings
--     because every employee can read Open postings; the screening rules
--     are HR's own.
--   * ats_screenings — one row per candidate (referrals row): the text read
--     from the resume, what was found in it (parsed), and the score /
--     verdict / breakdown for the job's current criteria.
--
-- Reading and scoring happen in the browser (pdf.js / JSZip + the engine),
-- so no resume is sent to any outside service. criteria_hash +
-- engine_version tell the page which saved scores are out of date;
-- resume_path tells it the candidate's resume was replaced.
--
-- Access mirrors the Recruitment Pipeline: HR (admin), managers and
-- superadmin of the tenant. Candidates are never app users, so nothing
-- here is visible to employees.
-- =============================================================

CREATE TABLE IF NOT EXISTS ats_job_criteria (
  job_posting_id uuid PRIMARY KEY REFERENCES job_postings(id) ON DELETE CASCADE,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  criteria       jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by     uuid REFERENCES profiles(id) ON DELETE SET NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ats_job_criteria_tenant ON ats_job_criteria(tenant_id);

CREATE TABLE IF NOT EXISTS ats_screenings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  referral_id    uuid NOT NULL UNIQUE REFERENCES referrals(id) ON DELETE CASCADE,
  job_posting_id uuid REFERENCES job_postings(id) ON DELETE CASCADE,
  resume_path    text NOT NULL DEFAULT '',
  file_kind      text NOT NULL DEFAULT '',
  status         text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','unreadable','error')),
  error          text NOT NULL DEFAULT '',
  resume_text    text NOT NULL DEFAULT '' CHECK (length(resume_text) <= 60000),
  parsed         jsonb NOT NULL DEFAULT '{}'::jsonb,
  score          int CHECK (score IS NULL OR score BETWEEN 0 AND 100),
  verdict        text NOT NULL DEFAULT 'no_criteria'
                 CHECK (verdict IN ('strong','possible','weak','knocked_out','unreadable','no_criteria')),
  result         jsonb NOT NULL DEFAULT '{}'::jsonb,
  criteria_hash  text NOT NULL DEFAULT '',
  engine_version int NOT NULL DEFAULT 1,
  screened_by    uuid REFERENCES profiles(id) ON DELETE SET NULL,
  screened_at    timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ats_screenings_job ON ats_screenings(tenant_id, job_posting_id, score DESC);

-- Tenant + job always come from the candidate / posting themselves, so a
-- row can never point at another company's candidate.
CREATE OR REPLACE FUNCTION trg_ats_screenings_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_tenant uuid; v_job uuid;
BEGIN
  SELECT tenant_id, job_posting_id INTO v_tenant, v_job FROM referrals WHERE id = NEW.referral_id;
  IF v_tenant IS NULL OR v_tenant <> NEW.tenant_id THEN
    RAISE EXCEPTION 'Candidate not found for this company.' USING ERRCODE = '42501';
  END IF;
  NEW.job_posting_id := v_job;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ats_screenings_guard ON ats_screenings;
CREATE TRIGGER ats_screenings_guard BEFORE INSERT OR UPDATE ON ats_screenings
  FOR EACH ROW EXECUTE FUNCTION trg_ats_screenings_guard();
REVOKE EXECUTE ON FUNCTION trg_ats_screenings_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION trg_ats_job_criteria_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM job_postings WHERE id = NEW.job_posting_id AND tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'Job posting not found for this company.' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ats_job_criteria_guard ON ats_job_criteria;
CREATE TRIGGER ats_job_criteria_guard BEFORE INSERT OR UPDATE ON ats_job_criteria
  FOR EACH ROW EXECUTE FUNCTION trg_ats_job_criteria_guard();
REVOKE EXECUTE ON FUNCTION trg_ats_job_criteria_guard() FROM PUBLIC, anon, authenticated;

ALTER TABLE ats_job_criteria ENABLE ROW LEVEL SECURITY;
ALTER TABLE ats_screenings   ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ats_job_criteria: hr/manager all" ON ats_job_criteria;
CREATE POLICY "ats_job_criteria: hr/manager all"
  ON ats_job_criteria FOR ALL TO authenticated
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin','manager','superadmin'))
  WITH CHECK (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin','manager','superadmin'));

DROP POLICY IF EXISTS "ats_screenings: hr/manager all" ON ats_screenings;
CREATE POLICY "ats_screenings: hr/manager all"
  ON ats_screenings FOR ALL TO authenticated
  USING (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin','manager','superadmin'))
  WITH CHECK (tenant_id = (select my_tenant_id()) AND (select my_role()) IN ('admin','manager','superadmin'));

REVOKE ALL ON ats_job_criteria, ats_screenings FROM anon;

-- Toggle Services entry (on by default — no AI, no per-resume cost).
INSERT INTO features (key, name, category, description, sort_order, is_premium) VALUES
  ('ats_screening', 'Resume Screening (ATS)', 'Hiring',
   'Ranks the candidates of each job by how well their resume fits: must-have skills, experience, education and location, with must-pass rules, a score out of 100, the reasons behind it, bulk shortlist/reject and bulk resume upload.',
   306, false)
ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category,
  description = EXCLUDED.description, sort_order = EXCLUDED.sort_order, is_premium = EXCLUDED.is_premium;
