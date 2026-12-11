import hashlib
import hmac
import io
import json
import os
import qrcode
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


def handle(event, context):
    supabase_url = get_secret("supabase-url", "SUPABASE_URL").rstrip("/")
    service_key = get_secret("supabase-service-key", "SUPABASE_SERVICE_ROLE_KEY")
    webhook_secret = get_secret("webhook-secret", "WEBHOOK_SECRET")

    raw_body = event.body if isinstance(event.body, bytes) else str(event.body or "").encode("utf-8")
    received_sig = get_header(event.headers, "x-signature")
    expected_sig = hmac.new(webhook_secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()

    if not webhook_secret or not hmac.compare_digest(received_sig, expected_sig):
        return {"statusCode": 401, "body": json.dumps({"error": "invalid_signature"})}

    try:
        payload = json.loads(raw_body.decode("utf-8"))
        reservation_id = payload["reservation_id"]
    except Exception:
        return {"statusCode": 400, "body": json.dumps({"error": "invalid_payload"})}

    auth_headers = {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
    }

    r = requests.get(
        f"{supabase_url}/rest/v1/reservations",
        params={
            "id": f"eq.{reservation_id}",
            "select": "id,event_id,user_id,channel_id,status,ticket_status,ticket_path",
        },
        headers=auth_headers,
        timeout=10,
    )
    rows = r.json() if r.ok else []
    if not rows:
        return {"statusCode": 404, "body": json.dumps({"error": "reservation_not_found"})}

    res = rows[0]
    if res["ticket_status"] == "ready" and res.get("ticket_path"):
        return {
            "statusCode": 200,
            "body": json.dumps({"status": "already_ready", "ticket_path": res["ticket_path"]}),
        }

    qr_data = json.dumps({"reservation_id": res["id"], "event_id": res["event_id"]})
    img = qrcode.make(qr_data)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    png_bytes = buf.getvalue()

    owner_prefix = res["user_id"] if res.get("user_id") else f"channels/{res['channel_id']}"
    ticket_path = f"{owner_prefix}/{res['id']}.png"

    up = requests.post(
        f"{supabase_url}/storage/v1/object/tickets/{ticket_path}",
        headers={
            **auth_headers,
            "Content-Type": "image/png",
            "x-upsert": "true",
        },
        data=png_bytes,
        timeout=10,
    )
    if not up.ok:
        return {"statusCode": 502, "body": json.dumps({"error": "upload_failed", "detail": up.text})}

    patch = requests.patch(
        f"{supabase_url}/rest/v1/reservations",
        params={"id": f"eq.{reservation_id}"},
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"ticket_status": "ready", "ticket_path": ticket_path},
        timeout=10,
    )
    if not patch.ok:
        return {"statusCode": 502, "body": json.dumps({"error": "update_failed", "detail": patch.text})}

    return {
        "statusCode": 200,
        "body": json.dumps({"status": "ready", "ticket_path": ticket_path}),
    }
