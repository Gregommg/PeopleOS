import type { Mailer } from './mail.js'
import type { Mpesa } from './mpesa.js'
import type { Sms } from './sms.js'
import type { Storage } from './storage.js'
import type { Whatsapp } from './whatsapp.js'
import type { Push } from './push.js'
import type { Techdesk } from './techdesk.js'
export type Deps = { mailer: Mailer; mpesa: Mpesa; sms: Sms; storage: Storage; whatsapp: Whatsapp; push: Push; techdesk: Techdesk }
