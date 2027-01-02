# PeopleOS by OnyxTech

HR, leave, attendance and **payroll preparation** for employers in Kenya. One product, one login per person, each person sees only what their role allows.

**Read the first section before you pay anyone with it.**

## Important: what payroll does and does not do
PeopleOS **prepares** pay: basic pay, allowances, overtime, unpaid leave, PAYE, NSSF, SHIF and the Affordable Housing Levy, with payslips and working schedules. It **does not pay anyone** and **does not send anything to KRA, NSSF or SHA**. You use the schedules to fill the bank payment and the returns yourself.
- The rates are **editable, dated tables** (Payroll > Statutory rates). The starting table was entered from published 2026 guidance (PAYE bands and personal relief, NSSF at 6% on pay between 9,000 and 108,000, SHIF 2.75% with a 300 minimum, housing levy 1.5% each, NITA 50). **Rates change by law. Have your accountant confirm them, and check the first month's results line by line, before you pay staff.** One published source disagreed on whether SHIF is taken off before PAYE; most say it is, and that is what the starting table does. It is a setting your accountant can change.
- The maths is tested against published worked examples (for example a salary of 100,000 gives PAYE 19,308.35 and net pay 70,441.65), but I could not test it against KRA's own systems.
- Leave days, public holidays and overtime rules are **starting points**, not legal advice. Confirm them against your contracts and the Employment Act.

