import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const envPath = path.resolve(process.cwd(), '.env')
for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
  const m = line.match(/^([^#=]+)=(.*)$/)
  if (m) process.env[m[1].trim()] = m[2].trim()
}

const SUPABASE_URL = process.env.SUPABASE_URL
const ANON_KEY = process.env.SUPABASE_ANON_KEY
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
const OPENFAAS_URL = process.env.OPENFAAS_URL
const KEY_1 = process.env.RESELLER_1_API_KEY
const KEY_2 = process.env.RESELLER_2_API_KEY
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET

const serviceHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  'Content-Type': 'application/json'
}

async function createUser(email, password, role) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: serviceHeaders,
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { role } })
  })
  const created = await r.json()
  if (!r.ok) throw new Error(JSON.stringify(created))
  const login = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  })
  const sess = await login.json()
  if (!login.ok) throw new Error(JSON.stringify(sess))
  return { id: created.id, token: sess.access_token }
}

const runId = crypto.randomBytes(4).toString('hex')
const organizer = await createUser(`load-org-${runId}@test.local`, 'Pass1234!', 'organizer')

const evRes = await fetch(`${SUPABASE_URL}/rest/v1/events`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${organizer.token}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  },
  body: JSON.stringify({
    organizer_id: organizer.id,
    title: `Load Test ${runId}`,
    event_date: new Date(Date.now() + 86400000).toISOString(),
    location: 'Nantes',
    capacity: 100
  })
})
const [event] = await evRes.json()

const directUsers = []
for (let i = 0; i < 90; i++) {
  directUsers.push(await createUser(`load-u-${runId}-${i}@test.local`, 'Pass1234!', 'participant'))
}

const tasks = []

for (let i = 0; i < 90; i++) {
  const key = `direct-${runId}-${i}`
  const user = directUsers[i]
  const fn = async () => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/reserve_seat`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${user.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_event_id: event.id, p_idempotency_key: key })
    })
    if (!r.ok) return { channel: 'direct', ok: false }
    const row = await r.json()
    await fetch(`${SUPABASE_URL}/rest/v1/rpc/confirm_reservation`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${user.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_reservation_id: row.id })
    })
    return { channel: 'direct', ok: true, id: row.id }
  }
  tasks.push(fn)
  if (i < 10) tasks.push(fn)
}

for (const [channel, apiKey] of [['revendeur_1', KEY_1], ['revendeur_2', KEY_2]]) {
  for (let i = 0; i < 90; i++) {
    const key = `${channel}-${runId}-${i}`
    const fn = async () => {
      const r = await fetch(`${OPENFAAS_URL}/function/reseller-api/reserve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
        body: JSON.stringify({
          event_id: event.id,
          idempotency_key: key,
          buyer_ref: `${channel}-buyer-${i}`
        })
      })
      if (!r.ok) return { channel, ok: false }
      const row = await r.json()
      await fetch(`${OPENFAAS_URL}/function/reseller-api/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
        body: JSON.stringify({ reservation_id: row.id })
      })
      return { channel, ok: true, id: row.id }
    }
    tasks.push(fn)
    if (i < 10) tasks.push(fn)
  }
}

for (let i = tasks.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1))
  ;[tasks[i], tasks[j]] = [tasks[j], tasks[i]]
}

const started = Date.now()
await Promise.all(tasks.map((t) => t()))
const elapsedMs = Date.now() - started

const rowsRes = await fetch(
  `${SUPABASE_URL}/rest/v1/reservations?event_id=eq.${event.id}&select=id,status,ticket_status,ticket_path,idempotency_key,channel_id,channels(name)`,
  { headers: serviceHeaders }
)
const rows = await rowsRes.json()
const active = rows.filter((r) => r.status === 'confirmed' || r.status === 'pending')
const uniqueKeys = new Set(active.map((r) => `${r.channel_id}:${r.idempotency_key}`))
const duplicates = active.length - uniqueKeys.size

const byChannel = { direct: 0, revendeur_1: 0, revendeur_2: 0 }
for (const r of active) {
  byChannel[r.channels.name] = (byChannel[r.channels.name] || 0) + 1
}

const sample = active[0]
const webhookPayload = JSON.stringify({
  reservation_id: sample.id,
  event_id: event.id,
  user_id: null,
  channel_id: sample.channel_id
})
const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(webhookPayload).digest('hex')
const replay1 = await fetch(`${OPENFAAS_URL}/function/generate-ticket`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
  body: webhookPayload
})
const replay2 = await fetch(`${OPENFAAS_URL}/function/generate-ticket`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
  body: webhookPayload
})
const replay2Body = await replay2.json()

const expEvRes = await fetch(`${SUPABASE_URL}/rest/v1/events`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${organizer.token}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  },
  body: JSON.stringify({
    organizer_id: organizer.id,
    title: `Expiration Test ${runId}`,
    event_date: new Date(Date.now() + 86400000).toISOString(),
    location: 'Nantes',
    capacity: 1
  })
})
const [expEv] = await expEvRes.json()

await fetch(`${OPENFAAS_URL}/function/reseller-api/reserve`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY_1 },
  body: JSON.stringify({
    event_id: expEv.id,
    idempotency_key: `exp-1-${runId}`,
    ttl_seconds: 2
  })
})
await new Promise((r) => setTimeout(r, 2500))
await fetch(`${SUPABASE_URL}/rest/v1/rpc/release_expired_reservations`, {
  method: 'POST',
  headers: serviceHeaders,
  body: '{}'
})
const afterExp = await fetch(`${OPENFAAS_URL}/function/reseller-api/reserve`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY_2 },
  body: JSON.stringify({
    event_id: expEv.id,
    idempotency_key: `exp-2-${runId}`,
    ttl_seconds: 600
  })
})

const report = [
  `Date : ${new Date().toISOString()}`,
  `Capacite evenement : 100`,
  `Demandes simultanees lancees : ${tasks.length} (dont 30 rejeux d'idempotency_key)`,
  `Duree : ${elapsedMs} ms`,
  `Places vendues : ${active.length}`,
  `Doublons : ${duplicates}`,
  `Decompte par canal :`,
  `  - direct : ${byChannel.direct}`,
  `  - revendeur_1 : ${byChannel.revendeur_1}`,
  `  - revendeur_2 : ${byChannel.revendeur_2}`,
  `Idempotence webhook billet (2e appel) : status=${replay2.status} body=${JSON.stringify(replay2Body)}`,
  `Remise en vente apres expiration : ${afterExp.status === 201 ? 'OK (place liberee et revendue)' : 'FAIL'}`
].join('\n')

console.log(report)
fs.writeFileSync(path.resolve(process.cwd(), 'tests/load_test_result.txt'), report + '\n')

if (active.length !== 100 || duplicates !== 0 || afterExp.status !== 201 || !replay1.ok || !replay2.ok) {
  process.exit(1)
}
