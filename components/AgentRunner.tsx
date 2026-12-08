"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Pill } from "@/components/ui/Pill";
import { makeSampleReadings } from "@/lib/agent-sample";
import type { AgentEvent, FinalAnswer } from "@/lib/agent";
import { dayKey } from "@/lib/day";
import { useStore } from "@/lib/store";

type Step = Extract<AgentEvent, { type: "step" }>;
type Row = Step | { type: "retry"; reason: string };

const TOOL_ICON: Record<string, string> = { search_foods: "🔎", add_estimated_dish: "✏️", calc_meal: "🧮", get_goals: "🎯", get_today_log: "📒", get_glucose_summary: "🩸" };
const EXAMPLES = [
  "For lunch I had 3 rotis, rajma, jeera rice and a katori of kadhi. Check it against my goals and suggest a dinner.",
  "I had 2 masala dosa and filter coffee with sugar for breakfast. Was that okay for my carb goal, and what should lunch be?",
  "Plan a light dinner for me after I ate a big plate of biryani with raita for lunch.",
];

export default function AgentRunner() {
  const store = useStore();
  const [goal, setGoal] = useState("");
  const [sample, setSample] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [answer, setAnswer] = useState<FinalAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setRows([]);
    setAnswer(null);
    setError(null);
    const today = store.meals.filter((m) => dayKey(new Date(m.eaten_at)) === dayKey(new Date()));
    const own = store.readings.filter((r) => Date.now() - new Date(r.measured_at).getTime() < 14 * 86400_000);
    const useSample = sample && own.length === 0;
    const readings = useSample ? makeSampleReadings(today) : own;
    try {
      const res = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal,
          profile: store.profile,
          today: today.map((m) => ({ id: m.id, eaten_at: m.eaten_at, meal_type: m.meal_type, text: m.text, carbs: m.carbs, fibre: m.fibre, protein: m.protein, gl: m.gl })),
          readings,
          sampleReadings: useSample,
        }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => null);
        setError(data?.error ?? "Couldn't start the agent. Please try again.");
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as AgentEvent;
          if (ev.type === "step" || ev.type === "retry") setRows((r) => [...r, ev]);
          else if (ev.type === "final") setAnswer(ev.answer);
          else if (ev.type === "error") setError(ev.message);
        }
      }
    } catch {
      setError("The connection dropped. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <label className="block text-sm font-medium" htmlFor="goal">What should the agent do?</label>
        <textarea id="goal" rows={4} maxLength={800} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="For example: for lunch I had 2 rotis, dal and aloo gobi. Check it against my goals and plan dinner." className="mt-1 w-full rounded-2xl border border-line bg-cream px-4 py-3 text-base" />
        <div className="mt-2 flex flex-wrap gap-2">
          {EXAMPLES.map((e) => (
            <button key={e} type="button" onClick={() => setGoal(e)} className="min-h-9 rounded-full border border-line bg-paper px-3 text-left text-xs hover:bg-sand">{e.length > 54 ? e.slice(0, 54) + "…" : e}</button>
          ))}
        </div>
        <label className="mt-3 flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" className="h-5 w-5" checked={sample} onChange={(e) => setSample(e.target.checked)} />
          If I have no readings of my own, use sample glucose readings (made-up demo data, clearly labelled)
        </label>
        <Button className="mt-2" size="lg" disabled={busy || goal.trim().length < 5} onClick={run}>{busy ? "Agent is working…" : "Run the agent"}</Button>
        {error && <p role="alert" className="mt-3 rounded-2xl bg-terracotta-soft px-4 py-2 text-sm text-terracotta">{error}</p>}
      </Card>

      {(rows.length > 0 || busy) && (
        <Card>
          <h2 className="font-display text-xl font-semibold">What the agent is doing</h2>
          <ol className="mt-3 space-y-3" aria-live="polite">
            {rows.map((r, i) =>
              r.type === "retry" ? (
                <li key={i} className="rounded-2xl bg-saffron-soft px-4 py-2 text-sm"><strong>Safety check:</strong> {r.reason}</li>
              ) : (
                <li key={i} className="rise-in flex gap-3 text-sm">
                  <span className="text-2xl" aria-hidden="true">{TOOL_ICON[r.tool] ?? "🛠️"}</span>
                  <div>
                    <p><span className="text-muted">Step {r.n} · </span><code className="rounded bg-sand px-1.5 py-0.5 text-xs">{r.tool}</code> {!r.ok && <Pill tone="high">error, retrying</Pill>}</p>
                    {r.thought && <p className="text-xs italic text-muted">“{r.thought}”</p>}
                    <p>{r.label}</p>
                  </div>
                </li>
              ),
            )}
            {busy && <li className="text-sm text-muted">Thinking about the next step…</li>}
          </ol>
        </Card>
      )}

      {answer && (
        <Card tone="moss" className="rise-in space-y-3">
          <h2 className="font-display text-2xl font-semibold">{answer.headline}</h2>
          <p className="text-white/90">{answer.review}</p>
          {answer.dinner && (
            <div className="rounded-2xl bg-white/10 p-4">
              <p className="font-display text-lg font-semibold">{answer.dinner.name}</p>
              <ul className="mt-1 text-sm">
                {answer.dinner.items.map((i) => <li key={i.name}>{i.icon} {i.count} {i.unit}{i.count === 1 ? "" : "s"} {i.name} ({i.carbs} g carbs)</li>)}
              </ul>
              <p className="tabular mt-2 text-sm"><strong>{answer.dinner.nutrition.carbs} g</strong> carbs · {answer.dinner.nutrition.protein} g protein · {answer.dinner.nutrition.fibre} g fibre · {answer.dinner.nutrition.kcal} kcal</p>
              {answer.dinner.why && <p className="mt-1 text-sm text-white/80">{answer.dinner.why}</p>}
              {answer.dinner.hasEstimate && <p className="mt-1 text-xs text-white/70">Includes a dish the agent estimated (not from the food table).</p>}
            </div>
          )}
          {answer.safetyNote && <p className="rounded-2xl bg-white/15 px-4 py-2 text-sm font-medium">{answer.safetyNote}</p>}
          {answer.nextSteps.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-white/90">{answer.nextSteps.map((s) => <li key={s}>{s}</li>)}</ul>
          )}
          <p className="text-xs text-white/70">
            {answer.usedEstimates && "Some numbers are the agent's estimates. "}
            {answer.usedSampleReadings && "Glucose figures here come from sample demo data, not real readings. "}
            Food guidance only, not medical advice. Discuss with your educator or doctor.
          </p>
        </Card>
      )}
    </div>
  );
}
