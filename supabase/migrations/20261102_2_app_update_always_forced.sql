-- 2026-11-02 (user): the CrewCore app must make people update as soon as a new
-- release is live - "Update now" only, no "Later".
--
-- App 2.3.2+ never shows "Later" (components/AppUpdatePrompt.tsx). Installs
-- up to 2.3.1 only hide "Later" when they are below app_releases.min_version,
-- so min_version now follows latest_version:
--   1. today: min_version = latest_version for both platforms
--      (android 2.3.0, ios 2.2.5 = the versions live in the stores);
--   2. report_app_version: when 3 employees run a newer version (= it is live
--      in the store) it moves latest_version AND min_version up together.
-- App 2.3.2+ on iOS reads the live App Store version itself and only reports
-- a version Apple has released, so TestFlight builds never move the row.

create or replace function public.report_app_version(p_platform text, p_version text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_latest text;
  v_seen   int;
begin
  if auth.uid() is null
     or p_platform not in ('android', 'ios')
     or p_version !~ '^\d{1,4}(\.\d{1,4}){0,3}$' then
    return;
  end if;

  select latest_version into v_latest from app_releases where platform = p_platform;
  if v_latest is null or app_version_parts(p_version) <= app_version_parts(v_latest) then
    return;
  end if;

  insert into app_release_sightings (platform, version, profile_id)
  values (p_platform, p_version, auth.uid())
  on conflict do nothing;

  select count(*) into v_seen
    from app_release_sightings
   where platform = p_platform and version = p_version;

  if v_seen >= 3 then
    update app_releases
       set latest_version = p_version, min_version = p_version, updated_at = now()
     where platform = p_platform
       and app_version_parts(latest_version) < app_version_parts(p_version);
    delete from app_release_sightings
     where platform = p_platform
       and app_version_parts(version) <= app_version_parts(p_version);
  end if;
end;
$function$;

update app_releases
   set min_version = latest_version, updated_at = now()
 where min_version is distinct from latest_version;
