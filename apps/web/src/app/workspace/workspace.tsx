"use client";

import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { programDetailHref, workspaceKey, type LiveProgram } from "../../lib/cloud-programs";
import type { BulkSchemeRow } from "../../lib/byok-ai";
import { changeMemberView, fetchMemberPage, memberPageSize, type MemberView } from "../../lib/workspace-members";
import {
  buildSaveRpcCall,
  canWithdraw,
  getAvailableActions,
  getProposalTargetLiveId,
  isAdmin,
  isRevisionProposal,
  isRevisionStale,
  isRevisionTargetWithdrawn,
  type Action,
  type DraftSpecs,
  type Member,
  type Proposal,
  type Role,
  type Status,
} from "../../lib/workspace-revisions";
import { Icon } from "../ui-icon";
import { WorkspaceAccount } from "./workspace-account";
import { WorkspaceTools } from "./workspace-tools";

interface Event { id: number; action: string; note: string; happened_at: string }
interface RoleEvent extends Event {
  actor: { display_name: string } | null;
  subject: { display_name: string } | null;
}
interface Candidate { source: string; title: string; category: string; region: string; authority: string; jurisdiction: string; refreshed_at: string }
interface CoverageCount { name: string; total: number }
interface ApproachingReviewScheme {
  id: string;
  slug?: string | null;
  title: string;
  region: string;
  category: string;
  review_by: string;
  days_remaining: number;
}
interface EditorialSummary {
  live_total: number;
  awaiting_review: number;
  by_region: CoverageCount[];
  by_category: CoverageCount[];
  approaching_review: ApproachingReviewScheme[];
}

const roles: Record<Role, { label: string; heading: string; description: string }> = {
  user: { label: "Member", heading: "My dashboard", description: "Manage your profile and keep a private shortlist of programs." },
  contributor: { label: "Contributor", heading: "My workspace", description: "Track your submissions, bulk-import schemes, or draft with your own AI key." },
  moderator: { label: "Moderator", heading: "Moderator dashboard", description: "Triage submitted listings, approve or return drafts, and withdraw outdated guidance." },
  reviewer: { label: "Reviewer", heading: "Review dashboard", description: "Check official sources and record a decision on submissions from other contributors." },
  admin: { label: "Admin", heading: "Admin dashboard", description: "Publish reviewed listings, withdraw outdated guidance and assign moderators/reviewers." },
  master_admin: { label: "Master admin", heading: "Master admin dashboard", description: "Manage administrator access and review the history of role changes." },
};
const statuses: Record<Status, string> = {
  draft: "Draft", submitted: "Awaiting review", changes_requested: "Changes requested",
  approved: "Approved", published: "Published", withdrawn: "Withdrawn",
};
const actionLabels: Record<Action, string> = {
  submit: "Submit for review", approve: "Approve evidence", request_changes: "Request changes",
  publish: "Publish to directory", withdraw: "Withdraw listing",
};
const roleOptions = Object.keys(roles) as Role[];
const queueStatuses = Object.keys(statuses) as Status[];
const queuePageSize = 20;
const isEditorialReviewer = (role: Role | undefined) => role === "moderator" || role === "reviewer" || isAdmin(role);
type TextField = "title" | "region" | "category" | "authority" | "description" | "source" | "evidence";
interface DraftEdits { version: number | null; fields: Partial<Record<TextField, string>> }
let workspaceClient: SupabaseClient | undefined;
const pendingProgramStorage = "kenri-pending-program";
const validProgramKey = /^[a-z0-9][a-z0-9-]{0,119}$/;
const fields: Array<{ key: TextField; label: string; min: number; max: number }> = [
  { key: "title", label: "Program title", min: 3, max: 150 },
  { key: "region", label: "Country or region", min: 2, max: 60 },
  { key: "category", label: "Type of support", min: 2, max: 60 },
  { key: "authority", label: "Issuing authority", min: 2, max: 100 },
  { key: "source", label: "Official HTTPS source", min: 10, max: 800 },
  { key: "description", label: "Public description", min: 15, max: 700 },
  { key: "evidence", label: "Review evidence and coverage limits", min: 15, max: 3000 },
];

export function Workspace() {
  const [client, setClient] = useState<SupabaseClient>();
  const [session, setSession] = useState<Session | null>();
  const [error, setError] = useState("");
  const [pendingProgram, setPendingProgram] = useState<string>();

  useEffect(() => {
    if (!workspaceKey) return;
    const requested = new URLSearchParams(location.hash.slice(1)).get("save");
    const incoming = requested && validProgramKey.test(requested) ? requested : undefined;
    setPendingProgram(incoming);
    try {
      if (incoming) sessionStorage.setItem(pendingProgramStorage, incoming);
      else {
        const previous = sessionStorage.getItem(pendingProgramStorage);
        if (previous && validProgramKey.test(previous)) setPendingProgram(previous);
      }
    } catch { /* The current page can still show the request without session storage. */ }
    const instance = workspaceClient ??= createClient(window.location.origin + "/workspace-api", workspaceKey, {
      auth: { flowType: "pkce", storageKey: "kenri-workspace-auth" },
    });
    setClient(instance);
    setError(new URLSearchParams(location.search).get("error") ? "GitHub sign-in did not finish. Try again." : "");
    const { data: { subscription } } = instance.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => subscription.unsubscribe();
  }, []);

  if (!workspaceKey) return <section className="panel"><h2>Workspace is unavailable</h2><p>This deployment has not connected a Supabase project.</p></section>;
  if (session === undefined || !client) return <p role="status">Checking your session…</p>;

  if (!session) {
    return (
      <section className="panel workspace-login">
        <h2>{pendingProgram ? "Sign in to save this program" : "Sign in to your workspace"}</h2>
        <p>{pendingProgram ? "After sign-in, confirm the selected program to add it to your private list." : "Save programs with a free account or start contributing to the directory."}</p>
        {error && <p role="alert">{error}</p>}
        <button className="primary" type="button" onClick={async () => {
          setError("");
          const { error: loginError } = await client.auth.signInWithOAuth({
            provider: "github",
            options: { redirectTo: window.location.origin + "/workspace/" },
          });
          if (loginError) setError(loginError.message);
        }}>Continue with GitHub <Icon name="arrow" /></button>
      </section>
    );
  }

  return <Dashboard key={session.user.id} client={client} pendingProgram={pendingProgram} onClearProgram={() => {
    setPendingProgram(undefined);
    try { sessionStorage.removeItem(pendingProgramStorage); } catch { /* Storage may be disabled. */ }
    if (location.hash.startsWith("#save=")) {
      history.replaceState(history.state, "", `${location.pathname}${location.search}#workspace-saved`);
    }
  }} />;
}

