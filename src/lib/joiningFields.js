// Fields of the public joining form (/join/:token), shared with HR's view on
// Joining Forms so both always show the same thing. The DB keeps only these
// keys (joining__clean_details, last in 20261121_6) — add a key there too when
// adding one here.
//
// opt.required  the joiner cannot submit without it (checked again in the DB).
// opt.needed    not blocking (a joiner may not have it yet), but HR needs it:
//               the joiner is warned before submitting and HR sees it as
//               "Not filled" on Joining Forms.
// opt.sameAs    a permanent-address field copied from the current address
//               while "Same as current address" is ticked.

export const JOINING_SECTIONS = [
  {
    title: 'Personal details', icon: 'fa-user',
    fields: [
      ['first_name', 'First name', { required: true }],
      ['middle_name', 'Middle name'],
      ['last_name', 'Last name'],
      ['father_name', "Father's name", { required: true }],
      ['mother_name', "Mother's name"],
      ['gender', 'Gender', { required: true, options: ['Male', 'Female', 'Other'] }],
      ['date_of_birth', 'Date of birth', { required: true, type: 'date' }],
      ['marital_status', 'Marital status', { options: ['Single', 'Married', 'Divorced', 'Widowed'] }],
      ['spouse_name', 'Spouse name', { showIf: (d) => d.marital_status === 'Married' }],
      ['blood_group', 'Blood group', { options: ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] }],
    ],
  },
  {
    title: 'Contact', icon: 'fa-phone',
    fields: [
      ['phone', 'Mobile number', { required: true, type: 'tel', placeholder: '10-digit mobile' }],
      ['alt_phone', 'Alternate number', { type: 'tel' }],
      ['personal_email', 'Email', { type: 'email' }],
    ],
  },
  {
    title: 'Current address', icon: 'fa-house',
    fields: [
      ['current_address', 'Current address', { required: true, textarea: true, full: true }],
      ['current_city', 'City'],
      ['current_state', 'State'],
      ['current_pincode', 'PIN code', { inputMode: 'numeric', maxLength: 6 }],
    ],
  },
  {
    // city / state / pincode keep their old keys: they were always the
    // permanent address's (joiners' saved answers keep their meaning).
    title: 'Permanent address', icon: 'fa-house-chimney', sameAsLabel: 'Same as current address',
    fields: [
      ['permanent_address', 'Permanent address', { required: true, textarea: true, full: true, sameAs: 'current_address' }],
      ['city', 'City', { sameAs: 'current_city' }],
      ['state', 'State', { sameAs: 'current_state' }],
      ['pincode', 'PIN code', { inputMode: 'numeric', maxLength: 6, sameAs: 'current_pincode' }],
    ],
  },
  {
    title: 'Emergency contact', icon: 'fa-kit-medical',
    fields: [
      ['emergency_name', 'Name', { required: true }],
      ['emergency_relation', 'Relation'],
      ['emergency_phone', 'Mobile number', { required: true, type: 'tel' }],
    ],
  },
  {
    title: 'ID and bank', icon: 'fa-id-card',
    note: 'HR needs your PAN and bank details to pay your salary. Please fill them now if you have them.',
    fields: [
      ['aadhar', 'Aadhaar number', { required: true, inputMode: 'numeric', placeholder: '12 digits' }],
      ['pan', 'PAN', { needed: true, placeholder: 'ABCDE1234F', upper: true }],
      ['uan', 'UAN (PF number), if any', { inputMode: 'numeric' }],
      ['esic_number', 'ESIC number, if any', { inputMode: 'numeric' }],
      ['bank_name', 'Bank name', { needed: true }],
      ['account_holder', 'Account holder name', { needed: true }],
      ['bank_acc', 'Account number', { needed: true, inputMode: 'numeric' }],
      ['ifsc_code', 'IFSC code', { needed: true, placeholder: 'SBIN0001234', upper: true }],
    ],
  },
  {
    title: 'Education and experience', icon: 'fa-graduation-cap',
    fields: [
      ['qualification', 'Highest qualification'],
      ['institute', 'School / college'],
      ['passing_year', 'Passing year', { inputMode: 'numeric' }],
      ['prev_employer', 'Previous company'],
      ['prev_designation', 'Previous designation'],
      ['experience_years', 'Total experience (years)', { inputMode: 'decimal' }],
      ['languages', 'Languages known', { full: true }],
    ],
  },
  {
    title: 'Nominee', icon: 'fa-people-arrows',
    fields: [
      ['nominee_name', 'Nominee name'],
      ['nominee_relation', 'Relation'],
    ],
  },
];

/** [current key, permanent key] pairs copied while "Same as current address" is ticked. */
export const SAME_ADDRESS_PAIRS = JOINING_SECTIONS.flatMap((s) => s.fields)
  .filter(([, , opt]) => opt?.sameAs).map(([key, , opt]) => [opt.sameAs, key]);

/** Every field with a label unique across the form (for Excel headers). */
export const JOINING_EXPORT_FIELDS = (() => {
  const all = JOINING_SECTIONS.flatMap((s) => s.fields.map(([key, label]) => ({ key, label, section: s.title })));
  const seen = {};
  all.forEach((f) => { seen[f.label] = (seen[f.label] || 0) + 1; });
  return all.map((f) => [f.key, seen[f.label] > 1 ? `${f.section} - ${f.label}` : f.label]);
})();

/**
 * Required or HR-needed fields the joiner left empty (fields hidden by
 * showIf don't count): [{ section, key, label, required }].
 */
export function missingFields(details) {
  const d = details || {};
  const out = [];
  JOINING_SECTIONS.forEach((section) => section.fields.forEach(([key, label, opt = {}]) => {
    if (!opt.required && !opt.needed) return;
    if (opt.showIf && !opt.showIf(d)) return;
    if (String(d[key] ?? '').trim()) return;
    out.push({ section: section.title, key, label, required: !!opt.required });
  }));
  return out;
}

/** "ID and bank: Bank name, IFSC code; Contact: Mobile number" */
export function missingSummary(list) {
  const bySection = new Map();
  list.forEach((m) => bySection.set(m.section, [...(bySection.get(m.section) || []), m.label]));
  return [...bySection].map(([section, labels]) => `${section}: ${labels.join(', ')}`).join('; ');
}
