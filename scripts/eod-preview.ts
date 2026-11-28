/**
 * Today's end-of-day summaries for the API labs, as they would go out at 8:30 pm — built, not sent
 * (brain/endOfDay.ts). Read-only.
 *
 *   docker compose -f docker-compose.yml -f docker-compose.wa.yml exec -T app npx tsx scripts/eod-preview.ts
 */
import { buildEndOfDay } from "@/lib/agents/brain/endOfDay";

buildEndOfDay(new Date()).then(({ cards }) => {
  if (!cards.length) console.log("No lab has the end-of-day summary on with visits today (SOP briefings.endOfDay; API labs by default).");
  for (const c of cards) console.log(`── ${c.labName} (lab ${c.labId}, desk ${c.desk})\n${c.text.replace("{{coordinator}}", "@coordinator")}\n`);
  process.exit(0);
}).catch((e) => { console.error(e); process.exit(1); });
