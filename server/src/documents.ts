import type { Express } from 'express'
import multer from 'multer'
import crypto from 'node:crypto'
import { z } from 'zod'
import { pool } from './db.js'
import { HttpError, me, need, audit, visibleEmployeeIds, HR_ROLES, type U } from './core.js'
import type { Deps } from './deps.js'

const uuid = z.string().uuid()
const TYPES = ['employee', 'contract', 'applicant', 'policy', 'discipline', 'leave'] as const
const MAGIC: [string, (b: Buffer) => boolean][] = [['application/pdf', b => b.subarray(0, 4).toString() === '%PDF'], ['image/jpeg', b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff], ['image/png', b => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))], ['image/webp', b => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP']]
const kind = (b: Buffer) => MAGIC.find(([, ok]) => ok(b))?.[0]
/** Whose record a file belongs to. `null` owner means company-wide (a policy) or HR-only (an applicant). */
async function ownerOf(accountId: string, type: string, id: string): Promise<{ ok: boolean; employeeId: string | null }> {
  const one = async (sql: string) => (await pool.query(sql, [id, accountId])).rows[0]
  if (type === 'employee') { const r = await one('SELECT id FROM employees WHERE id=$1 AND account_id=$2'); return { ok: !!r, employeeId: r?.id ?? null } }
  if (type === 'contract') { const r = await one('SELECT employee_id FROM contracts WHERE id=$1 AND account_id=$2'); return { ok: !!r, employeeId: r?.employee_id ?? null } }
  if (type === 'discipline') { const r = await one('SELECT employee_id FROM discipline WHERE id=$1 AND account_id=$2'); return { ok: !!r, employeeId: r?.employee_id ?? null } }
  if (type === 'leave') { const r = await one('SELECT employee_id FROM leave_requests WHERE id=$1 AND account_id=$2'); return { ok: !!r, employeeId: r?.employee_id ?? null } }
  if (type === 'applicant') { const r = await one('SELECT id FROM applicants WHERE id=$1 AND account_id=$2'); return { ok: !!r, employeeId: null } }
  const r = await one('SELECT id FROM policies WHERE id=$1 AND account_id=$2'); return { ok: !!r, employeeId: null }
}
async function canSee(u: U, doc: { entity_type: string; visible_to: string[]; sensitive: boolean }, owner: string | null) {
  if (HR_ROLES.includes(u.role)) return true
  if (doc.sensitive || doc.entity_type === 'applicant') return false
  if (doc.entity_type === 'policy') return doc.visible_to.includes('employee')
  if (!owner) return false
  if (u.employee_id === owner) return doc.visible_to.includes('employee')
  if (u.role === 'manager') { const vis = (await visibleEmployeeIds(u)) ?? []; return vis.includes(owner) && doc.visible_to.includes('manager') }
  return ['payroll', 'finance', 'auditor'].includes(u.role) && doc.visible_to.includes(u.role)     // a colleague never sees someone else's file, even if it is shared "with employees"
}

export function registerDocuments(app: Express, d: Deps) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } }), all = need('admin', 'hr', 'payroll', 'finance', 'manager', 'employee', 'auditor')
  app.post('/api/documents', need('admin', 'hr', 'employee', 'manager', 'payroll', 'finance'), upload.single('file'), async (req, res) => {
    const u = me(res), b = z.object({ entityType: z.enum(TYPES), entityId: uuid, name: z.string().trim().max(160).optional(), visibleTo: z.string().max(100).default('hr'), sensitive: z.enum(['true', 'false']).default('false'), retainUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body)
    if (!req.file) throw new HttpError(400, 'Choose a file to upload'); const mime = kind(req.file.buffer); if (!mime) throw new HttpError(400, 'Only PDF, JPG, PNG and WebP files are accepted')
    const o = await ownerOf(u.account_id, b.entityType, b.entityId); if (!o.ok) throw new HttpError(404, 'The record was not found')
    let visible = b.visibleTo.split(',').map(x => x.trim()).filter(x => ['hr', 'employee', 'manager', 'payroll', 'finance', 'auditor'].includes(x)); if (!visible.includes('hr')) visible.push('hr')
    if (!HR_ROLES.includes(u.role)) { if (!(b.entityType === 'leave' && o.employeeId === u.employee_id)) throw new HttpError(403, 'Only HR can add files here. You can attach a document to your own leave request.'); visible = ['hr', 'employee', 'manager'] }
    const key = `${u.account_id}/${crypto.randomUUID()}`; await d.storage.put(key, req.file.buffer, mime); const name = (b.name || req.file.originalname).replace(/[^\w.\- ()]/g, '_').slice(0, 160)
    const r = (await pool.query('INSERT INTO documents(account_id,entity_type,entity_id,name,mime,size,storage_key,visible_to,sensitive,retain_until,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id,name', [u.account_id, b.entityType, b.entityId, name, mime, req.file.size, key, visible, b.sensitive === 'true' && HR_ROLES.includes(u.role), b.retainUntil ?? null, u.id])).rows[0]
    await audit(pool, u, 'document.upload', b.entityType, b.entityId, { name, sensitive: b.sensitive === 'true' }); res.status(201).json(r)
  })
  app.get('/api/documents', all, async (req, res) => {
    const u = me(res), q = z.object({ entityType: z.enum(TYPES), entityId: uuid }).parse(req.query), o = await ownerOf(u.account_id, q.entityType, q.entityId); if (!o.ok) throw new HttpError(404, 'The record was not found')
    const rows = (await pool.query('SELECT id,entity_type,name,mime,size,visible_to,sensitive,created_at FROM documents WHERE account_id=$1 AND entity_type=$2 AND entity_id=$3 ORDER BY created_at DESC', [u.account_id, q.entityType, q.entityId])).rows, out = []
    for (const r of rows) if (await canSee(u, r, o.employeeId)) out.push(r); res.json(out)
  })
  app.get('/api/documents/:id/download', all, async (req, res) => {
    const u = me(res), doc = (await pool.query('SELECT * FROM documents WHERE id=$1 AND account_id=$2', [uuid.parse(req.params.id), u.account_id])).rows[0], o = doc && (await ownerOf(u.account_id, doc.entity_type, doc.entity_id))
    if (!doc || !o?.ok || !(await canSee(u, doc, o.employeeId))) throw new HttpError(404, 'Document not found')
    let body: Buffer; try { body = await d.storage.get(doc.storage_key) } catch { throw new HttpError(410, 'The file is no longer on the server (see the storage warning in Settings)') }
    if (doc.sensitive || doc.entity_type === 'employee') await audit(pool, u, 'document.download', doc.entity_type, doc.entity_id, { name: doc.name, sensitive: doc.sensitive })
    res.setHeader('Content-Type', doc.mime); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Disposition', `attachment; filename="${doc.name.replace(/"/g, '')}"`); res.send(body)
  })
  app.delete('/api/documents/:id', need('admin', 'hr'), async (req, res) => {
    const u = me(res), doc = (await pool.query('DELETE FROM documents WHERE id=$1 AND account_id=$2 RETURNING storage_key,name,entity_type,entity_id', [uuid.parse(req.params.id), u.account_id])).rows[0]; if (!doc) throw new HttpError(404, 'Document not found')
    await d.storage.del(doc.storage_key).catch(() => undefined); await audit(pool, u, 'document.delete', doc.entity_type, doc.entity_id, { name: doc.name }); res.json({ ok: true })
  })
}
