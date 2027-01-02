import type { Express } from 'express'
import crypto from 'node:crypto'
import { z } from 'zod'
import { rateLimit } from 'express-rate-limit'
import { pool, tx } from './db.js'
import { HttpError, me, need, audit, employeeOf, HR_ROLES, type U } from './core.js'
import { encrypt, decrypt } from './secrets.js'
import type { Deps } from './deps.js'

const TEST = process.env.NODE_ENV === 'test'
/** A public https address only. Plain http to this computer is allowed in tests. Addresses on a private network are refused. */
export function publicUrl(raw: string): string | null {
  let u: URL; try { u = new URL(raw) } catch { return null }
  if (u.username || u.password) return null
  if (TEST && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname)) return u.toString().replace(/\/$/, '')
  if (u.protocol !== 'https:') return null
  const h = u.hostname.toLowerCase()
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.startsWith('[')) return null
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/); if (m) { const [a, b] = [Number(m[1]), Number(m[2])]; if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return null }
  return u.toString().replace(/\/$/, '')
}
export type TdConfig = { url: string; key: string }
export type TdTicket = { id: string; number: number; status: string; duplicate?: boolean }
export type Techdesk = { createTicket(cfg: TdConfig, payload: Record<string, unknown>): Promise<TdTicket>; ping(cfg: TdConfig): Promise<{ organisation: string }> }
/** Talks to TechDesk over HTTPS with the integration key (made in TechDesk under Connections). */
export function httpTechdesk(): Techdesk {
  const call = async (cfg: TdConfig, path: string, body?: unknown) => {
    const r = await fetch(`${cfg.url}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${cfg.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000), redirect: 'error' })
    const j: any = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error ? `TechDesk said: ${j.error}${j.details ? ' (' + j.details.join('; ') + ')' : ''}` : `TechDesk answered ${r.status}`); return j
  }
  return { createTicket: (cfg, payload) => call(cfg, '/api/integrations/tickets', payload), ping: cfg => call(cfg, '/api/integrations/ping') }
}

async function config(accountId: string): Promise<{ cfg: TdConfig | null; secret: string | null }> {
  const s = (await pool.query('SELECT techdesk_url,techdesk_key_enc,techdesk_hook_secret FROM account_settings WHERE account_id=$1', [accountId])).rows[0]
  return { cfg: s?.techdesk_url && s.techdesk_key_enc ? { url: s.techdesk_url, key: decrypt(s.techdesk_key_enc) } : null, secret: s?.techdesk_hook_secret ?? null }
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300)

/** Tells IT that someone is joining or leaving: a TechDesk ticket if connected (which comes back when IT resolves it), otherwise an email to the IT contact. */
export async function announceToIt(d: Deps, notifyMail: (accountId: string, subject: string, body: string) => Promise<void>, accountId: string, employeeId: string, kind: 'onboarding' | 'offboarding', fallbackSubject: string, fallbackBody: string) {
  const { cfg, secret } = await config(accountId)
  if (!cfg) return notifyMail(accountId, fallbackSubject, fallbackBody)
  const e = (await pool.query(`SELECT e.*,m.first_name||' '||m.last_name AS manager,m.work_email AS manager_email,p.title AS position,dp.name AS department FROM employees e LEFT JOIN employees m ON m.id=e.manager_id LEFT JOIN positions p ON p.id=e.position_id LEFT JOIN departments dp ON dp.id=e.department_id WHERE e.id=$1 AND e.account_id=$2`, [employeeId, accountId])).rows[0]; if (!e) return
  const tasks = (await pool.query("SELECT title,due_date FROM employee_tasks WHERE employee_id=$1 AND kind=$2 AND owner_role='it' ORDER BY sort", [employeeId, kind])).rows
  const link = (await pool.query(`INSERT INTO techdesk_links(account_id,employee_id,kind) VALUES($1,$2,$3) ON CONFLICT (employee_id,kind) DO UPDATE SET updated_at=now() RETURNING id,ticket_number`, [accountId, employeeId, kind])).rows[0]
  const date = String(kind === 'onboarding' ? e.hire_date instanceof Date ? e.hire_date.toISOString() : e.hire_date : e.exit_date instanceof Date ? e.exit_date.toISOString() : e.exit_date).slice(0, 10), name = `${e.first_name} ${e.last_name}`
  const description = [kind === 'onboarding' ? `${name} (${e.employee_no}) joins on ${date}${e.position ? ` as ${e.position}` : ''}${e.department ? ` in ${e.department}` : ''}.` : `${name} (${e.employee_no}) leaves on ${date}.`, e.manager ? `Manager: ${e.manager}.` : '', '', 'What IT needs to do:', ...(tasks.length ? tasks.map(t => `- ${t.title}`) : [kind === 'onboarding' ? '- Prepare equipment and system accounts' : '- Collect equipment and remove access']), '', 'Created automatically by PeopleOS. Resolve this ticket when all of it is done and PeopleOS will tick the tasks off.'].filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n')
  const hook = secret && process.env.APP_URL ? publicUrl(`${process.env.APP_URL.replace(/\/$/, '')}/api/integrations/techdesk/${secret}`) : null
  try {
    const t = await d.techdesk.createTicket(cfg, { title: `${kind === 'onboarding' ? 'New starter' : 'Leaver'}: ${name} (${e.employee_no})`, description, category: kind === 'onboarding' ? 'Onboarding' : 'Offboarding', priority: 'medium', ...(e.manager_email ? { requesterEmail: e.manager_email } : {}), source: 'peopleos', externalRef: link.id, ...(hook ? { callbackUrl: hook } : {}) })
    await pool.query("UPDATE techdesk_links SET ticket_number=$2,status='open',two_way=$3,error=NULL,updated_at=now() WHERE id=$1", [link.id, t.number, !!hook])
  } catch (x) {
    await pool.query("UPDATE techdesk_links SET status='failed',error=$2,updated_at=now() WHERE id=$1", [link.id, errText(x)])
    await notifyMail(accountId, fallbackSubject, `${fallbackBody}\n\n(PeopleOS could not create the TechDesk ticket: ${errText(x)})`)
  }
}

export function registerTechdeskPublic(app: Express) {
  const limiter = rateLimit({ windowMs: 60 * 1000, limit: TEST ? 10000 : 120 })
  // TechDesk calls this when a ticket we created changes status. The secret in the address says which employer it belongs to.
  app.post('/api/integrations/techdesk/:secret', limiter, async (req, res) => {
    const secret = z.string().min(20).max(80).parse(req.params.secret), s = (await pool.query('SELECT account_id FROM account_settings WHERE techdesk_hook_secret=$1', [secret])).rows[0]; if (!s) throw new HttpError(404, 'Not found')
    const b = z.object({ externalRef: z.string().uuid(), status: z.enum(['open', 'in_progress', 'resolved', 'closed']), number: z.number().int().optional() }).passthrough().parse(req.body)
    const l = (await pool.query('SELECT id,employee_id,kind,ticket_number FROM techdesk_links WHERE id=$1 AND account_id=$2', [b.externalRef, s.account_id])).rows[0]; if (!l) throw new HttpError(404, 'Unknown ticket')
    const done = b.status === 'resolved' || b.status === 'closed', no = b.number ?? l.ticket_number
    await tx(async c => {
      await c.query('UPDATE techdesk_links SET status=$2,updated_at=now(),resolved_at=CASE WHEN $3 THEN now() ELSE NULL END,ticket_number=COALESCE($4,ticket_number) WHERE id=$1', [l.id, b.status, done, no])
      if (done) await c.query("UPDATE employee_tasks SET done_at=now(),done_by=NULL,note=$3 WHERE employee_id=$1 AND kind=$2 AND owner_role='it' AND done_at IS NULL", [l.employee_id, l.kind, `Completed in TechDesk ticket TD-${no}`])
      else await c.query("UPDATE employee_tasks SET done_at=NULL,note=NULL WHERE employee_id=$1 AND kind=$2 AND owner_role='it' AND note LIKE 'Completed in TechDesk%'", [l.employee_id, l.kind])
      await c.query("INSERT INTO audit_logs(account_id,actor_id,action,entity,entity_id,detail) VALUES($1,NULL,'techdesk.status','employee',$2,$3)", [s.account_id, l.employee_id, JSON.stringify({ ticket: no, status: b.status, kind: l.kind })])
    })
    res.json({ ok: true })
  })
}

export function registerTechdesk(app: Express, d: Deps, notifyMail: (accountId: string, subject: string, body: string) => Promise<void>) {
  const admin = need('admin'), hr = need('admin', 'hr')
  app.get('/api/settings/techdesk', hr, async (_q, res) => {
    const u = me(res), s = (await pool.query('SELECT techdesk_url,techdesk_key_enc IS NOT NULL AS has_key,techdesk_hook_secret FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]
    const links = (await pool.query("SELECT count(*) FILTER (WHERE status IN ('open','in_progress'))::int AS open,count(*) FILTER (WHERE status IN ('resolved','closed'))::int AS resolved,count(*) FILTER (WHERE status='failed')::int AS failed FROM techdesk_links WHERE account_id=$1", [u.account_id])).rows[0]
    const app_ = process.env.APP_URL ?? '', hook = s.techdesk_hook_secret && app_ ? publicUrl(`${app_.replace(/\/$/, '')}/api/integrations/techdesk/${s.techdesk_hook_secret}`) : null
    res.json({ url: s.techdesk_url, connected: !!(s.techdesk_url && s.has_key), two_way: !!hook, links })
  })
  app.put('/api/settings/techdesk', admin, async (req, res) => {
    const u = me(res), b = z.object({ url: z.string().trim().max(300), key: z.string().trim().min(10).max(200).optional() }).parse(req.body), url = publicUrl(b.url); if (!url) throw new HttpError(400, 'Enter the public https address of your TechDesk, for example https://techdesk.yourcompany.co.ke')
    const cur = (await pool.query('SELECT techdesk_key_enc FROM account_settings WHERE account_id=$1', [u.account_id])).rows[0]; if (!b.key && !cur.techdesk_key_enc) throw new HttpError(400, 'Paste the integration key from TechDesk (Connections, Make a key)')
    await pool.query('UPDATE account_settings SET techdesk_url=$2,techdesk_key_enc=COALESCE($3,techdesk_key_enc),techdesk_hook_secret=COALESCE(techdesk_hook_secret,$4) WHERE account_id=$1', [u.account_id, url, b.key ? encrypt(b.key) : null, crypto.randomBytes(24).toString('hex')])
    await audit(pool, u, 'techdesk.connect', 'account', u.account_id, { url }); res.json({ ok: true })
  })
  app.delete('/api/settings/techdesk', admin, async (_q, res) => { const u = me(res); await pool.query('UPDATE account_settings SET techdesk_url=NULL,techdesk_key_enc=NULL WHERE account_id=$1', [u.account_id]); await audit(pool, u, 'techdesk.disconnect', 'account', u.account_id); res.json({ ok: true }) })
  app.post('/api/settings/techdesk/test', admin, async (_q, res) => {
    const { cfg } = await config(me(res).account_id); if (!cfg) throw new HttpError(400, 'Save the TechDesk address and key first')
    try { res.json({ ok: true, organisation: (await d.techdesk.ping(cfg)).organisation }) } catch (e) { throw new HttpError(502, `Could not reach TechDesk: ${errText(e)}`) }
  })
  // What IT has been told about one person, and a way to send it again.
  app.get('/api/employees/:id/techdesk', hr, async (req, res) => { const u = me(res), id = z.string().uuid().parse(req.params.id); await employeeOf(u, id); res.json((await pool.query('SELECT kind,ticket_number,status,two_way,error,updated_at,resolved_at FROM techdesk_links WHERE employee_id=$1 ORDER BY kind', [id])).rows) })
  app.post('/api/employees/:id/techdesk/send', hr, async (req, res) => {
    const u = me(res), id = z.string().uuid().parse(req.params.id), b = z.object({ kind: z.enum(['onboarding', 'offboarding']) }).parse(req.body), e = await employeeOf(u, id); if (!(await config(u.account_id)).cfg) throw new HttpError(400, 'TechDesk is not connected (Settings)')
    const existing = (await pool.query('SELECT status FROM techdesk_links WHERE employee_id=$1 AND kind=$2', [id, b.kind])).rows[0]; if (existing && existing.status !== 'failed') throw new HttpError(409, 'A ticket was already created for this')
    if (!(await pool.query('SELECT 1 FROM employee_tasks WHERE employee_id=$1 AND kind=$2', [id, b.kind])).rowCount) throw new HttpError(400, 'There is no checklist of that kind for this person')
    await announceToIt(d, notifyMail, u.account_id, id, b.kind, `${b.kind === 'onboarding' ? 'New starter' : 'Leaver'}: ${e.first_name} ${e.last_name}`, `${e.first_name} ${e.last_name}: please see the IT tasks in PeopleOS.`)
    const l = (await pool.query('SELECT status,error,ticket_number FROM techdesk_links WHERE employee_id=$1 AND kind=$2', [id, b.kind])).rows[0]; if (l?.status === 'failed') throw new HttpError(502, l.error ?? 'TechDesk could not be reached'); res.json({ ok: true, ticket: l?.ticket_number })
  })
  void HR_ROLES; void (0 as unknown as U)
}
