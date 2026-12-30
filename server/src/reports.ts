import type { Express, Response } from 'express'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit, visibleEmployeeIds, PAY_ROLES, HR_ROLES, type U } from './core.js'
import { leaveYearOf } from './leave.js'
import { dateStr } from './time.js'

const csvCell = (v: unknown) => { let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s }
export const toCsv = (rows: Record<string, unknown>[]) => rows.length ? [Object.keys(rows[0]).join(','), ...rows.map(r => Object.values(r).map(csvCell).join(','))].join('\n') : 'No data'

async function headcount(accountId: string) {
  const q = async (sql: string, p: any[] = []) => (await pool.query(sql, [accountId, ...p])).rows
  const t = (await q("SELECT count(*) FILTER (WHERE status<>'exited')::int AS total,count(*) FILTER (WHERE status='probation')::int AS probation,count(*) FILTER (WHERE status='on_notice')::int AS on_notice,count(*) FILTER (WHERE status<>'exited' AND hire_date>=current_date-30)::int AS new_30d,count(*) FILTER (WHERE status='exited' AND exit_date>=current_date-365)::int AS exits_12m,count(*) FILTER (WHERE status<>'exited' AND gender='female')::int AS female,count(*) FILTER (WHERE status<>'exited' AND gender='male')::int AS male FROM employees WHERE account_id=$1"))[0]
  const avg = (await q("SELECT count(*) FILTER (WHERE hire_date<=current_date-365 AND (exit_date IS NULL OR exit_date>=current_date-365))::int AS a FROM employees WHERE account_id=$1"))[0].a
  return { ...t, turnover_pct: t.total + t.exits_12m > 0 ? Math.round(t.exits_12m / Math.max(1, (t.total + avg) / 2) * 1000) / 10 : 0 }
}
export async function dashboard(u: U) {
  const a = u.account_id, q = async (sql: string, p: any[] = []) => (await pool.query(sql, [a, ...p])).rows
  if (HR_ROLES.includes(u.role)) {
    const todo = (await q(`SELECT (SELECT count(*)::int FROM leave_requests WHERE account_id=$1 AND status='pending') AS leave,(SELECT count(*)::int FROM attendance_corrections WHERE account_id=$1 AND status='pending') AS corrections,(SELECT count(*)::int FROM overtime_requests WHERE account_id=$1 AND status='pending') AS overtime,
      (SELECT count(*)::int FROM change_requests WHERE account_id=$1 AND status='pending') AS changes,(SELECT count(*)::int FROM letter_requests WHERE account_id=$1 AND status='pending') AS letters,(SELECT count(*)::int FROM dsr_requests WHERE account_id=$1 AND status='open') AS privacy,
      (SELECT count(*)::int FROM employee_tasks t JOIN employees e ON e.id=t.employee_id WHERE t.account_id=$1 AND t.done_at IS NULL AND t.owner_role IN ('hr','it') AND e.status<>'exited') AS tasks,(SELECT count(*)::int FROM vacancies WHERE account_id=$1 AND status='open') AS vacancies,(SELECT count(*)::int FROM applicants WHERE account_id=$1 AND stage IN ('applied','screening','interview','offer')) AS applicants`))[0]
    return { role: u.role, headcount: await headcount(a), todo,
      by_department: await q("SELECT coalesce(d.name,'No department') AS name,count(*)::int AS employees FROM employees e LEFT JOIN departments d ON d.id=e.department_id WHERE e.account_id=$1 AND e.status<>'exited' GROUP BY 1 ORDER BY 2 DESC"),
      away_today: await q("SELECT e.first_name||' '||e.last_name AS name,t.name AS type,r.end_date FROM leave_requests r JOIN employees e ON e.id=r.employee_id JOIN leave_types t ON t.id=r.leave_type_id WHERE r.account_id=$1 AND r.status='approved' AND current_date BETWEEN r.start_date AND r.end_date ORDER BY e.first_name"),
      contracts_ending: await q("SELECT e.id,e.first_name||' '||e.last_name AS name,c.end_date FROM contracts c JOIN employees e ON e.id=c.employee_id WHERE c.account_id=$1 AND e.status<>'exited' AND c.end_date BETWEEN current_date AND current_date+45 ORDER BY c.end_date"),
      probation_ending: await q("SELECT id,first_name||' '||last_name AS name,probation_end FROM employees WHERE account_id=$1 AND status='probation' AND probation_end<=current_date+30 ORDER BY probation_end"),
      birthdays: await q("SELECT first_name||' '||last_name AS name,dob FROM employees WHERE account_id=$1 AND status<>'exited' AND dob IS NOT NULL AND to_char(dob,'MM')=to_char(current_date,'MM') ORDER BY to_char(dob,'DD')"),
      anniversaries: await q("SELECT first_name||' '||last_name AS name,hire_date,extract(year FROM age(current_date,hire_date))::int AS years FROM employees WHERE account_id=$1 AND status<>'exited' AND to_char(hire_date,'MM')=to_char(current_date,'MM') AND hire_date<current_date-300 ORDER BY to_char(hire_date,'DD')") }
  }
  if (u.role === 'payroll' || u.role === 'finance') {
    const periods = await q("SELECT p.id,p.year,p.month,p.status,(SELECT coalesce(sum(gross),0) FROM payroll_lines l WHERE l.period_id=p.id) AS gross,(SELECT coalesce(sum(net),0) FROM payroll_lines l WHERE l.period_id=p.id) AS net,(SELECT coalesce(sum(employer_cost),0) FROM payroll_lines l WHERE l.period_id=p.id) AS cost,(SELECT count(*)::int FROM payroll_lines l WHERE l.period_id=p.id) AS employees FROM payroll_periods p WHERE p.account_id=$1 ORDER BY p.year DESC,p.month DESC LIMIT 6")
    return { role: u.role, headcount: await headcount(a), periods, pending_approval: periods.filter(p => p.status === 'prepared').length, tasks: (await q("SELECT count(*)::int AS n FROM employee_tasks t WHERE t.account_id=$1 AND t.done_at IS NULL AND t.owner_role='finance'"))[0].n }
  }
  if (u.role === 'auditor') return { role: u.role, headcount: await headcount(a), audit_7d: (await q("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND created_at>=now()-interval '7 days'"))[0].n, reveals_30d: (await q("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action IN ('employee.reveal_sensitive','payroll.export_bank') AND created_at>=now()-interval '30 days'"))[0].n }
  const cfg = (await q('SELECT leave_year_start_month FROM account_settings WHERE account_id=$1'))[0], year = leaveYearOf(new Date().toISOString().slice(0, 10), cfg.leave_year_start_month)
  const me_ = u.employee_id
  const base: any = { role: u.role, linked: !!me_ }
  if (!me_) return base
  base.tasks = (await q("SELECT count(*)::int AS n FROM employee_tasks WHERE account_id=$1 AND done_at IS NULL AND owner_role='employee' AND employee_id=$2", [me_]))[0].n
  base.leave = await q("SELECT t.name,coalesce(sum(l.days),0) AS balance FROM leave_types t LEFT JOIN leave_ledger l ON l.leave_type_id=t.id AND l.employee_id=$2 AND l.year=$3 WHERE t.account_id=$1 AND t.active AND t.days_per_year>0 AND (t.gender IS NULL OR t.gender=(SELECT gender FROM employees WHERE id=$2)) GROUP BY t.name ORDER BY t.name", [me_, year])
  base.policies_to_read = (await q("SELECT count(*)::int AS n FROM policies p WHERE p.account_id=$1 AND p.active AND NOT EXISTS (SELECT 1 FROM policy_acks a WHERE a.policy_id=p.id AND a.employee_id=$2)", [me_]))[0].n
  base.latest_payslip = (await q("SELECT p.year,p.month,l.net FROM payroll_lines l JOIN payroll_periods p ON p.id=l.period_id WHERE l.employee_id=$2 AND l.account_id=$1 AND p.status IN ('approved','paid') ORDER BY p.year DESC,p.month DESC LIMIT 1", [me_]))[0] ?? null
  base.review_due = (await q("SELECT count(*)::int AS n FROM reviews r JOIN review_cycles c ON c.id=r.cycle_id WHERE r.account_id=$1 AND c.status='open' AND r.employee_id=$2 AND r.status='self'", [me_]))[0].n
  base.pending_requests = (await q("SELECT (SELECT count(*)::int FROM leave_requests WHERE account_id=$1 AND employee_id=$2 AND status='pending') AS leave,(SELECT count(*)::int FROM discipline WHERE account_id=$1 AND employee_id=$2 AND acknowledged_at IS NULL) AS to_acknowledge", [me_]))[0]
  if (u.role === 'manager') {
    const vis = (await visibleEmployeeIds(u)) ?? [], team = vis.filter(x => x !== me_)
    base.team = (await pool.query("SELECT e.id,e.first_name||' '||e.last_name AS name,p.title AS position,e.status FROM employees e LEFT JOIN positions p ON p.id=e.position_id WHERE e.id=ANY($1::uuid[]) AND e.status<>'exited' ORDER BY e.first_name", [team])).rows
    base.team_away_today = (await pool.query("SELECT e.first_name||' '||e.last_name AS name,t.name AS type,r.end_date FROM leave_requests r JOIN employees e ON e.id=r.employee_id JOIN leave_types t ON t.id=r.leave_type_id WHERE r.employee_id=ANY($1::uuid[]) AND r.status='approved' AND current_date BETWEEN r.start_date AND r.end_date", [team])).rows
    base.approvals = (await pool.query("SELECT (SELECT count(*)::int FROM leave_requests WHERE status='pending' AND employee_id=ANY($1::uuid[])) AS leave,(SELECT count(*)::int FROM attendance_corrections WHERE status='pending' AND employee_id=ANY($1::uuid[])) AS corrections,(SELECT count(*)::int FROM overtime_requests WHERE status='pending' AND employee_id=ANY($1::uuid[])) AS overtime,(SELECT count(*)::int FROM reviews r JOIN review_cycles c ON c.id=r.cycle_id WHERE c.status='open' AND r.status='manager' AND r.employee_id=ANY($1::uuid[])) AS reviews,(SELECT count(*)::int FROM employee_tasks WHERE done_at IS NULL AND owner_role='manager' AND employee_id=ANY($1::uuid[])) AS tasks", [team])).rows[0]
  }
  return base
}

