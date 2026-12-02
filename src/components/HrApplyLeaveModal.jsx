import React, { useEffect, useMemo, useState } from 'react';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { hrApplyLeaveForEmployee } from '@/services/leaveService';
import { listLeaveTypes } from '@/services/leaveLedgerService';
import { listActiveEmployees } from '@/services/employeeService';
import { fullName, matchesSearch, todayStr } from '@/lib/helpers';

/** The special paid leave types with no balance (20261128_2). */
export const isSpecialPaidLeave = (t) => !!t && t.is_active !== false && t.is_paid && t.is_unlimited;

const addDays = (date, n) => {
  const [y, m, d] = date.split('-').map(Number);
  const x = new Date(y, m - 1, d + n);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/**
 * HR on Leave Management: apply Own Marriage Leave / Misfortune Leave for an
 * employee. Approved at once, fully paid, Earned Leave untouched.
 */
export default function HrApplyLeaveModal({ show, tenantId, onClose, onDone }) {
  const [types, setTypes] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [search, setSearch] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [leaveType, setLeaveType] = useState('');
  const [startDate, setStartDate] = useState(todayStr());
  const [endDate, setEndDate] = useState(todayStr());
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!show || !tenantId) return;
    setSearch(''); setEmployeeId(''); setReason('');
    setStartDate(todayStr()); setEndDate(todayStr());
    listLeaveTypes(tenantId).then(({ data }) => {
      const special = (data || []).filter(isSpecialPaidLeave);
      setTypes(special);
      setLeaveType((cur) => (special.some((t) => t.name === cur) ? cur : special[0]?.name || ''));
    });
    if (!employees.length) listActiveEmployees(tenantId).then(({ data }) => setEmployees(data || []));
  }, [show, tenantId]);

  const type = types.find((t) => t.name === leaveType);
  const maxDays = Number(type?.max_continuous_days || 0) || null;
  const days = startDate && endDate && endDate >= startDate
    ? Math.round((new Date(endDate) - new Date(startDate)) / 86400000) + 1 : 0;

  // Keep the end date inside the type's limit.
  useEffect(() => {
    if (!startDate) return;
    if (!endDate || endDate < startDate) setEndDate(startDate);
    else if (maxDays && days > maxDays) setEndDate(addDays(startDate, maxDays - 1));
  }, [startDate, maxDays]);

  const matches = useMemo(() => {
    if (!search.trim()) return [];
    return employees
      .filter((e) => matchesSearch(search, fullName(e), e.employee_id, e.department, e.designation, e.outlet_location))
      .slice(0, 8);
  }, [search, employees]);
  const picked = employees.find((e) => e.id === employeeId);

  const submit = async () => {
    if (busy) return;
    if (!picked) { showToast('Pick the employee.', 'error'); return; }
    if (!leaveType) { showToast('Pick the leave type.', 'error'); return; }
    if (!startDate || !endDate || endDate < startDate) { showToast('Pick valid dates.', 'error'); return; }
    if (maxDays && days > maxDays) { showToast(`${leaveType} is for at most ${maxDays} day${maxDays === 1 ? '' : 's'}.`, 'error'); return; }
    if (!reason.trim()) { showToast('Write the reason — the employee sees it.', 'error'); return; }
    setBusy(true);
    const { data, error } = await hrApplyLeaveForEmployee({
      profileId: picked.id, leaveType, startDate, endDate, reason: reason.trim(),
    });
    setBusy(false);
    if (error) { showToast(error.message, 'error'); return; }
    showToast(`${data?.label || leaveType} approved for ${fullName(picked)} — fully paid, Earned Leave not used. They have been notified.`, 'success');
    onDone();
  };

  return (
    <Modal
      show={show}
      onClose={() => !busy && onClose()}
      title="Apply Leave for Employee"
      width="480px"
      footer={(
        <>
          <button className="btn btn-outline" onClick={onClose} disabled={busy}>Close</button>
          <button className="btn btn-primary" onClick={submit} disabled={busy || !picked || !leaveType}>
            {busy ? 'Saving…' : 'Apply & approve'}
          </button>
        </>
      )}
    >
      {types.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>No Own Marriage / Misfortune leave type is set up.</div>
      ) : (
        <>
          <div className="form-group">
            <label className="form-label">Employee <span style={{ color: 'var(--danger)' }}>*</span></label>
            {picked ? (
              <div className="flex gap-1" style={{ alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px', border: '1px solid var(--border-light)', borderRadius: 8 }}>
                <div>
                  <div style={{ fontWeight: 600 }}>{fullName(picked)}</div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {[picked.employee_id && `EMP ${picked.employee_id}`, picked.designation, picked.outlet_location].filter(Boolean).join(' · ')}
                  </div>
                </div>
                <button type="button" className="btn btn-sm btn-outline" onClick={() => { setEmployeeId(''); setSearch(''); }} disabled={busy}>Change</button>
              </div>
            ) : (
              <>
                <input
                  className="form-input"
                  placeholder="Search name or EMP code…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  autoFocus
                />
                {matches.length > 0 && (
                  <div style={{ border: '1px solid var(--border-light)', borderRadius: 8, marginTop: 4, maxHeight: 240, overflowY: 'auto' }}>
                    {matches.map((e) => (
                      <button
                        key={e.id}
                        type="button"
                        onClick={() => setEmployeeId(e.id)}
                        style={{ display: 'block', width: '100%', textAlign: 'left', padding: '8px 12px', background: 'none', border: 'none', borderBottom: '1px solid var(--border-light)', cursor: 'pointer' }}
                      >
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{fullName(e)}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {[e.employee_id && `EMP ${e.employee_id}`, e.designation, e.outlet_location].filter(Boolean).join(' · ')}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
                {search.trim() && matches.length === 0 && (
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>No active employee matches.</div>
                )}
              </>
            )}
          </div>

          <div className="form-group">
            <label className="form-label">Leave type</label>
            <select className="form-select" value={leaveType} onChange={(e) => setLeaveType(e.target.value)}>
              {types.map((t) => (
                <option key={t.id} value={t.name}>
                  {t.name}{t.max_continuous_days ? ` — up to ${Number(t.max_continuous_days)} day${Number(t.max_continuous_days) === 1 ? '' : 's'}` : ''}
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: maxDays === 1 ? '1fr' : '1fr 1fr', gap: 10 }}>
            <div className="form-group">
              <label className="form-label">{maxDays === 1 ? 'Date' : 'From'}</label>
              <input type="date" className="form-input" value={startDate} onChange={(e) => { setStartDate(e.target.value); if (maxDays === 1) setEndDate(e.target.value); }} />
            </div>
            {maxDays !== 1 && (
              <div className="form-group">
                <label className="form-label">To</label>
                <input
                  type="date"
                  className="form-input"
                  value={endDate}
                  min={startDate}
                  max={maxDays && startDate ? addDays(startDate, maxDays - 1) : undefined}
                  onChange={(e) => setEndDate(e.target.value)}
                />
              </div>
            )}
          </div>

          <div className="form-group">
            <label className="form-label">Reason <span style={{ color: 'var(--danger)' }}>*</span></label>
            <textarea
              className="form-input"
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={leaveType === 'Misfortune Leave' ? 'e.g. Death in family' : 'e.g. Own marriage on 12 Dec'}
            />
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>The employee gets a notification with this reason.</div>
          </div>

          <div style={{ fontSize: 12, padding: '10px 12px', borderRadius: 8, background: 'var(--surface-hover)', color: 'var(--text-secondary)' }}>
            <i className="fas fa-circle-check" style={{ color: 'var(--success)', marginRight: 6 }} />
            Approved straight away. {days > 0 ? `${days} day${days === 1 ? '' : 's'} ` : ''}fully paid — the employee&apos;s Earned Leave balance is not used.
            If they already have a leave on these dates, use <strong>Edit</strong> on that approved leave instead.
          </div>
        </>
      )}
    </Modal>
  );
}
