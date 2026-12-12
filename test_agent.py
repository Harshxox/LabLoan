import unittest
from datetime import datetime, timezone
from unittest.mock import AsyncMock
from uuid import uuid4

from uagents_core.contrib.protocols.chat import (
    ChatAcknowledgement,
    ChatMessage,
    StartSessionContent,
    TextContent,
)

from agent import make_agent, on_chat_message


class LabLoanAgentTests(unittest.IsolatedAsyncioTestCase):
    async def test_text_is_acknowledged_before_the_demo_reply(self):
        context = AsyncMock()
        inbound = ChatMessage(
            timestamp=datetime.now(timezone.utc), msg_id=uuid4(),
            content=[TextContent(type="text", text="Show LabLoan's demo equipment.")],
        )
        await on_chat_message(context, "test-sender", inbound)
        acknowledgement, response = [call.args[1] for call in context.send.await_args_list]
        self.assertIsInstance(acknowledgement, ChatAcknowledgement)
        self.assertEqual(acknowledgement.acknowledged_msg_id, inbound.msg_id)
        self.assertIsInstance(response, ChatMessage)
        self.assertIn("Multimeter", response.content[0].text)
        self.assertIn("sample catalog", response.content[0].text)

    async def test_control_frame_only_receives_an_acknowledgement(self):
        context = AsyncMock()
        inbound = ChatMessage(timestamp=datetime.now(timezone.utc), msg_id=uuid4(), content=[StartSessionContent()])
        await on_chat_message(context, "test-sender", inbound)
        context.send.assert_awaited_once()
        self.assertIsInstance(context.send.await_args.args[1], ChatAcknowledgement)

    def test_same_seed_produces_same_public_address(self):
        seed = "test-only-labloan-deterministic-identity"
        first = make_agent(seed, 8001, False)
        second = make_agent(seed, 8002, False)
        self.assertTrue(first.address.startswith("agent1"))
        self.assertEqual(first.address, second.address)
