import { nutritionOf } from "./carbs";
import { glycemicImpact, IMPACT_TEXT } from "./impact";
import { mealTips } from "./insights";
import { pairMeals } from "./pairing";
import type { Food, MealRow, Profile, ReadingRow } from "./types";

// The tools the Saathi agent can call. Plain, deterministic code: the model decides WHICH tool to use and WITH WHAT,
// the code does the lookups and the maths. Dishes missing from the food table can be added as flagged estimates.
export type AgentContext = {
  profile: Pick<Profile, "meal_carb_target" | "glucose_low" | "glucose_high" | "diet">;
  today: MealRow[];
  readings: Pick<ReadingRow, "id" | "measured_at" | "value" | "source">[];
  sampleReadings: boolean; // true when the readings are made-up demo data, not the user's own
};

export type ToolResult = { ok: boolean; data: unknown; label: string };

const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const round1 = (n: number) => Math.round(n * 10) / 10;

export function createToolbox(base: Food[], ctx: AgentContext) {
  const estimated = new Map<string, Food>();
  const allowed = base.filter((f) => (ctx.profile.diet === "nonveg" ? true : ctx.profile.diet === "egg" ? !f.tags.includes("nonveg") : !f.tags.includes("nonveg") && !f.tags.includes("egg")));
  const lookup = () => [...base, ...estimated.values()];
  const brief = (f: Food) => ({ id: f.id, name: f.name, unit: f.unit, carbs: f.carbs, fibre: f.fibre, protein: f.protein, fat: f.fat, gi: f.gi, category: f.category, estimated: f.id.startsWith("est_") });

  const tools: Record<string, (args: Record<string, unknown>) => ToolResult> = {
    search_foods(args) {
      const q = typeof args.query === "string" ? args.query.toLowerCase().trim() : "";
      const cat = typeof args.category === "string" ? args.category : "";
      const maxCarbs = num(args.max_carbs, 0, 500);
      const tokens = q.split(/[^a-z0-9]+/).filter((t) => t.length > 1);
      let hits = allowed.map((f) => ({ f, score: tokens.length === 0 ? 0 : tokens.filter((t) => f.name.toLowerCase().includes(t) || f.id.includes(t)).length })).filter((x) => (tokens.length === 0 ? true : x.score > 0));
      if (cat) hits = hits.filter((x) => x.f.category === cat);
      if (maxCarbs !== null) hits = hits.filter((x) => x.f.carbs <= maxCarbs);
      hits.sort((a, b) => b.score - a.score || a.f.carbs - b.f.carbs);
      const out = hits.slice(0, 8).map((x) => brief(x.f));
      return { ok: true, data: out.length ? { foods: out, note: "Nutrition is per one unit of the dish." } : { foods: [], note: "No match in the food table. You may call add_estimated_dish with your best estimate." }, label: `Searched the food table for "${q || cat || "foods"}": ${out.length} match${out.length === 1 ? "" : "es"}` };
    },

    add_estimated_dish(args) {
      const name = typeof args.name === "string" ? args.name.trim().slice(0, 60) : "";
      const unit = typeof args.unit === "string" ? args.unit.trim().slice(0, 20) : "serving";
      const carbs = num(args.carbs, 0, 200), fibre = num(args.fibre, 0, 50), protein = num(args.protein, 0, 100), fat = num(args.fat, 0, 100), gi = num(args.gi, 0, 100);
      if (!name || carbs === null || fibre === null || protein === null || fat === null || gi === null) return { ok: false, data: { error: "Give a name and sensible numbers for carbs, fibre, protein, fat (grams per unit) and gi (0 to 100)." }, label: "Rejected an estimate with missing or impossible numbers" };
      if (estimated.size >= 10) return { ok: false, data: { error: "Too many estimated dishes in one run." }, label: "Too many estimates" };
      const id = `est_${estimated.size + 1}`;
      estimated.set(id, { id, name: `${name} (estimate)`, unit, carbs, fibre, protein, fat, gi, category: "extra", icon: "❓", tags: [] });
      return { ok: true, data: { id, note: "Saved as an ESTIMATE, not from the food table. Say so in your answer." }, label: `Added an estimate for "${name}" (${carbs} g carbs per ${unit})` };
    },

    calc_meal(args) {
      const raw = Array.isArray(args.items) ? args.items : [];
      const foods = lookup();
      const items: { foodId: string; count: number; typed: string }[] = [];
      const unknown: string[] = [];
      for (const r of raw.slice(0, 15)) {
        const o = r as { food_id?: unknown; count?: unknown };
        const count = num(o.count, 0.25, 12);
        if (typeof o.food_id !== "string" || count === null) continue;
        if (!foods.some((f) => f.id === o.food_id)) unknown.push(o.food_id);
        else items.push({ foodId: o.food_id, count: Math.round(count * 4) / 4, typed: "" });
      }
      if (unknown.length) return { ok: false, data: { error: `Unknown food ids: ${unknown.join(", ")}. Use search_foods to find real ids.` }, label: `Meal calculation failed: unknown ids ${unknown.join(", ")}` };
      if (!items.length) return { ok: false, data: { error: "Give items as [{food_id, count}]." }, label: "Meal calculation failed: no items" };
      const n = nutritionOf(items, foods);
      const tips = mealTips(items, foods, { meal_carb_target: ctx.profile.meal_carb_target });
      const usesEstimate = items.some((i) => i.foodId.startsWith("est_"));
      return {
        ok: true,
        data: { nutrition: n, impact: IMPACT_TEXT[glycemicImpact(n.gl)], carb_target_per_meal: ctx.profile.meal_carb_target, over_target: n.carbs > ctx.profile.meal_carb_target, good: tips.good, could_improve: tips.improve, swaps: tips.swaps, includes_estimates: usesEstimate },
        label: `Calculated a meal: ${n.carbs} g carbs, ${n.fibre} g fibre, ${n.protein} g protein${usesEstimate ? " (includes an estimate)" : ""}`,
      };
    },

    get_goals() {
      return { ok: true, data: { ...ctx.profile, note: "Carbs target is per meal, in grams. Glucose range is mg/dL." }, label: `Read goals: ${ctx.profile.meal_carb_target} g carbs per meal, ${ctx.profile.diet} diet` };
    },

    get_today_log() {
      const meals = ctx.today.map((m) => ({ meal_type: m.meal_type, text: m.text, carbs: m.carbs, fibre: m.fibre, protein: m.protein, gl: m.gl }));
      const total = meals.reduce((a, m) => ({ carbs: a.carbs + m.carbs, fibre: round1(a.fibre + m.fibre), protein: round1(a.protein + m.protein) }), { carbs: 0, fibre: 0, protein: 0 });
      return { ok: true, data: { meals, total, note: meals.length ? undefined : "Nothing is logged in the app today. Use what the user wrote in their goal." }, label: meals.length ? `Read today's log: ${meals.length} meal${meals.length === 1 ? "" : "s"}, ${total.carbs} g carbs` : "Read today's log: nothing logged yet" };
    },

    get_glucose_summary() {
      const r = ctx.readings;
      if (r.length === 0) return { ok: true, data: { available: false, note: "There are no glucose readings. Do not guess any values." }, label: "Checked glucose readings: none available" };
      const vals = r.map((x) => x.value);
      const inRange = vals.filter((v) => v >= ctx.profile.glucose_low && v <= ctx.profile.glucose_high).length;
      const paired = pairMeals(ctx.today, r as ReadingRow[]).filter((m) => m.rise !== null).map((m) => ({ meal: m.text, before: m.pre!.value, after: m.post!.value, rise: m.rise }));
      return {
        ok: true,
        data: { available: true, sample_data: ctx.sampleReadings, count: r.length, average: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length), lowest: Math.min(...vals), highest: Math.max(...vals), percent_in_range: Math.round((inRange / vals.length) * 100), range_used: [ctx.profile.glucose_low, ctx.profile.glucose_high], meals_with_before_and_after: paired, note: ctx.sampleReadings ? "These are SAMPLE (estimated demo) readings, not the user's real ones. Say so." : undefined },
        label: `Summarised ${r.length} glucose readings${ctx.sampleReadings ? " (sample data)" : ""}: ${Math.round((inRange / vals.length) * 100)}% in range`,
      };
    },
  };

  return {
    run(name: string, args: Record<string, unknown>): ToolResult {
      const fn = tools[name];
      if (!fn) return { ok: false, data: { error: `No tool called ${name}.` }, label: `Tried an unknown tool "${name}"` };
      try {
        return fn(args);
      } catch {
        return { ok: false, data: { error: "The tool failed." }, label: `Tool ${name} failed` };
      }
    },
    foods: lookup,
  };
}

