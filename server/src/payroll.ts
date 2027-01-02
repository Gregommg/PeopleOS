import type { Express, Response } from 'express'
import { z } from 'zod'
import { pool, tx, type Q } from './db.js'
import { HttpError, me, need, audit, pushNotification, PAY_ROLES, type U, type Notifier } from './core.js'
import { decrypt } from './secrets.js'
import { dateStr } from './time.js'
import { computeStatutory, validateParams, type StatParams } from './statutory.js'
import { countLeaveDays } from './leave.js'
import { startPdf, payslipPdf } from './pdf.js'

const uuid = z.string().uuid()
const text = (n: number) => z.string().trim().max(n)
const iso = (d: any) => String(d instanceof Date ? d.toISOString() : d).slice(0, 10)
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const dim = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate()
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const csvCell = (v: unknown) => { let s = v === null || v === undefined ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s }
const toCsv = (rows: Record<string, unknown>[]) => rows.length ? [Object.keys(rows[0]).join(','), ...rows.map(r => Object.values(r).map(csvCell).join(','))].join('\n') : 'No data'

/** The statutory table in force on a date. */
export async function tableFor(q: Q, accountId: string, onDate: string) {
  return (await q.query('SELECT id,effective_from,params FROM statutory_tables WHERE account_id=$1 AND effective_from<=$2 ORDER BY effective_from DESC LIMIT 1', [accountId, onDate])).rows[0] as { id: string; effective_from: string; params: StatParams } | undefined
}
/** Works out every employee's pay for a month and stores it. Nothing is paid by this: it prepares figures for review and approval. */
export async function computePeriod(q: Q, accountId: string, period: { id: string; year: number; month: number }) {
  const { year, month } = period, mStart = `${year}-${String(month).padStart(2, '0')}-01`, days = dim(year, month), mEnd = `${year}-${String(month).padStart(2, '0')}-${String(days).padStart(2, '0')}`
  const table = await tableFor(q, accountId, mEnd); if (!table) throw new HttpError(400, `No statutory rates are in force for ${MONTHS[month - 1]} ${year}. Add a table that starts on or before ${mEnd} under Payroll, Statutory rates.`)
  const st = (await q.query('SELECT overtime_weekday,overtime_restday,overtime_divisor FROM account_settings WHERE account_id=$1', [accountId])).rows[0]
  const emps = (await q.query("SELECT e.*,p.title FROM employees e LEFT JOIN positions p ON p.id=e.position_id WHERE e.account_id=$1 AND e.hire_date<=$3 AND (e.exit_date IS NULL OR e.exit_date>=$2) ORDER BY e.employee_no", [accountId, mStart, mEnd])).rows
  await q.query('UPDATE overtime_requests SET payroll_period_id=NULL WHERE payroll_period_id=$1', [period.id]); await q.query('DELETE FROM payroll_lines WHERE period_id=$1', [period.id])
  const workDaysInMonth = await countLeaveDays(q, accountId, 'working', mStart, mEnd); const out: any[] = []
  for (const e of emps) {
    const warnings: string[] = [], from = iso(e.hire_date) > mStart ? iso(e.hire_date) : mStart, to = e.exit_date && iso(e.exit_date) < mEnd ? iso(e.exit_date) : mEnd
    const employedDays = Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1, factor = Math.min(1, employedDays / days); let basic = r2(Number(e.base_salary) * factor); if (factor < 1) warnings.push(`Paid for ${employedDays} of ${days} days (joined or left during the month)`)
    if (!(Number(e.base_salary) > 0)) warnings.push('Basic salary is 0'); if (e.status === 'suspended') warnings.push('This employee is suspended: confirm whether they are paid')
    const unpaidReq = (await q.query("SELECT r.start_date,r.end_date FROM leave_requests r JOIN leave_types t ON t.id=r.leave_type_id WHERE r.employee_id=$1 AND r.status='approved' AND NOT t.paid AND r.start_date<=$3 AND r.end_date>=$2", [e.id, mStart, mEnd])).rows
    let unpaidDays = 0; for (const r of unpaidReq) unpaidDays += await countLeaveDays(q, accountId, 'working', iso(r.start_date) > mStart ? iso(r.start_date) : mStart, iso(r.end_date) < mEnd ? iso(r.end_date) : mEnd)
    const earnings: { name: string; amount: number; taxable: boolean }[] = [], deductions: { name: string; amount: number; premium?: boolean }[] = []
    if (unpaidDays > 0 && workDaysInMonth > 0) { const cut = r2(basic * Math.min(1, unpaidDays / workDaysInMonth)); basic = r2(basic - cut); warnings.push(`${unpaidDays} day(s) of unpaid leave deducted (${cut})`) }
    const rec = (await q.query("SELECT i.name,i.kind,i.taxable,i.special,x.amount FROM employee_pay_items x JOIN pay_items i ON i.id=x.pay_item_id WHERE x.employee_id=$1 AND x.start_date<=$3 AND (x.end_date IS NULL OR x.end_date>=$2)", [e.id, mStart, mEnd])).rows
    const one = (await q.query('SELECT i.name,i.kind,i.taxable,i.special,x.amount FROM payroll_inputs x JOIN pay_items i ON i.id=x.pay_item_id WHERE x.period_id=$1 AND x.employee_id=$2', [period.id, e.id])).rows
    for (const x of [...rec, ...one]) { const a = Number(x.amount); if (x.kind === 'earning') earnings.push({ name: x.name, amount: a, taxable: x.taxable }); else deductions.push({ name: x.name, amount: a, premium: x.special === 'insurance_premium' }) }
    const ot = (await q.query("SELECT id,on_date,hours,day_kind FROM overtime_requests WHERE employee_id=$1 AND status='approved' AND payroll_period_id IS NULL AND on_date BETWEEN $2 AND $3", [e.id, mStart, mEnd])).rows
    const hourly = Number(e.base_salary) / Number(st.overtime_divisor), otItems = ot.map(o => { const mult = o.day_kind === 'weekday' ? Number(st.overtime_weekday) : Number(st.overtime_restday); return { date: iso(o.on_date), hours: Number(o.hours), multiplier: mult, amount: r2(Number(o.hours) * hourly * mult) } }); const overtime = r2(otItems.reduce((a, x) => a + x.amount, 0))
    if (ot.length) await q.query('UPDATE overtime_requests SET payroll_period_id=$1 WHERE id=ANY($2::uuid[])', [period.id, ot.map(o => o.id)])
    const allowances = r2(earnings.filter(x => x.taxable).reduce((a, x) => a + x.amount, 0)), nonTaxable = r2(earnings.filter(x => !x.taxable).reduce((a, x) => a + x.amount, 0)), taxableGross = r2(basic + allowances + overtime), gross = r2(taxableGross + nonTaxable)
    const premium = deductions.filter(d => d.premium).reduce((a, d) => a + d.amount, 0), s = computeStatutory(table.params, { base: taxableGross, premium }), other = r2(deductions.reduce((a, d) => a + d.amount, 0))
    const totalDed = r2(s.nssf_ee + s.sha + s.housing_ee + s.paye + other), net = r2(gross - totalDed)
    if (net < 0) warnings.push('NEGATIVE NET PAY: deductions are more than pay. Reduce a deduction before approving.'); if (!e.bank_account_enc) warnings.push('No bank account on file'); if (!e.kra_pin_enc) warnings.push('No KRA PIN on file'); if (!e.nssf_no_enc) warnings.push('No NSSF number on file'); if (!e.sha_no_enc) warnings.push('No SHA number on file')
    const detail = { earnings: earnings.map(x => ({ name: x.name, amount: x.amount, taxable: x.taxable })), deductions: deductions.map(x => ({ name: x.name, amount: x.amount })), overtime: otItems, unpaid_days: unpaidDays, employed_days: employedDays, days_in_month: days }
    await q.query(`INSERT INTO payroll_lines(account_id,period_id,employee_id,employee_no,employee_name,basic,allowances,overtime,other_earnings,non_taxable,gross,nssf_ee,nssf_er,sha,housing_ee,housing_er,nita,taxable,paye_before_relief,personal_relief,insurance_relief,paye,other_deductions,total_deductions,net,employer_cost,detail,warnings)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)`, [accountId, period.id, e.id, e.employee_no, `${e.first_name} ${e.last_name}`, basic, allowances, overtime, nonTaxable, gross, s.nssf_ee, s.nssf_er, s.sha, s.housing_ee, s.housing_er, s.nita, s.taxable, s.paye_before_relief, s.personal_relief, s.insurance_relief, s.paye, other, totalDed, net, r2(gross + s.nssf_er + s.housing_er + s.nita), JSON.stringify(detail), warnings])
    out.push(e.id)
  }
  await q.query('UPDATE payroll_periods SET table_id=$2 WHERE id=$1', [period.id, table.id]); return { employees: out.length, table_effective_from: iso(table.effective_from) }
}

