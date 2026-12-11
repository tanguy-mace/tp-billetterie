# TP Billetterie (Supabase + OpenFaaS + Svelte JS)

Application de billetterie en local avec Supabase (Auth, Postgres + RLS, Storage, Realtime), OpenFaaS sur `k3d` (génération asynchrone de billets QR code + API revendeurs) et front Svelte JS minimal.

## Prérequis

- Docker
- Node.js + npm (`npx supabase`)
- `k3d`, `kubectl`, `faas-cli`, `helm` (ou `arkade`)

## Lancement complet

### 1. Démarrer Supabase en local

```bash
npx supabase start
npx supabase status
```

Créer `.env` à partir de `.env.example` et renseigner `SUPABASE_ANON_KEY` et `SUPABASE_SERVICE_ROLE_KEY` issus de `npx supabase status`.

### 2. Démarrer OpenFaaS CE sur k3d

```bash
k3d cluster create billetterie --no-lb -p "0.0.0.0:8080:31112@server:0:direct"

kubectl apply -f https://raw.githubusercontent.com/openfaas/faas-netes/master/namespaces.yml
PASSWORD=$(head -c 12 /dev/urandom | shasum | cut -d' ' -f1)
kubectl -n openfaas create secret generic basic-auth \
  --from-literal=basic-auth-user=admin \
  --from-literal=basic-auth-password="$PASSWORD"

helm repo add openfaas https://openfaas.github.io/faas-netes/
helm repo update
helm upgrade --install openfaas openfaas/openfaas \
  --namespace openfaas \
  --set openfaasPro=false \
  --set functionNamespace=openfaas-fn \
  --set serviceType=NodePort \
  --set faasnetes.imagePullPolicy=IfNotPresent \
  --set gateway.replicas=1 \
  --set queueWorker.replicas=1 \
  --set prometheus.create=false \
  --set alertmanager.create=false \
  --set faasIdler.create=false \
  --set ingressOperator.create=false

kubectl rollout status -n openfaas deploy/gateway
kubectl rollout status -n openfaas deploy/queue-worker

echo -n "$PASSWORD" | faas-cli login --username admin --password-stdin --gateway http://127.0.0.1:8080
```

### 3. Configurer les secrets et la base

```bash
./scripts/configure.sh

source .env
faas-cli secret create supabase-url --from-literal="http://host.k3d.internal:54321" --gateway http://127.0.0.1:8080
faas-cli secret create supabase-service-key --from-literal="$SUPABASE_SERVICE_ROLE_KEY" --gateway http://127.0.0.1:8080
faas-cli secret create webhook-secret --from-literal="$WEBHOOK_SECRET" --gateway http://127.0.0.1:8080
```

### 4. Construire et déployer les fonctions OpenFaaS

```bash
cd functions
faas-cli template store pull python3-http
faas-cli build -f stack.yml
k3d image import docker.io/tpbilletterie/generate-ticket:1.0 docker.io/tpbilletterie/reseller-api:1.0 -c billetterie
kubectl apply -f k8s-deploy.yaml
kubectl rollout status -n openfaas-fn deploy/generate-ticket
kubectl rollout status -n openfaas-fn deploy/reseller-api
cd ..
```

### 5. Lancer le front Svelte JS

```bash
cd front
npm install
npm run dev
```

Interface disponible sur `http://127.0.0.1:5173`.

## Vérifier le cloisonnement des données (RLS)

```bash
node tests/verify_rls.mjs
```

Contrôles vérifiés directement en base / API :
- Un participant ne peut pas modifier son rôle vers `organizer`.
- Un participant ne peut pas créer un événement.
- Un organisateur B ne peut pas modifier l'événement ni lire les réservations de l'organisateur A.
- Un participant B ne peut lire ni la réservation ni le QR code Storage du participant A.
- Le revendeur 2 ne voit aucune vente du revendeur 1 sur `GET /function/reseller-api/sales`.

## Test de charge multi-sites

```bash
node tests/load_test.mjs
```

Le script crée un événement de 100 places, envoie 300 demandes simultanées sur les 3 canaux (dont 30 rejeux d'`idempotency_key`), vérifie l'idempotence du webhook billet et la remise en vente après expiration. Le résultat enregistré figure dans `tests/load_test_result.txt`.
