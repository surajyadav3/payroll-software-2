// Regularize request: total hours shown before submitting, and the day capped
// at the employee's own shift length (18 Nov 2026).
//
// Regularize is for a forgotten Clock In / Clock Out, so it should give back
// the employee's normal working day, never more. Picked times can be wrong
// (AM / PM slips: 9:30 PM -> 8:30 PM was stored as 23 h, with a Late and a
// comp off), so:
//   * the form shows the total for the picked times as they change,
//   * Clock Out before Clock In is refused (unless the shift itself runs
//     past midnight),
//   * a total longer than the employee's shift is cut down to the shift:
//     the early arrival is trimmed first, then the late exit,
//   * the approver sees the same total against that employee's shift.
// The shift is the employee's own for that date: Shift Roster for the day,
// else their own shift (e.g. Gurgaon Morning / Afternoon), else their
// outlet's, else the company's. Comp off rules are unchanged: a regularized
// day is never longer than the shift, so it earns comp off only where it did
// before (weekly off / holiday worked); extra hours count from real punches.
//
// On for every Raniwala employee (19 Nov 2026, after the test account pilot)
// and still for the pilot test account(s) below, whatever their company.

import { supabase } from '@/lib/supabase';
import { shiftLengthHours, fmtTime12, isRaniwalaTenant } from '@/lib/helpers';

export const REGULARIZE_PILOT_EMAILS = ['anmolmayank111@gmail.com'];

export const isRegularizePilotEmail = (email) =>
  !!email && REGULARIZE_PILOT_EMAILS.includes(String(email).trim().toLowerCase());

/** The shift-hours rule applies: every Raniwala employee, plus the pilot account(s). */
export const regularizeShiftRulesOn = (tenant, email) =>
  isRaniwalaTenant(tenant) || isRegularizePilotEmail(email);

const toMins = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

