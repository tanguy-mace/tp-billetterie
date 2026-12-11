<script>
  import { onMount } from 'svelte'
  import { supabase } from './lib/supabase.js'

  let session = $state(null)
  let profile = $state(null)
  let events = $state([])
  let myReservations = $state([])
  let orgReservations = $state([])
  let qrUrls = $state({})
  let message = $state('')

  let authMode = $state('login')
  let email = $state('')
  let password = $state('')
  let role = $state('participant')

  let editId = $state(null)
  let title = $state('')
  let eventDate = $state('')
  let location = $state('')
  let capacity = $state(50)

  async function loadEvents() {
    const { data } = await supabase
      .from('events')
      .select('*')
      .gte('event_date', new Date().toISOString())
      .order('event_date', { ascending: true })
    events = data || []
  }

  async function loadProfile(userId) {
    const { data } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single()
    profile = data
  }

  async function loadMyReservations() {
    if (!session) return
    const { data } = await supabase
      .from('reservations')
      .select('*, events(title, event_date, location)')
      .eq('user_id', session.user.id)
      .order('created_at', { ascending: false })
    myReservations = data || []
    for (const r of myReservations) {
      if (r.status === 'confirmed' && r.ticket_status === 'ready' && r.ticket_path && !qrUrls[r.id]) {
        const { data: signed } = await supabase.storage
          .from('tickets')
          .createSignedUrl(r.ticket_path, 300)
        if (signed?.signedUrl) {
          qrUrls = { ...qrUrls, [r.id]: signed.signedUrl }
        }
      }
    }
  }

  async function loadOrgReservations() {
    if (!session || profile?.role !== 'organizer') return
    const { data } = await supabase
      .from('reservations')
      .select('*, events!inner(title, organizer_id), channels(name)')
      .eq('events.organizer_id', session.user.id)
      .order('created_at', { ascending: false })
    orgReservations = data || []
  }

  async function refreshUserData(sess) {
    session = sess
    profile = null
    myReservations = []
    orgReservations = []
    if (!sess) return
    await loadProfile(sess.user.id)
    if (profile?.role === 'participant') await loadMyReservations()
    if (profile?.role === 'organizer') await loadOrgReservations()
  }

  async function submitAuth(e) {
    e.preventDefault()
    message = ''
    if (authMode === 'signup') {
      const { error } = await supabase.auth.signUp({
        email,
        password,
        options: { data: { role } }
      })
      message = error ? error.message : 'Compte créé.'
    } else {
      const { error } = await supabase.auth.signInWithPassword({ email, password })
      if (error) message = error.message
    }
  }

  async function logout() {
    await supabase.auth.signOut()
    message = ''
  }

  async function saveEvent(e) {
    e.preventDefault()
    message = ''
    const payload = {
      title,
      event_date: new Date(eventDate).toISOString(),
      location,
      capacity: Number(capacity)
    }
    const res = editId
      ? await supabase.from('events').update(payload).eq('id', editId)
      : await supabase.from('events').insert({ ...payload, organizer_id: session.user.id })
    if (res.error) {
      message = res.error.message
      return
    }
    editId = null
    title = ''
    eventDate = ''
    location = ''
    capacity = 50
    await loadEvents()
  }

  function startEdit(ev) {
    editId = ev.id
    title = ev.title
    eventDate = ev.event_date.slice(0, 16)
    location = ev.location
    capacity = ev.capacity
  }

  async function reserve(eventId) {
    message = ''
    const { data: reserved, error: err1 } = await supabase.rpc('reserve_seat', {
      p_event_id: eventId,
      p_idempotency_key: crypto.randomUUID()
    })
    if (err1) {
      message = err1.message
      return
    }
    const { error: err2 } = await supabase.rpc('confirm_reservation', {
      p_reservation_id: reserved.id
    })
    if (err2) {
      message = err2.message
      return
    }
    await loadEvents()
    await loadMyReservations()
  }

  async function cancelReservation(id) {
    message = ''
    const { error } = await supabase.rpc('cancel_reservation', { p_reservation_id: id })
    if (error) {
      message = error.message
      return
    }
    await loadEvents()
    await loadMyReservations()
  }

  onMount(() => {
    loadEvents()
    supabase.auth.getSession().then(({ data }) => refreshUserData(data.session))

    const { data: authSub } = supabase.auth.onAuthStateChange((_evt, sess) => {
      refreshUserData(sess)
    })

    const channel = supabase
      .channel('billetterie-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'events' }, () => {
        loadEvents()
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reservations' }, () => {
        if (profile?.role === 'participant') loadMyReservations()
        if (profile?.role === 'organizer') loadOrgReservations()
      })
      .subscribe()

    return () => {
      authSub.subscription.unsubscribe()
      supabase.removeChannel(channel)
    }
  })
