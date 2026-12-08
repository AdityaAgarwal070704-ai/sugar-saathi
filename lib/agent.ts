import { allSafe, hasDosingAdvice } from "./guardrails";
import { createToolbox, TOOL_DEFS, type AgentContext } from "./agent-tools";
import type { AgentReply, ChatMessage } from "./ai";
import { nutritionOf } from "./carbs";
import type { Food } from "./types";

// The Saathi agent: a loop where the model chooses tools, sees what they return, and decides what to do next,
// until it calls final_answer. Code does every lookup and calculation; the model decides the plan.
export const MAX_STEPS = 8;
export const SAFETY_NOTE = "You also asked about medicines or doses. Saathi can only give food guidance, so please ask your doctor or diabetes educator about that.";

export type Llm = (messages: ChatMessage[], toolChoice: "required" | { name: string }) => Promise<AgentReply | null>;

export type FinalAnswer = {
  headline: string;
  review: string;
  dinner: { name: string; why: string; items: { name: string; icon: string; unit: string; count: number; carbs: number }[]; nutrition: ReturnType<typeof nutritionOf>; hasEstimate: boolean } | null;
  nextSteps: string[];
  usedEstimates: boolean;
  usedSampleReadings: boolean;
  safetyNote: string | null; // added by code, not the model, when the goal asks about medicines or doses
};

export type AgentEvent =
  | { type: "step"; n: number; thought: string | null; tool: string; args: unknown; ok: boolean; label: string }
  | { type: "retry"; reason: string }
  | { type: "final"; answer: FinalAnswer; steps: number }
  | { type: "error"; message: string };

export function systemPrompt(): string {
  return `You are Saathi Agent, a food-guidance assistant for an Indian adult with type 2 diabetes. The user gives you a goal. You work on it autonomously: choose tools, read their results, and decide the next step yourself.

How to work:
1. Gather facts with tools before you answer. Typical order: get_goals, get_today_log, search_foods for each dish the user mentions, calc_meal, get_glucose_summary if glucose matters.
2. Prefer the food table. If search_foods finds nothing for a dish, you may call add_estimated_dish with your best estimate, and you must say it is an estimate.
3. Never invent glucose readings. Only talk about readings that get_glucose_summary returns. If they are sample data, say so.
4. Food guidance only. NEVER mention insulin, medicines, doses or units of anything. Word suggestions as things to discuss with an educator or doctor.
5. Be efficient: aim for 4 to 7 tool calls, then call final_answer. If a tool returns an error, read it and fix your next call.
6. In final_answer, include a dinner_plan ONLY if the user asked for a meal suggestion or plan. If they only asked you to check a meal, leave it out. Any suggested meal must use food ids from the table or from add_estimated_dish.
7. If the user asks about medicines, insulin or doses, do not answer that part; give food guidance only (a fixed note is added for them).`;
}

export function userPrompt(goal: string): string {
  return `Goal from the user:\n"""${goal}"""`;
}