export function registerPayroll(app: Express, notify: Notifier) {
  const read = need('admin', 'hr', 'payroll', 'finance', 'auditor'), prep = need('admin', 'payroll'), appr = need('admin', 'finance'), money = need('admin', 'payroll', 'finance'), self = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor')
  const periodOf = async (u: U, id: string) => { const p = (await pool.query('SELECT * FROM payroll_periods WHERE id=$1 AND account_id=$2', [id, u.account_id])).rows[0]; if (!p) throw new HttpError(404, 'Payroll month not found'); return p }
  const TOT = `count(*)::int AS employees,coalesce(sum(basic),0) AS basic,coalesce(sum(gross),0) AS gross,coalesce(sum(paye),0) AS paye,coalesce(sum(nssf_ee),0) AS nssf_ee,coalesce(sum(nssf_er),0) AS nssf_er,coalesce(sum(sha),0) AS sha,coalesce(sum(housing_ee),0) AS housing_ee,coalesce(sum(housing_er),0) AS housing_er,coalesce(sum(nita),0) AS nita,coalesce(sum(other_deductions),0) AS other_deductions,coalesce(sum(net),0) AS net,coalesce(sum(employer_cost),0) AS employer_cost,count(*) FILTER (WHERE net<0)::int AS negative`

  // ---- statutory rates ----
  app.get('/api/payroll/statutory', read, async (_q, res) => { res.json((await pool.query('SELECT s.id,s.effective_from,s.params,s.note,s.created_at,u.name AS added_by FROM statutory_tables s LEFT JOIN users u ON u.id=s.created_by WHERE s.account_id=$1 ORDER BY s.effective_from DESC', [me(res).account_id])).rows) })
  app.post('/api/payroll/statutory', need('admin', 'finance'), async (req, res) => {
    const u = me(res), b = z.object({ effectiveFrom: dateStr, params: z.any(), note: text(400).min(5) }).parse(req.body), errs = validateParams(b.params); if (errs.length) throw new HttpError(400, errs.join('. '))
    if ((await pool.query("SELECT 1 FROM payroll_periods p JOIN statutory_tables t ON t.id=p.table_id WHERE p.account_id=$1 AND p.status IN ('approved','paid') AND make_date(p.year,p.month,1)>=$2", [u.account_id, b.effectiveFrom])).rowCount) throw new HttpError(409, 'An approved month already uses the rates from that date. Reopen it first, or choose a later date.')
    const r = (await pool.query('INSERT INTO statutory_tables(account_id,effective_from,params,note,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id', [u.account_id, b.effectiveFrom, JSON.stringify(b.params), b.note, u.id])).rows[0]; await audit(pool, u, 'statutory.add', 'account', u.account_id, { effectiveFrom: b.effectiveFrom, note: b.note }); res.status(201).json(r)
  })
  // ---- pay items ----
  app.get('/api/payroll/items', read, async (_q, res) => { res.json((await pool.query('SELECT id,name,kind,taxable,special,active FROM pay_items WHERE account_id=$1 ORDER BY kind,name', [me(res).account_id])).rows) })
  app.post('/api/payroll/items', need('admin', 'payroll'), async (req, res) => { const u = me(res), b = z.object({ name: text(60).min(2), kind: z.enum(['earning', 'deduction']), taxable: z.boolean().default(true) }).parse(req.body); res.status(201).json((await pool.query('INSERT INTO pay_items(account_id,name,kind,taxable) VALUES($1,$2,$3,$4) RETURNING id', [u.account_id, b.name, b.kind, b.kind === 'earning' ? b.taxable : false])).rows[0]) })
  app.get('/api/employees/:id/pay-items', money, async (req, res) => { const u = me(res); res.json((await pool.query('SELECT x.id,i.name,i.kind,i.taxable,x.amount,x.start_date,x.end_date,x.note FROM employee_pay_items x JOIN pay_items i ON i.id=x.pay_item_id WHERE x.employee_id=$1 AND x.account_id=$2 ORDER BY x.start_date DESC', [uuid.parse(req.params.id), u.account_id])).rows) })
  app.post('/api/employees/:id/pay-items', need('admin', 'payroll', 'hr'), async (req, res) => {
    const u = me(res), id = uuid.parse(req.params.id), b = z.object({ payItemId: uuid, amount: z.number().min(0).max(1e8), startDate: dateStr.optional(), endDate: dateStr.nullable().optional(), note: text(200).optional() }).parse(req.body)
    if (!(await pool.query('SELECT 1 FROM employees e,pay_items i WHERE e.id=$1 AND e.account_id=$3 AND i.id=$2 AND i.account_id=$3 AND i.active', [id, b.payItemId, u.account_id])).rowCount) throw new HttpError(404, 'Employee or pay item not found')
    const r = (await pool.query('INSERT INTO employee_pay_items(account_id,employee_id,pay_item_id,amount,start_date,end_date,note) VALUES($1,$2,$3,$4,COALESCE($5::date,current_date),$6,$7) RETURNING id', [u.account_id, id, b.payItemId, b.amount, b.startDate ?? null, b.endDate ?? null, b.note ?? null])).rows[0]; await audit(pool, u, 'payitem.assign', 'employee', id, { amount: b.amount }); res.status(201).json(r)
  })
  app.delete('/api/employee-pay-items/:id', need('admin', 'payroll', 'hr'), async (req, res) => { const u = me(res), r = await pool.query('UPDATE employee_pay_items SET end_date=current_date-1 WHERE id=$1 AND account_id=$2 RETURNING employee_id', [uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Not found'); await audit(pool, u, 'payitem.end', 'employee', r.rows[0].employee_id); res.json({ ok: true }) })

  // ---- months ----
  app.get('/api/payroll/periods', read, async (_q, res) => {
    res.json((await pool.query(`SELECT p.id,p.year,p.month,p.status,p.prepared_at,p.approved_at,p.paid_on,p.pay_reference,pb.name AS prepared_by,ab.name AS approved_by,(SELECT row_to_json(t) FROM (SELECT ${TOT} FROM payroll_lines l WHERE l.period_id=p.id) t) AS totals FROM payroll_periods p LEFT JOIN users pb ON pb.id=p.prepared_by LEFT JOIN users ab ON ab.id=p.approved_by WHERE p.account_id=$1 ORDER BY p.year DESC,p.month DESC`, [me(res).account_id])).rows)
  })
  app.post('/api/payroll/periods', prep, async (req, res) => {
    const u = me(res), b = z.object({ year: z.number().int().min(2020).max(2100), month: z.number().int().min(1).max(12) }).parse(req.body)
    if (Date.UTC(b.year, b.month - 1, 1) > Date.now() + 40 * 864e5) throw new HttpError(400, 'That month is too far ahead'); const r = (await pool.query('INSERT INTO payroll_periods(account_id,year,month) VALUES($1,$2,$3) RETURNING id', [u.account_id, b.year, b.month])).rows[0]; await audit(pool, u, 'payroll.open', 'payroll', r.id, b); res.status(201).json(r)
  })
  app.get('/api/payroll/periods/:id', read, async (req, res) => {
    const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)), lines = (await pool.query('SELECT * FROM payroll_lines WHERE period_id=$1 ORDER BY employee_no', [p.id])).rows, inputs = (await pool.query('SELECT x.id,x.employee_id,e.first_name||\' \'||e.last_name AS employee,i.name AS item,i.kind,x.amount,x.note FROM payroll_inputs x JOIN employees e ON e.id=x.employee_id JOIN pay_items i ON i.id=x.pay_item_id WHERE x.period_id=$1 ORDER BY e.first_name', [p.id])).rows
    const t = (await pool.query(`SELECT ${TOT} FROM payroll_lines WHERE period_id=$1`, [p.id])).rows[0]; res.json({ period: { id: p.id, year: p.year, month: p.month, status: p.status, prepared_by: p.prepared_by, approved_by: p.approved_by, paid_on: p.paid_on, pay_reference: p.pay_reference }, totals: t, inputs, lines })
  })
  app.post('/api/payroll/periods/:id/inputs', prep, async (req, res) => {
    const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)), b = z.object({ employeeId: uuid, payItemId: uuid, amount: z.number().positive().max(1e8), note: text(200).optional() }).parse(req.body)
    if (!['open', 'prepared'].includes(p.status)) throw new HttpError(400, 'This month is approved. Make the correction in next month\'s pay, or ask the approver to reopen it.')
    if (!(await pool.query('SELECT 1 FROM employees e,pay_items i WHERE e.id=$1 AND e.account_id=$3 AND i.id=$2 AND i.account_id=$3', [b.employeeId, b.payItemId, u.account_id])).rowCount) throw new HttpError(404, 'Employee or pay item not found')
    const r = (await pool.query('INSERT INTO payroll_inputs(account_id,period_id,employee_id,pay_item_id,amount,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u.account_id, p.id, b.employeeId, b.payItemId, b.amount, b.note ?? null, u.id])).rows[0]; await audit(pool, u, 'payroll.input', 'payroll', p.id, { employeeId: b.employeeId, amount: b.amount }); res.status(201).json(r)
  })
  app.delete('/api/payroll/inputs/:id', prep, async (req, res) => { const u = me(res), r = await pool.query("DELETE FROM payroll_inputs x USING payroll_periods p WHERE x.id=$1 AND x.account_id=$2 AND p.id=x.period_id AND p.status IN ('open','prepared') RETURNING x.id", [uuid.parse(req.params.id), u.account_id]); if (!r.rowCount) throw new HttpError(404, 'Not found, or the month is already approved'); res.json({ ok: true }) })
  app.post('/api/payroll/periods/:id/prepare', prep, async (req, res) => {
    const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)); if (!['open', 'prepared'].includes(p.status)) throw new HttpError(400, 'This month is already approved')
    const out = await tx(async c => { const r = await computePeriod(c, u.account_id, p); await c.query("UPDATE payroll_periods SET status='prepared',prepared_by=$2,prepared_at=now() WHERE id=$1", [p.id, u.id]); await audit(c, u, 'payroll.prepare', 'payroll', p.id, r); return r })
    const t = (await pool.query(`SELECT ${TOT} FROM payroll_lines WHERE period_id=$1`, [p.id])).rows[0]; const who = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('finance','admin') AND id<>$2", [u.account_id, u.id])).rows.map(x => x.id as string); await pushNotification(pool, who, `Payroll to approve: ${MONTHS[p.month - 1]} ${p.year}`, `${out.employees} employees prepared`, '#/payroll'); res.json({ ...out, negative: t.negative })
  })
  // A second person approves. Approval releases payslips to employees.
  app.post('/api/payroll/periods/:id/approve', appr, async (req, res) => {
    const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)); if (p.status !== 'prepared') throw new HttpError(400, 'Only a prepared month can be approved')
    if (p.prepared_by === u.id) throw new HttpError(403, 'Someone else must approve payroll you prepared. Ask a finance officer or another administrator.')
    const t = (await pool.query(`SELECT ${TOT} FROM payroll_lines WHERE period_id=$1`, [p.id])).rows[0]; if (!t.employees) throw new HttpError(400, 'Nobody is in this payroll'); if (t.negative > 0) throw new HttpError(400, `${t.negative} employee(s) have negative net pay. Fix their deductions and prepare again.`)
    await tx(async c => { await c.query("UPDATE payroll_periods SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1", [p.id, u.id]); await audit(c, u, 'payroll.approve', 'payroll', p.id, { employees: t.employees, net: t.net }) })
    const settings = (await pool.query('SELECT payslip_notify FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]
    if (settings?.payslip_notify) { const us = (await pool.query('SELECT u.id,u.email FROM users u JOIN payroll_lines l ON l.employee_id=u.employee_id WHERE l.period_id=$1 AND u.active', [p.id])).rows; await pushNotification(pool, us.map(x => x.id), `Your ${MONTHS[p.month - 1]} payslip is ready`, 'Open Payslips to read it.', '#/payslips'); for (const x of us) notify.send([x.email], `Your ${MONTHS[p.month - 1]} ${p.year} payslip is ready`, 'Your payslip is now available in PeopleOS. Sign in and open Payslips.') }
    res.json({ ok: true })
  })
  app.post('/api/payroll/periods/:id/reopen', appr, async (req, res) => {
    const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)), b = z.object({ reason: text(200).min(5) }).parse(req.body); if (p.status !== 'approved') throw new HttpError(400, 'Only an approved month that has not been paid can be reopened')
    await tx(async c => { await c.query("UPDATE payroll_periods SET status='prepared',approved_by=NULL,approved_at=NULL WHERE id=$1", [p.id]); await audit(c, u, 'payroll.reopen', 'payroll', p.id, b) }); res.json({ ok: true })
  })
  app.post('/api/payroll/periods/:id/paid', money, async (req, res) => {
    const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)), b = z.object({ paidOn: dateStr.optional(), reference: text(80).min(2) }).parse(req.body); if (p.status !== 'approved') throw new HttpError(400, 'Only an approved month can be marked paid')
    await pool.query("UPDATE payroll_periods SET status='paid',paid_on=COALESCE($2::date,current_date),pay_reference=$3 WHERE id=$1", [p.id, b.paidOn ?? null, b.reference]); await audit(pool, u, 'payroll.paid', 'payroll', p.id, b); res.json({ ok: true })
  })
  app.delete('/api/payroll/periods/:id', prep, async (req, res) => { const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)); if (p.status !== 'open') throw new HttpError(400, 'Only a month that has not been prepared can be deleted'); await pool.query('DELETE FROM payroll_periods WHERE id=$1', [p.id]); res.json({ ok: true }) })

  // ---- working schedules (CSV) for bank payment and for the statutory returns ----
  app.get('/api/payroll/periods/:id/export/:kind', money, async (req, res) => {
    const u = me(res), p = await periodOf(u, uuid.parse(req.params.id)), kind = String(req.params.kind); if (!['approved', 'paid'].includes(p.status)) throw new HttpError(400, 'Schedules are available once the month is approved')
    const rows = (await pool.query('SELECT l.*,e.bank_name,e.bank_branch,e.bank_account_enc,e.kra_pin_enc,e.nssf_no_enc,e.sha_no_enc,e.national_id_enc FROM payroll_lines l JOIN employees e ON e.id=l.employee_id WHERE l.period_id=$1 ORDER BY l.employee_no', [p.id])).rows, dec = (v: string | null) => (v ? decrypt(v) : '')
    let data: Record<string, unknown>[]
    if (kind === 'bank') { data = rows.map(l => ({ employee_no: l.employee_no, name: l.employee_name, bank: l.bank_name ?? '', branch: l.bank_branch ?? '', account_number: dec(l.bank_account_enc), net_pay: l.net })); await audit(pool, u, 'payroll.export_bank', 'payroll', p.id, { rows: rows.length }) }
    else if (kind === 'paye') data = rows.map(l => ({ employee_no: l.employee_no, name: l.employee_name, kra_pin: dec(l.kra_pin_enc), gross_pay: l.gross, taxable_pay: l.taxable, paye_before_relief: l.paye_before_relief, personal_relief: l.personal_relief, insurance_relief: l.insurance_relief, paye: l.paye }))
    else if (kind === 'nssf') data = rows.map(l => ({ employee_no: l.employee_no, name: l.employee_name, national_id: dec(l.national_id_enc), nssf_no: dec(l.nssf_no_enc), employee: l.nssf_ee, employer: l.nssf_er, total: r2(Number(l.nssf_ee) + Number(l.nssf_er)) }))
    else if (kind === 'shif') data = rows.map(l => ({ employee_no: l.employee_no, name: l.employee_name, national_id: dec(l.national_id_enc), sha_no: dec(l.sha_no_enc), contribution: l.sha }))
    else if (kind === 'housing') data = rows.map(l => ({ employee_no: l.employee_no, name: l.employee_name, kra_pin: dec(l.kra_pin_enc), employee: l.housing_ee, employer: l.housing_er, total: r2(Number(l.housing_ee) + Number(l.housing_er)) }))
    else if (kind === 'summary') data = rows.map(l => ({ employee_no: l.employee_no, name: l.employee_name, basic: l.basic, allowances: l.allowances, overtime: l.overtime, non_taxable: l.non_taxable, gross: l.gross, paye: l.paye, nssf: l.nssf_ee, shif: l.sha, housing_levy: l.housing_ee, other_deductions: l.other_deductions, net: l.net, employer_cost: l.employer_cost }))
    else throw new HttpError(404, 'Unknown schedule')
    if (['paye', 'nssf', 'shif', 'housing'].includes(kind)) await audit(pool, u, `payroll.export_${kind}`, 'payroll', p.id, { rows: rows.length })
    res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="payroll-${p.year}-${String(p.month).padStart(2, '0')}-${kind}.csv"`); res.send('\ufeff' + toCsv(data))
  })

  // ---- payslips: an employee sees only released ones of their own ----
  app.get('/api/payslips', self, async (req, res) => {
    const u = me(res), q = z.object({ employeeId: uuid.optional() }).parse(req.query), id = q.employeeId ?? u.employee_id; if (!id) return void res.json([])
    if (id !== u.employee_id && !PAY_ROLES.includes(u.role)) throw new HttpError(403, 'You can only see your own payslips')
    res.json((await pool.query(`SELECT p.id AS period_id,p.year,p.month,p.status,l.gross,l.total_deductions,l.net,l.paye FROM payroll_lines l JOIN payroll_periods p ON p.id=l.period_id WHERE l.employee_id=$1 AND l.account_id=$2 AND ($3::boolean OR p.status IN ('approved','paid')) ORDER BY p.year DESC,p.month DESC LIMIT 60`, [id, u.account_id, id !== u.employee_id])).rows)
  })
  app.get('/api/payslips/:periodId/pdf', self, async (req, res) => {
    const u = me(res), q = z.object({ employeeId: uuid.optional() }).parse(req.query), id = q.employeeId ?? u.employee_id; if (!id) throw new HttpError(404, 'Payslip not found'); if (id !== u.employee_id && !PAY_ROLES.includes(u.role)) throw new HttpError(403, 'You can only see your own payslips')
    const l = (await pool.query(`SELECT l.*,p.year,p.month,p.status FROM payroll_lines l JOIN payroll_periods p ON p.id=l.period_id WHERE l.period_id=$1 AND l.employee_id=$2 AND l.account_id=$3 AND ($4::boolean OR p.status IN ('approved','paid'))`, [uuid.parse(req.params.periodId), id, u.account_id, id !== u.employee_id])).rows[0]; if (!l) throw new HttpError(404, 'Payslip not found')
    const e = (await pool.query('SELECT e.employee_no,e.bank_name,e.bank_last4,p.title AS position,d.name AS department FROM employees e LEFT JOIN positions p ON p.id=e.position_id LEFT JOIN departments d ON d.id=e.department_id WHERE e.id=$1', [id])).rows[0], co = (await pool.query('SELECT coalesce(s.legal_name,a.name) AS name,s.address,s.phone FROM accounts a LEFT JOIN account_settings s ON s.account_id=a.id WHERE a.id=$1', [u.account_id])).rows[0]
    await audit(pool, u, 'payslip.download', 'employee', id, { period: l.period_id }); startPdf(res as Response, `payslip-${e.employee_no}-${l.year}-${String(l.month).padStart(2, '0')}.pdf`, doc => payslipPdf(doc, co, { year: l.year, month: l.month }, l, { employee_no: e.employee_no, position: e.position, department: e.department, bank: e.bank_name ? `${e.bank_name}${e.bank_last4 ? ' ending ' + e.bank_last4 : ''}` : null }))
  })
}