export function registerReports(app: Express) {
  const any = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor')
  app.get('/api/dashboard', any, async (_q, res) => { res.json(await dashboard(me(res))) })
  app.get('/api/reports/headcount', need('admin', 'hr', 'auditor', 'finance'), async (_q, res) => {
    const u = me(res), a = u.account_id, q = async (sql: string) => (await pool.query(sql, [a])).rows
    res.json({ summary: await headcount(a), by_department: await q("SELECT coalesce(d.name,'No department') AS name,count(*)::int AS employees FROM employees e LEFT JOIN departments d ON d.id=e.department_id WHERE e.account_id=$1 AND e.status<>'exited' GROUP BY 1 ORDER BY 2 DESC"), by_type: await q("SELECT employment_type AS name,count(*)::int AS employees FROM employees WHERE account_id=$1 AND status<>'exited' GROUP BY 1 ORDER BY 2 DESC"),
      by_location: await q("SELECT coalesce(l.name,'No location') AS name,count(*)::int AS employees FROM employees e LEFT JOIN locations l ON l.id=e.location_id WHERE e.account_id=$1 AND e.status<>'exited' GROUP BY 1 ORDER BY 2 DESC"), by_tenure: await q("SELECT CASE WHEN hire_date>current_date-365 THEN 'Under 1 year' WHEN hire_date>current_date-3*365 THEN '1 to 3 years' WHEN hire_date>current_date-5*365 THEN '3 to 5 years' ELSE 'Over 5 years' END AS name,count(*)::int AS employees FROM employees WHERE account_id=$1 AND status<>'exited' GROUP BY 1 ORDER BY 2 DESC"),
      movement: await q(`SELECT to_char(m,'YYYY-MM') AS month,(SELECT count(*)::int FROM employment_events x WHERE x.account_id=$1 AND x.kind IN ('hire','rehire') AND date_trunc('month',x.effective_date)=m) AS joined,(SELECT count(*)::int FROM employment_events x WHERE x.account_id=$1 AND x.kind='exit' AND date_trunc('month',x.effective_date)=m) AS left FROM generate_series(date_trunc('month',current_date)-interval '11 months',date_trunc('month',current_date),interval '1 month') m ORDER BY m`) })
  })
  app.get('/api/reports/leave', need('admin', 'hr', 'auditor'), async (_q, res) => {
    const u = me(res), cfg = (await pool.query('SELECT leave_year_start_month FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0], year = leaveYearOf(new Date().toISOString().slice(0, 10), cfg.leave_year_start_month)
    res.json({ year, by_type: (await pool.query("SELECT t.name,coalesce(-sum(l.days) FILTER (WHERE l.kind IN ('taken','reversal')),0) AS taken,coalesce(sum(l.days),0) AS balance FROM leave_types t LEFT JOIN leave_ledger l ON l.leave_type_id=t.id AND l.year=$2 WHERE t.account_id=$1 AND t.active GROUP BY t.name ORDER BY t.name", [u.account_id, year])).rows.map(r => ({ ...r, taken: Number(r.taken), balance: Number(r.balance) })),
      high_balances: (await pool.query("SELECT e.employee_no,e.first_name||' '||e.last_name AS name,t.name AS type,sum(l.days) AS balance FROM leave_ledger l JOIN employees e ON e.id=l.employee_id JOIN leave_types t ON t.id=l.leave_type_id WHERE l.account_id=$1 AND l.year=$2 AND t.paid AND t.days_per_year>0 AND e.status<>'exited' AND t.name ILIKE '%annual%' GROUP BY e.employee_no,e.first_name,e.last_name,t.name HAVING sum(l.days)>=15 ORDER BY 4 DESC LIMIT 50", [u.account_id, year])).rows.map(r => ({ ...r, balance: Number(r.balance) })) })
  })
  app.get('/api/reports/payroll-cost', need('admin', 'payroll', 'finance', 'auditor'), async (_q, res) => {
    res.json((await pool.query("SELECT p.year,p.month,p.status,count(l.id)::int AS employees,coalesce(sum(l.gross),0) AS gross,coalesce(sum(l.net),0) AS net,coalesce(sum(l.paye),0) AS paye,coalesce(sum(l.nssf_ee+l.nssf_er),0) AS nssf,coalesce(sum(l.sha),0) AS shif,coalesce(sum(l.housing_ee+l.housing_er),0) AS housing,coalesce(sum(l.employer_cost),0) AS employer_cost FROM payroll_periods p LEFT JOIN payroll_lines l ON l.period_id=p.id WHERE p.account_id=$1 GROUP BY p.id ORDER BY p.year DESC,p.month DESC LIMIT 24", [me(res).account_id])).rows)
  })
  const send = (res: Response, name: string, rows: Record<string, unknown>[]) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="peopleos-${name}-${new Date().toISOString().slice(0, 10)}.csv"`); res.send('\ufeff' + toCsv(rows)) }
  // Spreadsheet downloads. Pay appears only for roles allowed to see pay, and every download is recorded.
  app.get('/api/export/:kind', need('admin', 'hr', 'payroll', 'finance', 'auditor'), async (req, res) => {
    const u = me(res), kind = String(req.params.kind), q = z.object({ from: dateStr.optional(), to: dateStr.optional() }).parse(req.query), pay = PAY_ROLES.includes(u.role)
    let rows: Record<string, unknown>[]
    if (kind === 'employees') rows = (await pool.query(`SELECT e.employee_no,e.first_name,e.last_name,e.gender,e.work_email,e.phone,d.name AS department,p.title AS position,l.name AS location,m.first_name||' '||m.last_name AS manager,e.employment_type,e.status,e.hire_date,e.exit_date${pay ? ',e.base_salary' : ''} FROM employees e LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN positions p ON p.id=e.position_id LEFT JOIN locations l ON l.id=e.location_id LEFT JOIN employees m ON m.id=e.manager_id WHERE e.account_id=$1 ORDER BY e.employee_no`, [u.account_id])).rows
    else if (kind === 'leave') { if (u.role === 'payroll' || u.role === 'finance') throw new HttpError(403, 'You do not have permission for this download'); rows = (await pool.query(`SELECT e.employee_no,e.first_name||' '||e.last_name AS employee,t.name AS leave_type,r.start_date,r.end_date,r.days,r.status FROM leave_requests r JOIN employees e ON e.id=r.employee_id JOIN leave_types t ON t.id=r.leave_type_id WHERE r.account_id=$1 AND ($2::date IS NULL OR r.end_date>=$2) AND ($3::date IS NULL OR r.start_date<=$3) ORDER BY r.start_date`, [u.account_id, q.from ?? null, q.to ?? null])).rows }
    else if (kind === 'overtime') rows = (await pool.query(`SELECT e.employee_no,e.first_name||' '||e.last_name AS employee,o.on_date,o.hours,o.day_kind,o.status FROM overtime_requests o JOIN employees e ON e.id=o.employee_id WHERE o.account_id=$1 AND ($2::date IS NULL OR o.on_date>=$2) AND ($3::date IS NULL OR o.on_date<=$3) ORDER BY o.on_date`, [u.account_id, q.from ?? null, q.to ?? null])).rows
    else throw new HttpError(404, 'Unknown download')
    await audit(pool, u, 'export', 'report', kind); send(res, kind, rows)
  })
}
