import React from 'react';
import { useEffect, useState, useCallback } from 'react';
import Header from '@/components/Header';
import { useAuth } from '@/context/AuthContext';
import { fetchMyPayslip, fetchMyMonthOtPay } from '@/services/payrollService';
import { fetchMySalary } from '@/services/employeeSalaryService';
import { fetchLeaveBalancesAsOf } from '@/services/leaveLedgerService';
import { getOutlet } from '@/services/tenantService';
import { monthEndDate, parseBreakdown, raniwalaShownCtc } from '@/lib/raniwalaPayroll';
import { fmt, monthLabel, isRaniwalaTenant } from '@/lib/helpers';
import RaniwalaPayslip from '@/components/payroll/RaniwalaPayslip';
import { raniwalaPayslipHtml } from '@/lib/raniwalaPayslipHtml';
import { standardPayslipHtml, downloadPayslipPdf } from '@/lib/payslipPdfDownload';
import { useMonthPaidDays, paidDaysBox } from '@/hooks/useMonthPaidDays';
import { showToast } from '@/components/Toast';

// Masks a formatted amount behind ₹ •••••• until revealed
function Amt({ value, show }) {
  if (!show) return <span style={{ fontFamily: 'monospace', letterSpacing: 2, color: 'var(--text-muted)' }}>₹ ••••••</span>;
  return <span>{fmt(value)}</span>;
}

