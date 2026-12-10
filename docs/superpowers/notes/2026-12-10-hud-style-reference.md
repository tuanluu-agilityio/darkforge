# HUD style reference for the new dashboard

Date: 2026-12-10. Input to spec 2 (new dashboard). Not a spec.

The owner wants the dashboard to look like the AI assistant's HUD in the Iron Man films: dangerous, hacker-like, mysterious, and still carrying every piece of information the current dashboard shows, with the movement between tasks and agents drawn live.

The reference is a paid "Jarvis" design skill (skillsui.app/skills/jarvis). Its public preview was read with Claude in Chrome on 2026-12-10, through computed styles only. These are the design rules taken from it, written in our own words. No CSS or markup was copied, and none may be: we take the rules, not the code.

## Rules

- **One base, one accent.** A near-black navy base (about `#05080c`, panels `#0f1e28` at 70% so a faint grid shows through), and a single cyan accent (about `#3fd8f0`, a light `#a8f2ff` for the biggest numbers and highlights, a muted teal `#2a6f82` for hairlines and inactive arcs).
- **Warm colours mean "look here".** Amber (about `#ffb547`) only for what needs the owner or is near a limit. Red (about `#ff4d3d`) only for failure or high risk. Never decoration.
- **Angles, not curves.** Panels are cut 45° at two opposite corners (about 14px), buttons and chips at about 5–6px. Only dots and LEDs are round. No shadows, no rounded cards.
- **1px lines everywhere**, sparse glow: a small drop-shadow on lines and LEDs, glowing hairline dividers that fade at both ends, two faint cyan spotlights (behind the ring and behind a side column). No scanlines, glitches, code rain or blur.
- **Three type roles**: a techno sans for labels, titles and buttons (uppercase written in the text, wide tracking); a monospace with tabular figures for every number; a narrow sans for readable sentences (agent names, activity). Text 12px and up for anything the owner must read.
- **A central ring is the only large moving thing.** Several concentric bands (ticks, segmented plates, dashed arcs) turning at different slow speeds (30s to 140s) give a mechanical parallax. The ring's centre carries the headline number.
- **Panels gather around the ring**: two columns of stacked panels, a wide approvals panel docked under the ring, thin connector lines with small square nodes from the ring to the panels they relate to. Corner brackets on the stage corners.
- **Motion has a reason**: a staggered draw-in on load (under a second), arcs and bars that animate to new values on data change, a heartbeat line for activity, blinking cursor and pulsing risk markers, quick (0.15s) hover feedback with a small overshoot on brackets. Nothing else moves.
- **Segmented bars** (small blocks) for meters; tabular big numbers for spend and progress.
- **Every number maps to real data.** No decorative figures.
- **Palette switch**: a few accent palettes (for example cyan, blue, ember, ice) that re-theme the accent only.

## Mapping to darkforge (proposal)

| Reference idea | darkforge content |
| --- | --- |
| fleet ring "5/7 working" | phase progress (tasks merged / total) and the running step; agents on the ring with live handoffs between them |
| usage limits | run budget, project budget, session deadline and dollar cap, usage-limit wait |
| schedule | phase chain: each task with state, `model/effort`, fix rounds |
| fleet pulse | the running task's pipeline (implement, Node gate, review, finish), token rate, effort raises |
| spend today | tokens and cost, per model, over time |
| agent roster | live sessions: role, `model/effort`, what it is doing now |
| activity | live feed of handoffs and session actions |
| waiting on you | `D-NN` decisions and `Q-NN` questions with approve/reject or an answer box |

## The chief's name: D.R.A.C.O.

On 2026-12-10 the owner named the chief **D.R.A.C.O.**: Delegating Run Authority & Chief Orchestrator. Latin *draco* is "dragon": one dragon, not the nine of the first "cửu long trị thủy" picture, because one chief gives all the orders. Draco was also the strict lawgiver of Athens, as the chief keeps the spec and never changes a requirement.

- The dashboard shows D.R.A.C.O. wherever it names the chief: the centre of the Project tab's ring, the node on the Overview ring, the roster, the activity feed, the sessions list and timeline, the decision log and the "D.R.A.C.O. log" panel (from `memory-bank/chief.md`).
- My call until spec 2 says otherwise: internal names stay as they are (`chief` role, `run.chiefModel`, `memory-bank/chief.md`); D.R.A.C.O. is the display name.

## Six tabs (mockup v8)

Overview, Tasks, Approvals, Sessions, Tokens, Project. Mockup: `.superpowers/brainstorm/32270-1796909270/content/dashboard-v8-tabs.html`; review artifact https://claude.ai/artifact/7AF9yfT4rZRwLaoy5kxFwT. The owner was very happy with it on 2026-12-10.

## Deferred: planning from the dashboard

On 2026-12-10 the owner described the long-term goal: the dashboard as an automatic "bread machine": the owner gives a name and a description, clarifies the spec through the `grill` questions on the dashboard (answering, and asking back to clarify), approves, and darkforge runs from A to Z. The owner then chose to keep spec 2 to the new dashboard only and to put this in `docs/backlog.md`.

Interview screen sketch (for later):

```
┌ COVERAGE ──────────┐┌ INTERROGATION · Q 7 / ~25 ──────────────────────┐┌ SPEC · LIVE ───────┐
│ ✓ Users & outcome  ││ DATA · why it matters: decides storage & delete ││ R1 Create note   ✓ │
│ ▸ Data             ││ Notes deleted on one device: what happens on    ││ R3 Delete …      ▸ │
│ ○ Security …       ││ the other devices?                              ││ Open: Q-03         │
│ ███████░░░ 62%     ││ ◆ A Trash 30 days ★REC  ◇ B  ◇ C  ◇ Not decided ││ docs/spec.md       │
│                    ││ [ your answer or question ]                     ││                    │
│                    ││ [ ASK BACK ] [ DECIDE FOR ME ] [ ANSWER ▸ ]     ││                    │
└────────────────────┘└─────────────────────────────────────────────────┘└────────────────────┘
```

## Constraints still to settle in the spec

- Fonts: the dashboard today allows no external fonts (CSP). The fonts used by the reference are open-licensed; bundling them inline would grow the page. Decide between bundling, system fallbacks, or one bundled face.
- Layout at smaller widths than the 1440×900 stage.
