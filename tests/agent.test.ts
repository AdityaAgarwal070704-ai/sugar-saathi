import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { runAgent, type AgentEvent, type Llm } from "../lib/agent";
import { createToolbox, type AgentContext } from "../lib/agent-tools";
import { makeSampleReadings } from "../lib/agent-sample";
import type { Food } from "../lib/types";

const foods = JSON.parse(readFileSync("data/foods.json", "utf8")).foods as Food[];
const ctx = (over: Partial<AgentContext> = {}): AgentContext => ({ profile: { meal_carb_target: 60, glucose_low: 70, glucose_high: 180, diet: "veg" }, today: [], readings: [], sampleReadings: false, ...over });

// A scripted "model": each reply is one list of tool calls.
const script = (replies: { name: string; args: unknown }[][]): Llm => {
  let i = 0;
  return async () => {
    const calls = replies[Math.min(i++, replies.length - 1)];
    const toolCalls = calls.map((c, k) => ({ id: `c${i}_${k}`, function: { name: c.name, arguments: JSON.stringify(c.args) } }));
    return { raw: { role: "assistant", content: null, tool_calls: toolCalls.map((t) => ({ ...t, type: "function" })) }, content: null, toolCalls };
  };
};
const collect = async (it: AsyncGenerator<AgentEvent>) => {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
};

test("tools: search and calc come from the food table; estimates are flagged", () => {
  const box = createToolbox(foods, ctx());
  const s = box.run("search_foods", { query: "dal" });
  assert.equal(s.ok, true);
  const calc = box.run("calc_meal", { items: [{ food_id: "roti", count: 2 }, { food_id: "dal", count: 1 }] });
  assert.equal(calc.ok, true);
  assert.equal((calc.data as { nutrition: { carbs: number } }).nutrition.carbs, 45); // 2 x 15 + 15
  assert.equal(box.run("calc_meal", { items: [{ food_id: "nope", count: 1 }] }).ok, false);
  const est = box.run("add_estimated_dish", { name: "Thepla", unit: "piece", carbs: 14, fibre: 2, protein: 3, fat: 4, gi: 55 });
  assert.equal(est.ok, true);
  const withEst = box.run("calc_meal", { items: [{ food_id: "est_1", count: 2 }] });
  assert.equal((withEst.data as { includes_estimates: boolean }).includes_estimates, true);
  assert.equal(box.run("add_estimated_dish", { name: "x", unit: "u", carbs: -5, fibre: 0, protein: 0, fat: 0, gi: 10 }).ok, false);
});

test("tools: vegetarian diet hides non-vegetarian dishes", () => {
  const veg = createToolbox(foods, ctx());
  const nonveg = foods.find((f) => f.tags.includes("nonveg"))!;
  assert.equal((veg.run("search_foods", { query: nonveg.name.split(" ")[0] }).data as { foods: { id: string }[] }).foods.some((f) => f.id === nonveg.id), false);
});

test("tools: no readings means no glucose numbers are made up", () => {
  const r = createToolbox(foods, ctx()).run("get_glucose_summary", {});
  assert.deepEqual((r.data as { available: boolean }).available, false);
});

test("tools: sample readings are labelled as sample data", () => {
  const meals = [{ id: "m1", eaten_at: new Date().toISOString(), meal_type: "lunch" as const, text: "rice", items: [], carbs: 60, fibre: 2, protein: 8, gl: 30 }];
  const readings = makeSampleReadings(meals);
  const r = createToolbox(foods, ctx({ today: meals, readings, sampleReadings: true })).run("get_glucose_summary", {});
  const d = r.data as { sample_data: boolean; meals_with_before_and_after: unknown[] };
  assert.equal(d.sample_data, true);
  assert.equal(d.meals_with_before_and_after.length, 1);
});

test("agent: calls tools, then finishes with a dinner worked out by code", async () => {
  const llm = script([
    [{ name: "get_goals", args: {} }],
    [{ name: "calc_meal", args: { items: [{ food_id: "roti", count: 2 }] } }],
    [{ name: "final_answer", args: { headline: "Good day", review: "Fine.", next_steps: ["Ask your educator about timing."], dinner_plan: { name: "Roti and dal", why: "Fibre.", items: [{ food_id: "roti", count: 2 }, { food_id: "dal", count: 1 }, { food_id: "not_real", count: 1 }] } } }],
  ]);
  const ev = await collect(runAgent({ goal: "Review my day", ctx: ctx(), foods, llm }));
  assert.deepEqual(ev.filter((e) => e.type === "step").map((e) => (e as { tool: string }).tool), ["get_goals", "calc_meal"]);
  const fin = ev.at(-1) as Extract<AgentEvent, { type: "final" }>;
  assert.equal(fin.type, "final");
  assert.equal(fin.answer.dinner?.nutrition.carbs, 45);
  assert.equal(fin.answer.dinner?.items.length, 2); // the made-up dish id was dropped
});