export const TOOL_DEFS = [
  { name: "search_foods", description: "Look up dishes in the Indian food table. Returns ids and nutrition per unit. Use this before calculating anything.", parameters: { type: "object", properties: { query: { type: "string", description: "dish words, e.g. 'dal' or 'paneer'" }, category: { type: "string", enum: ["grain", "dal", "veg", "protein", "dairy", "fruit", "sweet", "snack", "drink", "nuts", "extra"] }, max_carbs: { type: "number", description: "only dishes with at most this many grams of carbs per unit" } } } },
  { name: "add_estimated_dish", description: "Only if search_foods finds nothing: save your best estimate for a dish (grams per one unit). It will be flagged as an estimate.", parameters: { type: "object", properties: { name: { type: "string" }, unit: { type: "string" }, carbs: { type: "number" }, fibre: { type: "number" }, protein: { type: "number" }, fat: { type: "number" }, gi: { type: "number" } }, required: ["name", "unit", "carbs", "fibre", "protein", "fat", "gi"] } },
  { name: "calc_meal", description: "Calculate carbs, fibre, protein, glycemic load, plate feedback and swaps for a list of dishes.", parameters: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { food_id: { type: "string" }, count: { type: "number", description: "how many of the dish's unit" } }, required: ["food_id", "count"] } } }, required: ["items"] } },
  { name: "get_goals", description: "The user's per-meal carb target, glucose range and diet.", parameters: { type: "object", properties: {} } },
  { name: "get_today_log", description: "Meals the user has logged in the app today, with totals.", parameters: { type: "object", properties: {} } },
  { name: "get_glucose_summary", description: "Summary of the user's glucose readings and how today's meals compare. Returns available:false if there are none.", parameters: { type: "object", properties: {} } },
  { name: "final_answer", description: "Finish. Call this once you have gathered what you need.", parameters: { type: "object", properties: { headline: { type: "string", description: "one friendly sentence" }, review: { type: "string", description: "2 to 4 sentences on how the day looks against the goals" }, dinner_plan: { type: "object", description: "optional suggested meal", properties: { name: { type: "string" }, items: { type: "array", items: { type: "object", properties: { food_id: { type: "string" }, count: { type: "number" } }, required: ["food_id", "count"] } }, why: { type: "string" } } }, next_steps: { type: "array", items: { type: "string" }, description: "up to 4 short suggestions, worded as things to discuss with an educator or doctor" } }, required: ["headline", "review", "next_steps"] } },
];