## What it does
- **People**: employee records, reporting lines, departments, job titles, locations, contracts (with alerts before they end), probation, equipment issued, history of every change (including pay changes with a reason), formal conduct records, files.
- **Privacy built in**: salary is seen only by HR, payroll, finance, the administrator and the person themself. National ID, KRA PIN, NSSF, SHA and bank account numbers and health notes are stored **encrypted** and shown only when someone asks, and **each lookup is logged**. A manager sees only their own team (through all levels), never pay or ID numbers. Colleagues cannot see each other's files.
- **Leave**: leave types (annual, sick, maternity, paternity and so on), balances that build up month by month, carry-over, working-day counting that skips weekends and public holidays, notice rules, documents (for example a medical note), approval by the manager (nobody approves their own leave), balances that move only when leave is approved, a "who is away" calendar that hides the reason from colleagues.
- **Attendance**: clock in and out on the web (**only the time is recorded, never the place**), shifts and lateness, forgotten clock-outs, corrections that a manager approves, import from a clock machine's spreadsheet, overtime claims and approval.
- **Payroll**: monthly cycle with **two people**: one prepares, a different one approves. Approval releases payslips to employees (PDF). Reopen with a reason, mark paid with a reference, bank and statutory working schedules as spreadsheets (each download is logged).
- **Joining and leaving**: checklists with tasks for HR, the manager, IT, finance and the employee. Only the owner of a task can tick it off. On the last day the login is switched off.
- **Connected to TechDesk** (our IT helpdesk product): each new starter and each leaver becomes a ticket in TechDesk listing what IT must do, owned by the person's manager. When IT resolves the ticket, PeopleOS ticks the IT tasks off by itself (and reopens them if the ticket is reopened). If TechDesk is not connected or cannot be reached, your IT contact is emailed instead, and HR can send the ticket again later. See "Connect TechDesk" below.
- **Hiring**: vacancies, applicants through their stages, interviews with feedback, an accepted offer becomes an employee with the joining checklist.
- **Performance**: review cycles (self-review, then the manager's assessment), objectives with progress, feedback, skills, training, development plans.
- **Self-service**: payslips, leave, attendance, contact details (changed at once), bank and ID changes (**checked by HR first**, so nobody with a stolen password can redirect a salary), letters (employment, salary, reference) as PDFs, policies with acknowledgement, "see my data" download.
- **Data Protection Act, 2019**: employees can ask to see, correct or erase their data; employment records are kept for a period you set (default 5 years) and then can be erased (pay records stay without the name).
- Subscription by number of employees with a free trial, a sample company to explore, a platform console for you, two-step sign-in, phone notifications, install on a phone like an app.

## What it does NOT do (so you are not surprised)
- It does not pay salaries or file returns (see above). No **KRA iTax, NSSF or SHA portal** connection, and no **eTIMS**.
- No **biometric** or **location** tracking (deliberately: no monitoring of employees).
- No Kenyan **payroll for other countries**, no pension schemes beyond NSSF, no benefits-in-kind tax, no tax on car or housing benefits.
- Night shifts that cross midnight are not supported. Half-day leave is not supported.
- Applicant CVs can be attached as files, but there is no public careers page.

## Run it on your computer
1. Install Node.js 20 or newer and PostgreSQL.
2. Copy `.env.example` to `server/.env` and fill in `DATABASE_URL`, `JWT_SECRET`, `ENCRYPTION_KEY` (two different long random strings) and `APP_URL=http://localhost:4000`.
3. From this folder: `npm run build` then `npm start`. Open http://localhost:4000 and register. Tick "a demo company" to explore sample data.
4. To make yourself the platform owner (see all accounts, prices): `npm run platform-admin -- you@example.com "a long password"`.

## Put it online (Render + Neon, low cost)
Use a Neon PostgreSQL database (free tier is fine to start) and a Render web service: build command `npm run build`, start command `npm start`, and set the environment variables from `.env.example` (never commit them). Set `APP_URL` to your public https address. For email use Brevo or Resend (Render's free tier blocks SMTP). Use **Cloudinary** (or S3) for files, otherwise files live on the server's disk, which free hosting wipes on restart (the Settings page warns you). **Free hosting is fine for pilots; for an employer's real payroll use a paid plan with backups.**

## Connect TechDesk (optional)
1. In TechDesk (the latest version) open **Connections**, make a key named PeopleOS and copy it.
2. In PeopleOS open Settings, **TechDesk**, paste your TechDesk's public https address and the key, press Save, then **Test the connection**.
3. Set `APP_URL` on the PeopleOS server to its own public https address. Without it the tickets are still created but TechDesk cannot tell PeopleOS when they are resolved, so IT tasks must be ticked by hand (the screen tells you).
4. Add a test employee and check that the ticket appears in TechDesk. The key is stored encrypted here.

## First steps for a new company (in the app)
1. Company setup: add departments, job titles, check the leave types and holidays (add Good Friday, Easter Monday and Idd-ul-Fitr for the year).
2. Settings: company name for payslips, your KRA PIN, the IT contact email, the time zone.
3. People: add everyone (or hire from Hiring). Give each person a login from their record.
4. Payroll > Statutory rates: **have your accountant check them.** Add each person's recurring allowances and deductions (open them in People > Pay).
5. Payroll > Months: open the month, add one-off items, press "Work out the pay", review every line and its notes, and have a second person approve.

## Tests (what was actually verified)
`npm test` runs **31 automated tests** against a real PostgreSQL, and `npm run smoke` boots the built app (7 checks pass). They cover: the payroll maths against published worked examples; who may see which employee and which fields; encrypted ID and bank numbers and the logged lookups; pay changes; probation and leaving (login switched off, rehire); leave (monthly build-up, working days, holidays, notice, balances, approval by the right person only, documents, calendar privacy, carry-over); attendance (lateness, forgotten clock-outs, corrections, overtime); joining and leaving checklists; hiring through to an employee; conduct records and files; a full payroll month (allowances, overtime, unpaid leave, a joiner part-way through the month, negative pay blocked, a second person must approve, payslips only after approval, working schedules, reopening, paid); editable statutory rates; performance reviews; self-service (changes checked by HR, letters, policies); privacy requests, data download and erasure; dashboards, reports and downloads by role; the demo company, plan limits and an expired subscription; phone notifications; the TechDesk connection (tickets for starters, leavers and hires, ticking off when IT resolves, reopening, fallback email and resend, another company's secret refused), and the real screens opened and used in a browser-like environment. **In addition, the real TechDesk and the real PeopleOS were run against each other once** (11 checks: key, connection test, a starter's ticket with the right requester and only IT's tasks, resolving it ticked the tasks off, reopening reopened them, a leaver's ticket, no duplicates). Bugs these tests found and fixed while building: files shared "with employees" were visible to colleagues; leave booked for next year used the wrong year; and dates near midnight were off by a day for Nairobi.

## NOT verified (you must check these yourself)
- **Payroll against the real rules**: the maths matches published examples, not KRA's systems. Check the first month by hand.
- The TechDesk connection **over the internet**: it was verified with both systems on one computer; between deployed servers both need public https addresses (see above).
- Real email delivery (Brevo/Resend/SMTP), real Cloudinary storage, real M-Pesa for subscriptions, phone notifications on real phones (iPhones need the app added to the Home Screen first), and the Render and Neon deployment: all tested against stand-ins only. The README of each tool lists how to check yours.
- How the screens look on real phones, and how the payslip and letter PDFs look when opened (their contents are tested, not their layout).
- Legal wording (privacy notice, letters, leave defaults) is yours to confirm with a lawyer.

## Security notes
- Passwords are hashed; sessions can be revoked; optional two-step sign-in; rate limits on sign-in; secure headers.
- Every query is scoped to one employer, and every record is also checked against the person's role and reporting line on the server (not just hidden in the screen).
- Identity numbers, bank accounts and health notes are encrypted at rest with `ENCRYPTION_KEY`. **If you lose that key they cannot be read again.**
- The activity log records pay changes, approvals, exports, and every lookup of a sensitive number.
