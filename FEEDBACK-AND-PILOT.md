# LabLoan feedback and pilot

## Peer test

> Can you test one LabLoan reservation? Ask the agent whether a multimeter is available tomorrow from 14:00 to 16:00, confirm with the code it gives you, and check whether you get pickup instructions. Tell me where you hesitated or what information was missing.

Use the official Merry Shipmas tester links for the two reviews you give. Spend at least two minutes on each project and write about a specific workflow you actually tested. Use the LabLoan tester link to receive two reviews.

| Evidence | Record after it happens |
| --- | --- |
| Outgoing review 1 | Project, workflow tested, and feedback submitted |
| Outgoing review 2 | Project, workflow tested, and feedback submitted |
| Incoming review 1 | What the reviewer tried and where they got stuck |
| Incoming review 2 | What the reviewer tried and where they got stuck |
| Version 2 | Which incoming note prompted the change, what shipped, and how to repeat the test |

## Real pilot

Use [the pilot inventory sheet](pilot-inventory.csv) to record the equipment the lender approved. Add those items to `labloan_items` with `is_demo = false` and their actual pickup location. Use a distinct item ID for each physical device. Invite a borrower who already needs one of the items for a real project.

| Check | Record the result |
| --- | --- |
| Reserved | Item, time requested, and whether confirmation succeeded |
| Picked up | Whether the lender accepted the code and handed out the equipment |
| Returned | Whether the lender recorded the return |
| Follow-up | One thing the borrower or lender would change |

Share the outcome in aggregate. Keep names, pickup codes, and lender access credentials out of screenshots and public project updates.
