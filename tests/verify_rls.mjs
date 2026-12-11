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

async function createUser(email, password, role) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, data: { role } })
  })
  const data = await r.json()
  if (!r.ok) throw new Error(JSON.stringify(data))
  return { id: data.user.id, token: data.access_token }
}

function assert(cond, label) {
  if (!cond) throw new Error(`FAIL: ${label}`)
  console.log(`PASS: ${label}`)
}

const suffix = crypto.randomBytes(4).toString('hex')
const orgA = await createUser(`orga-${suffix}@test.local`, 'Pass1234!', 'organizer')
const orgB = await createUser(`orgb-${suffix}@test.local`, 'Pass1234!', 'organizer')
const partA = await createUser(`parta-${suffix}@test.local`, 'Pass1234!', 'participant')
const partB = await createUser(`partb-${suffix}@test.local`, 'Pass1234!', 'participant')

const roleUpdate = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${partA.id}`, {
  method: 'PATCH',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${partA.token}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  },
  body: JSON.stringify({ role: 'organizer' })
})
const roleBody = await roleUpdate.json()
assert(Array.isArray(roleBody) && roleBody.length === 0, 'Participant ne peut pas changer son role')

const partCreateEv = await fetch(`${SUPABASE_URL}/rest/v1/events`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${partA.token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    organizer_id: partA.id,
    title: 'Interdit',
    event_date: new Date(Date.now() + 86400000).toISOString(),
    location: 'Nantes',
    capacity: 10
  })
})
assert(partCreateEv.status === 403, 'Participant ne peut pas creer un evenement')

const evRes = await fetch(`${SUPABASE_URL}/rest/v1/events`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${orgA.token}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  },
  body: JSON.stringify({
    organizer_id: orgA.id,
    title: 'Concert RLS',
    event_date: new Date(Date.now() + 86400000).toISOString(),
    location: 'Nantes',
    capacity: 10
  })
})
const [ev] = await evRes.json()
assert(evRes.ok && ev?.id, 'Organisateur A cree son evenement')

const orgBEdit = await fetch(`${SUPABASE_URL}/rest/v1/events?id=eq.${ev.id}`, {
  method: 'PATCH',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${orgB.token}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  },
  body: JSON.stringify({ title: 'Pirate' })
})
const orgBEditBody = await orgBEdit.json()
assert(Array.isArray(orgBEditBody) && orgBEditBody.length === 0, 'Organisateur B ne peut pas modifier evenement de A')

const rSeat = await fetch(`${SUPABASE_URL}/rest/v1/rpc/reserve_seat`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${partA.token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ p_event_id: ev.id, p_idempotency_key: crypto.randomUUID() })
})
const seat = await rSeat.json()
assert(rSeat.ok && seat?.id, 'Participant A reserve une place')

const cSeat = await fetch(`${SUPABASE_URL}/rest/v1/rpc/confirm_reservation`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${partA.token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ p_reservation_id: seat.id })
})
assert(cSeat.ok, 'Participant A confirme sa reservation')

const partBRead = await fetch(`${SUPABASE_URL}/rest/v1/reservations?id=eq.${seat.id}`, {
  headers: { apikey: ANON_KEY, Authorization: `Bearer ${partB.token}` }
})
assert((await partBRead.json()).length === 0, 'Participant B ne voit pas la reservation de A')

const orgBRead = await fetch(`${SUPABASE_URL}/rest/v1/reservations?event_id=eq.${ev.id}`, {
  headers: { apikey: ANON_KEY, Authorization: `Bearer ${orgB.token}` }
})
assert((await orgBRead.json()).length === 0, 'Organisateur B ne voit pas les reservations de A')

const orgARead = await fetch(`${SUPABASE_URL}/rest/v1/reservations?event_id=eq.${ev.id}`, {
  headers: { apikey: ANON_KEY, Authorization: `Bearer ${orgA.token}` }
})
assert((await orgARead.json()).length === 1, 'Organisateur A voit la reservation de son evenement')

let readyTicket = null
for (let i = 0; i < 20; i++) {
  const check = await fetch(`${SUPABASE_URL}/rest/v1/reservations?id=eq.${seat.id}`, {
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${partA.token}` }
  })
  const [row] = await check.json()
  if (row?.ticket_status === 'ready') {
    readyTicket = row
    break
  }
  await new Promise((r) => setTimeout(r, 500))
}
assert(Boolean(readyTicket?.ticket_path), 'Billet QR code genere en asynchrone via OpenFaaS')

const partBSign = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/tickets/${readyTicket.ticket_path}`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${partB.token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ expiresIn: 60 })
})
assert(!partBSign.ok, 'Participant B ne peut pas acceder au billet QR de A')

const partASign = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/tickets/${readyTicket.ticket_path}`, {
  method: 'POST',
  headers: {
    apikey: ANON_KEY,
    Authorization: `Bearer ${partA.token}`,
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ expiresIn: 60 })
})
assert(partASign.ok, 'Participant A accede a son billet QR')

const res1Reserve = await fetch(`${OPENFAAS_URL}/function/reseller-api/reserve`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-API-Key': KEY_1 },
  body: JSON.stringify({ event_id: ev.id, idempotency_key: `r1-${suffix}`, buyer_ref: 'client-r1' })
})
assert(res1Reserve.status === 201, 'Revendeur 1 reserve via API')

const res2Sales = await fetch(`${OPENFAAS_URL}/function/reseller-api/sales?event_id=${ev.id}`, {
  headers: { 'X-API-Key': KEY_2 }
})
assert((await res2Sales.json()).length === 0, 'Revendeur 2 ne voit pas les ventes de Revendeur 1')

const res1Sales = await fetch(`${OPENFAAS_URL}/function/reseller-api/sales?event_id=${ev.id}`, {
  headers: { 'X-API-Key': KEY_1 }
})
assert((await res1Sales.json()).length === 1, 'Revendeur 1 voit uniquement ses ventes')

await fetch(`${SUPABASE_URL}/rest/v1/events?id=eq.${ev.id}`, {
  method: 'DELETE',
  headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` }
})
console.log('Tous les controles de cloisonnement ont reussi.')
