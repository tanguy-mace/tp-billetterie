#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
set -a
source "$ROOT_DIR/.env"
set +a

DB_URL="${SUPABASE_DB_URL:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}"
HASH_1="$(printf '%s' "$RESELLER_1_API_KEY" | sha256sum | awk '{print $1}')"
HASH_2="$(printf '%s' "$RESELLER_2_API_KEY" | sha256sum | awk '{print $1}')"

docker exec -i "$(docker ps --filter 'name=supabase_db_' --format '{{.Names}}' | head -n1)" \
  psql -U postgres -d postgres <<SQL
insert into public.app_config (key, value) values
  ('openfaas_url', '${OPENFAAS_INTERNAL_URL}'),
  ('webhook_secret', '${WEBHOOK_SECRET}')
on conflict (key) do update set value = excluded.value;

insert into public.channel_keys (channel_id, api_key_hash)
select id, '${HASH_1}' from public.channels where name = 'revendeur_1'
on conflict (channel_id) do update set api_key_hash = excluded.api_key_hash;

insert into public.channel_keys (channel_id, api_key_hash)
select id, '${HASH_2}' from public.channels where name = 'revendeur_2'
on conflict (channel_id) do update set api_key_hash = excluded.api_key_hash;
SQL

cat > "$ROOT_DIR/front/.env" <<ENV
VITE_SUPABASE_URL=${SUPABASE_URL}
VITE_SUPABASE_ANON_KEY=${SUPABASE_ANON_KEY}
ENV

echo "Configuration locale appliquée."
