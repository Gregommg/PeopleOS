import type { Q } from './db.js'
import { nextEmployeeNo, startChecklist } from './employees.js'
import { encrypt } from './secrets.js'
import { accrueLeave, countLeaveDays } from './leave.js'
import { computePeriod } from './payroll.js'

const ymd = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10)
const weekdayBack = (n: number) => { const d = new Date(); let c = 0; while (c < n) { d.setUTCDate(d.getUTCDate() - 1); if (d.getUTCDay() >= 1 && d.getUTCDay() <= 5) c++ } return d.toISOString().slice(0, 10) }

/** A labelled sample company so a new customer can explore. Everything carries "(Demo)". */
export async function seedDemo(c: Q, accountId: string, userId: string) {
  const dept: Record<string, string> = {}, pos: Record<string, string> = {}
  for (const n of ['Management', 'Operations', 'Finance', 'Sales']) dept[n] = (await c.query('INSERT INTO departments(account_id,name) VALUES($1,$2) RETURNING id', [accountId, n])).rows[0].id
  for (const [t, g] of [['General Manager', 'M1'], ['Operations Manager', 'M2'], ['Finance Officer', 'P3'], ['Sales Executive', 'P3'], ['Driver', 'S1'], ['Accountant', 'P2']]) pos[t] = (await c.query('INSERT INTO positions(account_id,title,grade) VALUES($1,$2,$3) RETURNING id', [accountId, t, g])).rows[0].id
  const loc = (await c.query("INSERT INTO locations(account_id,name,address) VALUES($1,'Nairobi office','Langata Road') RETURNING id", [accountId])).rows[0].id
  const shift = (await c.query('SELECT id FROM shifts WHERE account_id=$1 LIMIT 1', [accountId])).rows[0].id
  const admin = (await c.query('SELECT name,email FROM users WHERE id=$1', [userId])).rows[0]
  const make = async (first: string, last: string, gender: string, dept_: string, title: string, salary: number, manager: string | null, hireDaysAgo: number, extra: Record<string, any> = {}) => {
    const no = await nextEmployeeNo(c, accountId), hire = ymd(-hireDaysAgo)
    const e = (await c.query(`INSERT INTO employees(account_id,employee_no,first_name,last_name,work_email,phone,gender,dob,department_id,position_id,location_id,manager_id,shift_id,employment_type,status,hire_date,base_salary,bank_name,bank_account_enc,bank_last4,kra_pin_enc,nssf_no_enc,sha_no_enc,national_id_enc,national_id_last3)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'permanent','active',$14,$15,'Demo Bank',$16,'1234',$17,$18,$19,$20,'789') RETURNING id`, [accountId, no, first, last, extra.email ?? null, `07000000${String(Math.floor(Math.random() * 90) + 10)}`, gender, extra.dob ?? '1990-06-15', dept[dept_], pos[title], loc, manager, shift, hire, salary, encrypt('0011223344'), encrypt('A00' + no.slice(-3) + 'Z'), encrypt('NSSF' + no.slice(-3)), encrypt('SHA' + no.slice(-3)), encrypt('3' + no.slice(-4) + '789')])).rows[0]
    await c.query("INSERT INTO employment_events(account_id,employee_id,kind,effective_date,detail,created_by) VALUES($1,$2,'hire',$3,$4,$5)", [accountId, e.id, hire, JSON.stringify({ salary, type: 'permanent' }), userId]); return e.id as string
  }
  const gm = await make(admin.name.split(' ')[0], (admin.name.split(' ').slice(1).join(' ') || 'Owner') + ' (Demo)', 'female', 'Management', 'General Manager', 250000, null, 900, { email: admin.email })
  await c.query('UPDATE users SET employee_id=$2 WHERE id=$1', [userId, gm])
  const ops = await make('Peter', 'Otieno (Demo)', 'male', 'Operations', 'Operations Manager', 150000, gm, 700)
  const fin = await make('Amina', 'Hassan (Demo)', 'female', 'Finance', 'Accountant', 110000, gm, 500), fo = await make('Brian', 'Kiprop (Demo)', 'male', 'Finance', 'Finance Officer', 70000, fin, 300)
  const sm = await make('Cynthia', 'Wanjiru (Demo)', 'female', 'Sales', 'Sales Executive', 85000, gm, 400), s2 = await make('David', 'Mutua (Demo)', 'male', 'Sales', 'Sales Executive', 65000, sm, 200)
  const d1 = await make('Esther', 'Njeri (Demo)', 'female', 'Operations', 'Driver', 45000, ops, 800), d2 = await make('Farouk', 'Ali (Demo)', 'male', 'Operations', 'Driver', 42000, ops, 120), d3 = await make('Grace', 'Achieng (Demo)', 'female', 'Operations', 'Driver', 40000, ops, 60)
  await c.query("UPDATE employees SET status='probation',probation_end=current_date+25 WHERE id=$1", [d3])
  await c.query("UPDATE departments SET head_employee_id=$2 WHERE account_id=$1 AND name='Operations'", [accountId, ops]); await c.query("INSERT INTO contracts(account_id,employee_id,kind,start_date,end_date,created_by) VALUES($1,$2,'fixed_term',$3,$4,$5)", [accountId, d2, ymd(-120), ymd(38), userId])
  await startChecklist(c, accountId, d3, 'onboarding', ymd(-60))
  await accrueLeave(c, accountId, ymd(0))
  // carried over from last year, so sample leave requests can be approved whatever month it is
  await c.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,note,created_by) SELECT $1,e.id,t.id,$3,'carry_in',12,'Carried over from last year (Demo)',$2 FROM employees e,leave_types t WHERE e.account_id=$1 AND t.account_id=$1 AND t.name='Annual leave'", [accountId, userId, Number(ymd(0).slice(0, 4))])
  const lt = async (name: string) => (await c.query('SELECT id,day_basis FROM leave_types WHERE account_id=$1 AND name=$2', [accountId, name])).rows[0]
  const annual = await lt('Annual leave'), sick = await lt('Sick leave'), future = (n: number) => { let d = ymd(n); while (['0', '6'].includes(String(new Date(d + 'T00:00:00Z').getUTCDay()))) d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10); return d }
  for (const [emp, type, s, e, status] of [[fo, annual, future(10), future(12), 'approved'], [s2, annual, future(20), future(24), 'pending'], [d1, sick, weekdayBack(3), weekdayBack(2), 'approved']] as const) {
    const days = await countLeaveDays(c, accountId, type.day_basis, s, e); await c.query('INSERT INTO leave_requests(account_id,employee_id,leave_type_id,start_date,end_date,days,reason,status,decided_by,decided_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [accountId, emp, type.id, s, e, days, 'Sample request', status, status === 'approved' ? userId : null, status === 'approved' ? new Date() : null])
    if (status === 'approved') await c.query("INSERT INTO leave_ledger(account_id,employee_id,leave_type_id,year,kind,days,note,created_by) VALUES($1,$2,$3,$4,'taken',$5,'Sample leave',$6)", [accountId, emp, type.id, Number(ymd(0).slice(0, 4)), -days, userId])
  }
  for (const [emp, back] of [[fin, 1], [fin, 2], [fo, 1], [fo, 2], [ops, 1], [sm, 1]] as const) { const day = weekdayBack(back); for (const [kind, t] of [['in', '08:0' + (emp === fo ? '9' : '2')], ['out', '17:05']]) await c.query("INSERT INTO attendance_events(account_id,employee_id,kind,at,method,created_by) VALUES($1,$2,$3,$4,'manual',$5) ON CONFLICT DO NOTHING", [accountId, emp, kind, `${day}T${t}:00+03:00`, userId]) }
  await c.query("INSERT INTO overtime_requests(account_id,employee_id,on_date,hours,day_kind,reason,status) VALUES($1,$2,$3,3,'weekday','Month-end close','pending')", [accountId, fin, weekdayBack(2)])
  const v = (await c.query("INSERT INTO vacancies(account_id,title,department_id,headcount,description,created_by) VALUES($1,'Sales Executive (Demo)',$2,1,'Sell our services to new customers.',$3) RETURNING id", [accountId, dept.Sales, userId])).rows[0].id
  for (const [n, st] of [['Kamau Njoroge (Demo)', 'applied'], ['Lucy Chebet (Demo)', 'interview'], ['Mohamed Yusuf (Demo)', 'screening']]) await c.query('INSERT INTO applicants(account_id,vacancy_id,name,email,stage,source) VALUES($1,$2,$3,$4,$5,$6)', [accountId, v, n, null, st, 'Job board'])
  const cy = (await c.query("INSERT INTO review_cycles(account_id,name,start_date,end_date,status) VALUES($1,$2,$3,$4,'open') RETURNING id", [accountId, `${new Date().getUTCFullYear()} annual review (Demo)`, ymd(-200), ymd(100)])).rows[0].id
  for (const e of [gm, ops, fin, fo, sm, s2, d1, d2]) { await c.query("INSERT INTO reviews(account_id,cycle_id,employee_id,manager_id) SELECT $1,$2,id,manager_id FROM employees WHERE id=$3", [accountId, cy, e]); await c.query('INSERT INTO objectives(account_id,employee_id,cycle_id,title,weight,progress,created_by) VALUES($1,$2,$3,$4,50,40,$5)', [accountId, e, cy, 'Deliver the annual plan (Demo)', userId]) }
  await c.query("INSERT INTO policies(account_id,title,version,body,created_by) VALUES($1,'Code of conduct (Demo)',1,'Treat everyone with respect. Protect company and customer information. Report concerns to HR. This is sample text: replace it with your own policy.',$2)", [accountId, userId])
  const prev = new Date(); prev.setUTCDate(1); prev.setUTCMonth(prev.getUTCMonth() - 1); const year = prev.getUTCFullYear(), month = prev.getUTCMonth() + 1
  if (Date.UTC(year, month - 1, 28) >= Date.UTC(2026, 1, 1)) { const p = (await c.query("INSERT INTO payroll_periods(account_id,year,month,status,prepared_by,prepared_at) VALUES($1,$2,$3,'prepared',$4,now()) RETURNING id", [accountId, year, month, userId])).rows[0]; await computePeriod(c, accountId, { id: p.id, year, month }) }
}
