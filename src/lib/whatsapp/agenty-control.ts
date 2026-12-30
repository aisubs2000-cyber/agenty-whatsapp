"use server";
import { requireRole } from "@/lib/auth/account";

// No caller-supplied tenant. Check both the app role and SQL membership.
export async function bridgeControl(
  thread: string,
  operation: "status" | "takeover" | "consent",
  evidence?: string,
) {
  if (
    process.env.AGENTY_BRIDGE_CONTROLS !== "enabled" ||
    !["status", "takeover", "consent"].includes(operation) ||
    !/^[a-f0-9-]{36}$/i.test(thread)
  ) return null;
  const { supabase, accountId } = await requireRole(
    operation === "consent" ? "admin" : "agent",
  );
  const { data: allowed } = await supabase.from("conversations").select("id")
    .eq("id", thread).eq("account_id", accountId).maybeSingle();
  if (!allowed) return null;
  const result = operation === "status"
    ? await supabase.rpc("agenty_delivery_status", { target: thread })
    : await supabase.rpc("agenty_control", {
      target: thread,
      operation,
      evidence: evidence ?? null,
    });
  return result.error ? null : { ok: true, status: result.data };
}
