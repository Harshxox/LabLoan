"""LabLoan's Fetch.ai Agent Chat Protocol entry point."""

import argparse
import asyncio
import os
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from dotenv import load_dotenv
import httpx
from uagents import Agent, Context, Model, Protocol
from uagents.registration import AlmanacApiRegistrationPolicy
from uagents_core.contrib.protocols.chat import (
    ChatAcknowledgement,
    ChatMessage,
    TextContent,
    chat_protocol_spec,
)

from loan_chat import LoanChat

PROJECT_DIR = Path(__file__).resolve().parent
EXAMPLE_PROMPT = "Show LabLoan's demo equipment."
DEMO_EQUIPMENT = ("Multimeter", "Arduino starter kit", "USB-C adapter", "Tripod", "Breadboard kit")


class Health(Model):
    status: str = "ok"


def reply_to(text: str) -> str:
    if text.strip().lower() in {"hi", "hello", "status"}:
        return f"LabLoan is online. Try: {EXAMPLE_PROMPT}"

    items = "\n".join(f"- {item}" for item in DEMO_EQUIPMENT)
    return (
        "### LabLoan demo equipment\n\n"
        f"{items}\n\n"
        "This is a sample catalog. Club inventory and reservations will be available after the pilot setup."
    )


async def on_chat_message(ctx: Context, sender: str, message: ChatMessage, chat: LoanChat | None = None) -> None:
    await ctx.send(sender, ChatAcknowledgement(
        timestamp=datetime.now(timezone.utc), acknowledged_msg_id=message.msg_id,
    ))

    text = "\n".join(item.text.strip() for item in message.content if isinstance(item, TextContent)).strip()
    if text:
        try:
            reply = await asyncio.wait_for(chat.reply(sender, text), timeout=12) if chat else reply_to(text)
        except (TimeoutError, httpx.HTTPError, KeyError, ValueError):
            ctx.logger.warning("LabLoan reservation API did not return a usable result.")
            reply = "LabLoan could not finish that request. Retry the same message. If you were confirming, reuse the same code and name."
        await ctx.send(sender, ChatMessage(
            timestamp=datetime.now(timezone.utc), msg_id=uuid4(),
            content=[TextContent(type="text", text=reply)],
        ))


async def on_acknowledgement(ctx: Context, sender: str, message: ChatAcknowledgement) -> None:
    ctx.logger.debug("Reply acknowledged: %s", message.acknowledged_msg_id)


def make_agent(seed: str, port: int, mailbox: bool, chat: LoanChat | None = None) -> Agent:
    agent = Agent(
        name="LabLoan", seed=seed, port=port, mailbox=mailbox,
        registration_policy=AlmanacApiRegistrationPolicy(), report_events=False,
        publish_agent_details=True, readme_path=str(PROJECT_DIR / "AGENT_PROFILE.md"),
    )

    @agent.on_rest_get("/health", Health)
    async def health(ctx: Context) -> Health:
        return Health()

    protocol = Protocol(spec=chat_protocol_spec)

    @protocol.on_message(ChatMessage)
    async def handle(ctx: Context, sender: str, message: ChatMessage) -> None:
        await on_chat_message(ctx, sender, message, chat)

    protocol.on_message(ChatAcknowledgement)(on_acknowledgement)
    agent.include(protocol, publish_manifest=True)
    return agent


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the LabLoan Fetch.ai agent.")
    parser.add_argument("--env-file", type=Path, default=PROJECT_DIR / ".env")
    parser.add_argument("--address", action="store_true", help="Print the stable agent address and exit.")
    parser.add_argument("--local-test", metavar="PROMPT", help="Print a demo reply without contacting Agentverse.")
    args = parser.parse_args()
    load_dotenv(args.env_file)
    base_url = os.getenv("LABLOAN_API_BASE", "").strip()
    chat = LoanChat(base_url, os.getenv("LABLOAN_TIMEZONE", "Asia/Kolkata")) if base_url else None
    if args.local_test is not None:
        print(asyncio.run(chat.reply("local-smoke", args.local_test)) if chat else reply_to(args.local_test))
        return

    seed = os.getenv("AGENT_SEED", "").strip()
    if len(seed) < 32:
        parser.error("Set AGENT_SEED to a private, randomly generated value of at least 32 characters.")

    port = int(os.getenv("AGENT_PORT", "8001"))
    mailbox = os.getenv("AGENT_MAILBOX", "true").lower() == "true"
    agent = make_agent(seed, port, mailbox, chat)
    print(f"Agent address: {agent.address}", flush=True)
    print(f"Agentverse profile: https://agentverse.ai/agents/details/{agent.address}/profile", flush=True)
    if not args.address:
        agent.run()


if __name__ == "__main__":
    main()
