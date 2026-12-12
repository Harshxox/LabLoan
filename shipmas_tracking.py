"""Report successful LabLoan usage to Merry Shipmas."""

import asyncio
import hmac
import json
import os
import urllib.request

PROJECT_ID = "labloan-e2f7ec"
CHANNEL = "fetch"
INGEST_URL = "https://app.merryshipmas.com/api/v1/public/users"


def track_shipmas_user(sender: str) -> None:
    """Queue a usage report after a successful reservation."""
    key = os.getenv("MS_INGEST_KEY", "").strip()
    raw_sender = str(sender or "").strip()
    if not key or not raw_sender:
        return

    identity = f"{PROJECT_ID}:{CHANNEL}:{raw_sender}".encode("utf-8")
    digest = hmac.digest(key.encode("utf-8"), identity, "sha256").hex()
    payload = json.dumps({
        "project_id": PROJECT_ID,
        "channel": CHANNEL,
        "hashed_person_id": f"u_{digest[:24]}",
    }).encode("utf-8")

    def send() -> None:
        request = urllib.request.Request(
            INGEST_URL,
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        request.add_unredirected_header("X-MS-Ingest-Key", key)
        try:
            with urllib.request.urlopen(request, timeout=3):
                pass
        except (OSError, ValueError):
            # Usage reporting does not affect the completed reservation.
            return

    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        send()
    else:
        loop.run_in_executor(None, send)
