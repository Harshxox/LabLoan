"""Integration checks for the student chat flow and real reservation API."""

import os
from pathlib import Path
import re
import subprocess
import unittest
from unittest.mock import patch

import httpx

from loan_chat import EXAMPLE, LoanChat


class LoanChatTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        project = Path(__file__).resolve().parent
        cls.server = subprocess.Popen(
            ["node", "server.mjs"], cwd=project, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, env={**os.environ, "NODE_ENV": "test", "RENDER": "", "PORT": "0", "HOST": "127.0.0.1",
                           "LABLOAN_DATA_FILE": ":memory:", "SUPABASE_URL": "", "SUPABASE_SECRET_KEY": "",
                           "LABLOAN_SUPABASE_GATEWAY_URL": "", "LABLOAN_SUPABASE_GATEWAY_KEY": "",
                           "LENDER_KEY": "chat-test-key"},
        )
        cls.addClassCleanup(cls.stop_server)
        line = cls.server.stdout.readline()
        cls.base = line.strip().split()[-1] if line else ""
        if not cls.base.startswith("http://127.0.0.1:"):
            raise RuntimeError(f"Test server failed to start: {line!r}")

    @classmethod
    def stop_server(cls):
        cls.server.terminate()
        cls.server.communicate(timeout=5)

    async def test_confirm_in_chat_creates_one_reservation_visible_to_lender(self):
        chat = LoanChat(self.base, "Asia/Kolkata")
        offer = await chat.reply("student-a", EXAMPLE)
        code = re.search(r"Confirm ([A-F0-9]{12}) as", offer)[1]
        second_offer = await chat.reply("student-b", EXAMPLE)
        second_code = re.search(r"Confirm ([A-F0-9]{12}) as", second_offer)[1]
        self.assertIn("unavailable in this chat", await chat.reply("student-b", f"Confirm {code} as Asha"))
        with patch("loan_chat.track_shipmas_user") as usage:
            first = await chat.reply("student-a", f"Confirm {code} as Asha")
            retry = await chat.reply("student-a", f"Confirm {code} as Asha")
        usage.assert_not_called()
        self.assertIn("Sample reservation confirmed", first)
        self.assertRegex(first, r"Show code \*\*[A-F0-9]{10}\*\*")
        self.assertEqual(first, retry)
        self.assertIn("could not be made", await chat.reply("student-b", f"Confirm {second_code} as Ben"))
        async with httpx.AsyncClient() as client:
            dashboard = await client.get(f"{self.base}/api/lender", headers={"Authorization": "Bearer chat-test-key"})
        dashboard.raise_for_status()
        [reservation] = dashboard.json()["reservations"]
        self.assertEqual(reservation["borrower"], "Asha")

    async def test_ambiguity_prompts_for_date_and_time(self):
        chat = LoanChat(self.base, "Asia/Kolkata")
        response = await chat.reply("student-a", "I need a multimeter from 2 to 4")
        self.assertIn("date, and pickup and return times", response)
