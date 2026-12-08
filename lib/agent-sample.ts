import type { MealRow, ReadingRow } from "./types";

// DEMO ONLY: made-up glucose readings placed around the meals, so the agent has something to look at.
// These are estimates from a simple formula (bigger glycemic load, bigger rise). They are not anyone's real readings.
export function makeSampleReadings(meals: Pick<MealRow, "id" | "eaten_at" | "gl">[]): ReadingRow[] {
  const out: ReadingRow[] = [];
  meals.forEach((m, i) => {
    const t = new Date(m.eaten_at).getTime();
    const pre = 104 + ((i * 7) % 14);
    const post = pre + Math.min(90, Math.round(12 + m.gl * 1.6));
    out.push({ id: `sample-pre-${m.id}`, measured_at: new Date(t - 5 * 60_000).toISOString(), value: pre, source: "manual" });
    out.push({ id: `sample-post-${m.id}`, measured_at: new Date(t + 120 * 60_000).toISOString(), value: post, source: "manual" });
  });
  return out;
}
