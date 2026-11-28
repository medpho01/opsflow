# The smart ops build (27 Oct 2026)

What OpsFlow does end to end after this build, where each piece lives, and how
to operate it. The target, in Abhishek's words: a tracker that follows every
order; exceptions that are checked, escalated and told to stores in advance;
store requests serviced and tracked until closed; and a system that learns.

## 1. The order tracker

- Every open order has a journey with checkpoints for its type; the sweep
  reads LabStack fresh and wakes what changed (`journey/`).
- Reports are tracked for 30 days after the visit (`journey/window.ts`), chased
  as one combined list per lab at 10:30 and 16:30, one ladder rung a day.
- Lab replies are linked to orders by: the message they quote, the lab's own
  reference, the order id, the patient's name or phone, a report file named
  after the patient, or what the vision model reads in a screenshot
  (`provider-rules/replies.ts`, `match-patient.ts`, `wa/vision.ts`).
- Every connected lab gets the new-order message (gathered for 10 minutes)
  and the evening "Tomorrow's orders" list, whatever its desk state — no
  per-lab switch. Both are LAB SOP policy (`params.briefings`), as is when each
  checkpoint is due (`asks.<checkpoint>.dueOffsetMin`, by order type and lab)
  and how often a silent manual lab is asked again (`reaskEveryMin`, daily).
  The old message rules now send only what the SOP tells them to; every
  manual lab's Lab desk should be LIVE, and the health check names any that
  is not. The team should not build the list by hand.

## 2. Exceptions

- Lab facts reach the store the moment they land: not reachable (with the lab's
  slots), rescheduled, sample owed, cannot do, cancelled — one coherent alert
  per lab message, never twice in 2 h, never at night (`journey/step.ts`,
  `curateStoreAlerts`).
- A lab's cancellation in the console tells the store with the reason; the ops
  group hears it when the sample was already collected or the area is
  non-serviceable. A customer's own cancellation through the store's API tells
  nobody.
- The ladder: ask → reminder → manager → task → stuck. With no manager number,
  the escalation goes to the ops group; "stuck" always does.
- Stores get their day three times a day (`store/digest.ts`), and the 20:30
  warning the evening before an early visit with no phlebo named.

## 3. Store requests

- Every request opens a thread (`store/threads.ts`, `agent_threads`): the order,
  the kind, who it waits on (the lab for status, slots, reports; our team for
  reschedules, cancels, changes, bookings, serviceability, complaints).
- It closes when the console shows the change, when the agent answered with
  substance, when the task is done, or when a team member answered in the group.
- Open past its time on a LIVE store desk: the lab is asked again, the ops
  group is told after the second reminder (at once when the wait is on us).
- A nudge with no order id lands on the thread it quotes or the only open one,
  and is answered from the thread ("your reschedule request, asked at 10:05,
  is with our team").
- Work for LabStack's own people — a reschedule in the console, a gender
  change, a report upload — is an OpsFlow task **and** a post in the
  "Internal <> ops" group. Nobody is assigned: whoever replies "on it" has it;
  "done" completes it (`ops/post.ts`, `ops/reader.ts`).
- A question a lab or store asks the bot that no fact answers is posted to the
  ops group for a person to answer in the group.

## 3b. The store desk grades itself

Every store question gets a draft from the desk, live or in shadow; the team's
own reply is kept beside it; a judge says whether they agree
(`store/readiness.ts`, `agent_shadow_evals`). Nightly, and on "Grade now" on
Agents › Desks, that becomes a readiness score per kind of question —
coverage (did the desk have a reply) and correctness (nothing wrong among its
replies). A kind is marked ready at 85+, 15+ asked, nothing wrong in 3 days.
A LIVE desk can be scoped to the kinds it is good at (`liveIntents`); a
question of any other kind is handed to the team members who answer in that
group, by name, quoting the store's message.

## 4. Learning

- Every executed action is scored two hours later (`brain/outcomes.ts`,
  `agent_actions.effect`): was the ask answered, did the store settle, was the
  task done, did someone take the post.
- Every hour the Brain reads every group's last hour as a transcript, with the
  bot's action log, and writes down what went right, what went wrong (with a
  fix kind), how people behaved, who went unanswered, and the cases worth
  keeping (`brain/learn.ts`, Brain runs of kind `learn`). It slows to every
  four hours after three quiet days and to daily after a quiet week.
- The nightly brief carries the efficiency index and the day's lessons; the
  weekly review turns timing and rule lessons into SOP proposals, still gated
  by replay and bounds.
- The evaluation set: `scripts/eval-build-cases.ts` builds cases from real
  traffic with the lessons attached; `scripts/eval-run.ts` scores the reader
  and linker against them and gates a change (`--gate`). Anonymised cases live
  in `reader/examples.ts` and run as unit tests.

## The wording

Every message kind has a contract (`agents/style`): what it must carry (the
order id, the name, the phone, the visit date), what it may carry, how long it
may be. The wording inside the contract is learned: nightly the Brain scores
each kind's engagement over 14 days (a lab reply within 2 h; a store that
stayed quiet after an answer), promotes or retires the variant on trial, and
where nothing is on trial writes a challenger that goes to half the labs or
stores. Every send is logged against the wording it used
(`agent_message_sends`). `scripts/style.ts` shows the arms; the Templates
page still edits the live body by hand, and a trial written against an older
body is never promoted over an edit.

## The metric

`OPS-EFFICIENCY.md` — one index, six components, stable definition.

## Operating it

