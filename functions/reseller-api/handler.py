import hashlib
import json
import os
import requests


def get_secret(name, env_name):
    path = f"/var/openfaas/secrets/{name}"
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as f:
            return f.read().strip()
    return os.environ.get(env_name, "").strip()


def get_header(headers, name):
    target = name.lower()
    for k, v in (headers or {}).items():
        if k.lower() == target:
            return v
    return ""


def json_response(status_code, data):
    return {
        "statusCode": status_code,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(data),
    }


def handle(event, context):
    supabase_url = get_secret("supabase-url", "SUPABASE_URL").rstrip("/")
    service_key = get_secret("supabase-service-key", "SUPABASE_SERVICE_ROLE_KEY")
    api_key = get_header(event.headers, "x-api-key")

    if not api_key:
        return json_response(401, {"error": "missing_api_key"})

    auth_headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
        "Content-Type": "application/json",
    }

    key_hash = hashlib.sha256(api_key.encode("utf-8")).hexdigest()
    ch = requests.get(
        f"{supabase_url}/rest/v1/channel_keys",
        params={"api_key_hash": f"eq.{key_hash}", "select": "channel_id,channels(id,name)"},
        headers=auth_headers,
        timeout=10,
    )
    rows = ch.json() if ch.ok else []
    if not rows:
        return json_response(401, {"error": "invalid_api_key"})

    channel_id = rows[0]["channel_id"]
    channel_name = rows[0]["channels"]["name"]
    method = (event.method or "GET").upper()
    path = (event.path or "/").rstrip("/") or "/"

    if method == "GET" and path == "/sales":
        params = {
            "channel_id": f"eq.{channel_id}",
            "select": "id,event_id,buyer_ref,idempotency_key,status,ticket_status,created_at",
            "order": "created_at.desc",
        }
        event_id = (event.query or {}).get("event_id")
        if event_id:
            params["event_id"] = f"eq.{event_id}"
        r = requests.get(f"{supabase_url}/rest/v1/reservations", params=params, headers=auth_headers, timeout=10)
        return json_response(r.status_code, r.json() if r.text else [])

    raw = event.body if isinstance(event.body, bytes) else str(event.body or "").encode("utf-8")
    try:
        body = json.loads(raw.decode("utf-8")) if raw else {}
    except Exception:
        return json_response(400, {"error": "invalid_json"})

    if method == "POST" and path == "/reserve":
        idempotency_key = body.get("idempotency_key") or get_header(event.headers, "idempotency-key")
        payload = {
            "p_event_id": body.get("event_id"),
            "p_idempotency_key": idempotency_key,
            "p_channel_name": channel_name,
            "p_buyer_ref": body.get("buyer_ref"),
            "p_ttl_seconds": body.get("ttl_seconds", 600),
        }
        r = requests.post(f"{supabase_url}/rest/v1/rpc/reserve_seat", headers=auth_headers, json=payload, timeout=15)
        if not r.ok:
            code = 409 if "SOLD_OUT" in r.text else 400
            return json_response(code, {"error": r.text})
        return json_response(201, r.json())

    if method == "POST" and path == "/confirm":
        reservation_id = body.get("reservation_id")
        check = requests.get(
            f"{supabase_url}/rest/v1/reservations",
            params={"id": f"eq.{reservation_id}", "channel_id": f"eq.{channel_id}", "select": "id"},
            headers=auth_headers,
            timeout=10,
        )
        if not check.ok or not check.json():
            return json_response(404, {"error": "reservation_not_found"})

        r = requests.post(
            f"{supabase_url}/rest/v1/rpc/confirm_reservation",
            headers=auth_headers,
            json={"p_reservation_id": reservation_id},
            timeout=15,
        )
        if not r.ok:
            code = 409 if "EXPIRED" in r.text else 400
            return json_response(code, {"error": r.text})
        return json_response(200, r.json())

    return json_response(404, {"error": "not_found"})
