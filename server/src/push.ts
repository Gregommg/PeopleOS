import { sendNotification, setVapidDetails } from 'web-push'
import { pool } from './db.js'

export type PushSub = { endpoint: string; keys: { p256dh: string; auth: string } }
export type Push = { configured(): boolean; publicKey(): string | null; send(sub: PushSub, payload: string): Promise<void> }
/** Web Push (the phone's own notification system). Needs VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT (for example mailto:you@school.ke). Make keys with: npx web-push generate-vapid-keys */
export function webPush(): Push {
  const e = process.env, ok = () => !!(e.VAPID_PUBLIC_KEY && e.VAPID_PRIVATE_KEY && e.VAPID_SUBJECT)
  return {
    configured: ok, publicKey: () => (ok() ? e.VAPID_PUBLIC_KEY! : null),
    async send(sub, payload) { setVapidDetails(e.VAPID_SUBJECT!, e.VAPID_PUBLIC_KEY!, e.VAPID_PRIVATE_KEY!); await sendNotification(sub, payload, { TTL: 3600 }) },
  }
}
let sender: Push | null = null
export const setPushSender = (p: Push) => { sender = p }
/** Sends a notification to every device the people have turned notifications on for. A device that no longer exists is forgotten. Never throws. */
export async function deliverPush(userIds: string[], title: string, body: string | null, link: string | null) {
  try {
    if (!sender || !sender.configured() || !userIds.length) return
    const subs = (await pool.query('SELECT id,endpoint,p256dh,auth FROM push_subscriptions WHERE user_id=ANY($1::uuid[])', [[...new Set(userIds)]])).rows
    const payload = JSON.stringify({ title, body: body ?? '', link: link ? '/' + link : '/' })
    await Promise.all(subs.map(async s => { try { await sender!.send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload) } catch (e: any) { if (e?.statusCode === 404 || e?.statusCode === 410) await pool.query('DELETE FROM push_subscriptions WHERE id=$1', [s.id]).catch(() => undefined); else console.error('push failed:', e?.message ?? e) } }))
  } catch (e) { console.error('push failed:', (e as Error).message) }
}
