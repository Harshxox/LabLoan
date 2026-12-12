# LabLoan

LabLoan helps students find and reserve shared project equipment. The web app includes a borrower flow and a private lender dashboard. The Fetch.ai agent can check availability and complete a reservation in ASI:One by calling the same API as the website.

## Run Phase 2 on Windows

From the LabLoan directory, with Node.js 24 installed:

```powershell
npm.cmd start
```

1. Open <http://127.0.0.1:8766>. Choose a pickup and return window, check availability, and reserve an item. Copy its ten-character pickup code.
2. Open <http://127.0.0.1:8766/lender>. Use the local code `local-dev`. Pickup opens 15 minutes before the reservation starts. In **Ready for pickup**, enter the pickup code and select **Record pickup**. Then select **Record return** under **Checked out**. Returned, cancelled, and missed reservations appear in **History**. Use **Filter by equipment** to narrow any queue.
3. To test a conflict, load the same item and window in two separate tabs before confirming either. One reservation succeeds. The other gets an availability error. An adjacent window can be booked. An overdue checkout blocks new reservations for that item until it is returned.

Local startup uses SQLite and five items marked Sample. Run the automated API tests with `npm.cmd test`. These tests use a separate in-memory database.

## Use Supabase and Render

1. Run `supabase/001_labloan.sql` in your Supabase SQL Editor. It creates the inventory and reservation tables, seeds five sample items, and prevents overlapping reservations at the database level.
2. For local Supabase testing, run `python configure_supabase.py` from your own terminal. It prompts for the project URL and server-only secret key, tests the inventory endpoint, and saves the settings in your private `.env`. Restart the app afterward. For hosting, set `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and a long random `LENDER_KEY` in the hosting provider's environment settings. [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)
3. For the hosted web app, push the contents of this directory to GitHub. In Render, select **New → Blueprint** and point it at that repository. The included blueprint selects a Free web service. Set the two Supabase values and get the generated `LENDER_KEY` from the Render environment page. [Render Free documentation](https://render.com/docs/free)
4. Add confirmed pilot equipment to `labloan_items` in Supabase. Set `is_demo` to `false` for real items. Use a separate row per physical item. Sample and real reservations belong to different item IDs.

### Optional LabLoan Edge Function connection

The Node server can use the LabLoan Edge Function with a separate app credential. It can call the inventory, reservation, lender list, and handoff operations. For this mode, set `LABLOAN_SUPABASE_GATEWAY_URL` and `LABLOAN_SUPABASE_GATEWAY_KEY`, and leave the direct Supabase variables unset. In a manual Render deployment, set the gateway pair, `LENDER_KEY`, and `NODE_ENV=production`. The git repository contains the gateway source; the runtime's gateway key stays in private settings.

To deploy this gateway to another project, apply the SQL migration, generate the app key with `secrets.token_urlsafe(32)`, set its lowercase SHA-256 digest as the Edge Function secret `LABLOAN_GATEWAY_KEY_HASH`, and deploy `supabase/functions/labloan-gateway/index.ts`. Set JWT verification off for this particular function because it authenticates requests with the dedicated bearer key. Set the generated app key only on the Node server. [Supabase Edge Function authentication](https://supabase.com/docs/guides/functions/auth)

### Web API for the next phase

| Method and path | Purpose |
| --- | --- |
| `GET /api/inventory?start=…&end=…` | Availability by date window. Send times as Unix milliseconds. |
| `POST /api/reservations` | Send `itemId`, `start`, `end`, `borrower`, and a stable UUID `requestId`. A retry with the same inputs returns the original reservation. |
| `GET /api/lender` | Private lender queue. Requires `Authorization: Bearer <LENDER_KEY>`. |
| `POST /api/lender/reservations/:id/pickup` | Private action. Send `{ "code": "…" }`. |
| `POST /api/lender/reservations/:id/return` or `/cancel` | Private action. Send an empty JSON object. |

## Run the Fetch.ai agent

Run these commands from the LabLoan directory:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m unittest -v
.\.venv\Scripts\python.exe agent.py --local-test "Can I borrow a multimeter tomorrow from 14:00 to 16:00?"
```

## Connect the Agentverse mailbox

1. Use the existing private `AGENT_SEED` if an identity has already been created for this project. For a new identity, copy `.env.example` to `.env`, generate a random seed with `python -c "import secrets; print(secrets.token_hex(32))"`, and store it in `.env`. Keep the same seed across restarts and deployment. Keep `.env` out of GitHub.
2. Run `.\.venv\Scripts\python.exe agent.py --address` to get the public `agent1…` address. Start the process with `.\.venv\Scripts\python.exe agent.py` and leave it running. Use `--env-file PATH` if you store your private settings outside the project directory.
3. Open the **Agent Inspector** URL printed by the running agent. Sign in, choose **Connect → Mailbox**, and complete the mailbox connection. Use `AGENT_PROFILE.md` for the profile description and set a LabLoan handle if available. [Fetch.ai mailbox instructions](https://innovationlab.fetch.ai/resources/docs/agent-creation/uagent-creation#mailbox-agents)
4. Set `LABLOAN_API_BASE` to `http://127.0.0.1:8766` for the local web API, or to the hosted web app URL after deployment. Restart the agent after you change the setting. The agent interprets dates in `LABLOAN_TIMEZONE`, which defaults to `Asia/Kolkata`.
5. From the connected profile, open **Chat with Agent** and send `Can I borrow a multimeter tomorrow from 14:00 to 16:00?` Reply with the confirmation code and your name. Verify the saved reservation in the lender dashboard. Keep the mailbox process online during testing. [Fetch.ai Chat Protocol guide](https://innovationlab.fetch.ai/resources/docs/examples/chat-protocol/asi-compatible-uagents)

`MS_INGEST_KEY` is the private LabLoan key from Merry Shipmas. The agent reports successful reservations of real pilot items when you set the key. Sample reservations do not submit usage.

## Pilot

Open `PILOT.md` for the coordinator message, `pilot-inventory.csv` for the equipment record, and `FEEDBACK-AND-PILOT.md` for the feedback gate and pilot checklists. Confirm the lender before publishing real inventory. The demo catalog is separate from the pilot.
