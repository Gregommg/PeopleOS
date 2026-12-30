export type Whatsapp = { send(to: string, message: string): Promise<{ ok: boolean; id?: string; error?: string }> }
/**
 * WhatsApp Business Cloud API (Meta). Needs WHATSAPP_TOKEN and WHATSAPP_PHONE_ID.
 * WhatsApp only lets a business start a conversation with an APPROVED TEMPLATE. Set WHATSAPP_TEMPLATE to the name of a template whose body is a single variable, {{1}}
 * (for example the body text "{{1}}"); the message is sent through it. Without a template, free text is sent, which WhatsApp delivers only to people who wrote to
 * the school's number in the last 24 hours.
 */
export function whatsappCloud(): Whatsapp {
  return {
    async send(to, message) {
      const e = process.env
      if (!e.WHATSAPP_TOKEN || !e.WHATSAPP_PHONE_ID) return { ok: false, error: 'WhatsApp is not configured on this server' }
      const number = to.replace(/\D/g, '')
      const body = e.WHATSAPP_TEMPLATE
        ? { messaging_product: 'whatsapp', to: number, type: 'template', template: { name: e.WHATSAPP_TEMPLATE, language: { code: e.WHATSAPP_TEMPLATE_LANG || 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: message.replace(/\s*\n+\s*/g, ' ').slice(0, 1000) }] }] } }
        : { messaging_product: 'whatsapp', to: number, type: 'text', text: { body: message.slice(0, 4000) } }
      const r = await fetch(`https://graph.facebook.com/${e.WHATSAPP_API_VERSION || 'v21.0'}/${e.WHATSAPP_PHONE_ID}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${e.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const j = (await r.json().catch(() => ({}))) as any
      if (!r.ok) return { ok: false, error: String(j?.error?.message ?? r.status).slice(0, 200) }
      return { ok: true, id: j?.messages?.[0]?.id }
    },
  }
}