function Dashboard({ client, pendingProgram, onClearProgram }: {
  client: SupabaseClient; pendingProgram?: string; onClearProgram: () => void;
}) {
  const [member, setMember] = useState<Member>();
  const [members, setMembers] = useState<Member[]>([]);
  const [memberView, setMemberView] = useState<MemberView<Role>>({ search: "", role: "", page: 0 });
  const [memberSearchInput, setMemberSearchInput] = useState("");
  const [memberCount, setMemberCount] = useState(0);
  const [memberMatches, setMemberMatches] = useState(0);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [outsideQueue, setOutsideQueue] = useState<Proposal | null>(null);
  const [livePrograms, setLivePrograms] = useState<LiveProgram[]>([]);
  const [outsideLive, setOutsideLive] = useState<LiveProgram | null>(null);
  const [liveQuery, setLiveQuery] = useState("");
  const [revisingLive, setRevisingLive] = useState<LiveProgram | null>(null);
  const [events, setEvents] = useState<Event[]>([]);
  const [roleEvents, setRoleEvents] = useState<RoleEvent[]>([]);
  const [draftSpecs, setDraftSpecs] = useState<DraftSpecs>({});
  const [counts, setCounts] = useState<Partial<Record<Status, number>>>({});
  const [filter, setFilter] = useState<Status | "">("");
  const [page, setPage] = useState(0);
  const [inbox, setInbox] = useState<Candidate[]>([]);
  const [editorialSummary, setEditorialSummary] = useState<EditorialSummary | null>(null);
  const [summaryError, setSummaryError] = useState("");
  const [selected, setSelected] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [edits, setEdits] = useState<DraftEdits>();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<"submissions" | "live" | "builder" | "imports" | "team" | "account">(
    pendingProgram ? "account" : "submissions",
  );
  const editorHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (pendingProgram) setWorkspaceTab("account");
  }, [pendingProgram]);

  useEffect(() => {
    let active = true;
    async function load() {
      const profile = await client.rpc("workspace_join");
      if (!active) return;
      if (profile.error) { setError(profile.error.message); return; }
      const current = profile.data as Member;
      setMember(current);
      if (current.role === "user") return;
      const query = client.from("workspace_proposals").select("*")
        .order("updated_at", { ascending: false }).order("id").range(page * queuePageSize, (page + 1) * queuePageSize - 1);
      const [list, totals, liveList] = await Promise.all([
        filter ? query.eq("status", filter) : query,
        client.rpc("workspace_queue_counts"),
        client.from("workspace_live_programs")
          .select("id,slug,title,region,category,authority,description,source,published_at,live_version,questions_spec,rulepack_spec")
          .order("published_at", { ascending: false }).limit(100),
      ]);
      if (!active) return;
      if (list.error) { setError(list.error.message); return; }
      const loadedProposals = list.data as Proposal[];
      setProposals(loadedProposals);
      let activeProposal = loadedProposals.find(({ id }) => id === selected) ?? null;
      if (selected && !activeProposal) {
        const record = await client.from("workspace_proposals").select("*").eq("id", selected).maybeSingle();
        if (!active) return;
        if (record.error) setError(record.error.message);
        activeProposal = record.data as Proposal | null;
        setOutsideQueue(activeProposal);
      } else {
        setOutsideQueue(null);
      }
      const loadedLive = liveList.error ? [] : (liveList.data as LiveProgram[]);
      if (liveList.error) setError(liveList.error.message);
      else setLivePrograms(loadedLive);

      const targetLiveId = activeProposal ? getProposalTargetLiveId(activeProposal) : null;
      if (targetLiveId && !loadedLive.some(({ id }) => id === targetLiveId)) {
        const liveRecord = await client.from("workspace_live_programs")
          .select("id,slug,title,region,category,authority,description,source,published_at,live_version,questions_spec,rulepack_spec")
          .eq("id", targetLiveId).maybeSingle();
        if (!active) return;
        if (liveRecord.error) setError(liveRecord.error.message);
        setOutsideLive(liveRecord.data as LiveProgram | null);
      } else {
        setOutsideLive(null);
      }
      if (totals.error) setError(totals.error.message);
      else setCounts(Object.fromEntries((totals.data as Array<{ status: Status; total: number }>).map(({ status, total }) => [status, total])));
      const staged = await client.from("workspace_imports").select("source,title,category,region,authority,jurisdiction,refreshed_at")
        .order("refreshed_at", { ascending: false }).order("title").limit(100);
      if (!active) return;
      if (staged.error) setError(staged.error.message);
      else setInbox(staged.data as Candidate[]);
      if (isAdmin(current.role)) {
        const people = await fetchMemberPage<Member>(client, memberView);
        if (!active) return;
        if (people.error) setError(people.error.message);
        else {
          setMembers(people.data);
          setMemberMatches(people.count ?? 0);
          // The tab label shows everyone, so only an unfiltered query updates it.
          if (!memberView.search.trim() && !memberView.role) setMemberCount(people.count ?? 0);
        }
      }
      if (current.role === "master_admin") {
        const audit = await client.from("workspace_events").select(
          "id,action,note,happened_at,actor:workspace_members!workspace_events_actor_id_fkey(display_name),subject:workspace_members!workspace_events_subject_id_fkey(display_name)",
        )
          .eq("action", "role_change").order("id", { ascending: false }).limit(25);
        if (!active) return;
        if (audit.error) setError(audit.error.message);
        else setRoleEvents(audit.data as unknown as RoleEvent[]);
      }
    }
    void load();
    return () => { active = false; };
  }, [client, filter, memberView, page, refresh, selected]);

  useEffect(() => {
    // Wait for a pause in typing so each keystroke does not send its own query.
    const timer = setTimeout(() => setMemberView((view) => changeMemberView(view, { search: memberSearchInput })), 300);
    return () => clearTimeout(timer);
  }, [memberSearchInput]);

  useEffect(() => {
    let active = true;
    if (!isEditorialReviewer(member?.role)) {
      setEditorialSummary(null);
      setSummaryError("");
      return;
    }
    void client.rpc("workspace_editorial_summary").then(({ data, error: rpcError }) => {
      if (!active) return;
      if (rpcError) {
        setSummaryError(rpcError.message);
        return;
      }
      setSummaryError("");
      setEditorialSummary((data as EditorialSummary | null) ?? null);
    });
    return () => { active = false; };
  }, [client, member?.role, refresh]);

  useEffect(() => {
    let active = true;
    if (!selected) return;
    void client.from("workspace_events").select("id,action,note,happened_at")
      .eq("proposal_id", selected).order("id", { ascending: false }).limit(50)
      .then(({ data, error: historyError }) => {
        if (!active) return;
        if (historyError) setError(historyError.message);
        else setEvents(data as Event[]);
      });
    return () => { active = false; };
  }, [client, selected, refresh]);

  const item = proposals.find((proposal) => proposal.id === selected) ?? (outsideQueue?.id === selected ? outsideQueue : null);
  const activeRevisingLive = revisingLive
    ? (livePrograms.find((live) => live.id === revisingLive.id) ?? revisingLive)
    : null;
  const targetLiveId = item ? getProposalTargetLiveId(item) : null;
  const linkedLive = targetLiveId
    ? (livePrograms.find((live) => live.id === targetLiveId) ?? (outsideLive?.id === targetLiveId ? outsideLive : null))
    : null;
  const view = member ? roles[member.role] : undefined;
  const showEditorial = member && member.role !== "user";
  const total = filter ? counts[filter] ?? 0 : Object.values(counts).reduce((sum, count) => sum + count, 0);
  const visibleStatuses = member?.role === "contributor" ? queueStatuses : queueStatuses.filter((status) => status !== "draft" || counts.draft);
  const own = Boolean(item && item.author_id === member?.id);
  const targetWithdrawn = Boolean(item && isRevisionTargetWithdrawn(item));
  const staleRevision = Boolean(item && isRevisionStale(item, linkedLive));
  const editable = Boolean(item && own && !targetWithdrawn && (item.status === "draft" || item.status === "changes_requested"));
  const needsReconciliation = Boolean(edits && !creating && (!editable || item?.version !== edits.version));
  const actions = getAvailableActions(item, member, linkedLive);
  const liveFilter = liveQuery.trim().toLowerCase();
  const filteredLive = liveFilter
    ? livePrograms.filter((live) => `${live.title} ${live.region} ${live.category} ${live.authority}`.toLowerCase().includes(liveFilter))
    : livePrograms;

  function changeQueue(nextFilter: Status | "", nextPage = 0) {
    if (!leaveEditor()) return;
    setSelected(undefined);
    setCreating(false);
    setEvents([]);
    setFilter(nextFilter);
    setPage(nextPage);
  }

  function leaveEditor() {
    if (busy || (edits && !window.confirm("Discard the unsaved changes to this listing?"))) return false;
    setEdits(undefined);
    setDraftSpecs({});
    setRevisingLive(null);
    return true;
  }

  function startRevision(live: LiveProgram) {
    if (!leaveEditor()) return;
    setSelected(undefined);
    setEvents([]);
    setCreating(true);
    setRevisingLive(live);
    setWorkspaceTab("submissions");
    setDraftSpecs({
      ...(live.slug ? { slug: live.slug } : {}),
      ...(live.questions_spec && Object.keys(live.questions_spec).length > 0 ? { questions_spec: live.questions_spec } : {}),
      ...(live.rulepack_spec && Object.keys(live.rulepack_spec).length > 0 ? { rulepack_spec: live.rulepack_spec } : {}),
    });
    setMessage("");
    setError("");
    requestAnimationFrame(() => editorHeading.current?.focus());
  }

  async function run(operation: () => PromiseLike<{ error: { message: string } | null }>, success: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const { error: failure } = await operation();
      if (failure) throw new Error(failure.message);
      setMessage(success);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Request failed. Try again.");
    } finally {
      setBusy(false);
      setRefresh((value) => value + 1);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || needsReconciliation || (!creating && !editable)) return;
    const data = new FormData(event.currentTarget);
    const values = Object.fromEntries(fields.map(({ key }) => [`${key}_input`, String(data.get(key) ?? "")]));
    const previous = creating ? undefined : item;
    const rpcCall = buildSaveRpcCall({ values, previous, draftSpecs, revisingLive: activeRevisingLive });
    const isNewRevision = Boolean(creating && activeRevisingLive);
    void run(async () => {
      const response = await client.rpc(rpcCall.fn, rpcCall.args);
      if (!response.error) {
        setFilter("");
        setPage(0);
        setEvents([]);
        const saved = response.data as Proposal;
        setProposals((current) => [saved, ...current.filter(({ id }) => id !== saved.id)]);
        setSelected(saved.id);
        setEdits(undefined);
        setDraftSpecs({});
        setRevisingLive(null);
        setCreating(false);
      }
      return response;
    }, isNewRevision ? "Revision draft saved. The live listing remains public until published." : "Draft saved.");
  }

  return (
    <>
      <div className="panel workspace-toolbar">
        <div>{view && member ? <>
          <p className="eyebrow">{member.display_name} · {view.label}</p>
          <h2>{view.heading}</h2><p>{view.description}</p>
        </> : <p role="status">Loading workspace…</p>}</div>
        <div className="actions">
          <button className="secondary" type="button" disabled={busy} onClick={() => { setError(""); setRefresh((value) => value + 1); }}>Refresh</button>
          <button className="secondary" type="button" disabled={busy} onClick={() => {
            if (leaveEditor()) void run(() => client.auth.signOut({ scope: "local" }), "Signed out.");
          }}>Sign out</button>
        </div>
      </div>
      {error && <p className="checker-message" role="alert">{error}</p>}
      {message && <p className="checker-message" role="status">{message}</p>}
      {showEditorial && (() => {
        const tabs: Array<{ id: "submissions" | "live" | "builder" | "imports" | "team" | "account"; label: string }> = [
          { id: "submissions", label: `${member.role === "contributor" ? "My submissions" : "Editorial queue"} (${total})` },
          { id: "live", label: `Live listings (${livePrograms.length})` },
          { id: "builder", label: "Scheme builder" },
          { id: "imports", label: `Source imports (${inbox.length})` },
          ...(isAdmin(member.role) ? [{ id: "team" as const, label: `Team & audit (${memberCount})` }] : []),
          { id: "account", label: "Account & saved" },
        ];
        return (
          <div
            className="workspace-nav"
            role="tablist"
            aria-label="Workspace sections"
            onKeyDown={(event) => {
              const currentIndex = tabs.findIndex((t) => t.id === workspaceTab);
              if (currentIndex === -1) return;
              let nextIndex = -1;
              if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
              else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
              else if (event.key === "Home") nextIndex = 0;
              else if (event.key === "End") nextIndex = tabs.length - 1;
              if (nextIndex === -1) return;
              event.preventDefault();
              const nextTab = tabs[nextIndex];
              setWorkspaceTab(nextTab.id);
              document.getElementById(`workspace-tab-${nextTab.id}`)?.focus();
            }}
          >
            {tabs.map((t) => (
              <button
                key={t.id}
                id={`workspace-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={workspaceTab === t.id}
                aria-controls={`workspace-panel-${t.id}`}
                tabIndex={workspaceTab === t.id ? 0 : -1}
                onClick={() => setWorkspaceTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
        );
      })()}
      {member?.role === "user" && (
        <section className="panel workspace-members">
          <h2>Help maintain the directory</h2>
          <p>Submit official sources and get feedback from an independent reviewer.</p>
          <button className="secondary" type="button" disabled={busy} onClick={() => void run(
            () => client.rpc("workspace_start_contributing"), "Contributor tools are ready.",
          )}>Start contributing</button>
        </section>
      )}
      {showEditorial && (
        <div id="workspace-panel-builder" role="tabpanel" aria-labelledby="workspace-tab-builder" hidden={workspaceTab !== "builder"}>
          <WorkspaceTools
            client={client}
            onBulkDone={({ submitted, skipped }) => {
              setMessage(`Submitted ${submitted} scheme(s).${skipped ? ` Skipped ${skipped} invalid row(s).` : ""}`);
              setRefresh((value) => value + 1);
              setWorkspaceTab("submissions");
            }}
            onApplyDraft={(draft: Partial<BulkSchemeRow>) => {
              const hasFields = Boolean(
                draft.title || draft.region || draft.category || draft.authority || draft.source || draft.description || draft.evidence,
              );
              if (hasFields) {
                if (!creating && !editable) {
                  setCreating(true);
                  setRevisingLive(null);
                  setSelected(undefined);
                }
                setEdits({
                  version: editable && item ? item.version : null,
                  fields: {
                    ...(draft.title ? { title: draft.title } : {}),
                    ...(draft.region ? { region: draft.region } : {}),
                    ...(draft.category ? { category: draft.category } : {}),
                    ...(draft.authority ? { authority: draft.authority } : {}),
                    ...(draft.source ? { source: draft.source } : {}),
                    ...(draft.description ? { description: draft.description } : {}),
                    ...(draft.evidence ? { evidence: draft.evidence } : {}),
                  },
                });
              } else if (!creating && !editable) {
                setCreating(true);
                setRevisingLive(null);
                setSelected(undefined);
              }
              setDraftSpecs((current) => ({
                ...current,
                ...(draft.slug ? { slug: draft.slug } : {}),
                ...(draft.questions_spec ? { questions_spec: draft.questions_spec } : {}),
                ...(draft.rulepack_spec ? { rulepack_spec: draft.rulepack_spec } : {}),
              }));
              setWorkspaceTab("submissions");
            }}
          />
        </div>
      )}
      {showEditorial && (
        <div id="workspace-panel-submissions" role="tabpanel" aria-labelledby="workspace-tab-submissions" hidden={workspaceTab !== "submissions"}>
          {isEditorialReviewer(member.role) && (
            <section className="panel workspace-summary" aria-labelledby="workspace-summary-heading">
              <div className="workspace-summary-header">
                <div>
                  <h2 id="workspace-summary-heading">Editorial coverage &amp; freshness</h2>
                  <p>Live directory counts, drafts awaiting review, and published schemes within 30 days of <code>review_by</code>.</p>
                </div>
              </div>
              {summaryError && <p className="checker-message" role="alert">{summaryError}</p>}
              {editorialSummary ? (
                <>
                  <dl className="workspace-summary-metrics">
                    <div>
                      <dt>Live listings</dt>
                      <dd>{editorialSummary.live_total}</dd>
                    </div>
                    <div>
                      <dt>Drafts awaiting review</dt>
                      <dd>{editorialSummary.awaiting_review}</dd>
                    </div>
                    <div>
                      <dt>Approaching review_by</dt>
                      <dd>{editorialSummary.approaching_review.length}</dd>
                    </div>
                  </dl>
                  <div className="workspace-summary-grid">
                    <div>
                      <h3 id="coverage-region-heading">Live listings by region</h3>
                      {editorialSummary.by_region.length ? (
                        <table className="workspace-summary-table" aria-labelledby="coverage-region-heading">
                          <thead>
                            <tr>
                              <th scope="col">Region</th>
                              <th scope="col">Live listings</th>
                            </tr>
                          </thead>
                          <tbody>
                            {editorialSummary.by_region.map((entry) => (
                              <tr key={entry.name}>
                                <td>{entry.name}</td>
                                <td>{entry.total}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : <p>No live listings published yet.</p>}
                    </div>
                    <div>
                      <h3 id="coverage-category-heading">Live listings by support category</h3>
                      {editorialSummary.by_category.length ? (
                        <table className="workspace-summary-table" aria-labelledby="coverage-category-heading">
                          <thead>
                            <tr>
                              <th scope="col">Support category</th>
                              <th scope="col">Live listings</th>
                            </tr>
                          </thead>
                          <tbody>
                            {editorialSummary.by_category.map((entry) => (
                              <tr key={entry.name}>
                                <td>{entry.name}</td>
                                <td>{entry.total}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : <p>No live listings published yet.</p>}
                    </div>
                  </div>
                  <div className="workspace-summary-freshness">
                    <h3 id="freshness-review-heading">Published schemes approaching review_by</h3>
                    {editorialSummary.approaching_review.length ? (
                      <table className="workspace-summary-table" aria-labelledby="freshness-review-heading">
                        <thead>
                          <tr>
                            <th scope="col">Scheme</th>
                            <th scope="col">Region</th>
                            <th scope="col">Support category</th>
                            <th scope="col">Review by</th>
                            <th scope="col">Days remaining</th>
                          </tr>
                        </thead>
                        <tbody>
                          {editorialSummary.approaching_review.map((scheme) => (
                            <tr key={scheme.id}>
                              <td><a href={programDetailHref(scheme.slug || scheme.id)}>{scheme.title}</a></td>
                              <td>{scheme.region}</td>
                              <td>{scheme.category}</td>
                              <td><time dateTime={scheme.review_by}>{scheme.review_by}</time></td>
                              <td>{scheme.days_remaining < 0 ? `${Math.abs(scheme.days_remaining)}d overdue` : `${scheme.days_remaining}d`}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : <p>No published schemes are within 30 days of <code>review_by</code>.</p>}
                  </div>
                </>
              ) : !summaryError && <p role="status">Loading editorial coverage summary…</p>}
            </section>
          )}
          <div className="workspace-grid">
          <section className="panel workspace-list" id="workspace-queue">
            <h2>{member.role === "contributor" ? "My submissions" : "Editorial queue"}</h2>
            <label>Filter by status<select disabled={busy} value={filter} onChange={(event) => changeQueue(event.target.value as Status | "")}>
              <option value="">All statuses ({Object.values(counts).reduce((sum, count) => sum + count, 0)})</option>
              {visibleStatuses.map((status) => <option key={status} value={status}>{statuses[status]} ({counts[status] ?? 0})</option>)}
            </select></label>
            <button className="primary" type="button" disabled={busy} onClick={() => {
              if (leaveEditor()) { setSelected(undefined); setRevisingLive(null); setCreating(true); }
            }}>New listing <Icon name="arrow" /></button>
            {proposals.length ? <ul>
              {proposals.map((proposal) => (
                <li key={proposal.id}><button type="button" disabled={busy} aria-pressed={item?.id === proposal.id}
                  onClick={() => {
                    if (proposal.id === selected || !leaveEditor()) return;
                    setEvents([]);
                    setCreating(false);
                    setSelected(proposal.id);
                  }}>
                  <span>{proposal.title}</span><small>{isRevisionProposal(proposal) ? "Revision" : "New listing"} · {statuses[proposal.status]}</small>
                </button></li>
              ))}
            </ul> : <p>There are no submissions in this queue yet.</p>}
            {(page > 0 || total > queuePageSize) && <div className="actions workspace-pagination" aria-label="Queue pagination">
              <button className="secondary" type="button" disabled={busy || page === 0} onClick={() => changeQueue(filter, page - 1)}>Previous</button>
              <button className="secondary" type="button" disabled={busy || (page + 1) * queuePageSize >= total} onClick={() => changeQueue(filter, page + 1)}>Next</button>
            </div>}
          </section>

          <section className="panel workspace-entry">
            {creating || editable || edits ? (
              <form key={creating ? (revisingLive ? `rev-${revisingLive.id}` : "new") : selected} onSubmit={save}>
                <div className="actions">
                  <span className="tag">{(creating ? Boolean(activeRevisingLive) : Boolean(item && isRevisionProposal(item))) ? "Revision of live listing" : "New listing"}</span>
                  {!creating && item && <span className="tag">{statuses[item.status]}</span>}
                </div>
                <h2 ref={editorHeading} tabIndex={-1}>{creating ? (activeRevisingLive ? "Draft revision" : "New listing") : (item && isRevisionProposal(item) ? "Edit revision" : "Edit listing")}</h2>
                <p>Use official public sources. Leave out personal records and eligibility answers.</p>
                {creating && activeRevisingLive && (
                  <div className="checker-message" role="status">
                    <p><strong>Live listing stays published during review:</strong>{" "}
                      <a href={programDetailHref(activeRevisingLive.id)} rel="noreferrer">{activeRevisingLive.title}</a>{" "}
                      (live v{activeRevisingLive.live_version ?? 1}). Its existing link and saved bookmarks will be preserved when this revision is published.</p>
                  </div>
                )}
                {!creating && item && isRevisionProposal(item) && (
                  <div className="checker-message" role={staleRevision || targetWithdrawn ? "alert" : "status"}>
                    {targetWithdrawn ? (
                      <p>The target live listing was withdrawn. This revision can no longer be edited or published.</p>
                    ) : linkedLive ? (
                      <>
                        <p><strong>Target live listing:</strong>{" "}
                          <a href={programDetailHref(linkedLive.id)} rel="noreferrer">{linkedLive.title}</a>{" "}
                          (live v{linkedLive.live_version ?? 1}). The published version stays live while this revision is drafted and reviewed.</p>
                        {staleRevision && <p>Stale revision: drafted from live v{item.base_live_version}, but the live listing is now v{linkedLive.live_version}. Start a fresh revision from the current live listing to avoid overwriting newer changes.</p>}
                      </>
                    ) : (
                      <p>Drafted against live listing v{item.base_live_version}.</p>
                    )}
                  </div>
                )}
                {needsReconciliation && <div className="checker-message" role="status">
                  <p>{editable ? "This listing changed in another session. Unedited fields show the latest values. Your edits are still here." : "This listing can no longer be edited. You can copy your unsaved changes."}</p>
                  <div className="actions">
                    {editable && item && <button className="secondary" type="button" disabled={busy} onClick={() =>
                      setEdits((current) => current && { ...current, version: item.version })}>Keep my edits on the latest version</button>}
                    <button className="secondary" type="button" disabled={busy} onClick={() => setEdits(undefined)}>Discard edits and reload</button>
                  </div>
                </div>}
                {fields.map(({ key, label, min, max }) => {
                  const initial = creating
                    ? (key === "evidence" ? "" : activeRevisingLive?.[key])
                    : item?.[key];
                  const field = {
                    name: key, required: true, minLength: min, maxLength: max, disabled: busy,
                    value: edits?.fields[key] ?? initial ?? "",
                    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                      const value = event.currentTarget.value;
                      setEdits((current) => ({
                        version: current ? current.version : item?.version ?? null,
                        fields: { ...current?.fields, [key]: value },
                      }));
                    },
                  };
                  return <label key={key}>{label}{key === "description" || key === "evidence"
                    ? <textarea {...field} rows={3} /> : <input {...field} type={key === "source" ? "url" : "text"} />}</label>;
                })}
                <div className="actions">
                  <button className="primary" disabled={busy || needsReconciliation || (!creating && !editable)} type="submit">
                    {(creating ? Boolean(activeRevisingLive) : Boolean(item && isRevisionProposal(item))) ? "Save revision draft" : "Save draft"}
                  </button>
                  {creating && activeRevisingLive && (
                    <button className="secondary" type="button" disabled={busy} onClick={() => {
                      if (leaveEditor()) setCreating(false);
                    }}>Cancel revision</button>
                  )}
                </div>
              </form>
            ) : item ? (
              <>
                <div className="actions" aria-label="Workflow progress">
                  <span className="tag check-tag">{statuses[item.status]}</span>
                  <span className="tag">{isRevisionProposal(item) ? `Revision (base v${item.base_live_version})` : "New listing"}</span>
                  {(["draft", "submitted", "approved", "published"] as Status[]).map((step, i) => (
                    <span key={step} className={item.status === step ? "tag check-tag" : "tag"}>
                      {i + 1}. {statuses[step]}
                    </span>
                  ))}
                </div>
                <h2>{item.title}</h2>
                {isRevisionProposal(item) && (
                  <div className="checker-message" role={staleRevision || targetWithdrawn ? "alert" : "status"}>
                    {targetWithdrawn ? (
                      <p>The target live listing was withdrawn. This revision can no longer be published.</p>
                    ) : linkedLive ? (
                      <>
                        <p>
                          <strong>{item.status === "published" ? "Live listing:" : "Currently live while revision is in review:"}</strong>{" "}
                          <a href={programDetailHref(linkedLive.id)} rel="noreferrer">{linkedLive.title}</a>{" "}
                          (live v{linkedLive.live_version ?? 1}).
                        </p>
                        {item.status !== "published" && staleRevision && (
                          <p>Stale revision: this draft was based on live v{item.base_live_version}, but the live listing is now v{linkedLive.live_version}. Request changes or start a new revision from the current live listing.</p>
                        )}
                      </>
                    ) : (
                      <p>Revision of live listing v{item.base_live_version}.</p>
                    )}
                  </div>
                )}
                {!isRevisionProposal(item) && item.status === "published" && linkedLive && (
                  <p className="checker-message">
                    <strong>Currently live:</strong>{" "}
                    <a href={programDetailHref(linkedLive.id)} rel="noreferrer">{linkedLive.title}</a>{" "}
                    (live v{linkedLive.live_version ?? 1}).
                  </p>
                )}
                <p>{item.region} · {item.category} · {item.authority}</p>
                <p>{item.description}</p>
                <div className="actions">
                  <a href={/^https:\/\//.test(item.source) ? item.source : undefined} rel="noreferrer">Read official source <Icon name="external" /></a>
                  {item.status === "published" && linkedLive && (
                    <button type="button" className="secondary" disabled={busy} onClick={() => startRevision(linkedLive)}>Draft revision</button>
                  )}
                </div>
                <h3>Review evidence</h3>
                <p className="workspace-evidence">{item.evidence}</p>
                {(item.questions_spec && Object.keys(item.questions_spec).length > 0) && (
                  <details className="workspace-actions">
                    <summary>Attached questions_spec ({Object.keys(item.questions_spec).length} inputs)</summary>
                    <pre className="workspace-evidence">{JSON.stringify(item.questions_spec, null, 2)}</pre>
                  </details>
                )}
                {(item.rulepack_spec && Object.keys(item.rulepack_spec).length > 0) && (
                  <details className="workspace-actions">
                    <summary>Attached rulepack_spec</summary>
                    <pre className="workspace-evidence">{JSON.stringify(item.rulepack_spec, null, 2)}</pre>
                  </details>
                )}
              </>
            ) : <p>Select a listing to see its source, review history and next actions.</p>}

            {!creating && item && own && item.status === "submitted" && actions.length === 0 && (
              <p className="checker-message" role="status">
                Waiting for independent review: another reviewer or moderator must approve your submission before it can be published.
              </p>
            )}
            {!creating && item && actions.length > 0 && (
              <form key={`${item.id}-${item.version}-actions`} className="workspace-actions" onSubmit={(event) => {
                event.preventDefault();
                const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
                const action = submitter?.value as Action | undefined;
                if (busy || edits || !action || !actions.includes(action)) return;
                const form = new FormData(event.currentTarget);
                const actionSuccess: Record<Action, string> = {
                  submit: isRevisionProposal(item) ? "Revision submitted for review. The live listing remains public." : "Listing submitted for review.",
                  approve: isRevisionProposal(item) ? "Revision approved. An admin can now publish the update in place." : "Listing approved for publication.",
                  request_changes: "Changes requested and returned to the author.",
                  publish: isRevisionProposal(item)
                    ? "Revision published. The live listing was updated in place with its existing link preserved."
                    : "Listing published to the directory.",
                  withdraw: "Listing withdrawn from the public directory.",
                };
                void run(() => client.rpc("workspace_transition", {
                  proposal: item.id, expected_version: item.version, action_input: action, note_input: form.get("note") || "",
                }), actionSuccess[action]);
              }}>
                {!editable && <label>Decision notes<textarea name="note" maxLength={1000} rows={3} /></label>}
                {editable && <p>Only saved changes are submitted for review.</p>}
                <div className="actions">{actions.map((action) => (
                  <button key={action} value={action} type="submit" disabled={busy || Boolean(edits)}
                    className={action === "request_changes" || action === "withdraw" ? "secondary" : "primary"}>{actionLabels[action]}</button>
                ))}</div>
              </form>
            )}
            {!creating && item && events.length > 0 && (
              <details className="workspace-actions">
                <summary><strong>Review history ({events.length})</strong></summary>
                <ul>{events.map((event) => <li key={event.id}><strong>{event.action.replaceAll("_", " ")}</strong>
                  <time dateTime={event.happened_at}> {new Date(event.happened_at).toLocaleDateString()}</time>
                  {event.note && <p>{event.note}</p>}</li>)}</ul>
              </details>
            )}
          </section>
          </div>
        </div>
      )}
      {showEditorial && workspaceTab === "live" && (
        <section id="workspace-panel-live" role="tabpanel" aria-labelledby="workspace-tab-live" className="panel workspace-members">
          <h2>Live listings</h2>
          <p>Start a revision draft for a published listing. The live version remains visible and keeps its existing ID and links until an approved revision is published.</p>
          <label>Filter live listings
            <input type="search" value={liveQuery} onChange={(event) => setLiveQuery(event.currentTarget.value)} placeholder="Search by title, region, category, or authority…" />
          </label>
          {filteredLive.length ? <ul className="workspace-imports">
            {filteredLive.map((live) => (
              <li key={live.id}>
                <span>
                  <a href={programDetailHref(live.id)} rel="noreferrer">{live.title}</a>
                  <small> · {live.region} · {live.category} · v{live.live_version ?? 1}</small>
                </span>
                <button type="button" className="secondary" disabled={busy} onClick={() => startRevision(live)}>Draft revision</button>
              </li>
            ))}
          </ul> : <p>{livePrograms.length ? "No live listings match your filter." : "No published live listings yet."}</p>}
        </section>
      )}
      {showEditorial && workspaceTab === "imports" && (
        <section id="workspace-panel-imports" role="tabpanel" aria-labelledby="workspace-tab-imports" className="panel workspace-members">
          <h2>Source import queue</h2>
          <p>Review imported guides before claiming one as a private draft. Imported provenance is shown; verify the official source independently before submitting it.</p>
          {inbox.length ? <ul className="workspace-imports">
            {inbox.map((candidate) => <li key={candidate.source}>
              <span><a href={candidate.source} rel="noreferrer">{candidate.title}</a><small> · {candidate.category} · {candidate.authority} ({candidate.region})</small></span>
              <button type="button" className="secondary" disabled={busy} onClick={() => {
                if (!leaveEditor()) return;
                void run(async () => {
                  const response = await client.rpc("workspace_claim_import", { source_input: candidate.source });
                  if (!response.error) {
                    setFilter("");
                    setPage(0);
                    setEvents([]);
                    setSelected((response.data as Proposal).id);
                    setCreating(false);
                    setWorkspaceTab("submissions");
                  }
                  return response;
                }, "Source claimed as a draft.");
              }}>Claim draft</button>
            </li>)}
          </ul> : <p>No unclaimed guides are available.</p>}
        </section>
      )}
      {member && isAdmin(member.role) && workspaceTab === "team" && (
        <div id="workspace-panel-team" role="tabpanel" aria-labelledby="workspace-tab-team">
        <section className="panel workspace-members" id="workspace-team">
          <h2>Members and roles</h2>
          <p>Assign member, contributor, moderator, reviewer, or administrator access.</p>
          <div className="actions">
            {roleOptions.map((r) => (
              <span key={r} className="tag">
                {roles[r].label}: {members.filter((m) => m.role === r).length}
              </span>
            ))}
          </div>
          <div className="filters">
            <label>Search members
              <input type="search" value={memberSearchInput} maxLength={80} onChange={(e) => setMemberSearchInput(e.target.value)} placeholder="Filter by display name…" />
            </label>
            <label>Filter by role
              <select value={memberView.role} onChange={(e) => setMemberView((view) => changeMemberView(view, { role: e.target.value as Role | "" }))}>
                <option value="">All roles</option>
                {roleOptions.map((role) => <option key={role} value={role}>{roles[role].label}</option>)}
              </select>
            </label>
          </div>
          {members.length === 0 && (memberView.search.trim() || memberView.role) && <p role="status">No members match these filters.</p>}
          {members.map((person) => (
            <form key={`${person.id}-${person.role}`} onSubmit={(event) => {
              event.preventDefault();
              const role = new FormData(event.currentTarget).get("role");
              void run(() => client.rpc("workspace_set_role", { member_id: person.id, next_role: role }), "Role updated.");
            }}>
              <p>{person.display_name}</p>
              {person.id === member.id || (member.role === "admin" && isAdmin(person.role)) ?
                <span className="tag">{roles[person.role].label}{person.id === member.id ? " · You" : ""}</span> : <>
                <label>Role<select name="role" defaultValue={person.role}>
                  {roleOptions.filter((role) => member.role === "master_admin" || !isAdmin(role)).map((role) =>
                    <option key={role} value={role}>{roles[role].label}</option>)}
                </select></label>
                <button className="secondary" type="submit" disabled={busy}>Update role</button>
              </>}
            </form>
          ))}
          {(memberView.page > 0 || memberMatches > memberPageSize) && <div className="actions workspace-pagination" aria-label="Member pagination">
            <button className="secondary" type="button" disabled={busy || memberView.page === 0} onClick={() => setMemberView((view) => ({ ...view, page: view.page - 1 }))}>Previous members</button>
            <button className="secondary" type="button" disabled={busy || (memberView.page + 1) * memberPageSize >= memberMatches} onClick={() => setMemberView((view) => ({ ...view, page: view.page + 1 }))}>Next members</button>
          </div>}
        </section>
      {member?.role === "master_admin" && (
        <section className="panel workspace-members" id="workspace-audit">
          <details>
            <summary><strong>Access audit ({roleEvents.length})</strong></summary>
            {roleEvents.length ? <ul className="workspace-imports">{roleEvents.map((event) => (
              <li key={event.id}>
                <div><strong>{event.subject?.display_name ?? "Deleted member"}</strong>
                  <p>{event.note.replaceAll("master_admin", "master admin")} · Changed by {event.actor?.display_name ?? "Deleted member"}</p></div>
                <time dateTime={event.happened_at}>{new Date(event.happened_at).toLocaleDateString()}</time>
              </li>
            ))}</ul> : <p>No role changes have been recorded yet.</p>}
          </details>
        </section>
      )}
        </div>
      )}
      {member && (!showEditorial || workspaceTab === "account") && (
        <div id="workspace-panel-account" role="tabpanel" aria-labelledby="workspace-tab-account">
          <WorkspaceAccount client={client} displayName={member.display_name} refresh={refresh}
            pendingProgram={pendingProgram} onClearProgram={onClearProgram}
            onProfileSaved={(name) => setMember((current) => current && { ...current, display_name: name })} />
        </div>
      )}
    </>
  );
}
