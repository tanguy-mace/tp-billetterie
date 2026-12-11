# Architecture — Billetterie

## 1. Composants et flux

```mermaid
flowchart LR
  Front["Front Svelte JS"] -->|Auth / RPC / Realtime / Storage| Kong["Supabase API (Kong)"]
  R1["Script Revendeur 1"] -->|X-API-Key| Reseller["OpenFaaS : reseller-api"]
  R2["Script Revendeur 2"] -->|X-API-Key| Reseller
  Reseller -->|service_role RPC| Kong
  Kong --> Auth["Supabase Auth"]
  Kong --> PG["PostgreSQL + RLS + RPC"]
  Kong --> Storage["Supabase Storage (bucket privé)"]
  PG --> RT["Supabase Realtime"]
  RT -->|WebSocket| Front
  PG -->|pg_net webhook HMAC| NATS["OpenFaaS /async-function (NATS)"]
  NATS --> Ticket["OpenFaaS : generate-ticket"]
  Ticket -->|Upload QR PNG| Storage
  Ticket -->|ticket_status = ready| PG
```

- **Auth & RLS** : `profiles`, `events`, `reservations` et le bucket `tickets` sont protégés par RLS Postgres. Le front utilise uniquement la clé `anon`.
- **Stock partagé** : les 3 canaux (`direct`, `revendeur_1`, `revendeur_2`) passent par la même RPC Postgres `reserve_seat`.
- **Billets** : la confirmation déclenche un webhook signé HMAC-SHA256 vers OpenFaaS en asynchrone ; la fonction génère le QR code PNG, le dépose dans le bucket privé et passe le billet à `ready`.

## 2. Stock partagé, débit et résilience

- **Anti-survente** : la RPC `reserve_seat` pose un verrou pessimiste `SELECT ... FROM events WHERE id = $1 FOR UPDATE` avant d'expirer les `pending` dépassées, compter les places prises et insérer la réservation.
- **Coût en débit** : les écritures sur un même événement sont sérialisées une par une (*hot row contention*). Pour des événements de quelques centaines ou milliers de places cela tient sans difficulté, mais à très forte affluence simultanée sur un même événement la file d'attente de verrous augmente la latence (il faudrait alors un compteur atomique en mémoire type Redis ou du partitionnement de stock).
- **Perte de réponse côté revendeur** : si la réponse HTTP est perdue après validation en base, le revendeur renvoie la même requête avec la même `idempotency_key`. La contrainte `UNIQUE (channel_id, idempotency_key)` renvoie la réservation existante sans créer de doublon. Si la réservation n'est jamais confirmée, elle expire au bout de 10 minutes et la place retourne en stock.

## 3. Estimation de coût en production (50 événements / mois, 5 000 réservations / mois)

**Hypothèses** :
- 5 000 réservations/mois, ~3 000 utilisateurs actifs mensuels, ~50 000 requêtes API/mois.
- 1 QR code PNG ≈ 20 Ko → ~100 Mo/mois de stockage (1,2 Go/an) et ~100 Mo/mois d'egress.
- 5 000 invocations FaaS de 300 ms avec 256 Mo de RAM = `375 Go-s/mois` (+ ~5 000 appels `reseller-api`).

**Chiffrage mensuel** :
- **Supabase hébergé** : le volume tient dans le Free Tier (`0 $/mois`), mais en production fiable (pas de pause après inactivité, sauvegardes quotidiennes) il faut le plan **Pro à 25 $/mois**.
- **FaaS managé** (AWS Lambda ou Scaleway Functions) : `10 000` appels et `< 1 000 Go-s` → **< 0,10 $/mois** (couvert par le free tier).
- **Coûts annexes** : transfert sortant (egress) et rétention des logs (négligeables à ce volume, à surveiller si le trafic augmente).
- **Total estimé** : **~25 $/mois** (≈ `0,005 $` par réservation).

## 4. Risques de lock-in et sortie

- **Spécifique Supabase (couplage fort)** : SDK `supabase-js`, API auto-générée PostgREST, Supabase Auth (`auth.users`, `auth.uid()`), Supabase Realtime, API Storage et webhooks `pg_net`.
- **Spécifique OpenFaaS (couplage faible)** : manifeste `stack.yml`, signature `handle(event, context)`, route asynchrone `/async-function` (NATS).
- **À réécrire pour quitter Supabase** :
  - **Portable tel quel** : la base PostgreSQL (`pg_dump`), le schéma, les RPC SQL et les politiques RLS.
  - **À réécrire** : une API REST/CRUD pour remplacer PostgREST, un fournisseur OIDC (ex. Keycloak) pour l'authentification, un serveur WebSocket/SSE pour le temps réel, et un client S3 standard (MinIO, Scaleway, OVH) pour le stockage des QR codes.
- **Mesure pour réduire le risque** : conserver la logique métier critique en SQL PostgreSQL standard et isoler le code des fonctions derrière des adaptateurs simples (architecture hexagonale) avec une API stockage compatible S3.
