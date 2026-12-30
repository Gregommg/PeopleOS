import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { boot, pdfText } from './helpers.js'
import { computeStatutory, DEFAULT_PARAMS } from '../src/statutory.js'

let h: Awaited<ReturnType<typeof boot>>
const S: Record<string, any> = {}
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
before(async () => {
  h = await boot(54401, 'b'); S.A = await h.register('Payco Ltd', 'admin@payco.co'); S.HR = await h.join(S.A, 'hr@payco.co', 'hr'); S.PAY = await h.join(S.A, 'pay@payco.co', 'payroll'); S.FIN = await h.join(S.A, 'fin@payco.co', 'finance'); S.AUD = await h.join(S.A, 'aud@payco.co', 'auditor')
  const emp = async (b: object) => { const r = await h.post(S.HR.token, '/api/employees', { probationMonths: 0, startOnboarding: false, hireDate: '2026-01-01', bankName: 'KCB', bankAccount: '0011223344', kraPin: 'A111222333Z', nssfNo: 'N1', shaNo: 'S1', nationalId: '30000000', ...b }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.id as string }
  S.e1 = await emp({ firstName: 'Esther', lastName: 'One', workEmail: 'e1@payco.co', baseSalary: 100000 }); S.e2 = await emp({ firstName: 'Two', lastName: 'Unpaid', workEmail: 'e2@payco.co', baseSalary: 50000 }); S.e3 = await emp({ firstName: 'Three', lastName: 'Joiner', baseSalary: 30000, hireDate: '2026-11-16', bankAccount: '' })
  S.e4 = await emp({ firstName: 'Four', lastName: 'Plain', workEmail: 'e4@payco.co', baseSalary: 100000 }); S.e5 = await emp({ firstName: 'Five', lastName: 'Negative', baseSalary: 20000 })
  S.U1 = await h.login(S.HR.token, S.e1, 'e1@payco.co'); S.U4 = await h.login(S.HR.token, S.e4, 'e4@payco.co')
})
after(async () => { await h.close() })

test('a payroll month: pay, allowances, overtime, unpaid leave and part-month joiners are calculated and checked', async () => {
  const items = (await h.get(S.PAY.token, '/api/payroll/items')).body, I = (n: string) => items.find((i: any) => i.name === n).id
  assert.equal((await h.post(S.PAY.token, `/api/employees/${S.e1}/pay-items`, { payItemId: I('House allowance'), amount: 20000, startDate: '2026-01-01' })).status, 201); assert.equal((await h.post(S.PAY.token, `/api/employees/${S.e1}/pay-items`, { payItemId: I('Transport allowance'), amount: 5000, startDate: '2026-01-01' })).status, 201)
  assert.equal((await h.post(S.PAY.token, `/api/employees/${S.e1}/pay-items`, { payItemId: I('SACCO loan repayment'), amount: 4000, startDate: '2026-01-01' })).status, 201); assert.equal((await h.post(S.U1.token, `/api/employees/${S.e1}/pay-items`, { payItemId: I('Bonus'), amount: 99999 })).status, 403)
  const ut = (await h.get(S.HR.token, '/api/leave/types')).body.find((t: any) => t.name === 'Unpaid leave').id
  await h.db.pool.query("INSERT INTO leave_requests(account_id,employee_id,leave_type_id,start_date,end_date,days,status) SELECT account_id,$1,$2,'2026-11-09','2026-11-10',2,'approved' FROM employees WHERE id=$1", [S.e2, ut])
  await h.db.pool.query("INSERT INTO overtime_requests(account_id,employee_id,on_date,hours,day_kind,status) SELECT account_id,$1,'2026-11-12',10,'weekday','approved' FROM employees WHERE id=$1", [S.e1])
  assert.equal((await h.post(S.HR.token, '/api/payroll/periods', { year: 2026, month: 11 })).status, 403); const p = await h.post(S.PAY.token, '/api/payroll/periods', { year: 2026, month: 11 }); assert.equal(p.status, 201); S.p = p.body.id; assert.equal((await h.post(S.PAY.token, '/api/payroll/periods', { year: 2026, month: 11 })).status, 409)
  assert.equal((await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/inputs`, { employeeId: S.e1, payItemId: I('Expense reimbursement'), amount: 3000, note: 'Client trip' })).status, 201)
  const inp = await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/inputs`, { employeeId: S.e5, payItemId: I('Salary advance recovery'), amount: 50000 }); S.negInput = inp.body.id
  const prep = await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/prepare`); assert.equal(prep.status, 200, JSON.stringify(prep.body)); assert.equal(prep.body.employees, 5); assert.equal(prep.body.negative, 1)
  const lines = (await h.get(S.PAY.token, `/api/payroll/periods/${S.p}`)).body.lines as any[], L = (no: string) => lines.find(l => l.employee_name.startsWith(no))
  const plain = L('Four'); assert.deepEqual([plain.basic, plain.gross, plain.nssf_ee, plain.sha, plain.housing_ee, plain.paye_before_relief, plain.personal_relief, plain.paye, plain.net], [100000, 100000, 6000, 2750, 1500, 21708.35, 2400, 19308.35, 70441.65]); assert.equal(plain.employer_cost, 107550)                      // 100,000 + NSSF 6,000 + housing levy 1,500 + NITA 50
  const one = L('Esther'), ot = r2(10 * (100000 / 225) * 1.5); assert.equal(one.overtime, ot); assert.equal(one.allowances, 25000); assert.equal(one.non_taxable, 3000); assert.equal(one.gross, r2(100000 + 25000 + ot + 3000)); assert.equal(one.other_deductions, 4000)
  const s1 = computeStatutory(DEFAULT_PARAMS, { base: r2(100000 + 25000 + ot) }); assert.deepEqual([one.nssf_ee, one.sha, one.housing_ee, one.taxable, one.paye], [s1.nssf_ee, s1.sha, s1.housing_ee, s1.taxable, s1.paye]); assert.equal(one.net, r2(one.gross - s1.nssf_ee - s1.sha - s1.housing_ee - s1.paye - 4000))
  const two = L('Two'), cut = r2(50000 * 2 / 21); assert.equal(two.basic, r2(50000 - cut)); assert.equal(two.detail.unpaid_days, 2); assert.ok(two.warnings.some((w: string) => /unpaid leave/.test(w)))                                                 // November 2026 has 21 working days
  const joiner = L('Three'); assert.equal(joiner.basic, 15000); assert.ok(joiner.warnings.some((w: string) => /15 of 30 days/.test(w))); assert.ok(joiner.warnings.some((w: string) => /No bank account/.test(w)))
  const neg = L('Five'); assert.ok(neg.net < 0); assert.ok(neg.warnings.some((w: string) => /NEGATIVE NET PAY/.test(w)))
  assert.equal((await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/prepare`)).body.employees, 5); const t1 = (await h.get(S.PAY.token, `/api/payroll/periods/${S.p}`)).body.totals; assert.equal(Number((await h.db.pool.query('SELECT sum(net) AS n FROM payroll_lines WHERE period_id=$1', [S.p])).rows[0].n), t1.net)    // preparing again does not double-count overtime
  assert.equal((await h.db.pool.query("SELECT count(*)::int AS n FROM overtime_requests WHERE payroll_period_id=$1", [S.p])).rows[0].n, 1)
})