| When | What | Where |
|---|---|---|
| Any time | Is everything running? | `scripts/health.ts` (every 5 min in the worker; alerts to AGENT_BRIEF_JIDS and AGENT_ALERT_WEBHOOK_URL) |
| Daily | The brief with the index and lessons | WhatsApp, 21:30; Agents › Brief |
| Daily | What the ops group was asked | the "Internal <> ops" group |
| Weekly | The index day by day | `scripts/efficiency.ts 7` |
| Before LIVE | Is a store's desk ready? | Agents › Desks (readiness per kind; "Grade now"); detail: `scripts/store-desk-readiness.ts <storeId> 1` |
| Weekly | Proposals to approve | Agents › SOPs |
| Weekly | Which wording is winning | `scripts/style.ts` |
| Before a reader change | The eval gate | `scripts/eval-run.ts <cases> --gate` |

Settings: `AGENT_OPS_GROUP_JID` (optional; else the INTERNAL group named like
"Internal <> ops"), `AGENT_LEARN_CRON` (default hourly at :07), `AGENT_BRIEF_JIDS`,
`AGENT_ALERT_WEBHOOK_URL`.

## When the store desk stays quiet (28 Oct 2026, Plum's first live afternoon)

The desk's facts were right on its first live day; its sense of when to speak was not. Rules added, all in `src/lib/agents/store/scope.ts` and the reader:

- **For a named person, not for us.** A store message that @mentions a team member, says "as discussed", or replies to a team member's message is theirs. The request is still tracked (the team is reminded if it goes unanswered) but the desk neither answers nor chases on it.
- **A grievance is a complaint.** "Not done", "collected but cancelled", "dummy order", "no one is assigned", "last time also" make the message a complaint whatever else it looks like, so it goes to a person instead of getting a status line. Closed-order answers now carry their intent too, so the same scope applies there.
- **Labs the bot cannot work with.** An order whose lab has no API and no connected WhatsApp group with a live desk is handed to the team, order by order, never "checking with <lab>". For Plum that keeps Thyrocare, Redcliffe and Orange with the desk and sends Suburban, Apollo and the like to a person. The store summary counts such visits instead of listing them as "on it with the lab".
- **Who is tagged on a handoff:** the team member the store mentioned → whoever last wrote about that order in the group → the two most recent team writers.
- **No duplicates.** The same reply to the same order is never sent twice in a day. An "on it" (checking / noted) waits three minutes and is dropped if a team member answered in the group a few minutes before or after.
- **Every id or none.** "Any update?" quoting a message that named two orders is about both.
- **A move the store asked for** is confirmed as "done — moved to … as requested", not announced as the lab's reschedule with the patient's name and "please let the customer know".
- **The grader sees it.** A new verdict, UNWANTED (answered a message meant for a person, or an "on it" within two minutes of the team's answer), counts as wrong in the readiness score; staying quiet on such a message is not graded at all.

## Coaching from WhatsApp (28 Oct 2026)

A team member ticked **coach** on Connections › Team (a flag on the roster, never a number in code) can correct the agent where the work happens, and it follows the lesson at once:

- **Reply to one of the agent's messages**, in any connected group: "this was for Sushma, not you", "too long — just the id and the time".
- **Or write in the internal ops group** with a prefix: "bot: never say 'chasing' to Plum unless the lab group is live", "bot: pause store plum", "bot: resume lab star", "bot: pause all".

Within the next store pass (seconds): the words become a lesson (`agent_coaching`: kind, one-line rule, scope — this store, this lab or all); the rule is read into every model prompt ahead of everything else (the reader that classifies messages, the judge that grades the desk, the Brain that rewrites wording); a trial wording the coach disliked is retired; pause/resume flips the kill switches; and the coach hears "📝 Noted — from now, …" in the internal group. Replying **undo** to that post drops the lesson. The weekly review counts coaching as causes (weighted ×3) so recurring lessons become SOP proposals. `scripts/coaching.ts` lists and retires lessons.

Limits, stated plainly: lessons steer the model-driven parts at once; a rule that only code enforces (a cap, a template) is proposed by the review, not changed live.

**The agent's name.** Set on Agents › Controls, or from the internal group with "bot: your name is Asha". Every message the engine sends is then signed "_Asha, Labstack Operations_" (the gateway reads `agent_settings.agentName` on each drain; a person's console message keeps their own name), and a coach can address it as "Asha: …", "@Asha …" or "hey Asha, …". Nothing is renamed in code: the name is a setting.

**Coaching by direct message.** A coach can also write to the ops number directly. The gateway keeps only coaches' 1:1 chats (as a `wa_groups` row of role IGNORE named "Coaching · <name>"; every other direct message is still dropped). There, every message is coaching — no prefix — and the agent answers in the same chat. A lesson that names a store or lab ("…to Plum…") is scoped to it; otherwise it applies everywhere. The internal group is not needed for this.

## Real-time chasing, no slots (29 Oct 2026)