export default function MyPayslipsPage() {
  const { profile, tenant } = useAuth();
  const [month, setMonth]     = useState(new Date().getMonth());
  const [year, setYear]       = useState(new Date().getFullYear());
  const [slip, setSlip]       = useState(null);
  const [loading, setLoading] = useState(true);
  const [showAmounts, setShowAmounts] = useState(false);
  const [showCTC, setShowCTC] = useState(false);
  const salaryPrivate = !!tenant?.salary_private;
  // Hidden from employees until HR confirms the figures
  // (tenants.salary_visible_to_employee, migration 20261014_6 — the DB
  // returns nothing until then either).
  const showOwnSalary = salaryPrivate && !!tenant?.salary_visible_to_employee;
  const [mySalary, setMySalary] = useState(null);
  const [myLeave, setMyLeave] = useState(null);

  useEffect(() => {
    if (!showOwnSalary || !profile?.id) return;
    fetchMySalary(profile.id).then(({ data }) => setMySalary(data || null));
  }, [showOwnSalary, profile?.id]);

  const salaryCards = !salaryPrivate
    ? [['Monthly CTC', profile?.ctc]]
    : showOwnSalary
      ? [['Monthly Gross Salary', mySalary?.gross], ['Monthly CTC', mySalary?.ctc]]
      : [];

  const fetchData = useCallback(async () => {
    if (!profile || !tenant) return;
    setLoading(true);
    try {
      const { data } = await fetchMyPayslip(tenant.id, profile.id, month, year);
      setSlip(data);
      // A Raniwala slip shows the leave balance on the month's last day.
      const leave = data && parseBreakdown(data).raniwala
        ? (await fetchLeaveBalancesAsOf(tenant.id, monthEndDate(year, month), [profile.id])).data[profile.id]
        : null;
      setMyLeave(leave || null);
    } finally {
      setLoading(false);
    }
  }, [profile, tenant, month, year]);

  useEffect(() => { fetchData(); }, [fetchData]);

  const changeMonth = (delta) => {
    let m = month + delta, y = year;
    if (m > 11) { m = 0; y++; } if (m < 0) { m = 11; y--; }
    setMonth(m); setYear(y);
    setShowAmounts(false); // hide again when switching month
  };

  // Raniwala (21 Nov 2026): the month's paid days here too — the same figure
  // as My Attendance and the app (payslip, else HR's, else attendance).
  const raniwala = isRaniwalaTenant(tenant);
  const [myOutlet, setMyOutlet] = useState(null);
  useEffect(() => {
    if (!raniwala || !profile?.outlet_id) { setMyOutlet(null); return undefined; }
    let cancelled = false;
    getOutlet(profile.outlet_id).then(({ data }) => { if (!cancelled) setMyOutlet(data); });
    return () => { cancelled = true; };
  }, [raniwala, profile?.outlet_id]);
  const monthPay = useMonthPaidDays({ tenant, employee: profile, outlet: myOutlet, year, month });
  const paidBox = raniwala ? paidDaysBox(monthPay) : null;

  // Factory staff: the month's OT, paid on HR's OT sheet apart from the
  // salary — shown only once HR releases that month's OT (20261121_5).
  const [otPay, setOtPay] = useState(null);
  useEffect(() => {
    if (!raniwala || !profile?.id) { setOtPay(null); return undefined; }
    let cancelled = false;
    setOtPay(null);
    fetchMyMonthOtPay(year, month).then((ot) => { if (!cancelled) setOtPay(ot); });
    return () => { cancelled = true; };
  }, [raniwala, profile?.id, year, month]);
  const showOtCard = !!otPay && otPay.pay != null;

  const [downloading, setDownloading] = useState(false);

  let breakdown = { earnings: [], deductions: [] };
  if (slip) {
    try { breakdown = typeof slip.breakdown === 'string' ? JSON.parse(slip.breakdown) : slip.breakdown; } catch (_e) { /**/ }
  }

  // Saves the slip as a one-page PDF. Works with the amounts hidden: the PDF
  // goes to the employee's downloads, not onto the screen.
  const handleDownload = async () => {
    if (!slip || downloading) return;
    setDownloading(true);
    try {
      const monthText = monthLabel(month, year);
      const html = breakdown.raniwala
        ? raniwalaPayslipHtml({
          slip, breakdown, ctc: raniwalaShownCtc(mySalary?.ctc, breakdown.raniwala, year, month), leave: myLeave,
          companyName: tenant?.company_name, monthText, assetBase: window.location.origin,
        })
        : standardPayslipHtml({ slip, breakdown, companyName: tenant?.company_name, monthText });
      await downloadPayslipPdf(html, `Payslip_${slip.emp_name || 'Employee'}_${monthText}`);
      showToast('Payslip downloaded', 'success');
    } catch (err) {
      showToast('Could not download the payslip: ' + (err?.message || 'please try again'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  const downloadBtn = (
    <button className="btn btn-primary btn-sm" onClick={handleDownload} disabled={downloading}
      title="Save this payslip as a PDF">
      <i className={`fas ${downloading ? 'fa-spinner fa-spin' : 'fa-download'}`} />
      {' '}{downloading ? 'Preparing…' : 'Download Payslip'}
    </button>
  );

  return (
    <>
      <Header title="My Payslips" breadcrumb={monthLabel(month, year)} />
      <div className="page-content">
        {salaryCards.length > 0 && (
        <div className="stats-row">
          {/* Salary cards — masked by default. A salary-private tenant keeps the
              salary in employee_salaries (only HR and the employee can read it):
              gross and CTC; otherwise the profile's CTC as before. */}
          {salaryCards.map(([label, value]) => (
            <div className="stat-card" key={label}>
              <div className="stat-icon green">
                <i className="fas fa-wallet" />
              </div>
              <div className="stat-value" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontFamily: showCTC ? 'inherit' : 'monospace', letterSpacing: showCTC ? 'normal' : 2 }}>
                  {showCTC ? (Number(value) ? `₹${Number(value).toLocaleString('en-IN')}` : '₹ 0') : '₹ ••••••'}
                </span>
                <button
                  onClick={() => setShowCTC((v) => !v)}
                  title={showCTC ? 'Hide salary' : 'Show salary'}
                  style={{
                    background: 'none', border: 'none', cursor: 'pointer',
                    color: 'var(--text-muted)', fontSize: 13, padding: 2,
                    lineHeight: 1,
                  }}
                >
                  <i className={`fas ${showCTC ? 'fa-eye-slash' : 'fa-eye'}`} />
                </button>
              </div>
              <div className="stat-label">{label}</div>
            </div>
          ))}
        </div>
        )}

        <div className="filter-bar">
          <div className="month-selector">
            <button onClick={() => changeMonth(-1)}><i className="fas fa-chevron-left" /></button>
            <span>{monthLabel(month, year)}</span>
            <button onClick={() => changeMonth(1)}><i className="fas fa-chevron-right" /></button>
          </div>
          {(slip || showOtCard) && (
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {slip && downloadBtn}
              <button
                className={`btn ${showAmounts ? 'btn-primary' : 'btn-outline'} btn-sm`}
                onClick={() => setShowAmounts((v) => !v)}
              >
                <i className={`fas ${showAmounts ? 'fa-eye-slash' : 'fa-eye'}`} />
                {' '}{showAmounts ? 'Hide Amounts' : 'Reveal Amounts'}
              </button>
            </div>
          )}
        </div>

        {(paidBox || showOtCard) && (
          <div className="stats-row">
            {paidBox && (
              <div className="stat-card" title={paidBox.title}>
                <div className="stat-icon green"><i className="fas fa-calendar-check" /></div>
                <div className="stat-value">{paidBox.value}</div>
                <div className="stat-label">{paidBox.label}</div>
                {paidBox.note && <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{paidBox.note}</div>}
              </div>
            )}
            {showOtCard && (
              <div className="stat-card" title="Factory overtime is paid on HR's OT sheet, apart from the monthly salary — it is not part of the payslip.">
                <div className="stat-icon blue"><i className="fas fa-business-time" /></div>
                <div className="stat-value">
                  <Amt value={otPay.pay} show={showAmounts} />
                </div>
                <div className="stat-label">OT Pay · {monthLabel(month, year)}</div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                  {`${otPay.hours} h${showAmounts && otPay.perHour != null ? ` × ₹${otPay.perHour.toFixed(2)}/h` : ''} · paid on the OT sheet, apart from salary`}
                </div>
              </div>
            )}
          </div>
        )}

        {loading ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>
            <div className="spinner" style={{ margin: '0 auto 16px' }} />Loading…
          </div>
        ) : !slip ? (
          <div className="card">
            <div className="card-body">
              <div className="empty-state">
                <i className="fas fa-file-invoice empty-icon" />
                <h3>No payslip available</h3>
                <p>No payroll has been processed for {monthLabel(month, year)}.</p>
              </div>
            </div>
          </div>
        ) : (
          <div className="card">
            <div className="card-body">
              {!showAmounts && (
                <div style={{
                  background: 'var(--warning-light, #fffbeb)', color: 'var(--warning)',
                  padding: '8px 14px', borderRadius: 'var(--radius-sm)',
                  fontSize: 12, marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8,
                }}>
                  <i className="fas fa-lock" />
                  Salary amounts are hidden for privacy. Click <strong>Reveal Amounts</strong> to view.
                </div>
              )}
              {breakdown.raniwala ? (
                <RaniwalaPayslip
                  slip={slip} breakdown={breakdown} ctc={raniwalaShownCtc(mySalary?.ctc, breakdown.raniwala, year, month)} leave={myLeave} companyName={tenant?.company_name} monthText={monthLabel(month, year)} mask={!showAmounts}
                  // The slip's own printable page: always one A4 page (not this screen, which runs over).
                  action={(
                    <button
                      className="btn btn-outline btn-sm" disabled={!showAmounts}
                      title={showAmounts ? 'Print or save as PDF (one page)' : 'Reveal the amounts first'}
                      onClick={() => {
                        const w = window.open('', '', 'width=760,height=900');
                        if (!w) return;
                        w.document.write(raniwalaPayslipHtml({
                          slip, breakdown, ctc: raniwalaShownCtc(mySalary?.ctc, breakdown.raniwala, year, month), leave: myLeave, companyName: tenant?.company_name,
                          monthText: monthLabel(month, year), assetBase: window.location.origin, autoPrint: true,
                        }));
                        w.document.close();
                      }}
                    >
                      <i className="fas fa-print" /> Print
                    </button>
                  )}
                />
              ) : (
              <div className="payslip">
                <div className="payslip-header">
                  <div>
                    <strong style={{ fontSize: 16 }}>{tenant?.company_name || 'Company'}</strong><br />
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Payslip for {monthLabel(month, year)}</span>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <button className="btn btn-outline btn-sm" onClick={() => window.print()}>
                      <i className="fas fa-print" /> Print
                    </button>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, fontSize: 12, marginBottom: 14 }}>
                  <div><span style={{ color: 'var(--text-muted)' }}>Name:</span> <strong>{slip.emp_name}</strong></div>
                  <div><span style={{ color: 'var(--text-muted)' }}>Department:</span> <strong>{slip.department || '—'}</strong></div>
                  <div><span style={{ color: 'var(--text-muted)' }}>Days Worked:</span> <strong>{slip.work_days}/{slip.total_work_days}</strong></div>
                </div>

                <div className="payslip-section-title" style={{ background: 'var(--success-light)', color: 'var(--success)' }}>Earnings</div>
                {(breakdown.earnings || []).map((e, i) => (
                  <div className="payslip-row" key={i}>
                    <span>{e.name}</span>
                    <span><Amt value={e.amount} show={showAmounts} /></span>
                  </div>
                ))}
                <div className="payslip-row" style={{ fontWeight: 600, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
                  <span>Total Earnings</span>
                  <span><Amt value={slip.gross_earnings} show={showAmounts} /></span>
                </div>

                <div className="payslip-section-title" style={{ background: 'var(--danger-light)', color: 'var(--danger)' }}>Deductions</div>
                {(breakdown.deductions || []).map((d, i) => (
                  <div className="payslip-row" key={i}>
                    <span>{d.name}</span>
                    <span><Amt value={d.amount} show={showAmounts} /></span>
                  </div>
                ))}
                {slip.advance_deduction > 0 && (
                  <div className="payslip-row">
                    <span>Advance/Loan Recovery</span>
                    <span><Amt value={slip.advance_deduction} show={showAmounts} /></span>
                  </div>
                )}
                <div className="payslip-row" style={{ fontWeight: 600, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
                  <span>Total Deductions</span>
                  <span><Amt value={slip.total_deductions + slip.advance_deduction} show={showAmounts} /></span>
                </div>

                <div className="payslip-row total">
                  <span>Net Pay</span>
                  <span style={{ color: 'var(--success)' }}>
                    <Amt value={slip.net_pay} show={showAmounts} />
                  </span>
                </div>

                {breakdown.pfInfo && (
                  <div style={{ marginTop: 16, background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 14px' }}>
                    <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Statutory Details (PF)</div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, fontSize: 12 }}>
                      <div><span style={{ color: 'var(--text-muted)' }}>PF/UAN Number:</span> <strong>{breakdown.pfInfo.pfNumber || '—'}</strong></div>
                      <div><span style={{ color: 'var(--text-muted)' }}>PF Wage Ceiling:</span> <strong>{fmt(breakdown.pfInfo.wageCeiling)}</strong></div>
                      <div><span style={{ color: 'var(--text-muted)' }}>Employee Contribution:</span> <strong><Amt value={breakdown.pfInfo.employeeContribution} show={showAmounts} /></strong></div>
                      <div><span style={{ color: 'var(--text-muted)' }}>Employer Contribution:</span> <strong><Amt value={breakdown.pfInfo.employerContribution} show={showAmounts} /></strong></div>
                    </div>
                    <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 6 }}>
                      Employer contribution is shown for information only — it is not deducted from your pay.
                    </div>
                  </div>
                )}
              </div>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
