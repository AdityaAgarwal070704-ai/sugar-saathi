"use client";

import Link from "next/link";
import AgentRunner from "@/components/AgentRunner";
import ProGate from "@/components/ProGate";
import { useStore } from "@/lib/store";

export default function AgentPage() {
  const { ready } = useStore();
  if (!ready) return <p className="text-muted">Loading…</p>;
  return (
    <>
      <div>
        <Link href="/app/discover" className="inline-block py-2 text-sm font-medium text-moss underline">← Discover</Link>
        <h1 className="mt-2 font-display text-3xl font-semibold">Saathi Agent</h1>
        <p className="mt-1 text-muted">Tell it your goal in your own words. It decides which tools to use, checks its own work, and shows every step.</p>
      </div>
      <ProGate feature="agent" teaser="An AI agent that looks up your dishes, checks them against your goals and plans your next meal, step by step.">
        <AgentRunner />
      </ProGate>
    </>
  );
}