</script>

<main>
  <header>
    <h1>Billetterie</h1>
    {#if session}
      <div class="user-bar">
        <span>{session.user.email}</span>
        <span class="badge">{profile?.role}</span>
        <button class="ghost" onclick={logout}>Déconnexion</button>
      </div>
    {/if}
  </header>

  {#if message}
    <p class="notice">{message}</p>
  {/if}

  {#if !session}
    <section class="card">
      <h2>{authMode === 'login' ? 'Connexion' : 'Inscription'}</h2>
      <form class="row" onsubmit={submitAuth}>
        <input type="email" bind:value={email} placeholder="Email" required />
        <input type="password" bind:value={password} placeholder="Mot de passe" required />
        {#if authMode === 'signup'}
          <select bind:value={role}>
            <option value="participant">Participant</option>
            <option value="organizer">Organisateur</option>
          </select>
        {/if}
        <button type="submit">{authMode === 'login' ? 'Se connecter' : 'Créer un compte'}</button>
      </form>
      <button class="link" onclick={() => (authMode = authMode === 'login' ? 'signup' : 'login')}>
        {authMode === 'login' ? 'Créer un compte' : 'Déjà inscrit ? Se connecter'}
      </button>
    </section>
  {/if}

  <section class="card">
    <h2>Événements</h2>
    {#if events.length === 0}
      <p class="muted">Aucun événement.</p>
    {:else}
      <div class="list">
        {#each events as ev}
          {@const remaining = ev.capacity - ev.reserved_count}
          <div class="item">
            <div>
              <div class="title">{ev.title}</div>
              <div class="meta">{new Date(ev.event_date).toLocaleString()} · {ev.location}</div>
            </div>
            <div class="actions">
              <span class="badge" class:soldout={remaining <= 0}>
                {remaining} / {ev.capacity} places
              </span>
              {#if profile?.role === 'participant' && remaining > 0}
                <button onclick={() => reserve(ev.id)}>Réserver</button>
              {/if}
              {#if profile?.role === 'organizer' && ev.organizer_id === session?.user.id}
                <button class="ghost" onclick={() => startEdit(ev)}>Modifier</button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>

  {#if profile?.role === 'organizer'}
    <section class="card">
      <h2>{editId ? 'Modifier un événement' : 'Créer un événement'}</h2>
      <form class="row" onsubmit={saveEvent}>
        <input bind:value={title} placeholder="Titre" required />
        <input type="datetime-local" bind:value={eventDate} required />
        <input bind:value={location} placeholder="Lieu" required />
        <input type="number" min="1" bind:value={capacity} required />
        <button type="submit">{editId ? 'Enregistrer' : 'Créer'}</button>
        {#if editId}
          <button class="ghost" type="button" onclick={() => (editId = null)}>Annuler</button>
        {/if}
      </form>
    </section>

    <section class="card">
      <h2>Réservations de mes événements</h2>
      {#if orgReservations.length === 0}
        <p class="muted">Aucune réservation.</p>
      {:else}
        <table>
          <thead>
            <tr>
              <th>Événement</th>
              <th>Canal</th>
              <th>Statut</th>
              <th>Billet</th>
            </tr>
          </thead>
          <tbody>
            {#each orgReservations as r}
              <tr>
                <td>{r.events?.title}</td>
                <td><span class="badge">{r.channels?.name}</span></td>
                <td>{r.status}</td>
                <td>{r.ticket_status}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>
  {/if}

  {#if profile?.role === 'participant'}
    <section class="card">
      <h2>Mes billets</h2>
      {#if myReservations.length === 0}
        <p class="muted">Aucun billet.</p>
      {:else}
        <div class="list">
          {#each myReservations as r}
            <div class="item ticket">
              <div>
                <div class="title">{r.events?.title}</div>
                <div class="meta">
                  Réservation : {r.status}
                  {#if r.status === 'confirmed'}
                    · Billet : {r.ticket_status === 'ready' ? 'prêt' : 'en cours de génération'}
                  {/if}
                </div>
                {#if r.status === 'pending' || r.status === 'confirmed'}
                  <button class="ghost danger" onclick={() => cancelReservation(r.id)}>Annuler</button>
                {/if}
              </div>
              {#if r.status === 'confirmed' && qrUrls[r.id]}
                <img class="qr" src={qrUrls[r.id]} alt="QR code" width="128" height="128" />
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}
</main>

<style>
  :global(body) {
    margin: 0;
    background: #0c0e14;
    color: #e6e9f0;
    font-family: system-ui, -apple-system, sans-serif;
    font-size: 14px;
    line-height: 1.5;
  }

  main {
    max-width: 860px;
    margin: 0 auto;
    padding: 28px 20px 48px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 12px;
    border-bottom: 1px solid #1e2230;
  }

  h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: #f3f5fa;
  }

  h2 {
    margin: 0 0 14px;
    font-size: 14px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #9ba3b5;
  }

  .user-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    color: #b8c0d2;
  }

  .card {
    background: #131620;
    border: 1px solid #202536;
    border-radius: 10px;
    padding: 18px;
  }

  .notice {
    margin: 0;
    padding: 10px 14px;
    border-radius: 8px;
    background: #1b1922;
    border: 1px solid #5c4a2e;
    color: #e2c792;
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  input, select {
    background: #0c0e14;
    color: #e6e9f0;
    border: 1px solid #262c40;
    border-radius: 6px;
    padding: 8px 10px;
    font: inherit;
    flex: 1 1 150px;
  }

  input:focus, select:focus {
    outline: none;
    border-color: #c8a96a;
  }

  button {
    background: #c8a96a;
    color: #0c0e14;
    border: 1px solid #c8a96a;
    border-radius: 6px;
    padding: 8px 14px;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  button:hover {
    filter: brightness(1.08);
  }

  button.ghost {
    background: transparent;
    color: #cfd5e3;
    border-color: #2c334a;
    font-weight: 500;
  }

  button.ghost:hover {
    border-color: #4b5577;
  }

  button.danger {
    margin-top: 10px;
    color: #e08a8a;
    border-color: #4a2a2f;
  }

  button.link {
    margin-top: 10px;
    padding: 0;
    background: transparent;
    border: none;
    color: #c8a96a;
    font-weight: 500;
  }

  .list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 12px 14px;
    background: #0e1018;
    border: 1px solid #1d2232;
    border-radius: 8px;
  }

  .title {
    font-weight: 600;
    color: #f3f5fa;
  }

  .meta, .muted {
    margin: 2px 0 0;
    font-size: 13px;
    color: #8c95a8;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-shrink: 0;
  }

  .badge {
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 999px;
    background: #1b2030;
    border: 1px solid #2a3147;
    color: #c8d0e0;
  }

  .badge.soldout {
    color: #e08a8a;
    border-color: #4a2a2f;
  }

  .qr {
    background: #ffffff;
    padding: 6px;
    border-radius: 6px;
    display: block;
  }

  table {
    width: 100%;
    border-collapse: collapse;
  }

  th, td {
    text-align: left;
    padding: 9px 10px;
    border-bottom: 1px solid #1d2232;
  }

  th {
    font-size: 12px;
    font-weight: 600;
    color: #8c95a8;
  }
</style>