test('approval needs a second person and clear numbers; payslips appear for employees only after approval', async () => {
  assert.equal((await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/approve`)).status, 403); assert.equal((await h.post(S.HR.token, `/api/payroll/periods/${S.p}/approve`)).status, 403)
  const bad = await h.post(S.FIN.token, `/api/payroll/periods/${S.p}/approve`); assert.equal(bad.status, 400); assert.match(bad.body.error, /negative net pay/)
  assert.equal((await h.del(S.PAY.token, `/api/payroll/inputs/${S.negInput}`)).status, 200); await h.post(S.A, `/api/payroll/periods/${S.p}/prepare`); assert.equal((await h.post(S.A, `/api/payroll/periods/${S.p}/approve`)).status, 403)            // the administrator prepared it, so someone else must approve
  await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/prepare`); assert.equal((await h.get(S.U1.token, '/api/payslips')).body.length, 0); assert.equal((await h.get(S.U1.token, `/api/payslips/${S.p}/pdf`)).status, 404)
  assert.equal((await h.post(S.FIN.token, `/api/payroll/periods/${S.p}/approve`)).status, 200); await new Promise(r => setTimeout(r, 250)); assert.ok(h.mails.some(m => m.to.includes('e1@payco.co') && /payslip is ready/.test(m.subject) && !/\d{4,}/.test(m.text.replace(/2026/g, ''))))              // told it is ready, with no amounts in the email
  const slips = (await h.get(S.U1.token, '/api/payslips')).body; assert.equal(slips.length, 1); assert.equal(slips[0].month, 11)
  const pdf = await h.bin(S.U1.token, `/api/payslips/${S.p}/pdf`); assert.equal(pdf.status, 200); assert.equal((pdf.body as Buffer).subarray(0, 5).toString(), '%PDF-'); const txt = pdfText(pdf.body as Buffer); assert.ok(txt.includes('Payslip: November 2026') && txt.includes('Net pay') && txt.includes('Esther One') && txt.includes('PAYE'))
  assert.equal((await h.get(S.U1.token, `/api/payslips/${S.p}/pdf?employeeId=${S.e4}`)).status, 403); assert.equal((await h.get(S.U4.token, `/api/payslips?employeeId=${S.e1}`)).status, 403); assert.equal((await h.get(S.HR.token, `/api/payslips/${S.p}/pdf?employeeId=${S.e1}`)).status, 200)
  assert.equal((await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/prepare`)).status, 400); assert.equal((await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/inputs`, { employeeId: S.e1, payItemId: (await h.get(S.PAY.token, '/api/payroll/items')).body[0].id, amount: 10 })).status, 400)
  assert.equal((await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/reopen`, { reason: 'A mistake' })).status, 403); assert.equal((await h.post(S.FIN.token, `/api/payroll/periods/${S.p}/reopen`, { reason: 'x' })).status, 400); assert.equal((await h.post(S.FIN.token, `/api/payroll/periods/${S.p}/reopen`, { reason: 'Wrong allowance entered' })).status, 200)
  assert.equal((await h.get(S.U1.token, '/api/payslips')).body.length, 0); assert.equal((await h.post(S.FIN.token, `/api/payroll/periods/${S.p}/approve`)).status, 200)                                                                                                         // reopened months are hidden from employees until approved again
  assert.equal((await h.get(S.U4.token, '/api/payroll/periods')).status, 403); assert.equal((await h.get(S.AUD.token, '/api/payroll/periods')).status, 200); assert.equal((await h.get(S.HR.token, `/api/payroll/periods/${S.p}`)).status, 200)
})

test('working schedules for the bank and the statutory returns, marking paid, and the log', async () => {
  const csv = (tok: string, kind: string) => h.get(tok, `/api/payroll/periods/${S.p}/export/${kind}`)
  assert.equal((await csv(S.HR.token, 'bank')).status, 403); assert.equal((await csv(S.AUD.token, 'bank')).status, 403); const bank = await csv(S.PAY.token, 'bank'); assert.equal(bank.status, 200); assert.match(bank.headers['content-type'], /text\/csv/); assert.ok(bank.text.includes('0011223344') && bank.text.includes('Esther One'))
  assert.ok((await csv(S.FIN.token, 'paye')).text.includes('A111222333Z')); assert.ok((await csv(S.FIN.token, 'nssf')).text.includes('N1')); assert.ok((await csv(S.FIN.token, 'shif')).text.includes('S1')); assert.ok((await csv(S.FIN.token, 'housing')).text.includes('employer')); assert.ok((await csv(S.FIN.token, 'summary')).text.includes('employer_cost')); assert.equal((await csv(S.FIN.token, 'nope')).status, 404)
  assert.ok((await h.get(S.A, '/api/audit')).body.some((l: any) => l.action === 'payroll.export_bank'))
  assert.equal((await h.post(S.HR.token, `/api/payroll/periods/${S.p}/paid`, { reference: 'EFT123' })).status, 403); assert.equal((await h.post(S.PAY.token, `/api/payroll/periods/${S.p}/paid`, { reference: 'EFT-NOV-2026' })).status, 200)
  assert.equal((await h.post(S.FIN.token, `/api/payroll/periods/${S.p}/reopen`, { reason: 'Too late to change' })).status, 400); assert.equal((await h.get(S.U1.token, '/api/payslips')).body[0].status, 'paid')
  const list = (await h.get(S.FIN.token, '/api/payroll/periods')).body; assert.equal(list[0].status, 'paid'); assert.equal(list[0].totals.employees, 5); assert.ok(list[0].totals.employer_cost > list[0].totals.gross)
  assert.equal((await h.get(S.PAY.token, '/api/reports/payroll-cost')).body[0].employees, 5); assert.equal((await h.get(S.U1.token, '/api/reports/payroll-cost')).status, 403)
})

test('statutory rates are dated tables that can be changed, and payroll refuses to run without them', async () => {
  const tabs = (await h.get(S.FIN.token, '/api/payroll/statutory')).body; assert.equal(tabs.length, 1); assert.equal(tabs[0].params.nssf.upper_limit, 108000)
  const next = JSON.parse(JSON.stringify(tabs[0].params)); next.sha.rate = 0.03
  assert.equal((await h.post(S.PAY.token, '/api/payroll/statutory', { effectiveFrom: '2027-01-01', params: next, note: 'Test change' })).status, 403); assert.equal((await h.post(S.FIN.token, '/api/payroll/statutory', { effectiveFrom: '2027-01-01', params: { ...next, nssf: { rate: 5, lower_limit: 1, upper_limit: 0 } }, note: 'Broken table' })).status, 400)
  assert.equal((await h.post(S.FIN.token, '/api/payroll/statutory', { effectiveFrom: '2026-10-01', params: next, note: 'Applies to an approved month' })).status, 409)                                                  // an approved month already used the old rates
  assert.equal((await h.post(S.FIN.token, '/api/payroll/statutory', { effectiveFrom: '2027-01-01', params: next, note: 'SHIF rate test' })).status, 201)
  const p2 = await h.post(S.PAY.token, '/api/payroll/periods', { year: 2027, month: 1 }); assert.equal(p2.status, 201); await h.db.pool.query("UPDATE employees SET hire_date='2026-01-01' WHERE hire_date>'2026-11-01'"); const prep = await h.post(S.PAY.token, `/api/payroll/periods/${p2.body.id}/prepare`); assert.equal(prep.status, 200, JSON.stringify(prep.body)); assert.equal(prep.body.table_effective_from, '2027-01-01')
  const line = (await h.get(S.PAY.token, `/api/payroll/periods/${p2.body.id}`)).body.lines.find((l: any) => l.employee_name.startsWith('Four')); assert.equal(line.sha, 3000)                                    // 3% of 100,000
  const old = await h.post(S.PAY.token, '/api/payroll/periods', { year: 2025, month: 12 }); const none = await h.post(S.PAY.token, `/api/payroll/periods/${old.body.id}/prepare`); assert.equal(none.status, 400); assert.match(none.body.error, /No statutory rates are in force/)
  assert.equal((await h.del(S.PAY.token, `/api/payroll/periods/${old.body.id}`)).status, 200); assert.equal((await h.del(S.PAY.token, `/api/payroll/periods/${S.p}`)).status, 400)
})