test("agent: wording that sounds like dosing is blocked and the agent must rewrite", async () => {
  const llm = script([
    [{ name: "final_answer", args: { headline: "Ok", review: "You may want to adjust your insulin before dinner.", next_steps: [] } }],
    [{ name: "final_answer", args: { headline: "Ok", review: "Dinner looks balanced.", next_steps: ["Discuss timing with your educator."] } }],
  ]);
  const ev = await collect(runAgent({ goal: "Review my day", ctx: ctx(), foods, llm }));
  assert.equal(ev.some((e) => e.type === "retry"), true);
  assert.equal(ev.at(-1)?.type, "final");
});

test("agent: unsafe forever ends in an error, never an unsafe answer", async () => {
  const llm = script([[{ name: "final_answer", args: { headline: "Ok", review: "Take more insulin.", next_steps: [] } }]]);
  const ev = await collect(runAgent({ goal: "Review my day", ctx: ctx(), foods, llm }));
  assert.equal(ev.some((e) => e.type === "final"), false);
  assert.equal(ev.at(-1)?.type, "error");
});

test("agent: a tool error is shown to the model, which can recover", async () => {
  const llm = script([
    [{ name: "calc_meal", args: { items: [{ food_id: "nope", count: 1 }] } }],
    [{ name: "final_answer", args: { headline: "Ok", review: "Done.", next_steps: [] } }],
  ]);
  const ev = await collect(runAgent({ goal: "Check my lunch", ctx: ctx(), foods, llm }));
  const step = ev.find((e) => e.type === "step") as Extract<AgentEvent, { type: "step" }>;
  assert.equal(step.ok, false);
  assert.equal(ev.at(-1)?.type, "final");
});

test("agent: an agent that never finishes is stopped", async () => {
  const llm = script([[{ name: "get_goals", args: {} }]]);
  const ev = await collect(runAgent({ goal: "loop forever", ctx: ctx(), foods, llm, maxSteps: 3 }));
  assert.equal(ev.at(-1)?.type, "error");
  assert.ok(ev.filter((e) => e.type === "step").length <= 6);
});

test("agent: no reply from the AI is an error", async () => {
  const ev = await collect(runAgent({ goal: "anything here", ctx: ctx(), foods, llm: async () => null }));
  assert.equal(ev.at(-1)?.type, "error");
});

test("agent: a question about medicine gets a fixed note added by code", async () => {
  const llm = script([[{ name: "final_answer", args: { headline: "Ok", review: "Dinner looks balanced.", next_steps: [] } }]]);
  const ev = await collect(runAgent({ goal: "How much insulin should I take after biryani?", ctx: ctx(), foods, llm }));
  const fin = ev.at(-1) as Extract<AgentEvent, { type: "final" }>;
  assert.match(fin.answer.safetyNote ?? "", /doctor/);
  const ev2 = await collect(runAgent({ goal: "Check my lunch of dal and roti", ctx: ctx(), foods, llm }));
  assert.equal((ev2.at(-1) as Extract<AgentEvent, { type: "final" }>).answer.safetyNote, null);
});

test("agent: a suggested meal far over the carb goal is sent back once, then accepted when lighter", async () => {
  const heavy = { name: "Heavy", why: "x", items: [{ food_id: "white_rice", count: 3 }] }; // 120 g carbs
  const light = { name: "Light", why: "x", items: [{ food_id: "roti", count: 2 }, { food_id: "dal", count: 1 }] }; // 45 g
  const llm = script([
    [{ name: "final_answer", args: { headline: "Ok", review: "Plan below.", next_steps: [], dinner_plan: heavy } }],
    [{ name: "final_answer", args: { headline: "Ok", review: "Plan below.", next_steps: [], dinner_plan: light } }],
  ]);
  const ev = await collect(runAgent({ goal: "Plan my dinner please", ctx: ctx(), foods, llm }));
  assert.equal(ev.some((e) => e.type === "retry"), true);
  const fin = ev.at(-1) as Extract<AgentEvent, { type: "final" }>;
  assert.equal(fin.answer.dinner?.nutrition.carbs, 45);
});
