import type { Q } from './db.js'
import { DEFAULT_PARAMS, DEFAULT_EFFECTIVE_FROM, DEFAULT_NOTE } from './statutory.js'

const ONBOARDING = [
  { title: 'Contract signed and filed', owner: 'hr', due_days: 0 }, { title: 'ID, KRA PIN, NSSF and SHA numbers collected', owner: 'hr', due_days: 3 }, { title: 'Bank details collected', owner: 'hr', due_days: 3 },
  { title: 'Laptop, phone and equipment issued', owner: 'it', due_days: 0 }, { title: 'Email and system accounts created', owner: 'it', due_days: 0 }, { title: 'Desk, access card and keys', owner: 'manager', due_days: 0 },
  { title: 'Welcome meeting and team introductions', owner: 'manager', due_days: 1 }, { title: 'Agree first 30-day objectives', owner: 'manager', due_days: 14 }, { title: 'Read and acknowledge company policies', owner: 'employee', due_days: 7 }, { title: 'Added to payroll', owner: 'finance', due_days: 7 }]
const OFFBOARDING = [
  { title: 'Resignation or termination letter filed', owner: 'hr', due_days: 0 }, { title: 'Handover notes agreed', owner: 'manager', due_days: -7 }, { title: 'Company equipment returned', owner: 'it', due_days: 0 }, { title: 'Email and system access removed', owner: 'it', due_days: 0 },
  { title: 'Exit interview held', owner: 'hr', due_days: -2 }, { title: 'Final pay and leave balance prepared', owner: 'finance', due_days: 0 }, { title: 'Certificate of service issued', owner: 'hr', due_days: 7 }]
const LEAVE = [
  // name, days/year, accrual, carry over, paid, basis, doc after days, gender, notice, allow negative
  ['Annual leave', 21, 'monthly', 10, true, 'working', null, null, 3, false], ['Sick leave', 14, 'annual', 0, true, 'working', 2, null, 0, false], ['Maternity leave', 90, 'annual', 0, true, 'calendar', null, 'female', 14, false],
  ['Paternity leave', 14, 'annual', 0, true, 'calendar', null, 'male', 7, false], ['Compassionate leave', 4, 'annual', 0, true, 'working', null, null, 0, false], ['Study leave', 0, 'annual', 0, false, 'working', null, null, 14, true], ['Unpaid leave', 0, 'annual', 0, false, 'working', null, null, 3, true]] as const
const PAY = [['House allowance', 'earning', true, null], ['Transport allowance', 'earning', true, null], ['Commission', 'earning', true, null], ['Bonus', 'earning', true, null], ['Expense reimbursement', 'earning', false, null],
  ['SACCO loan repayment', 'deduction', false, null], ['Salary advance recovery', 'deduction', false, null], ['Insurance premium', 'deduction', false, 'insurance_premium'], ['Other deduction', 'deduction', false, null]] as const
const HOLIDAYS = (y: number) => [[`${y}-01-01`, "New Year's Day"], [`${y}-05-01`, 'Labour Day'], [`${y}-06-01`, 'Madaraka Day'], [`${y}-10-20`, 'Mashujaa Day'], [`${y}-12-12`, 'Jamhuri Day'], [`${y}-12-25`, 'Christmas Day'], [`${y}-12-26`, 'Boxing Day']]

/** What a new employer starts with. All of it can be changed. These are starting points: confirm leave days and holidays against your contracts and the Employment Act. */
export async function seedDefaults(c: Q, accountId: string) {
  for (const l of LEAVE) await c.query('INSERT INTO leave_types(account_id,name,days_per_year,accrual,carry_over_max,paid,day_basis,requires_document_after,gender,min_notice_days,allow_negative) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING', [accountId, ...l])
  for (const p of PAY) await c.query('INSERT INTO pay_items(account_id,name,kind,taxable,special) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [accountId, ...p])
  await c.query("INSERT INTO checklist_templates(account_id,kind,items) VALUES($1,'onboarding',$2),($1,'offboarding',$3) ON CONFLICT DO NOTHING", [accountId, JSON.stringify(ONBOARDING), JSON.stringify(OFFBOARDING)])
  await c.query("INSERT INTO shifts(account_id,name,start_time,end_time,grace_minutes,break_minutes) VALUES($1,'Office hours','08:00','17:00',10,60) ON CONFLICT DO NOTHING", [accountId])
  await c.query('INSERT INTO statutory_tables(account_id,effective_from,params,note) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [accountId, DEFAULT_EFFECTIVE_FROM, JSON.stringify(DEFAULT_PARAMS), DEFAULT_NOTE])
  const y = new Date().getUTCFullYear(); for (const yr of [y, y + 1]) for (const [d, n] of HOLIDAYS(yr)) await c.query('INSERT INTO holidays(account_id,on_date,name) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [accountId, d, n])
}