Status, phlebo, ETA and report asks used to wait for fixed slots (status at 11:00, 13:30, 16:00, 18:30; reports at 10:30 and 16:30) — the rhythm of the hand-sent batches the agent replaced. The journey engine notices a late milestone within minutes of it being late; holding the ask for a slot threw that away. Now a routine ask goes as soon as it has gathered for `batching.gatherMin` (15 min, so a morning's lateness at one lab is one combined message), and a lab hears at most `batching.perHourCap` (3) messages an hour and `batching.perDayCap` (10) a day; urgent asks (a store waiting, a visit long past) still go at once. All three are SOP parameters with bounds the Brain may tune. The night hold (21:00–07:00) stands. `DAILY_SLOTS` remain only for the legacy message rules, the evening list and the weekly scorecard.

## One WhatsApp group, several labs (29 Oct 2026)

Orange's four city labs share "Labstack <> Orange Ops"; connecting it to Orange Mumbai used to disconnect it from Orange Bangalore, so the agent had no desk for the others and told Plum "asking the lab now" with nowhere to ask. A provider group may now serve any number of labs: each lab's config points at the group (`nonApiLabConfig.waGroupJid`), the group row names only the first. Chaseability, lab silence and the store summary look at the lab's config, and a reply in a shared group is attributed to the lab its order belongs to — by the batch it quotes, else by the order id or lab reference it names. The urine re-collection flow is then end to end: store says the sample was missed → the lab's group is asked for a slot within the gather window → the lab's slots (text or a screenshot, read by the vision model) are relayed to the store with "reply with the customer's preferred slot" → a person books the pick → the move is confirmed.

## Why no status checks reached any lab (29 Oct 2026)

After a visit the first open milestone is usually "phlebo reached" (due slot + 15 min), whose ask is an ETA ("phlebo on the way?"). Since 26 Oct the dispatcher drops ETA and PHLEBO asks once the visit time has passed, so every such ask was queued and thrown away — and the milestone never closed (LabStack rarely marks "visited"), so the "collected?" ask on sample_collected was never reached. Now any ask after the visit time, whatever pre-collection milestone is open, goes as a STATUS ask ("collected?"). Two related fixes the same day: a urine re-collection is its own RECOLLECT ask (a STATUS ask was dropped as settled once the blood was collected), and a journey closed when its order left the window is reopened when the order comes back (a reschedule) instead of being skipped for good.

## Fewer deploys (29 Oct 2026)

The worker (every agent decision and send) and the WhatsApp gateway now read their code from the checkout, as scripts already did: `bash scripts/update.sh` on the VM pulls and restarts only the container whose code changed — seconds, no image build. It stops and says so when a change needs the full deploy: the web app (`src/app`, `src/components`), the database schema (`prisma/`), dependencies, or the images; then `scripts/deploy.sh` with a package built at the same commit, as before. The console's pages keep the image's copy of `src/lib` until the next full deploy; the agent runs the new code at once.

## What the bot is for, and what it stays quiet about (29 Oct 2026)

Decided with the head of ops after a morning in which 22 of 54 Plum messages were the bot's, 12 of them reschedule/cancel relays:

1. **Track every order against its milestones; check with the lab when one is missed.** Manual labs (no API: Advaith, Star, …) get the full chase at every milestone — a person's check is the only source of status. API labs (Orange, Thyrocare, Redcliffe) are read from LabStack, and asked in their group only when the console goes quiet past a milestone.
2. **Relay what the store must act on, batch the rest.** At once: answers to the store's own questions, and failures the customer must act on (RNR with the lab's slots, a sample owed, the lab cannot do it). LabStack's own reschedules and cancellations go in the 9 / 12 / 4 summary (`storeRelay.consoleChanges`, SOP; "immediate" restores one message each). A change the store asked for is never relayed back.
3. **Service agent = relay + tracking.** Questions that need the lab are relayed to the lab group and answered when the lab replies. Reschedules, cancellations and test changes are done by people: the bot posts nothing (handoffs are silent — `AGENT_HANDOFF_TAG=1` restores the tag), and tracks the request until LabStack shows it done.
4. **Learn what, how and when to ask** from replies, corrections and what people still do by hand.

## The outcome auditor, and playbooks the Brain can add (29 Oct 2026)

**Auditor (built).** `brain/outcomes-audit.ts` reads every connected store and lab group as a person would — hourly in the day on the last 75 minutes, at 21:50 on the whole day — with the orders those messages name and the orders LabStack shows late, and judges whether the four jobs were done, not whether the agent followed its rules. Output: per job met / partly / missed with quoted evidence, what people did by hand that the agent should have, what the agent sent that was noise, and up to eight ranked proposals (new playbook, change, retire, lesson, wording), each with a trigger, an action, a scope and how to tell it worked. It runs on the strongest model (`AGENT_MODEL_AUDITOR`, default Claude Opus 5.5; `claude-fable-5-1` for the most capable). Proposals feed the weekly review (counted by recurrence) and the nightly brief; a coach can ask the agent "what did you find?" in the direct chat; `scripts/outcomes.ts [run N]` prints or runs it.

**Playbooks (next).** The lab SOP splits into playbooks, one job each — manual-lab chase, API-lab check-in, report chase, re-collection, store updates, store service, lab briefings — under one channel limit per group. The set is not fixed: an auditor proposal of kind `new_playbook` that recurs becomes a draft playbook (trigger, recipient, message, timing, scope) that runs in **shadow** — it records what it would have sent — and is graded the same way against the groups; a person promotes it, changes it or retires it on the Playbooks page, which shows every playbook's messages, replies and corrections. Playbooks the auditor finds adding noise are proposed for retirement the same way.


## From the 10:31 audit (29 Oct 2026)