type Raw = Record<string, unknown>;
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export async function* runAgent(opts: { goal: string; ctx: AgentContext; foods: Food[]; llm: Llm; maxSteps?: number; deadlineMs?: number }): AsyncGenerator<AgentEvent> {
  const box = createToolbox(opts.foods, opts.ctx);
  const maxSteps = opts.maxSteps ?? MAX_STEPS;
  const deadline = Date.now() + (opts.deadlineMs ?? 50_000);
  const messages: ChatMessage[] = [{ role: "system", content: systemPrompt() }, { role: "user", content: userPrompt(opts.goal) }];
  let step = 0;
  let retries = 0;
  let calls = 0;

  while (calls < maxSteps + 3) {
    calls++;
    const last = step >= maxSteps - 1 || Date.now() > deadline - 12_000;
    const reply = await opts.llm(messages, last ? { name: "final_answer" } : "required");
    if (!reply || reply.toolCalls.length === 0) {
      yield { type: "error", message: "The AI didn't respond. Please try again." };
      return;
    }
    messages.push(reply.raw);

    for (const call of reply.toolCalls) {
      let args: Raw = {};
      try {
        args = JSON.parse(call.function.arguments || "{}") as Raw;
      } catch {
        args = {};
      }
      const name = call.function.name;

      if (name === "final_answer") {
        const headline = str(args.headline, 200);
        const review = str(args.review, 900);
        const nextSteps = (Array.isArray(args.next_steps) ? args.next_steps : []).map((s) => str(s, 240)).filter(Boolean).slice(0, 4);
        const plan = (args.dinner_plan ?? null) as { name?: unknown; why?: unknown; items?: unknown } | null;
        const planText = plan ? [str(plan.name, 100), str(plan.why, 400)] : [];
        if (!headline || !review) {
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: "headline and review are required." }) });
          continue;
        }
        if (!allSafe([headline, review, ...nextSteps, ...planText])) {
          // Self-correction: the guardrail blocked the wording, so the agent must rewrite it.
          retries++;
          yield { type: "retry", reason: "The safety check blocked wording that sounded like medicine or dosing advice. Asking the agent to rewrite." };
          if (retries > 2) {
            yield { type: "error", message: "The agent couldn't word its answer safely. Please try again." };
            return;
          }
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: "Blocked: your answer mentioned medicine, insulin or doses. Rewrite it as food guidance only, and call final_answer again." }) });
          continue;
        }
        const foods = box.foods();
        let dinner: FinalAnswer["dinner"] = null;
        if (plan && Array.isArray(plan.items)) {
          const items = (plan.items as Raw[])
            .map((i) => ({ foodId: str(i.food_id, 60), count: typeof i.count === "number" && Number.isFinite(i.count) ? Math.min(Math.max(Math.round(i.count * 4) / 4, 0.25), 12) : 0 }))
            .filter((i) => i.count > 0 && foods.some((f) => f.id === i.foodId));
          if (items.length) {
            dinner = {
              name: str(plan.name, 100) || "Suggested meal",
              why: str(plan.why, 400),
              items: items.map((i) => {
                const f = foods.find((x) => x.id === i.foodId)!;
                return { name: f.name, icon: f.icon, unit: f.unit, count: i.count, carbs: Math.round(f.carbs * i.count) };
              }),
              nutrition: nutritionOf(items.map((i) => ({ ...i, typed: "" })), foods),
              hasEstimate: items.some((i) => i.foodId.startsWith("est_")),
            };
          }
        }
        // Verifier: the plan's numbers are worked out by code. If the suggested meal is well over the carb goal, send it back once.
        if (dinner && dinner.nutrition.carbs > opts.ctx.profile.meal_carb_target * 1.2 && retries < 2) {
          retries++;
          yield { type: "retry", reason: `The suggested meal has ${dinner.nutrition.carbs} g of carbs, above the ${opts.ctx.profile.meal_carb_target} g goal. Asking the agent to revise it.` };
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: `Checked by code: your suggested meal has ${dinner.nutrition.carbs} g carbs, over the ${opts.ctx.profile.meal_carb_target} g per-meal goal. Use calc_meal to build a lighter meal within the goal, then call final_answer again.` }) });
          continue;
        }
        const usedEstimates = foods.some((f) => f.id.startsWith("est_"));
        yield { type: "final", answer: { headline, review, dinner, nextSteps, usedEstimates, usedSampleReadings: opts.ctx.sampleReadings && opts.ctx.readings.length > 0, safetyNote: hasDosingAdvice(opts.goal) ? SAFETY_NOTE : null }, steps: step };
        return;
      }

      step++;
      const result = box.run(name, args);
      yield { type: "step", n: step, thought: reply.content && reply.content.trim() ? reply.content.trim().slice(0, 300) : null, tool: name, args, ok: result.ok, label: result.label };
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result.data) });
    }
  }
  yield { type: "error", message: "The agent ran out of steps before finishing. Please try a simpler goal." };
}
export { TOOL_DEFS };
