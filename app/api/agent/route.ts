import { runAgent, TOOL_DEFS, type Llm } from "@/lib/agent";
import type { AgentContext } from "@/lib/agent-tools";
import { callModelTools } from "@/lib/ai";
import { authorize } from "@/lib/auth/server";
import { loadFoods } from "@/lib/foods";
import type { MealRow, ReadingRow } from "@/lib/types";

export const runtime = "nodejs";
export const maxDuration = 60;

const clamp = (n: unknown, lo: number, hi: number, d: number) => (typeof n === "number" && Number.isFinite(n) ? Math.min(Math.max(Math.round(n), lo), hi) : d);

// The browser sends the user's goal plus their own goals, today's meals and readings (their data stays on their device otherwise).
function cleanContext(raw: Record<string, unknown>): AgentContext {
  const p = (raw.profile ?? {}) as Record<string, unknown>;
  const diet = p.diet === "egg" || p.diet === "nonveg" ? p.diet : "veg";
  const today: MealRow[] = (Array.isArray(raw.today) ? raw.today : []).slice(0, 12).map((m: Record<string, unknown>, i: number) => ({
    id: String(m.id ?? i).slice(0, 60),
    eaten_at: typeof m.eaten_at === "string" ? m.eaten_at : new Date().toISOString(),
    meal_type: (["breakfast", "lunch", "snack", "dinner"].includes(m.meal_type as string) ? m.meal_type : "snack") as MealRow["meal_type"],
    text: typeof m.text === "string" ? m.text.slice(0, 200) : "",
    items: [],
    carbs: clamp(m.carbs, 0, 1000, 0),
    fibre: clamp(m.fibre, 0, 300, 0),
    protein: clamp(m.protein, 0, 400, 0),
    gl: clamp(m.gl, 0, 500, 0),
  }));
  const readings = (Array.isArray(raw.readings) ? raw.readings : []).slice(0, 300).flatMap((r: Record<string, unknown>, i: number) =>
    typeof r.measured_at === "string" && typeof r.value === "number" && r.value >= 40 && r.value <= 600 ? [{ id: String(r.id ?? i).slice(0, 60), measured_at: r.measured_at, value: r.value, source: "manual" as const }] : [],
  );
  return {
    profile: { meal_carb_target: clamp(p.meal_carb_target, 20, 150, 60), glucose_low: clamp(p.glucose_low, 40, 120, 70), glucose_high: clamp(p.glucose_high, 120, 300, 180), diet },
    today,
    readings: readings as ReadingRow[],
    sampleReadings: raw.sampleReadings === true,
  };
}

export async function POST(request: Request) {
  const auth = await authorize(request, "agent");
  if (!auth.ok) return auth.response;
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Bad request." }, { status: 400 });
  }
  const goal = typeof body.goal === "string" ? body.goal.trim() : "";
  if (goal.length < 5) return Response.json({ error: "Tell the agent what you want, for example what you ate and what to plan." }, { status: 400 });
  if (goal.length > 800) return Response.json({ error: "Please keep your goal under 800 characters." }, { status: 400 });
  const foods = await loadFoods();
  if (!foods) return Response.json({ error: "Food table unavailable." }, { status: 500 });
  const ctx = cleanContext(body);

  const llm: Llm = (messages, toolChoice) => callModelTools({ messages, tools: TOOL_DEFS, toolChoice });
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let finished = false;
      try {
        for await (const ev of runAgent({ goal, ctx, foods, llm })) {
          if (ev.type === "final") finished = true;
          controller.enqueue(enc.encode(JSON.stringify(ev) + "\n"));
        }
      } catch {
        controller.enqueue(enc.encode(JSON.stringify({ type: "error", message: "Something went wrong. Please try again." }) + "\n"));
      }
      if (finished) auth.commit();
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
}