const toHHMM = (mins) => {
  const m = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** "8 hr 55 min" */
export function fmtMins(mins) {
  if (mins == null) return '—';
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  if (!h) return `${m} min`;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

/**
 * Picks the shift from data already loaded: the Shift Roster entry for the
 * day, else the employee's own shift, else their outlet's, else the
 * company's. Returns { name, start, end, minutes, overnight } or null.
 */
function resolveShift({ rosterShiftId, profile, shiftsById, outletsById, tenant }) {
  let start = null;
  let end   = null;
  let name  = null;
  for (const id of [rosterShiftId, profile?.shift_id]) {
    const sh = id && shiftsById[id];
    if (sh?.start_time && sh?.end_time) { start = sh.start_time; end = sh.end_time; name = sh.name; break; }
  }
  const o = !start && profile?.outlet_id ? outletsById[profile.outlet_id] : null;
  if (o?.shift_start && o?.shift_end) { start = o.shift_start; end = o.shift_end; name = o.name; }
  if (!start && tenant?.shift_start && tenant?.shift_end) { start = tenant.shift_start; end = tenant.shift_end; name = 'Company default'; }
  const hours = shiftLengthHours(start, end);
  if (!hours) return null;
  return {
    name,
    start: start.slice(0, 5),
    end:   end.slice(0, 5),
    minutes: Math.round(hours * 60),
    overnight: toMins(end) < toMins(start),
  };
}

const byId = (rows) => Object.fromEntries((rows || []).map((r) => [r.id, r]));

/**
 * The employee's working shift on `date` (YYYY-MM-DD, optional), as HR set
 * it: Shift Roster for that day, else their own shift, else their outlet's,
 * else the company's.
 */
export async function fetchEmployeeShift(profile, tenant, date = null) {
  if (!profile?.id) return null;
  let rosterShiftId = null;
  if (date) {
    const { data: roster } = await supabase.from('shift_assignments')
      .select('shift_id').eq('profile_id', profile.id).eq('date', date).maybeSingle();
    rosterShiftId = roster?.shift_id || null;
  }
  const ids = [rosterShiftId, profile.shift_id].filter(Boolean);
  const [{ data: shifts }, { data: outlet }] = await Promise.all([
    ids.length ? supabase.from('shifts').select('id, name, start_time, end_time').in('id', ids) : { data: [] },
    profile.outlet_id ? supabase.from('outlets').select('id, name, shift_start, shift_end').eq('id', profile.outlet_id).maybeSingle() : { data: null },
  ]);
  return resolveShift({ rosterShiftId, profile, shiftsById: byId(shifts), outletsById: byId(outlet ? [outlet] : []), tenant });
}

const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

/**
 * Approver side: the shift of every request's employee on that request's
 * date, loaded in a few batched reads ({ [requestId]: shift }).
 * `onlyProfileIds` limits it (pilot accounts outside Raniwala).
 */
export async function fetchShiftsForRequests(requests, tenant, onlyProfileIds = null) {
  const reqs = (requests || []).filter((r) => r.clock_in_time && r.clock_out_time
    && (!onlyProfileIds || onlyProfileIds.includes(r.profile_id)));
  if (!reqs.length || !tenant?.id) return {};
  const pids  = [...new Set(reqs.map((r) => r.profile_id))];
  const dates = reqs.map((r) => r.date).sort();

  const profileRows = [];
  const rosterRows  = [];
  await Promise.all(chunks(pids, 80).map(async (ids) => {
    const [{ data: pr }, { data: ro }] = await Promise.all([
      supabase.from('profiles').select('id, shift_id, outlet_id').in('id', ids),
      supabase.from('shift_assignments').select('profile_id, date, shift_id')
        .in('profile_id', ids).gte('date', dates[0]).lte('date', dates[dates.length - 1]),
    ]);
    profileRows.push(...(pr || []));
    rosterRows.push(...(ro || []));
  }));
  const [{ data: shifts }, { data: outlets }] = await Promise.all([
    supabase.from('shifts').select('id, name, start_time, end_time').eq('tenant_id', tenant.id),
    supabase.from('outlets').select('id, name, shift_start, shift_end').eq('tenant_id', tenant.id),
  ]);
  const shiftsById  = byId(shifts);
  const outletsById = byId(outlets);
  const profiles    = byId(profileRows);
  const roster      = Object.fromEntries(rosterRows.map((r) => [`${r.profile_id}|${r.date}`, r.shift_id]));

  const out = {};
  for (const r of reqs) {
    out[r.id] = resolveShift({
      rosterShiftId: roster[`${r.profile_id}|${r.date}`],
      // A reviewer who cannot read the profile row still has the outlet from the directory.
      profile: profiles[r.profile_id] || { outlet_id: r.profile?.outlet_id },
      shiftsById, outletsById, tenant,
    });
  }
  return out;
}

/**
 * Checks picked times against the shift.
 * Returns { state: 'empty' | 'error' | 'ok' | 'capped', requested, final, inTime, outTime, message }
 *   inTime / outTime are what will be sent (trimmed when state = 'capped').
 *
 * Over the shift, the extra is trimmed off the early arrival first (Clock-In
 * moves forward, never past the shift start), then off the late exit
 * (Clock-Out moves back). So 9:30 AM -> 8:30 PM on a 10:20 AM - 7:15 PM shift
 * becomes 10:20 AM -> 7:15 PM: a full day, not Late, no extra hours. A real
 * late arrival keeps its Clock-In (11:00 AM -> 10:00 PM on 11-7 -> 11-7).
 * `_anchor` is unused (kept for callers).
 */
export function checkRegularizeTimes(inTime, outTime, shift, _anchor = 'in') {
  const a = toMins(inTime);
  const b = toMins(outTime);
  if (a == null || b == null) return { state: 'empty' };

  let requested = b - a;
  if (requested <= 0 && shift?.overnight) requested += 1440;
  if (requested <= 0) {
    return {
      state: 'error', requested,
      message: `Clock-Out (${fmtTime12(outTime)}) is not after Clock-In (${fmtTime12(inTime)}). Please check AM / PM.`,
    };
  }

  if (!shift || requested <= shift.minutes) {
    return { state: 'ok', requested, final: requested, inTime, outTime };
  }

  let excess = requested - shift.minutes;
  const start = toMins(shift.start);
  const early = shift.overnight || start == null ? 0 : Math.max(0, start - a);
  const trimEarly = Math.min(excess, early);
  excess -= trimEarly;
  const capIn  = toHHMM(a + trimEarly);
  const capOut = toHHMM(a + requested - excess);
  return {
    state: 'capped', requested, final: shift.minutes, inTime: capIn, outTime: capOut,
    message: `You picked ${fmtMins(requested)}, more than your ${fmtMins(shift.minutes)} shift. `
      + `Only your shift hours will be regularized: ${fmtTime12(capIn)} → ${fmtTime12(capOut)}.`,
  };
}

/** Note added to the reason so the approver sees what was picked and what was sent. */
export function cappedReasonNote(inTime, outTime, check) {
  return `[Picked ${fmtTime12(inTime)} → ${fmtTime12(outTime)} (${fmtMins(check.requested)}); `
    + `capped to shift ${fmtMins(check.final)}]`;
}

/**
 * Splits a reason into the employee's own text and the capped note added by
 * cappedReasonNote(): { text, picked: { in, out, total } | null, cappedTo }.
 */
export function splitRegularizeReason(reason) {
  const s = reason || '';
  const m = /\s*\[Picked (.+?) → (.+?) \((.+?)\); capped to shift (.+?)\]\s*$/.exec(s);
  if (!m) return { text: s, picked: null, cappedTo: null };
  return { text: s.slice(0, m.index).trim(), picked: { in: m[1], out: m[2], total: m[3] }, cappedTo: m[4] };
}

/** Approver side: ids of the pilot test account(s) in this company (outside Raniwala). */
export async function fetchPilotProfileIds(tenant) {
  if (!tenant?.id) return [];
  const { data } = await supabase.from('profiles').select('id')
    .eq('tenant_id', tenant.id).in('email', REGULARIZE_PILOT_EMAILS);
  return (data || []).map((p) => p.id);
}

/** Duration of a stored request (no midnight wrap unless overnight shift). */
export function requestMinutes(req, shift) {
  const a = toMins(req?.clock_in_time);
  const b = toMins(req?.clock_out_time);
  if (a == null || b == null) return null;
  let d = b - a;
  if (d <= 0 && shift?.overnight) d += 1440;
  return d;
}
