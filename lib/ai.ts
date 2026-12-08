// Server-only: one place that talks to the AI. Every request is served by Google's own infrastructure.
const MODEL = "google/gemini-3.5-flash-lite";

type Schema = Record<string, unknown>;

export async function callModel(opts: {
  system: string;
  user: string | unknown[]; // plain text, or content parts (for example text plus an image)
  toolName: string;
  toolDescription: string;
  schema: Schema;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<unknown | null> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return null;
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: opts.maxTokens ?? 1500,
        messages: [
          { role: "system", content: opts.system },
          { role: "user", content: opts.user },
        ],
        tools: [{ type: "function", function: { name: opts.toolName, description: opts.toolDescription, parameters: opts.schema } }],
        tool_choice: { type: "function", function: { name: opts.toolName } },
        provider: { only: ["google-vertex", "google-ai-studio"], allow_fallbacks: false },
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const args = data?.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments;
    return typeof args === "string" ? JSON.parse(args) : null;
  } catch {
    return null;
  }
}

// ---- Multi-step tool use (for the Saathi agent). The model may call several tools over several turns.
export type ChatMessage = Record<string, unknown>;
export type ToolCall = { id: string; function: { name: string; arguments: string } };
export type AgentReply = { raw: ChatMessage; content: string | null; toolCalls: ToolCall[] };

export async function callModelTools(opts: {
  messages: ChatMessage[];
  tools: { name: string; description: string; parameters: unknown }[];
  toolChoice: "required" | { name: string };
  timeoutMs?: number;
}): Promise<AgentReply | null> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return null;
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1500,
        messages: opts.messages,
        tools: opts.tools.map((t) => ({ type: "function", function: t })),
        tool_choice: opts.toolChoice === "required" ? "required" : { type: "function", function: { name: opts.toolChoice.name } },
        provider: { only: ["google-vertex", "google-ai-studio"], allow_fallbacks: false },
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const msg = data?.choices?.[0]?.message;
    if (!msg) return null;
    return { raw: msg, content: typeof msg.content === "string" ? msg.content : null, toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [] };
  } catch {
    return null;
  }
}