- **A store's question keeps its lab ask through a reschedule.** LabStack moving the visit withdraws the routine asks, not the one the store's own question started (#93413: "are the samples collected?" was withdrawn as "rescheduled"). A re-route still drops it. And "rescheduled" to a time already gone is not an answer: the lab is asked.
- **A lab's time reaches the store only if it is still ahead,** and never a visit-day time once LabStack moved the visit to another day (#95010, #95226). LabStack's own moves were already in the summary since the 10:02 change.
- **Manual labs that stay silent: the store hears it before the visit.** `store/atrisk.ts`, every 10 minutes from 07:00 to 21:00: a visit within 60 minutes at a lab with no API, which the agent has asked 2+ times with no answer and nothing collected, goes in one message per store — "At risk — the lab hasn't confirmed these visits yet", each order once a day, no one tagged. It skips orders a person on our side already wrote about in the store group. Live store desks (or stores with summaries on) receive it; shadow desks record it. Per-order store warnings stay "suggest" in the guard.
- **No "which order?" when the sender just named one.** A message with no id is about the order its sender named in the last 10 minutes, if exactly one.
- **Re-collection asks: one line, a few words per order** (#94443, 12:03 pm — Khushbu read the old ask as us asking *her* for a time). Now "@coordinator Available slots for urine sample collection?" and one line per order, "BLR… · #94443 · Shiuli · <phone> · Bengaluru · urine pending" — no visit time, no reply instructions. Stored copies nobody edited move to it. If a lab still answers by asking us for the date or time (and offers none), one short reply quoting it: "#94443: please share your available slots for urine sample collection." — or "#94443: customer prefers <time>. Possible?" when the store gave one. The facts that reply restates are kept as a note only, so the store is not told again.
- **"Phlebo on time?" only near the visit** (#95010, 12:30 pm: asked about "tomorrow 8:30 am"). After a visit, the ladder already asks "collected?"; an ETA ask could only go out when a checkpoint's due time had passed while the visit itself was still ahead — a lab's time from before the reschedule. Now the ladder holds an ETA ask until 90 minutes before the visit, and the dispatcher drops any ETA ask for a visit more than 3 hours away.

## From the 12:43 audit (29 Oct 2026)

- **Every LabStack status ranks.** PHLEBO_DISPATCHED, PHLEBO_STARTED, SAMPLE_IN_TRANSIT, PARTIAL_DELIVERED and REPORT_READY were missing, so they "reached" nothing: an order with a partial report was listed to Plum as "not collected yet" (#95247, #94989) and could be asked "collected?". They are now in order, and orders in them stay tracked for their report.
- **A sample owed is dropped from the summary once LabStack moves past delivery after the lab said so** (#95226, SAMPLE_DELIVERED since 11:13, still listed "urine still to collect" at noon).
- **No re-listing within 45 minutes.** An order listed to a lab in any message in the last 45 minutes waits (held, not dropped) unless a store is asking (Thyrocare: 7 check posts in 2 h, the same orders re-listed 32 minutes apart).
- **Reminders name the order, not the list number:** "still open: #94666 (VL168E3D)" — "10 (VL168E3D · #94666)" read as a count.
- **Report chases carry the patient's full name**, as the team's name lists do.
- **A withdrawn ask is asked again when proposed again** (#92602: the 9:39 report chase to Star was withdrawn as "re-routed", never sent, and the ladder counted it as made — no ask until tomorrow). The guard revives an action whose only record is "withdrawn", and its outbox item is queued again with a fresh window.
- **A ladder that ran out before the visit still asks "collected?" once, 30 minutes after it** (#91771: Advaith's 7 am visit — asked the evening before, escalated, "stuck" at 5:00, then nothing all morning while Kavita chased by hand).
- **A withdrawn rung does not count as asked.** Before each step, a ladder rung whose action was withdrawn before it went out is taken back off the count, so the step proposes it again under the same key and the guard revives it (the e92db2a fix alone left #92602 waiting a day: the count still said "asked at 9:39").
- **"Sample collected" waits for the summary** (SOP `storeRelay.collected`, default "digest"; "immediate" restores one message each). Four unasked "collected" posts reached Plum in 30 minutes, one of them wrong (#95227 had a PSA/gender block). A store asking about the order still gets its answer; failures the customer must act on still go at once.
- **The rung gap runs only from an ask that went out.** #92602 showed `report_delivered: { n: 0, at: 9:39 }` — no ask counted, yet the day-long report gap ran from the withdrawn one. With no ask counted there is no gap, and a blocked rung reverted to 0 drops its time.

## Re-collection answers reach the store (30 Oct 2026)

#95568: Plum asked for urine slots at 8:15; the ask reached Orange at 8:16. Orange answered twice and Plum heard neither — the team relayed by hand.
- **8:18, a slot screenshot quoting our ask.** The image reader summed it up as "booking interface with available slots" — no times — so there was nothing to relay. The reader now also returns the times it shows (`Slots: …`) and the one booked (`Booked: …`), appended to the reading.
- **8:25, "Time: 10:15 am", quoting a team member's message.** The re-collection was recognised only from the line of our ask a reply quotes, so this read as a plain note. Now any lab answer within a day of a re-collection ask (`openRecollect`) is read as its answer: one time → "urine re-collection scheduled for 10:15 am", two or more → the slots for the store to pick from. The lab's own words win over a screenshot's times.
- A later "collected" that does not quote the ask is no longer dropped as old news — it may be the re-collection itself.
- Both answers had been drafted by the case worker and held for review; the relay now goes out on its own.
- **The rest of the loop (dry run of the full flow).** The store's pick in any words ("customer prefers 11:45 am", "11:45 works") goes to the lab as "customer picks 11:45 am — please book and confirm" and the store hears "asking the lab to book it"; before, only "schedule/book at …" was understood. The lab's "ok / done" to that time reaches the store as "booked for 11:45 am"; "11:45 not available, can do 1:15 pm" reaches it as a counter-offer to pick from, not "patient not available". A re-collection the lab books itself opens no console task.
- `update.sh` compares with the commit the worker last ran (`.deployed-commit`), so a `git pull` by hand first no longer leaves the worker on old code.
- **Two more stalls, found reading the store side for the replay.** "11:45 works" with no order id is linked to the open slot request and was answered "your slot request is with the lab" — the pick never reached the lab; the pick is now read before that answer. And a report delivered without the urine closed the order's journey, so the lab's slots and the store's pick for it were dropped; a journey closed on delivery reopens while a re-collection asked in the last day is open (`openRecollectFor`).
- `scripts/recollect-replay.ts [days] [ids]` replays the last days' re-collection chats through the current code — no sends, no writes — and marks every message that would get no answer.
- **A store's request to the lab is never dropped at send time** (#95448: Plum's "reschedule to tomorrow same slot" was queued for Orange Hyderabad and dropped — LabStack showed the visit over, and Orange had written about the order in the last two hours). Reschedule, cancel and slot-pick asks carry `storeRequest` and skip the "settled by the console" and "already discussed" checks; a reschedule or cancel goes under its own heading ("reschedule (1)") instead of "quick check — collected?".

## The reader reads in context (30 Oct 2026)

Read alone, a message lost what made it mean something: "11:45 works" after the lab's slots was chatter; Orange's "Time: 10:15 am" quoting a team member was a note; an RNR reply listed blood, urine, stool, swab and sputum as missed on a blood-and-urine order. The reader (`reader/read.ts`, both sides) now gets a context block (`reader/context.ts`) for the order(s) the message is likely about:
- the order: lab, LabStack status, visit, its packages with their tests and tests booked alone;
- what is open: a re-collection asked in the last day, the time the store picked, a move the store asked for, the journey's next step;
- the last 8 messages about it in the past two hours, from both groups, marked store / lab / our team / us;
- for a lab message, what the same person wrote in the 10 minutes before ("Checking." then the answer);
- a screenshot is read with its caption.

The store side guesses the order before linking (ids written, the quoted message, our quoted message's order, the sender's last-named order, the store's open requests) — for context only; linking is unchanged. The context explains the message; the reader is told never to return facts only the context states. The rules added earlier stay as the safety net. With the context, a pick reads as a reschedule with a time; a reschedule while a re-collection is open takes the pick path, answered as a slot request (Plum is live for slots).

`recollect-replay.ts` reads exactly as production does; `-e NO_CONTEXT=1` reads without the context, for a before/after on the same chats.

## "Collected?" half an hour after the visit at API labs too (30 Oct 2026)

Orange #94868, visit 8:00: the console said "phlebo started" at 7:50, which kept the order "live" (updated in the last 90 min, `consoleQuietMin`) until 9:20; the lab was asked at 9:25 — it had marked the customer RNR long before, and the store knew. Now, 30 minutes after the visit (`POST_VISIT_ANSWER_MIN`), only an update made after the visit counts as the console answering; the order is woken at visit + 31 min and the lab asked then (sent within the 10-minute gather, so about visit + 40). An update after the visit (collected, patient missed, rescheduled) still answers it.
- **From the first replay (90 "stalls", the same with and without context — mostly the replay's own faults).** The replay now ties a message to an order only by what it says (the id, the lab's reference, a quote), never by the gateway's tag, which put Gokul's "92255 …" under #92703; and it replays each message against LabStack as it was then (from `OrderChange`), not as it is now — every order had read as "report delivered". Two real findings, fixed: a WhatsApp name "Labstack …" is our team even before it is on the roster ("Labstack Veena", "Labstack Deepali" were read as the store and the lab); and a re-collection our team asked for by hand in the lab group opens the loop like the agent's own ask (#94202: Orange's slots and "29 Oct, 9:45 am" were ignored; Veena relayed them 14 minutes later).
- **From the second replay (17).** Two real: the lab's "The sample has been collected … 10:45 am" while a re-collection is open is that sample, and the store hears it at once (`STORE_RECOLLECTED`, "Urine sample collected (10:45 am)") rather than in the summary (#94545); "blood collected" alone stays old news. And "scheduled at 10:45 as the 10:45 slot moved off — hence 11:45" is a booking at the reader's time, 11:45, not the first time a screenshot shows (#94834 would have told Plum 10:45); times without am/pm count, and a time the lab says it cannot do is not on offer. The replay now takes LabStack's past status from the agent's own change log (production's replica has no `OrderChange`), answers a delivered order as the store reader does, and skips lab messages that name another order.

## "Collected?" at each API lab's pace; Plum's reschedules acknowledged (30 Oct 2026)

From LabStack's status history (about 31,000 home-collection visits at Orange, Thyrocare and Redcliffe, Aug 2025 – Apr 2026): 80–90% of Orange visits show collected by +15–21 min, Thyrocare by +35–65, Redcliffe by +76–111. A visit still open past +20 at Orange fails 26% of the time (11% overall); past +45 at Thyrocare 55% (26% overall); past +90 at Redcliffe 39% (14% overall). The baseline SOP sets `asks.sample_collected.dueOffsetMin` per lab — Orange (4, 5, 6, 7) 20, Thyrocare (14) 45, Redcliffe (2) 90 — carried into the live SOP on deploy and editable on Agents › SOPs. The same number is when an update from before the visit stops counting as the console answering, and an API lab is not asked about the visit before it.

Plum's reschedules are answered by the desk once `reschedule` is in the store's live kinds (Agents › Desks, or `scripts/store-live-intents.ts 6 +reschedule`): "#id: noted — asking the lab now; we'll confirm here once it's done.", the lab is told under its own heading, a task opens for the console change, and "#id: done — moved to … as requested." follows when LabStack shows it. The earlier "noted, we'll confirm shortly." is replaced where it was never edited.

## A tag on a team member no longer silences a request (2 Nov 2026)

#96025, 4:36 pm: "Urine samples not collected, let us know the slots available @Deepali" — nothing happened. Since 28 Oct a store message tagging a team member was that person's: tracked, never answered, the lab never asked. Plum tags someone on nearly every request, so most of its requests were silent (the replay did not model tags, so it missed this). Now a tagged request that needs the lab (status, report, slot, reschedule, cancel, a sample left) is the desk's, with a three-minute hold for the person (`TAGGED_HOLD_MIN`): the lab ask waits and is dropped at send time if they asked the lab themselves; the store reply already waits and yields to a team answer. A tag on anything else ("as discussed, shared the details") stays the person's. The replay now applies the same rule.

## Lab effectiveness and the manual-lab ladder (2 Nov 2026)

`scripts/lab-effectiveness.ts [days] [labId]` scores each lab over the last N days of visits: on-time collections (late split 1–2 h / 2–4 h / 4 h+, since an API console catching up reads as "late"), the agent's asks and whether and how fast they were answered (lab message, quoted reply, or the console — a day for report asks), problem orders asked about before collection by an hour after the slot, later or never (with what the agent decided instead), orders the team chased by hand, and store requests — once per message, only while that store's desk was LIVE — answered by the agent, handed over, answered by a person, or not at all.

The first run (26 Oct–2 Nov) showed Orange answering 96–100% of asks in 1–5 min, Thyrocare 86% but only 47% within 30 min, and the manual labs 39–50% (Vision, Advaith, Star; median 1.6–2.4 h). A reminder in a group that ignored the first ask is unread too, so manual labs (tier C) now climb `ask → task → manager_whatsapp → stuck`: one unanswered ask, then a person calls the lab. SOP override, carried into the live SOP on deploy.

## Late visits told to the store first; four wrong-information fixes (10 Nov 2026)

The 14-day efficiency index was flat (59–68) and the hour audited on 10 Nov had the agent telling Plum a report had arrived for an order not yet collected, asking Orange to reschedule to "6:00 pm" for a store's "18/11", and saying nothing about a dozen late visits. Direction from the head of ops: a late order is identified promptly and the store is updated — not the other way round.

- **Late is an SOP time.** `lateAfterMin` (default 30) past the lab's collected-by time (`asks.sample_collected.dueOffsetMin`: Orange 20, Thyrocare 45, Redcliffe 90). From then, unless the phlebo has reached the patient, the lab is asked whatever its console shows ("phlebo started" no longer counts as an answer), and the store hears it.
- **Running-late note** (`store/atrisk.ts`, `runLateBatch`, every 5 min, 07:00–21:00): one message per store listing each late home visit once a day — id, first name, slot, lab, and what the console shows (no phlebo / assigned / on the way). Any lab, with a group or without. Skipped when the lab has said collected, unreachable, moved or cannot; when the order was already listed; or when a person on our side is discussing it in the store's group. Outbox ask `STORE_LATE`.
- **A reply is about what it quotes.** A lab message quoting a message that is not ours is tied to the order that message names, or to none — never to the one order we last asked of.
- **Nothing ahead of the console reaches a store.** "Report shared" for an uncollected order and "collected" for a visit over an hour away are held (`aheadOfConsole`); the fact stays on the order.
- **A written date is a day.** "18/11", "18-11-26", "18th", "18 Nov" are taken out before any clock time is read; a date with no time asks the lab "requested for Wed 18 Nov — which slot?".
- **A request a person picked up is theirs.** A store request bound for a lab is dropped at send time when a team member has spoken about the order in the store's group since the request, or named it in the lab's group in the last half hour.

`scripts/plum-gaps.ts [storeId] [days]` shows why a store's questions are not answered by its desk: decisions and their reasons, replies sent or held by kind of question, drafts against the team's replies, active coaching lessons, and what waits for a click.

## Nothing waits for a click; confirmations without a console API; lab feedback (10 Nov 2026)

- **Asks and tasks are never held for review** (`guard.ts`, `NEVER_HELD`): `ask`, `reminder`, `manager_whatsapp`, `create_task`, `wait`, `stuck`, `portal_read` act even when the case worker proposed them or a scope is set to SUGGEST. In 14 days 60 asks and 510 tasks had waited for an approval nobody gave. SHADOW still only records; telling a store something (`store_reply`, `store_alert`, `store_warning`) and `status_write` stay suggest-first.
- **A lab's "Confirmed" in its group** meets the `confirmed` checkpoint for the agent's own tracking and withdraws the "please confirm" ask. The agent has no write access to LabStack, so one task (`AGENT_CONSOLE_UPDATE`, cause `CONFIRMED_IN_CHAT`, once per order) asks a person to mark it there while LabStack still shows it unconfirmed.
- **Lab feedback on our messages** (`brain/feedback.ts`, pure): a lab asking for tests or parameters, for patient or address details, saying we repeat ourselves, that an order is not theirs, or that it did not understand. `scripts/lab-effectiveness.ts` counts these per lab over its window from the stored messages, quoting only the matched phrase. On three weeks of real lab-group messages: 27 of 2,212 — Orange asking which parameter is missing (4) and for customer details (7), Star and Aster asking for tests (4).

## Why Plum's desk answered so little (11 Nov 2026, `scripts/plum-gaps.ts 6 7`)

In the week to 10 Nov the desk sent 21 replies and held 81. Three causes, all fixed:

- **Coaching corrections never expired.** A coach's reply to one agent message muted that kind of reply for the store until someone retired the lesson; nobody did, and replies such as "Ignore this" counted. Lessons from 29–31 Oct were holding every status and report answer (0 sent of 35) and 49 lab updates. A correction now keeps that kind with the team for `MUTE_HOURS` (24, `AGENT_COACH_MUTE_HOURS`); the lesson stays active as guidance.
- **34 store alerts failed at render**: a trial wording carried the optional `{{next_line}}`, which only a status answer fills. It is now removed for every other store message.
- **Long-closed orders were answered with their old status** ("report delivered on 26 Sept" to a store asking for a re-collection — three contradictions of the team). An order closed more than `CLOSED_STALE_DAYS` (2) ago is handed to a person unless the store asks for the report.

Still suggest-first: 36 free-text replies the case worker drafted for messages with no clear intent.

## The lab tick runs in the worker (11 Nov 2026)

The evening list for 11 Nov still named packages without their tests although LabStack held them and the checkout rendered them (`scripts/evening-list-preview.ts`). Cause: the lab tick — reading lab replies (`provider-rules/replies.ts`), new-order messages, reminders and the evening lists — was started by the web app (`instrumentation-node.ts`), which is pre-built and runs the code of its last image build (about 28 Oct). `scripts/update.sh` restarts only the worker, so every fix to those paths since then was in the checkout and never ran: full tests in the list (29 Oct, 10 Nov), reading lab replies in context (30 Oct), tying a reply to the order it quotes (10 Nov).

Now `LAB_TICK_HOST=worker` (the compose default) starts the tick in the worker, which runs from the checkout; the web app skips it. One full deploy is needed for the web app to learn the setting; after that a fix to these paths is `update.sh` like any other. `update.sh` also treats `src/instrumentation*` as needing a full deploy. The worker now receives `NEXT_PUBLIC_APP_URL` and `WA_VISION_MODEL`, which the tick uses; unlike the web app it has `AGENT_LLM`, so lab replies are read by the model with context, as designed on 30 Oct.

## A desk that understands before it answers — built, in replay (11 Nov 2026)

`store/understand.ts` (`runDesk`): one model call states what the store wants to know and plans the move from the evidence only — answer that question, ask the lab that exact question, hand to a person, or stay silent — and a second, independent call checks that the reply answers the question and that every fact in it is in the evidence; a reply that fails is not sent. Rules the model may not bend are applied to its plan in code (`settle`). It reads the team's own replies to similar earlier store messages as examples (`teamExamples`, from `agent_shadow_evals`), so each day's exchanges shape the next day's answers, and the coaching lessons as rules. Models: `AGENT_MODEL_DESK` / `AGENT_MODEL_DESK_CHECK`, default the strongest.

Not live: `scripts/desk-replay.ts <store> <days> <n>` replays it over a store's kept messages with the order as it stood then, prints old desk, new desk and the team's reply side by side, and grades the new reply against the team's (MATCHES / USEFUL / BESIDE_THE_POINT / WRONG). It goes live for a store only after that replay has been read.

## The understanding desk: three replays, and a switch (11 Nov 2026)

Replayed three times over Plum's last 60 kept messages. Run 1 left 39 silent because Plum tags a team member on nearly every message; run 2 treated a tag as how the store addresses us (spoke on 30); run 3 gave it every order a message names and let it read a follow-up's order from the thread (spoke on 32 of 60 against the old desk's 22; of 20 replies the team also answered, 17 matched or were useful, 2 wrong — both #97355 — and 1 beside the point). Most Plum messages are requests only the lab can settle, so "asking the lab", with the exact question, is the right first reply; one message in 60 was answerable from the evidence alone.

From those runs: the lab is asked only what the message asks for, never to change what the store did not request; evidence that disagrees with itself is a handoff; the evidence now carries what the lab said in the last four days (recorded facts) and 48 h of messages about the order.

Live wiring is `store/desk.ts` (`deskHandle`), called by the store reader before the old path for stores named in `AGENT_DESK_UNDERSTAND_STORES` (empty = off). It acts through the guard: a reply, the lab ask (a tagged person gets three minutes first), or a silent handoff; kinds outside the store's live scope are handed over as before; each plan is kept as an `agent_actions` row `desk_plan`. If the desk cannot run, the old path takes the message. The lab's answer still returns to the store through the existing relays.

## The agent writes to LabStack: confirm and collected (28 Nov 2026)

Scope agreed with the head of ops: two changes, at manual labs only (an API lab's status comes from its integration).
- `ORDER_SCHEDULED` when the lab confirms in its group, from `CREATED` or `PENDING`;
- `SAMPLE_COLLECTED` when the lab says so, naming the order (the evidence bar, 0.85).

Through LabStack's Ops API (`console/opsApi.ts`, `POST /api/ops/actions`, HMAC-signed, the reply's signature checked). Config: `LS_OPS_API_BASE`, `LS_OPS_API_KEY`, `LS_OPS_API_USER` (the agent's own LabStack user), `LS_OPS_API_MODE` (`live`, else shadow). In shadow mode the write the agent would make is recorded (`agent_console_writes` status `SHADOW`) beside the usual task for a person; live, the order is re-read first (`writeStillValid`), the change is written with the evidence as the internal reason and a fixed customer reason, and a failed write falls back to the task. Such writes no longer wait for a click: the guard acts on them at manual labs when the evidence meets the bar. `scripts/ops-writes.ts` lists them; `ops-writes.ts check <id>` makes one signed no-op call to prove the key, clock and signature.

Not yet: reschedule (the API has no field for the new time), cancel (a LabStack cancel does not reach the lab).

## Earlier, conclusive, accountable (28 Nov 2026, the head of ops' comments on the five jobs)

- **Likely late from the console alone** (SOP `likelyLate`): no phlebo by the slot, or nothing collected 30 min after it. The store gets a "⏰ Likely running late" note and the lab is asked at that moment, once, as a question in its group (never a manager escalation in the visit's first two hours). From LabStack history (25,600 API-lab visits, Oct 2025–Apr 2026): no phlebo at the slot ended late or failed 42% (Orange) and 70% (Thyrocare, Redcliffe) of the time; nothing collected by +30, 56% and 65%. Labs mark a failed visit a median 65 min (Thyrocare) and 104 min (Redcliffe) after the slot, up to 4.5 h, which is why the store used to hear at 10 am about a 7 am visit.
- **Expected report time** (`journey/reportEta.ts`): from the agent's own collected → delivered checkpoints over 60 days, per lab and package (at least 15 orders, else the lab overall); the 80th percentile is the promise. Report times differ by package — at Orange a Baseline Health report is ready within 10 h for 80% of orders, a Busy Professional within 33 h.
- **The desk's evidence** now carries the phlebo, how late the visit is, the expected report time (and OVERDUE when it has passed) and the lab's usual slots; its rules forbid a bare "checking with the lab" and its checker fails one when the evidence held a fact the store would want. Plum is never asked "Which order is this about?" — a message the desk cannot place goes to a person.
- **API labs**: no evening list of tomorrow's orders (SOP `briefings.eveningList` off for tier A — the engine now resolves the SOP with the lab's tier); instead an end-of-day summary at 8:30 pm (`brain/endOfDay.ts`, SOP `briefings.endOfDay`, on for tier A): visits, on time, not done on time with the breakdown, our questions and the median reply. `scripts/eod-preview.ts` shows today's without sending.

## 28 Nov 2026 — follow-ups find their order

The Plum replay on 55a21c8 handed 26 of 60 messages to a person, most of them follow-ups with no order
id ("Is this done?", "Update on this"). In production such a follow-up got nothing at all when its
order could not be told.

- `store/nudge.ts` follows the reply chain up to 4 messages: the store's ids in a message, the request
  thread it opened, the desk's settled reading of it (`desk_plan.params.orderSettled`), or the order(s)
  our message was about. "Is this done?" → "Reschedule tomorrow" → our alert on #101958 is #101958.
- With no quote, at a store whose desk understands: the sender's own latest message in the last 3 h
  that named an order.
- Several possible orders go to the desk as candidates; it answers the one it can tell or hands over.
- A quoted message is no longer linked to "the one order we last wrote about" (ONLY_OPEN).
- `scripts/desk-replay.ts` uses the same resolver and prints how each follow-up was linked.
- Also: usual slots were never loaded (an enum comparison failed); camp orders are named in the
  evidence and handed to a person.

## 28 Nov 2026 — #101535: a urine follow-up asked about the wrong order

Trace (`scripts/order-trace.ts 101535`): "any update on pending urine sample collection" named no order
and was linked to #101535 because the same person had named it 5 minutes earlier ("why only partial
reports"). The desk was told #101535 as a fact; it even noted the urine request was another order
(BLR6475261), but asked Orange about urine on #101535 at 0.60 confidence. Separately, "Aryan Labstack"
was not recognised as our team, so his question to Orange was recorded as the lab asking us and his
"Checking" did not count as the team having the order.

- An order the message neither names nor quotes is passed as a GUESS with the store's other orders named
  in the last 8 h (same-sample requests first); the desk must name the order and be ≥ 0.7 sure to answer
  or ask the lab, else a person takes it.
- "<Name> Labstack" is our team, like "Labstack <Name>".
- A team reply quoting a store message that names the order counts as the team having it.

## 28 Nov 2026 — model spend

`scripts/llm-spend.ts 7`: about ₹600 a day in a normal day: the outcome auditor ₹230 (hourly 8 am–9 pm on Opus,
effort high), the Brain ₹200 (mostly the hourly learning pass), the live store desk ₹80–100, readers and the
case worker ₹80. A 60-message desk replay costs ₹450–600 (28 Nov: ₹2,195 with three replays; the credits ran out).

- Every model call caches its system prompt and logs cache reads and writes.
- The auditor runs every 3 hours (9, 12, 3, 6, 9 pm) over a 3¼-hour window, plus the nightly full-day run
  (`AGENT_OUTCOMES_CRON`, `AGENT_OUTCOMES_HOURS`). The learning pass runs every 3 hours and reads since its last run
  (`AGENT_LEARN_CRON`). Expected: about ₹200 a day less. The live desk is unchanged.
- Replays: run after a change to the desk, not routinely.
