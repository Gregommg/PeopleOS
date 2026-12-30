import assert from 'node:assert/strict'
import EmbeddedPostgres from 'embedded-postgres'
import request from 'supertest'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

export const PW = 'longenough1'
export const auth = (t: string) => ({ Authorization: `Bearer ${t}` })
export const ymd = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10)
export const dow = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay()
export const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10)
export const weekdayBack = (n: number) => { let d = ymd(0), c = 0; while (c < n) { d = addDays(d, -1); if (dow(d) >= 1 && dow(d) <= 5) c++ } return d }
/** The first Monday at least `minDays` from today. */
export const mondayAfter = (minDays: number) => { let d = ymd(minDays); while (dow(d) !== 1) d = addDays(d, 1); return d }
export const pdfText = (b: Buffer) => [...b.toString('latin1').matchAll(/<([0-9a-fA-F]+)>/g)].map(m => Buffer.from(m[1], 'hex').toString('latin1')).join('')

export async function boot(port: number, tag: string, overrides: Record<string, any> = {}) {
  const mails: { to: string[]; subject: string; text: string }[] = []
  const mailer = async (to: string[], subject: string, text: string) => { mails.push({ to, subject, text }) }
  const files = new Map<string, Buffer>()
  const storage = { kind: 'local' as const, async put(k: string, b: Buffer) { files.set(k, b) }, async get(k: string) { const b = files.get(k); if (!b) throw new Error('missing'); return b }, async del(k: string) { files.delete(k) } }
  const pushSent: any[] = []
  const push = { configured: () => true, publicKey: () => 'BKEY', async send(sub: any, payload: string) { pushSent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }) } }
  const pg = new EmbeddedPostgres({ databaseDir: fs.mkdtempSync(path.join(os.tmpdir(), `po-pg-${tag}-`)), user: 'rf', password: 'rf', port, persistent: false })
  await pg.initialise(); await pg.start(); await pg.createDatabase('peopleos')
  Object.assign(process.env, { DATABASE_URL: `postgres://rf:rf@localhost:${port}/peopleos`, JWT_SECRET: tag.repeat(40).slice(0, 40), NODE_ENV: 'test', APP_URL: 'https://app.test', TZ: 'UTC' })
  const db = await import('../src/db.js'); await db.migrate()
  const api = request((await import('../src/app.js')).createApp({ mailer, storage, push, ...overrides }))
  const get = (t: string, u: string) => api.get(u).set(auth(t)), post = (t: string, u: string, b: object = {}) => api.post(u).set(auth(t)).send(b), put = (t: string, u: string, b: object = {}) => api.put(u).set(auth(t)).send(b), patch = (t: string, u: string, b: object = {}) => api.patch(u).set(auth(t)).send(b), del = (t: string, u: string) => api.delete(u).set(auth(t))
  const bin = (t: string, u: string) => api.get(u).set(auth(t)).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', d => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))) })
  const tokenFor = (email: string) => mails.filter(m => m.to.includes(email)).at(-1)!.text.match(/token=([\w-]+)/)![1]
  async function accept(token: string) { const a = await api.post('/api/auth/accept-invite').send({ token, name: 'User', password: PW }); assert.equal(a.status, 201, JSON.stringify(a.body)); return { token: a.body.token as string, id: (await get(a.body.token, '/api/me')).body.id as string } }
  async function register(name: string, email: string, extra: object = {}) { const r = await api.post('/api/auth/register').send({ accountName: name, name: 'Head Admin', email, password: PW, planCode: 'standard', ...extra }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.token as string }
  async function join(admin: string, email: string, role: string) { assert.equal((await post(admin, '/api/invites', { email, role })).status, 201); return accept(tokenFor(email)) }
  async function login(adminOrHr: string, employeeId: string, email: string) { const r = await post(adminOrHr, '/api/portal-invites', { employeeId }); assert.equal(r.status, 201, JSON.stringify(r.body)); return accept(tokenFor(email)) }
  const close = async () => { await db.pool.end(); await pg.stop() }
  return { api, db, mails, files, pushSent, get, post, put, patch, del, bin, tokenFor, accept, register, join, login, close }
}
