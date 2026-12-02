// Built-in skill dictionary for the ATS resume screener.
//
// Each entry is one skill HR can ask for, with the other ways a resume may
// write it. When HR types "Excel" as a requirement, a resume that says
// "MS-Excel", "Advanced Excel" or "VLOOKUP" still counts. Anything HR types
// that is not in this list is matched as written (see atsEngine.resolveTerm).
//
// Aliases are written lower-case; a space inside an alias also matches a
// hyphen, dot or no space at all ("ms excel" = "ms-excel" = "msexcel").
// Very short or common-English names (C, R, Go) are written as longer
// phrases on purpose so ordinary words never count as a skill.

export const SKILL_LIBRARY = [
  // ── Accounts & finance ────────────────────────────────────────────────
  { name: 'Tally', group: 'Accounts', aliases: ['tally', 'tally erp', 'tally erp 9', 'tally prime', 'tally.erp'] },
  { name: 'Busy Accounting', group: 'Accounts', aliases: ['busy accounting', 'busy software', 'busy win'] },
  { name: 'Marg ERP', group: 'Accounts', aliases: ['marg erp', 'marg software'] },
  { name: 'Zoho Books', group: 'Accounts', aliases: ['zoho books'] },
  { name: 'QuickBooks', group: 'Accounts', aliases: ['quickbooks', 'quick books'] },
  { name: 'GST', group: 'Accounts', aliases: ['gst', 'goods and services tax', 'gstr', 'gstr 1', 'gstr 3b', 'gst return', 'gst filing'] },
  { name: 'TDS', group: 'Accounts', aliases: ['tds', 'tax deducted at source', 'tds return'] },
  { name: 'Income Tax', group: 'Accounts', aliases: ['income tax', 'itr filing', 'itr', 'income tax return'] },
  { name: 'Bank Reconciliation', group: 'Accounts', aliases: ['bank reconciliation', 'bank reco', 'brs'] },
  { name: 'Accounts Payable', group: 'Accounts', aliases: ['accounts payable', 'vendor payments', 'creditors management'] },
  { name: 'Accounts Receivable', group: 'Accounts', aliases: ['accounts receivable', 'debtors management', 'receivables', 'payment collection'] },
  { name: 'Bookkeeping', group: 'Accounts', aliases: ['bookkeeping', 'book keeping', 'journal entries', 'ledger posting', 'voucher entry'] },
  { name: 'Finalisation of Accounts', group: 'Accounts', aliases: ['finalisation of accounts', 'finalization of accounts', 'balance sheet', 'profit and loss', 'p&l'] },
  { name: 'Audit', group: 'Accounts', aliases: ['audit', 'internal audit', 'statutory audit', 'stock audit', 'auditing'] },
  { name: 'MIS Reporting', group: 'Accounts', aliases: ['mis', 'mis report', 'mis reporting', 'management information system'] },
  { name: 'Costing', group: 'Accounts', aliases: ['costing', 'cost accounting', 'cost control'] },
  { name: 'Budgeting', group: 'Accounts', aliases: ['budgeting', 'budget planning', 'forecasting'] },
  { name: 'Cash Handling', group: 'Accounts', aliases: ['cash handling', 'cash management', 'cashier', 'petty cash', 'cash counter'] },
  { name: 'Inventory Management', group: 'Operations', aliases: ['inventory management', 'inventory control', 'stock management', 'stock maintenance', 'inventory'] },

  // ── Office & admin ────────────────────────────────────────────────────
  { name: 'MS Excel', group: 'Office', aliases: ['excel', 'ms excel', 'microsoft excel', 'advanced excel', 'vlookup', 'hlookup', 'xlookup', 'pivot table', 'pivot tables', 'spreadsheets'] },
  { name: 'MS Word', group: 'Office', aliases: ['ms word', 'microsoft word'] },
  { name: 'MS PowerPoint', group: 'Office', aliases: ['powerpoint', 'ms powerpoint', 'power point'] },
  { name: 'MS Office', group: 'Office', aliases: ['ms office', 'microsoft office', 'office 365', 'microsoft 365'] },
  { name: 'Google Sheets', group: 'Office', aliases: ['google sheets', 'google sheet', 'g sheets'] },
  { name: 'Typing', group: 'Office', aliases: ['typing', 'typing speed', 'wpm', 'data entry', 'hindi typing', 'english typing'] },
  { name: 'Back Office', group: 'Office', aliases: ['back office', 'backoffice'] },
  { name: 'Front Office', group: 'Office', aliases: ['front office', 'front desk', 'receptionist', 'reception'] },
  { name: 'Documentation', group: 'Office', aliases: ['documentation', 'record keeping', 'filing', 'document management'] },
  { name: 'Email Correspondence', group: 'Office', aliases: ['email correspondence', 'email drafting', 'business correspondence', 'email writing'] },

  // ── HR ────────────────────────────────────────────────────────────────
  { name: 'Recruitment', group: 'HR', aliases: ['recruitment', 'recruiting', 'talent acquisition', 'hiring', 'sourcing', 'screening'] },
  { name: 'Payroll', group: 'HR', aliases: ['payroll', 'payroll processing', 'salary processing', 'salary preparation'] },
  { name: 'PF / ESIC Compliance', group: 'HR', aliases: ['pf', 'esic', 'esi', 'epf', 'provident fund', 'statutory compliance', 'labour law', 'labor law'] },
  { name: 'Onboarding', group: 'HR', aliases: ['onboarding', 'induction', 'joining formalities'] },
  { name: 'Employee Engagement', group: 'HR', aliases: ['employee engagement', 'employee relations', 'grievance handling'] },
  { name: 'Performance Management', group: 'HR', aliases: ['performance management', 'appraisal', 'kra', 'kpi'] },
  { name: 'HRMS', group: 'HR', aliases: ['hrms', 'hris', 'hr software', 'greythr', 'keka', 'zoho people'] },
  { name: 'Attendance Management', group: 'HR', aliases: ['attendance management', 'time office', 'biometric attendance', 'leave management'] },

  // ── Sales, retail & customer ──────────────────────────────────────────
  { name: 'Sales', group: 'Sales', aliases: ['sales', 'selling', 'sales executive', 'business development', 'b2b sales', 'b2c sales'] },
  { name: 'Retail Sales', group: 'Sales', aliases: ['retail sales', 'retail', 'showroom sales', 'counter sales', 'store sales', 'floor sales'] },
  { name: 'Customer Handling', group: 'Sales', aliases: ['customer handling', 'customer service', 'customer support', 'customer care', 'client handling', 'customer relationship', 'customer satisfaction', 'handling customers'] },
  { name: 'CRM', group: 'Sales', aliases: ['crm', 'salesforce', 'zoho crm', 'hubspot', 'customer relationship management'] },
  { name: 'Billing', group: 'Sales', aliases: ['billing', 'invoicing', 'invoice', 'pos', 'point of sale', 'billing software'] },
  { name: 'Lead Generation', group: 'Sales', aliases: ['lead generation', 'cold calling', 'telecalling', 'tele calling', 'telesales', 'prospecting'] },
  { name: 'Negotiation', group: 'Sales', aliases: ['negotiation', 'negotiating', 'deal closing', 'closing deals'] },
  { name: 'Visual Merchandising', group: 'Sales', aliases: ['visual merchandising', 'merchandising', 'display management', 'window display'] },
  { name: 'Store Management', group: 'Sales', aliases: ['store management', 'store manager', 'showroom management', 'outlet management', 'branch management'] },
  { name: 'Target Achievement', group: 'Sales', aliases: ['target achievement', 'achieving targets', 'sales targets', 'achieved targets'] },

  // ── Jewellery trade ───────────────────────────────────────────────────
  { name: 'Jewellery', group: 'Jewellery', aliases: ['jewellery', 'jewelry', 'jeweller', 'jeweler', 'ornaments'] },
  { name: 'Gold Knowledge', group: 'Jewellery', aliases: ['gold', 'karat', 'carat', '22k', '18k', 'hallmark', 'hallmarking', 'bis hallmark', 'purity testing'] },
  { name: 'Diamond Knowledge', group: 'Jewellery', aliases: ['diamond', 'diamonds', 'diamond grading', '4cs', '4 cs', 'solitaire', 'gia'] },
  { name: 'Gemstones', group: 'Jewellery', aliases: ['gemstone', 'gemstones', 'gemology', 'gemmology', 'precious stones', 'kundan', 'polki', 'meenakari'] },
  { name: 'Silver', group: 'Jewellery', aliases: ['silver', 'silverware', 'silver jewellery'] },
  { name: 'Jewellery Manufacturing', group: 'Jewellery', aliases: ['jewellery manufacturing', 'jewelry manufacturing', 'casting', 'stone setting', 'polishing', 'filing work', 'wax setting', 'cad jewellery', 'jewellery cad', 'matrix cad', 'rhino 3d'] },
  { name: 'Karigar Work', group: 'Jewellery', aliases: ['karigar', 'karigari', 'goldsmith', 'artisan'] },

  // ── Factory, production & quality ────────────────────────────────────
  { name: 'Production', group: 'Factory', aliases: ['production', 'manufacturing', 'shop floor', 'assembly line', 'production planning'] },
  { name: 'Quality Control', group: 'Factory', aliases: ['quality control', 'quality check', 'qc', 'qa', 'quality assurance', 'inspection'] },
  { name: 'Machine Operation', group: 'Factory', aliases: ['machine operator', 'machine operation', 'operating machines', 'cnc', 'vmc', 'lathe', 'press machine'] },
  { name: 'Maintenance', group: 'Factory', aliases: ['maintenance', 'preventive maintenance', 'breakdown maintenance', 'machine maintenance'] },
  { name: 'Electrician', group: 'Factory', aliases: ['electrician', 'electrical wiring', 'electrical maintenance', 'wireman'] },
  { name: 'Welding', group: 'Factory', aliases: ['welding', 'welder', 'arc welding', 'mig welding', 'tig welding'] },
  { name: 'Packing', group: 'Factory', aliases: ['packing', 'packaging', 'dispatch', 'packer'] },
  { name: '5S / Lean', group: 'Factory', aliases: ['5s', 'lean manufacturing', 'kaizen', 'six sigma', 'tpm'] },
  { name: 'Safety', group: 'Factory', aliases: ['safety', 'ehs', 'hse', 'fire safety', 'first aid'] },
  { name: 'Store Keeping', group: 'Factory', aliases: ['store keeping', 'storekeeper', 'store keeper', 'grn', 'material handling', 'warehouse'] },
  { name: 'Logistics', group: 'Factory', aliases: ['logistics', 'supply chain', 'procurement', 'purchase', 'purchasing', 'vendor management', 'sourcing materials'] },
  { name: 'SAP', group: 'Factory', aliases: ['sap', 'sap mm', 'sap fico', 'sap sd', 'sap pp', 'sap hana', 's/4hana', 's4 hana'] },
  { name: 'ERP', group: 'Factory', aliases: ['erp', 'oracle erp', 'microsoft dynamics', 'navision'] },
  { name: 'AutoCAD', group: 'Factory', aliases: ['autocad', 'auto cad', 'solidworks', 'catia', 'creo'] },

  // ── Driving & field ───────────────────────────────────────────────────
  { name: 'Driving Licence', group: 'Field', aliases: ['driving licence', 'driving license', 'dl', 'lmv', 'hmv', 'two wheeler licence', 'two wheeler license'] },
  { name: 'Field Work', group: 'Field', aliases: ['field work', 'field sales', 'field executive', 'market visit', 'route planning'] },
  { name: 'Security', group: 'Field', aliases: ['security guard', 'security supervisor', 'cctv monitoring', 'cctv', 'surveillance'] },
  { name: 'Housekeeping', group: 'Field', aliases: ['housekeeping', 'house keeping', 'cleaning'] },

  // ── Marketing & design ────────────────────────────────────────────────
  { name: 'Digital Marketing', group: 'Marketing', aliases: ['digital marketing', 'online marketing', 'performance marketing'] },
  { name: 'Social Media', group: 'Marketing', aliases: ['social media', 'social media marketing', 'smm', 'instagram', 'facebook ads', 'meta ads', 'content creation'] },
  { name: 'SEO', group: 'Marketing', aliases: ['seo', 'search engine optimization', 'search engine optimisation'] },
  { name: 'Google Ads', group: 'Marketing', aliases: ['google ads', 'google adwords', 'adwords', 'ppc', 'sem'] },
  { name: 'Content Writing', group: 'Marketing', aliases: ['content writing', 'copywriting', 'copy writing', 'blogging'] },
  { name: 'Photoshop', group: 'Design', aliases: ['photoshop', 'adobe photoshop'] },
  { name: 'Illustrator', group: 'Design', aliases: ['illustrator', 'adobe illustrator'] },
  { name: 'CorelDRAW', group: 'Design', aliases: ['coreldraw', 'corel draw', 'corel'] },
  { name: 'Canva', group: 'Design', aliases: ['canva'] },
  { name: 'Video Editing', group: 'Design', aliases: ['video editing', 'premiere pro', 'after effects', 'final cut', 'davinci resolve'] },
  { name: 'Photography', group: 'Design', aliases: ['photography', 'product photography', 'photographer'] },
  { name: 'Figma', group: 'Design', aliases: ['figma', 'adobe xd', 'ui design', 'ux design', 'ui/ux'] },

  // ── IT & software ─────────────────────────────────────────────────────
  { name: 'JavaScript', group: 'IT', aliases: ['javascript', 'java script', 'js', 'es6', 'ecmascript'] },
  { name: 'TypeScript', group: 'IT', aliases: ['typescript', 'type script'] },
  { name: 'React', group: 'IT', aliases: ['react', 'reactjs', 'react js', 'react.js', 'react native'] },
  { name: 'Angular', group: 'IT', aliases: ['angular', 'angularjs', 'angular js'] },
  { name: 'Vue', group: 'IT', aliases: ['vue', 'vuejs', 'vue js', 'vue.js', 'nuxt'] },
  { name: 'Node.js', group: 'IT', aliases: ['node', 'nodejs', 'node js', 'node.js', 'expressjs', 'express.js'] },
  { name: 'Python', group: 'IT', aliases: ['python', 'django', 'flask', 'fastapi', 'pandas'] },
  { name: 'Java', group: 'IT', aliases: ['java', 'spring boot', 'springboot', 'j2ee', 'hibernate'] },
  { name: 'PHP', group: 'IT', aliases: ['php', 'laravel', 'codeigniter', 'wordpress'] },
  { name: 'C#/.NET', group: 'IT', aliases: ['c#', '.net', 'dotnet', 'asp.net', 'dot net'] },
  { name: 'C/C++', group: 'IT', aliases: ['c++', 'cpp', 'c programming', 'c language'] },
  { name: 'Go', group: 'IT', aliases: ['golang', 'go lang', 'go programming'] },
  { name: 'Flutter', group: 'IT', aliases: ['flutter', 'dart'] },
  { name: 'Android', group: 'IT', aliases: ['android', 'kotlin', 'android studio'] },
  { name: 'iOS', group: 'IT', aliases: ['ios', 'swift', 'swiftui', 'xcode'] },
  { name: 'HTML/CSS', group: 'IT', aliases: ['html', 'html5', 'css', 'css3', 'tailwind', 'bootstrap', 'sass'] },
  { name: 'SQL', group: 'IT', aliases: ['sql', 'mysql', 'postgresql', 'postgres', 'sql server', 'mssql', 'oracle sql', 'pl/sql', 'plsql', 'sqlite'] },
  { name: 'MongoDB', group: 'IT', aliases: ['mongodb', 'mongo db', 'mongoose', 'nosql'] },
  { name: 'Supabase / Firebase', group: 'IT', aliases: ['supabase', 'firebase', 'firestore'] },
  { name: 'AWS', group: 'IT', aliases: ['aws', 'amazon web services', 'ec2', 's3', 'lambda'] },
  { name: 'Azure', group: 'IT', aliases: ['azure', 'microsoft azure'] },
  { name: 'Google Cloud', group: 'IT', aliases: ['gcp', 'google cloud'] },
  { name: 'Docker', group: 'IT', aliases: ['docker', 'kubernetes', 'k8s', 'containers'] },
  { name: 'Git', group: 'IT', aliases: ['git', 'github', 'gitlab', 'bitbucket', 'version control'] },
  { name: 'REST APIs', group: 'IT', aliases: ['rest api', 'rest apis', 'restful', 'api development', 'graphql'] },
  { name: 'Testing', group: 'IT', aliases: ['software testing', 'manual testing', 'automation testing', 'selenium', 'jest', 'cypress', 'playwright', 'qa testing'] },
  { name: 'Power BI', group: 'IT', aliases: ['power bi', 'powerbi', 'tableau', 'looker', 'data visualization', 'data visualisation'] },
  { name: 'Data Analysis', group: 'IT', aliases: ['data analysis', 'data analytics', 'data analyst', 'analytics'] },
  { name: 'Machine Learning', group: 'IT', aliases: ['machine learning', 'deep learning', 'tensorflow', 'pytorch', 'scikit learn', 'nlp', 'artificial intelligence'] },
  { name: 'Networking', group: 'IT', aliases: ['networking', 'lan', 'wan', 'ccna', 'tcp/ip', 'router configuration', 'firewall'] },
  { name: 'Hardware Support', group: 'IT', aliases: ['hardware', 'desktop support', 'it support', 'technical support', 'troubleshooting', 'system administration', 'system admin'] },
  { name: 'Linux', group: 'IT', aliases: ['linux', 'ubuntu', 'unix', 'shell scripting', 'bash'] },

  // ── Soft skills ───────────────────────────────────────────────────────
  { name: 'Communication', group: 'Soft skills', aliases: ['communication', 'communication skills', 'verbal communication', 'written communication', 'presentation skills'] },
  { name: 'Team Leadership', group: 'Soft skills', aliases: ['team leadership', 'team lead', 'team leader', 'team management', 'leading a team', 'managed a team', 'supervision', 'supervisor'] },
  { name: 'Teamwork', group: 'Soft skills', aliases: ['teamwork', 'team work', 'team player'] },
  { name: 'Problem Solving', group: 'Soft skills', aliases: ['problem solving', 'problem-solving', 'analytical skills', 'critical thinking'] },
  { name: 'Time Management', group: 'Soft skills', aliases: ['time management', 'multitasking', 'multi tasking', 'punctual'] },

  // ── Languages ─────────────────────────────────────────────────────────
  { name: 'English', group: 'Language', aliases: ['english', 'fluent english', 'spoken english'] },
  { name: 'Hindi', group: 'Language', aliases: ['hindi'] },
  { name: 'Marwari / Rajasthani', group: 'Language', aliases: ['marwari', 'rajasthani'] },
  { name: 'Gujarati', group: 'Language', aliases: ['gujarati'] },
  { name: 'Marathi', group: 'Language', aliases: ['marathi'] },
  { name: 'Punjabi', group: 'Language', aliases: ['punjabi'] },
  { name: 'Bengali', group: 'Language', aliases: ['bengali', 'bangla'] },
  { name: 'Tamil', group: 'Language', aliases: ['tamil'] },
  { name: 'Telugu', group: 'Language', aliases: ['telugu'] },
  { name: 'Kannada', group: 'Language', aliases: ['kannada'] },
];

/** Skill names, sorted, for the chip input's suggestions. */
export const SKILL_NAMES = SKILL_LIBRARY.map((s) => s.name).sort((a, b) => a.localeCompare(b));
