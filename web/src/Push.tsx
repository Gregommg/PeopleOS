import { useEffect, useState } from 'react'
import { api, errMsg } from './api'

const b64 = (s: string) => { const p = '='.repeat((4 - (s.length % 4)) % 4), raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...raw].map(c => c.charCodeAt(0))) }
type St = 'checking' | 'unsupported' | 'unconfigured' | 'blocked' | 'off' | 'on'
/** Notifications on this phone or computer, even when PeopleOS is closed. Each device is switched on separately. */
export function PushCard() {
  const [st, setSt] = useState<St>('checking'); const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false)
  useEffect(() => {
    (async () => {
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return setSt('unsupported')
      const s = await api<{ configured: boolean }>('/push/status'); if (!s.configured) return setSt('unconfigured')
      if (Notification.permission === 'denied') return setSt('blocked')
      const reg = await navigator.serviceWorker.getRegistration(); setSt((await reg?.pushManager.getSubscription()) ? 'on' : 'off')
    })().catch(() => setSt('unsupported'))
  }, [])
  async function enable() {
    setBusy(true); setMsg('')
    try {
      if ((await Notification.requestPermission()) !== 'granted') { setSt('blocked'); return }
      const { publicKey } = await api<{ publicKey: string }>('/push/key'); const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) }); await api('/push/subscribe', { body: sub.toJSON() }); setSt('on'); setMsg('Notifications are on for this device.')
    } catch (e) { setMsg(errMsg(e)) } finally { setBusy(false) }
  }
  async function disable() {
    setBusy(true); setMsg('')
    try { const reg = await navigator.serviceWorker.getRegistration(), sub = await reg?.pushManager.getSubscription(); if (sub) { await api('/push/unsubscribe', { body: { endpoint: sub.endpoint } }); await sub.unsubscribe() } setSt('off'); setMsg('Notifications are off for this device.') } catch (e) { setMsg(errMsg(e)) } finally { setBusy(false) }
  }
  return <div className="card"><h2>Notifications on this device</h2>
    {st === 'checking' && <p className="mute">Checking…</p>}
    {st === 'unsupported' && <p>This browser cannot show notifications when PeopleOS is closed. On an iPhone, first add PeopleOS to the Home Screen (Share, then Add to Home Screen) and open it from there. The bell inside the app still works.</p>}
    {st === 'unconfigured' && <p>Your employer has not switched on phone notifications yet. The bell inside the app still works.</p>}
    {st === 'blocked' && <p>Notifications are blocked for this site. Allow them in your browser's site settings, then come back here.</p>}
    {(st === 'off' || st === 'on') && <p>{st === 'on' ? 'On: you will get a notification for leave decisions, approvals, payslips and other things meant for you.' : 'Get a notification on this device when the school sends you something, even when PeopleOS is closed.'}</p>}
    <div className="acts">{st === 'off' && <button className="btn" disabled={busy} onClick={enable}>Turn on notifications</button>}{st === 'on' && <><button className="btn alt" disabled={busy} onClick={async () => { setBusy(true); try { await api('/push/test', { body: {} }); setMsg('A test notification was sent.') } catch (e) { setMsg(errMsg(e)) } finally { setBusy(false) } }}>Send a test</button><button className="btn alt" disabled={busy} onClick={disable}>Turn off</button></>}</div>
    {msg && <p role="status">{msg}</p>}</div>
}
