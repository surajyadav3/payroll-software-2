// Raniwala logins left out of payroll: HR logins and the Management (owners') logins.
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRaniwalaNonPayrollLogin } from '../../src/lib/helpers.js';

test('HR logins and Management logins are not on payroll; staff are', () => {
  assert.equal(isRaniwalaNonPayrollLogin({ role: 'admin', employee_id: '' }), true);
  assert.equal(isRaniwalaNonPayrollLogin({ role: 'management', employee_id: '' }), true);
  assert.equal(isRaniwalaNonPayrollLogin({ role: 'management', employee_id: 'M1' }), true);
  assert.equal(isRaniwalaNonPayrollLogin({ role: 'employee', employee_id: 'R001' }), false);
  assert.equal(isRaniwalaNonPayrollLogin({ role: 'admin', employee_id: 'R002' }), false);
  assert.equal(isRaniwalaNonPayrollLogin({ role: 'hod', employee_id: 'R003' }), false);
});
