import { pool } from './db.js'
import { subState, pushNotification, type Notifier } from './core.js'
import { accrueLeave, rolloverLeave, leaveYearOf } from './leave.js'
import { finishExit } from './employees.js'
import { local } from './attendance.js'
import type { Deps } from './deps.js'

/** Daily housekeeping. Each job runs once per employer per day, even if the server restarts. */
export async function runDailyJobs(_d: Deps, notify: Notifier, accountId: string | null = null, force = false) {
  const accounts = (await pool.query('SELECT a.id,a.period_end,a.paid,s.leave_year_start_month,s.timezone FROM accounts a JOIN account_settings s ON s.account_id=a.id WHERE ($1::uuid IS NULL OR a.id=$1)', [accountId])).rows
  const out = { leave_accrued: 0, left: 0, alerts: 0 }
  const once = async (id: string, job: string) => force || (await pool.query('INSERT INTO job_runs(account_id,job,ran_on) VALUES($1,$2,current_date) ON CONFLICT DO NOTHING RETURNING 1', [id, job])).rowCount === 1
  for (const a of accounts) {
    if (subState(a) === 'suspended') continue
    try {
      const today = local(new Date(), a.timezone).date
      if (await once(a.id, 'leave')) { out.leave_accrued += await accrueLeave(pool, a.id, today); await rolloverLeave(pool, a.id, leaveYearOf(today, a.leave_year_start_month)) }
      if (await once(a.id, 'exits')) { const gone = (await pool.query("SELECT id FROM employees WHERE account_id=$1 AND status='on_notice' AND exit_date<=$2", [a.id, today])).rows; for (const g of gone) { await finishExit(pool, a.id, g.id); out.left++ } }
      if (await once(a.id, 'alerts')) {
        const hrUsers = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('hr','admin')", [a.id])).rows.map(x => x.id as string); const day = (n: number) => new Date(Date.parse(today) + n * 864e5).toISOString().slice(0, 10)
        const ends = (await pool.query("SELECT e.first_name||' '||e.last_name AS name,c.end_date FROM contracts c JOIN employees e ON e.id=c.employee_id WHERE c.account_id=$1 AND e.status<>'exited' AND c.end_date = ANY($2::date[])", [a.id, [day(30), day(14), day(7)]])).rows
        const prob = (await pool.query("SELECT first_name||' '||last_name AS name,probation_end FROM employees WHERE account_id=$1 AND status='probation' AND probation_end = ANY($2::date[])", [a.id, [day(30), day(14), day(7)]])).rows
        for (const c of ends) { await pushNotification(pool, hrUsers, `Contract ending: ${c.name}`, `The contract ends on ${String(c.end_date instanceof Date ? c.end_date.toISOString() : c.end_date).slice(0, 10)}. Renew it or start offboarding.`, '#/people'); out.alerts++ }
        for (const p of prob) { await pushNotification(pool, hrUsers, `Probation ending: ${p.name}`, `Probation ends on ${String(p.probation_end instanceof Date ? p.probation_end.toISOString() : p.probation_end).slice(0, 10)}. Confirm or extend.`, '#/people'); out.alerts++ }
        if (Number(today.slice(8, 10)) === 25 && !(await pool.query('SELECT 1 FROM payroll_periods WHERE account_id=$1 AND year=$2 AND month=$3', [a.id, Number(today.slice(0, 4)), Number(today.slice(5, 7))])).rowCount) { const pr = (await pool.query("SELECT id FROM users WHERE account_id=$1 AND active AND role IN ('payroll','admin')", [a.id])).rows.map(x => x.id as string); await pushNotification(pool, pr, 'Time to prepare this month\'s payroll', 'No payroll month has been opened yet.', '#/payroll'); out.alerts++ }
      }
    } catch (e) { console.error('daily job failed for account', a.id, (e as Error).message) }
  }
  if (!accountId) { const gone = (await pool.query('DELETE FROM documents WHERE retain_until IS NOT NULL AND retain_until < current_date RETURNING storage_key')).rows; for (const g of gone) await _d.storage.del(g.storage_key).catch(() => undefined); await pool.query('DELETE FROM sessions WHERE expires_at < now()'); await pool.query("DELETE FROM auth_tokens WHERE expires_at < now() - interval '7 days'") }
  void notify; return out
}
