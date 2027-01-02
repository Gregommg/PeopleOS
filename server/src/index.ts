import 'dotenv/config'
import { createApp } from './app.js'
import { migrate } from './db.js'
import { describeEmail } from './mail.js'
import { createStorage, storageStatus } from './storage.js'

await migrate()
console.log('Email:', describeEmail())
const st = storageStatus(createStorage()); console.log('File storage:', st.kind, st.warning ?? '')
const port = Number(process.env.PORT ?? 4000)
const app = createApp()
app.listen(port, () => console.log(`PeopleOS listening on port ${port}`))
// Daily housekeeping (leave build-up, carry-over, leavers, contract and probation alerts): checked every hour, each job runs once a day per employer.
const jobs = () => (app as any).runJobs().then((r: object) => console.log('Daily jobs:', JSON.stringify(r))).catch((e: Error) => console.error('Daily jobs failed:', e.message))
setTimeout(jobs, 60_000); setInterval(jobs, 3_600_000)
