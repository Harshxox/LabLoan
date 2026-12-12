"""Chat commands and reservation-service integration for LabLoan."""

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
import re
from secrets import token_hex
from time import monotonic
from uuid import uuid4
from zoneinfo import ZoneInfo

import httpx

from shipmas_tracking import track_shipmas_user

EXAMPLE = "Can I borrow a multimeter tomorrow from 14:00 to 16:00?"
TIME = r"(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})"
WINDOW = re.compile(
    rf"\b(today|tomorrow|\d{{4}}-\d{{2}}-\d{{2}})\s+(?:from\s+)?({TIME})\s*(?:to|until|–|-)\s*({TIME})(?!\d)",
    re.IGNORECASE,
)
CONFIRM = re.compile(r"^confirm\s+([a-f\d]{12})\s+as\s+(.{1,80})$", re.IGNORECASE)
BORROW_REQUEST = re.compile(r"^(?:(?:can|could|may)\s+i\s+)?(?:check availability (?:for|of)|borrow|find|reserve|book|check)\s+", re.IGNORECASE)


@dataclass
class Offer:
    sender: str
    item: dict
    start: datetime
    end: datetime
    request_id: str
    expires_at: float
    borrower: str | None = None
    tracked: bool = False


def parse_time(value: str) -> time:
    cleaned = re.sub(r"\s+", "", value).lower()
    if cleaned.endswith(("am", "pm")):
        return datetime.strptime(cleaned, "%I:%M%p" if ":" in cleaned else "%I%p").time()
    return datetime.strptime(cleaned, "%H:%M").time()


def words(value: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", value.casefold())) - {"a", "an", "the", "available", "kit", "demo"}


def milliseconds(value: datetime) -> int:
    return int(value.timestamp() * 1000)


class LoanChat:
    def __init__(self, base_url: str, timezone: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.zone = ZoneInfo(timezone)
        self.offers: dict[str, Offer] = {}

    async def request(self, path: str, *, params: dict | None = None, body: dict | None = None) -> dict:
        async with httpx.AsyncClient(timeout=httpx.Timeout(6.0, connect=3.0)) as client:
            response = await client.request(
                "POST" if body is not None else "GET", f"{self.base_url}/api{path}", params=params, json=body,
            )
        response.raise_for_status()
        return response.json()

    async def inventory(self, start: datetime, end: datetime) -> list[dict]:
        payload = await self.request("/inventory", params={"start": milliseconds(start), "end": milliseconds(end)})
        return payload["items"]

    def label(self, start: datetime, end: datetime) -> str:
        return f"{start:%d %b, %H:%M}–{end:%H:%M %Z}"

    async def reply(self, sender: str, message: str) -> str:
        message = message.strip().strip("?")
        now = datetime.now(self.zone)
        for code in [code for code, offer in self.offers.items() if offer.expires_at <= monotonic()]:
            del self.offers[code]

        confirmation = CONFIRM.fullmatch(message)
        if confirmation:
            return await self.confirm(sender, confirmation[1].upper(), confirmation[2].strip())
        if message.casefold().startswith("confirm"):
            return "Use the confirmation code from my reply. For example, `Confirm CODE as Asha`."

        match = WINDOW.search(message)
        if not match:
            if words(message) & {"list", "show", "status", "equipment", "catalog", "inventory"}:
                start = now + timedelta(minutes=15)
                items = await self.inventory(start, start + timedelta(hours=1))
                choices = ", ".join(item["name"] + (" (sample)" if item["demo"] else "") for item in items)
                return f"**LabLoan equipment**\n\n{choices or 'The lender has no equipment listed yet.'}\n\nAsk: {EXAMPLE}"
            return f"Tell me the equipment, date, and pickup and return times. For example: {EXAMPLE}"

        try:
            day = match[1].casefold()
            if day in {"today", "tomorrow"}:
                selected_date = now.date() + timedelta(days=day == "tomorrow")
            else:
                selected_date = date.fromisoformat(day)
            start = datetime.combine(selected_date, parse_time(match[2]), self.zone)
            end = datetime.combine(selected_date, parse_time(match[3]), self.zone)
        except ValueError:
            return f"Use a valid date and time. For example: {EXAMPLE}"
        if start <= now or end <= start or end > now + timedelta(days=90):
            return "Choose a future pickup time and a later return time on the same day, within 90 days."

        request = words(BORROW_REQUEST.sub("", message[:match.start()].strip()))
        items = await self.inventory(start, end)
        matches = [item for item in items if request and request <= (words(item["name"]) | words(item["id"]))]
        available = [item for item in matches if item["available"]]
        if not matches:
            return f"Tell me the exact item you want to check. For example: {EXAMPLE}"
        if not available:
            return f"That equipment is unavailable for {self.label(start, end)}. Try another time or item."

        item = available[0]
        if len(self.offers) >= 300:
            del self.offers[next(iter(self.offers))]
        code = token_hex(6).upper()
        self.offers[code] = Offer(sender, item, start, end, str(uuid4()), monotonic() + 600)
        inventory_note = "\n\nThis is a sample item." if item["demo"] else ""
        return (
            f"**{item['name']}** is available for {self.label(start, end)} at {item['location']}."
            f"{inventory_note}\n\nTo reserve it, reply `Confirm {code} as YOUR_NAME` within 10 minutes."
        )

    async def confirm(self, sender: str, code: str, borrower: str) -> str:
        offer = self.offers.get(code)
        if not offer or offer.sender != sender or offer.expires_at <= monotonic():
            return f"That quote has expired or is unavailable in this chat. Ask again: {EXAMPLE}"
        if not borrower or borrower.casefold() in {"your_name", "your name"}:
            return f"Replace YOUR_NAME with the name the lender should use. Reply `Confirm {code} as Asha`."
        if offer.borrower and offer.borrower != borrower:
            return "This confirmation code is tied to the original borrower name. Reuse that name or request a new quote."

        offer.borrower = borrower
        try:
            payload = await self.request("/reservations", body={
                "itemId": offer.item["id"], "start": milliseconds(offer.start), "end": milliseconds(offer.end),
                "borrower": borrower, "requestId": offer.request_id,
            })
        except httpx.HTTPStatusError as error:
            if error.response.status_code in {400, 404, 409}:
                self.offers.pop(code, None)
                return "The reservation could not be made for that window. Check availability for another time or item."
            raise

        reservation = payload["reservation"]
        if reservation["status"] != "reserved":
            return f"That reservation is already {reservation['status'].replace('_', ' ')}."
        if not offer.tracked and not offer.item["demo"]:
            track_shipmas_user(sender)
            offer.tracked = True
        prefix = "Sample reservation confirmed" if offer.item["demo"] else "Reservation confirmed"
        return (
            f"**{prefix}**\n\n{offer.item['name']} · {self.label(offer.start, offer.end)}"
            f"\n\nPickup at {offer.item['location']}. Show code **{reservation['pickupCode']}** to the lender."
        )
