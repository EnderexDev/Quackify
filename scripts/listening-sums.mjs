// Checks the sums behind Home's "Listened today" and "This week" (src/state/listening.ts) over
// hand-made logs: a session crossing midnight, a week with gaps, an empty log, today only, and a
// day with a clock change. Local time is the point, so run it in a zone that is not UTC:
//   node scripts/listening-sums.mjs America/Sao_Paulo
//   node scripts/listening-sums.mjs Europe/Berlin   (the 29/03/2026 clock change)
// The zone is set from the argument (on Windows, a TZ set by the shell does not always reach node).
import { dayStart, heardOnDays, listened, weekDays } from "../src/state/listening.ts";

if (process.argv[2]) process.env.TZ = process.argv[2];

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Local time, month from 1. */
const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const S = (c, t, end, ms = end - t) => ({ c, t, end, ms });
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n) => String(n).padStart(2, "0");
const day = (t) => {
  const d = new Date(t);
  return `${WD[d.getDay()]}, ${two(d.getDate())}/${two(d.getMonth() + 1)}`;
};
const m = (ms) => (ms === null ? "null" : `${Math.round(ms / MIN)}min`);

let fails = 0;
function same(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: got ${JSON.stringify(got)}${ok ? "" : `, want ${JSON.stringify(want)}`}`);
}
const P = "spotify:playlist:a";
const A = "spotify:album:b";

console.log(`zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}, offset now ${-new Date().getTimezoneOffset() / 60}h`);

// 1. A session crossing midnight: Tue 01/12/2026 23:30 to Wed 00:45, 75 min heard, split 30 + 45.
{
  console.log("\n1. crossing midnight");
  const log = { sessions: [S(P, at(2026, 12, 1, 23, 30), at(2026, 12, 2, 0, 45))], spots: {} };
  const now = at(2026, 12, 2, 10);
  const r = listened(log, now);
  same("today (Wed)", m(r.today), "45min");
  same("yesterday (Tue)", m(r.yesterday), "30min");
  same("week Mon..Sun", r.week.map((d) => `${day(d.day)} ${m(d.ms)}`), [
    "Mon, 30/11 0min", "Tue, 01/12 30min", "Wed, 02/12 45min", "Thu, 03/12 0min", "Fri, 04/12 0min", "Sat, 05/12 0min", "Sun, 06/12 0min",
  ]);
  same("top day", day(r.top), "Wed, 02/12");
  const parts = heardOnDays(log, [dayStart(log.sessions[0].t), dayStart(log.sessions[0].end)], now);
  same("parts add up to the session", Math.round(parts[0] + parts[1]), log.sessions[0].ms);
  // A paused stretch: 2 h of wall time, 1 h heard; spread by wall time over the two days.
  const paused = { sessions: [S(A, at(2026, 12, 1, 23, 0), at(2026, 12, 2, 1, 0), H)], spots: {} };
  const p = heardOnDays(paused, [at(2026, 12, 1), at(2026, 12, 2)], now);
  same("half-paused session split by wall time", p.map(m), ["30min", "30min"]);
}

// 2. A week with gaps: Thu 03/12/2026, Mon 40 min, Wed nothing, Tue 2 sessions, last week's
//    Sunday outside, Thu (today) 10 min so far.
{
  console.log("\n2. a week with gaps");
  const log = {
    sessions: [
      S(P, at(2026, 11, 29, 20), at(2026, 11, 29, 22)), // Sun before: last week
      S(P, at(2026, 11, 30, 8), at(2026, 11, 30, 8, 40)), // Mon 40
      S(A, at(2026, 12, 1, 9), at(2026, 12, 1, 9, 50)), // Tue 50
      S(P, at(2026, 12, 1, 18), at(2026, 12, 1, 19, 15)), // Tue 75
      S(A, at(2026, 12, 3, 7), at(2026, 12, 3, 7, 10)), // Thu 10
    ],
    spots: {},
  };
  const now = at(2026, 12, 3, 12);
  const r = listened(log, now);
  same("today (Thu)", m(r.today), "10min");
  same("yesterday (Wed, nothing)", r.yesterday, null);
  same("week", r.week.map((d) => m(d.ms)), ["40min", "125min", "0min", "10min", "0min", "0min", "0min"]);
  same("top day", day(r.top), "Tue, 01/12");
  same("week starts Monday", day(weekDays(now)[0]), "Mon, 30/11");
}

// 3. An empty log: no numbers at all.
{
  console.log("\n3. empty log");
  same("listened(empty)", listened({ sessions: [], spots: {} }, at(2026, 12, 3, 12)), null);
}

// 4. Today only (Sunday, the week's last day): no yesterday, today is the top.
{
  console.log("\n4. today only");
  const log = { sessions: [S(P, at(2026, 12, 6, 14), at(2026, 12, 6, 15, 30))], spots: {} };
  const r = listened(log, at(2026, 12, 6, 16));
  same("today", m(r.today), "90min");
  same("yesterday", r.yesterday, null);
  same("week", r.week.map((d) => m(d.ms)), ["0min", "0min", "0min", "0min", "0min", "0min", "90min"]);
  same("top day", day(r.top), "Sun, 06/12");
}

// 5. A history with nothing this week: numbers present, the week empty, no top day.
{
  console.log("\n5. old history only");
  const log = { sessions: [S(P, at(2026, 11, 2, 14), at(2026, 11, 2, 15))], spots: {} };
  const r = listened(log, at(2026, 12, 3, 12));
  same("today", m(r.today), "0min");
  same("yesterday", r.yesterday, null);
  same("week sum", r.week.reduce((s, d) => s + d.ms, 0), 0);
  same("top day", r.top, null);
}

// 6. A session still running at `now` counts only up to now.
{
  console.log("\n6. up to now");
  const log = { sessions: [S(P, at(2026, 12, 3, 11), at(2026, 12, 3, 13))], spots: {} };
  same("today at 12:00 (half of 2 h)", m(listened(log, at(2026, 12, 3, 12)).today), "60min");
}

// 7. A day with a clock change (Europe/Berlin, Sun 29/03/2026, 23 h long): still one day.
{
  console.log("\n7. clock change day");
  const days = weekDays(at(2026, 3, 29, 12));
  same("seven days, each starting at midnight", days.map((d) => new Date(d).getHours()), [0, 0, 0, 0, 0, 0, 0]);
  same("week Mon 23/03 .. Sun 29/03", [day(days[0]), day(days[6])], ["Mon, 23/03", "Sun, 29/03"]);
  const log = { sessions: [S(P, at(2026, 3, 29, 23, 30), at(2026, 3, 30, 0, 30))], spots: {} };
  const r = heardOnDays(log, [at(2026, 3, 29), at(2026, 3, 30)], at(2026, 3, 30, 12));
  same("23:30 to 00:30 over the change week", r.map(m), ["30min", "30min"]);
}

console.log(`\n${fails ? `${fails} FAILED` : "all passed"}`);
process.exit(fails ? 1 : 0);
