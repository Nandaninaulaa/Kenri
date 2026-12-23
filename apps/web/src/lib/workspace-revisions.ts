import type { LiveProgram } from "./cloud-programs";

export type Role = "user" | "contributor" | "moderator" | "reviewer" | "admin" | "master_admin";
export type Status = "draft" | "submitted" | "changes_requested" | "approved" | "published" | "withdrawn";
export type Action = "submit" | "approve" | "request_changes" | "publish" | "withdraw";

export interface Member {
  id: string;
  display_name: string;
  role: Role;
}

export interface Proposal {
  id: string;
  author_id: string | null;
  slug?: string | null;
  title: string;
  region: string;
  category: string;
  authority: string;
  description: string;
  source: string;
  evidence: string;
  status: Status;
  version: number;
  revises_live_program_id: string | null;
  base_live_version: number | null;
  questions_spec?: Record<string, unknown> | null;
  rulepack_spec?: Record<string, unknown> | null;
}

export interface DraftSpecs {
  slug?: string;
  questions_spec?: Record<string, unknown>;
  rulepack_spec?: Record<string, unknown>;
}

export const isAdmin = (role: Role | undefined) => role === "admin" || role === "master_admin";
export const canWithdraw = (role: Role | undefined) => role === "moderator" || isAdmin(role);

export function isRevisionProposal(proposal: Pick<Proposal, "base_live_version">): boolean {
  return proposal.base_live_version !== null && proposal.base_live_version !== undefined;
}

export function isRevisionTargetWithdrawn(proposal: Pick<Proposal, "base_live_version" | "revises_live_program_id">): boolean {
  return isRevisionProposal(proposal) && !proposal.revises_live_program_id;
}

export function isRevisionStale(
  proposal: Pick<Proposal, "base_live_version" | "revises_live_program_id">,
  liveProgram: Pick<LiveProgram, "id" | "live_version"> | null | undefined,
): boolean {
  if (!isRevisionProposal(proposal)) return false;
  if (!proposal.revises_live_program_id) return true;
  if (!liveProgram || liveProgram.id !== proposal.revises_live_program_id) return false;
  if (typeof liveProgram.live_version !== "number") return false;
  return liveProgram.live_version !== proposal.base_live_version;
}

export function getProposalTargetLiveId(proposal: Pick<Proposal, "id" | "status" | "revises_live_program_id">): string | null {
  if (proposal.revises_live_program_id) return proposal.revises_live_program_id;
  if (proposal.status === "published") return proposal.id;
  return null;
}

export function getAvailableActions(
  item: Proposal | null | undefined,
  member: Member | undefined,
  liveProgram?: Pick<LiveProgram, "id" | "live_version"> | null,
): Action[] {
  if (!item || !member || member.role === "user") return [];
  const actions: Action[] = [];
  const own = item.author_id === member.id;
  const editable = own && (item.status === "draft" || item.status === "changes_requested");
  const targetWithdrawn = isRevisionTargetWithdrawn(item);
  const stale = isRevisionStale(item, liveProgram);
  const canReview = (!own || member.role === "master_admin") && member.role !== "contributor";

  if (editable && !targetWithdrawn) actions.push("submit");
  if (item.status === "submitted" && canReview) {
    if (!targetWithdrawn) actions.push("approve");
    actions.push("request_changes");
  }
  if (item.status === "approved" && canReview) {
    actions.push("request_changes");
  }
  if (item.status === "approved" && isAdmin(member.role) && !stale && !targetWithdrawn) {
    actions.push("publish");
  }
  if (item.status === "published" && canWithdraw(member.role)) {
    actions.push("withdraw");
  }
  return actions;
}

export function buildSaveRpcCall({
  values,
  previous,
  draftSpecs,
  revisingLive,
}: {
  values: Record<string, string>;
  previous?: Proposal | null;
  draftSpecs: DraftSpecs;
  revisingLive?: LiveProgram | null;
}): { fn: "workspace_save" | "workspace_save_spec"; args: Record<string, unknown> } {
  const hasSpecs = Boolean(
    draftSpecs.questions_spec || draftSpecs.rulepack_spec || draftSpecs.slug,
  );
  const targetLiveId = previous ? null : (revisingLive?.id ?? null);
  const args: Record<string, unknown> = {
    ...values,
    proposal: previous?.id ?? null,
    expected_version: previous?.version ?? null,
    ...(targetLiveId ? { revises_live_program_id_input: targetLiveId } : {}),
  };

  if (hasSpecs) {
    return {
      fn: "workspace_save_spec",
      args: {
        ...args,
        slug_input: draftSpecs.slug ?? previous?.slug ?? null,
        questions_input: draftSpecs.questions_spec ?? previous?.questions_spec ?? {},
        rulepack_input: draftSpecs.rulepack_spec ?? previous?.rulepack_spec ?? {},
      },
    };
  }

  return { fn: "workspace_save", args };
}
