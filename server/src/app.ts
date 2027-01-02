import express, { type NextFunction, type Request, type Response } from 'express'
import helmet from 'helmet'
import cors from 'cors'
import path from 'node:path'
import fs from 'node:fs'
import { ZodError } from 'zod'
import { smtpMailer } from './mail.js'
import { daraja } from './mpesa.js'
import { africasTalking } from './sms.js'
import { createStorage } from './storage.js'
import { whatsappCloud } from './whatsapp.js'
import { webPush, setPushSender } from './push.js'
import { HttpError, authenticate, makeNotifier, secret, me, need } from './core.js'
import { pool } from './db.js'
import type { Deps } from './deps.js'
import { registerAuthPublic, registerAccount } from './auth.js'
import { registerBilling, registerBillingPublic } from './billing.js'
import { registerOrg } from './org.js'
import { registerEmployees } from './employees.js'
import { registerTasks } from './tasks.js'
import { registerRecruitment } from './recruitment.js'
import { registerLeave } from './leave.js'
import { registerAttendance } from './attendance.js'
import { registerPayroll } from './payroll.js'
import { registerPerformance } from './performance.js'
import { registerSelfService } from './selfservice.js'
import { registerDocuments } from './documents.js'
import { registerReports } from './reports.js'
import { registerSettings } from './settings.js'
import { runDailyJobs } from './jobs.js'
import { httpTechdesk, announceToIt, registerTechdesk, registerTechdeskPublic } from './techdesk.js'

export function createApp(deps: Partial<Deps> = {}) {
  secret()
  const d: Deps = { mailer: deps.mailer ?? smtpMailer(), mpesa: deps.mpesa ?? daraja(), sms: deps.sms ?? africasTalking(), storage: deps.storage ?? createStorage(), whatsapp: deps.whatsapp ?? whatsappCloud(), push: deps.push ?? webPush(), techdesk: deps.techdesk ?? httpTechdesk() }
  setPushSender(d.push)
  const notify = makeNotifier(d.mailer)
  /** Starters and leavers: IT is told by email (the address is set in Settings). */
  const mailIt = async (accountId: string, subject: string, body: string) => { const it = (await pool.query('SELECT it_email FROM account_settings WHERE account_id=$1', [accountId])).rows[0]?.it_email; if (it) notify.send([it], subject, body) }
  /** When the company has connected TechDesk, a ticket is created there instead (and ticked off here when IT resolves it). */
  const notifyIt = async (accountId: string, subject: string, body: string, ctx?: { employeeId: string; kind: 'onboarding' | 'offboarding' }) => { if (ctx) return announceToIt(d, mailIt, accountId, ctx.employeeId, ctx.kind, subject, body); return mailIt(accountId, subject, body) }
  const app = express()
  app.set('trust proxy', 1)
  app.use(helmet({ contentSecurityPolicy: { directives: { ...helmet.contentSecurityPolicy.getDefaultDirectives(), 'img-src': ["'self'", 'data:', 'blob:'] } } }))
  app.use(cors({ origin: process.env.CORS_ORIGIN?.split(',') ?? false }))
  app.use(express.json({ limit: '1mb' }))

  registerAuthPublic(app, notify)
  registerBillingPublic(app)
  registerTechdeskPublic(app)
  app.use('/api', authenticate)
  registerAccount(app, notify)
  registerBilling(app, d, notify)
  registerOrg(app)
  registerEmployees(app, notifyIt)
  registerTasks(app)
  registerRecruitment(app, notifyIt)
  registerLeave(app)
  registerAttendance(app)
  registerPayroll(app, notify)
  registerPerformance(app)
  registerSelfService(app)
  registerDocuments(app, d)
  registerReports(app)
  registerSettings(app, d)
  registerTechdesk(app, d, mailIt)
  app.post('/api/jobs/run', need('admin'), async (_q, res) => { res.json(await runDailyJobs(d, notify, me(res).account_id, true)) })
  app.use('/api', (_q, _s, next) => next(new HttpError(404, 'Not found')))

  const dist = path.resolve(process.env.WEB_DIST ?? '../web/dist')
  if (fs.existsSync(dist)) {
    app.use(express.static(dist))
    app.use((req, res, next) => req.method === 'GET' ? res.sendFile(path.join(dist, 'index.html')) : next())
  }
  app.use((err: any, _q: Request, res: Response, _n: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: 'Invalid input', details: err.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`) })
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, details: err.details })
    if (err?.code === '23505') return res.status(409).json({ error: 'That record already exists (duplicate name, number, reference or email)' })
    if (err?.code === '23514') return res.status(400).json({ error: 'A value is out of range' })
    if (err?.code === '23503') return res.status(409).json({ error: 'This record is in use and cannot be changed that way' })
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'That file is too large (10 MB maximum)' })
    console.error(err)
    res.status(500).json({ error: 'Something went wrong on our side' })
  })
  ;(app as any).runJobs = () => runDailyJobs(d, notify)
  return app
}
