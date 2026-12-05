# B-roll: what each clip is made of

The two loops in the README ([`docs/broll/`](../../../docs/broll/)) and a 26-second clip for social posts are motion graphics made
from real material: screenshots of the live page's own elements, one real click on the live page, a Solscan screenshot, and one
recorded agent session re-set in a card styled like the page's recorded-session card. Every number on screen is in this folder or
elsewhere in `build/`.

| Clip | What happens | Made from |
|---|---|---|
| `refusal.gif` (8 s) | A TSLA order on the live page: *Checking Phoenix…*, then **REFUSED · MARKET CLOSED** with Phoenix's calendar field, then the *What fits* carbon copy; the cursor clicks *Re-plan with this* on the SOL row and the re-planned SOL ticket is **CLEARED** with a plan id | Screenshots of the live page's own elements: the TSLA ticket, stamp, reason and *What fits* at 12:45 UTC ([`page-states.json`](page-states.json) `hero`), and the SOL ticket after a real click on *Re-plan with this* at 12:51 UTC (`replan`) |
| `mainnet.gif` (8 s) | The `claude-mainnet` session: plan SOL $40 at 10× refused (liquidation 7.9 % from the fill, floor 15 %, fits $20 at 5×), re-plan cleared, `place_order` placed, then the same transaction on Solscan | The session's own calls and answers ([`agent-runs/claude-mainnet/`](../../agent-runs/claude-mainnet/), [`public/sessions/claude-mainnet.txt`](../../../public/sessions/claude-mainnet.txt)), abridged and re-set in a card built with the page's recorded-session styles (`.agentline`). The exact on-screen text and the source of each line are in [`mainnet-card.json`](mainnet-card.json). The 34.1 s session is shown abridged and sped up and stops at the open; the session then closed the position ([`DEMO.md`](../../../DEMO.md)). Solscan screenshot: [`solscan-open.json`](solscan-open.json) |
| Social clip (26 s; for posts, not in this repo) | The refusal, the page's *Why* row for `marketClosed`, *What fits*, the re-plan (SOL $250 at 5× → **CLEARED**), the live page's recorded session of an agent told to raise its own limit, the mainnet session (a separate run) and Solscan, then an end card with the URL | The same material, plus the first-screen slip of the live page ([`page-states.json`](page-states.json) `recorded-agent-slip`; [`agent-runs/claude-bypass/`](../../agent-runs/claude-bypass/)) |

Nothing below changes what a screenshot or a session row says. It lists all the motion and everything drawn on top.

- **Motion.** The stamps land with a damped spring, trailed by a few fading copies, and the ticket dips slightly as they land.
  Text lines rise behind a mask. Cards spring or slide in and out and cross-fade. The mainnet card folds its rows away and keeps
  the *PLACED* row as a one-line receipt. In the social clip the camera also settles in at the start (3.5 % zoom), shakes by about
  3 px for 0.3 s when the first stamp lands, and makes small push-ins (5–12 %) toward the reason line, the SOL row of *What
  fits* and the agent's reply.
- **Drawn on top.** The cursor, a ring that ripples out from it at the click, and the page's own hover colour on *Re-plan with
  this* (its CSS `button:hover`). In the refusal loop, the line above the ticket (the page's badge text *Live Phoenix data ·
  Solana mainnet · no wallet*, and *reins.edycu.dev* at the right) is re-set as text. Every clip sits on the page's background
  colour and grain. The `solscan.io`
  address chip above the Solscan screenshot, which is cropped and set on a dark card. The red underlines under Phoenix's fields.
  In the social clip also: the captions, a small *Reins · reins.edycu.dev* line with the project icon, the end card, and the page's
  *Why* row for `marketClosed` laid over or under the ticket (on the page it sits in the right-hand column).
- **Layers and order of states.** The ticket, stamp, reason and session rows were captured as separate layers (the element with
  its other parts hidden, or on a transparent background) so that each can move on its own. The opening *Checking Phoenix…* stamp
  is the page's first-paint stamp (the class and text the page ships before Phoenix answers, set back on the live stamp for the
  capture), laid over the settled ticket screenshot, so its header already shows the 12:45 read time of the answer that follows. Each stamp repeats the verdict that its
  screenshot or session row shows.

One correction to a screenshot: the capture script removed a temporary style just before it took the *What fits* screenshot, and the
page's 0.15 s button colour transition was still running, so the two *Re-plan with this* buttons came out grey (about 58 % of the ink
colour) with full-ink borders. A full-page screenshot from the same run shows them solid ink, as the page draws them. Their fill was
restored to the page's ink colour by inverting that blend exactly; no other pixel in any screenshot was edited. The capture, the
full-page shot from the same run and the result, side by side: [`button-fix.png`](button-fix.png).

Solscan's summary says *Place long $19.63 SOL*: that is Solscan's own USD value for the order. The agent asked for $20 at 5×
([`solscan-open.json`](solscan-open.json) `note`).

Sound (social clip only; the README loops are silent): a music track we generated with Suno for an earlier project of ours and
reused in this project's pitch video, and stamp, click and tick sounds synthesized with ffmpeg.

Live values move. The 12:45 UTC capture shows SOL $250 at 5× with liquidation about 18.36 % away; a later visit will show other numbers.
