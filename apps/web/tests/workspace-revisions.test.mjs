import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSaveRpcCall,
  getAvailableActions,
  getProposalTargetLiveId,
  isRevisionProposal,
  isRevisionStale,
  isRevisionTargetWithdrawn,
} from "../src/lib/workspace-revisions.ts";

const baseProposal = {
  id: "prop-1",
  author_id: "user-a",
  title: "Test program",
  region: "Canada",
  category: "Housing",
  authority: "Test Authority",
  description: "A synthetic test program description.",
  source: "https://example.gov/program",
  evidence: "Synthetic official guidance evidence.",
  status: "draft",
  version: 1,
  revises_live_program_id: null,
  base_live_version: null,
};

const liveProgram = {
  id: "live-1",
  slug: "test-program",
  title: "Test program",
  region: "Canada",
  category: "Housing",
  authority: "Test Authority",
  description: "Live description",
  source: "https://example.gov/program",
  published_at: "2026-12-08T00:00:00Z",
  live_version: 2,
};

test("distinguishes first-time proposals from live listing revisions", () => {
  assert.equal(isRevisionProposal(baseProposal), false);
  assert.equal(getProposalTargetLiveId(baseProposal), null);
  assert.equal(getProposalTargetLiveId({ ...baseProposal, status: "published" }), "prop-1");

  const revision = { ...baseProposal, revises_live_program_id: "live-1", base_live_version: 2 };
  assert.equal(isRevisionProposal(revision), true);
  assert.equal(isRevisionTargetWithdrawn(revision), false);
  assert.equal(isRevisionStale(revision, liveProgram), false);
  assert.equal(getProposalTargetLiveId(revision), "live-1");
});

test("detects stale and withdrawn revision targets", () => {
  const stale = { ...baseProposal, revises_live_program_id: "live-1", base_live_version: 1 };
  assert.equal(isRevisionStale(stale, liveProgram), true);

  const withdrawnTarget = { ...baseProposal, revises_live_program_id: null, base_live_version: 1 };
  assert.equal(isRevisionTargetWithdrawn(withdrawnTarget), true);
  assert.equal(isRevisionStale(withdrawnTarget, liveProgram), true);
});

test("enforces role, state, stale, and withdrawn guards on available actions", () => {
  const contributorA = { id: "user-a", display_name: "Author", role: "contributor" };
  const contributorB = { id: "user-b", display_name: "Other", role: "contributor" };
  const reviewer = { id: "user-r", display_name: "Reviewer", role: "reviewer" };
  const moderator = { id: "user-m", display_name: "Moderator", role: "moderator" };
  const admin = { id: "user-x", display_name: "Admin", role: "admin" };
  const adminAuthor = { id: "user-a", display_name: "Admin Author", role: "admin" };
  const masterAdminAuthor = { id: "user-a", display_name: "Master Admin Author", role: "master_admin" };
  const reader = { id: "user-u", display_name: "Reader", role: "user" };

  const draftRev = { ...baseProposal, status: "draft", revises_live_program_id: "live-1", base_live_version: 2 };
  assert.deepEqual(getAvailableActions(draftRev, contributorA, liveProgram), ["submit"]);
  assert.deepEqual(getAvailableActions(draftRev, contributorB, liveProgram), []);
  assert.deepEqual(getAvailableActions(draftRev, admin, liveProgram), []);
  assert.deepEqual(getAvailableActions(draftRev, reader, liveProgram), []);

  const submittedRev = { ...draftRev, status: "submitted" };
  assert.deepEqual(getAvailableActions(submittedRev, contributorA, liveProgram), []);
  assert.deepEqual(getAvailableActions(submittedRev, adminAuthor, liveProgram), []);
  assert.deepEqual(getAvailableActions(submittedRev, masterAdminAuthor, liveProgram), ["approve", "request_changes"]);
  assert.deepEqual(getAvailableActions({ ...submittedRev, revises_live_program_id: null }, masterAdminAuthor, liveProgram), ["request_changes"]);
  assert.deepEqual(getAvailableActions(submittedRev, reviewer, liveProgram), ["approve", "request_changes"]);
  assert.deepEqual(getAvailableActions(submittedRev, moderator, liveProgram), ["approve", "request_changes"]);

  const approvedRev = { ...draftRev, status: "approved" };
  assert.deepEqual(getAvailableActions(approvedRev, reviewer, liveProgram), ["request_changes"]);
  assert.deepEqual(getAvailableActions(approvedRev, admin, liveProgram), ["request_changes", "publish"]);
  assert.deepEqual(getAvailableActions(approvedRev, adminAuthor, liveProgram), ["publish"]);
  assert.deepEqual(getAvailableActions(approvedRev, masterAdminAuthor, liveProgram), ["request_changes", "publish"]);
  assert.deepEqual(getAvailableActions({ ...approvedRev, base_live_version: 1 }, masterAdminAuthor, liveProgram), ["request_changes"]);

  const staleApproved = { ...approvedRev, base_live_version: 1 };
  assert.deepEqual(getAvailableActions(staleApproved, admin, liveProgram), ["request_changes"]);

  const withdrawnApproved = { ...approvedRev, revises_live_program_id: null };
  assert.deepEqual(getAvailableActions(withdrawnApproved, admin, liveProgram), ["request_changes"]);
  assert.deepEqual(getAvailableActions({ ...submittedRev, revises_live_program_id: null }, reviewer, liveProgram), ["request_changes"]);
  assert.deepEqual(getAvailableActions({ ...draftRev, revises_live_program_id: null }, contributorA, liveProgram), []);

  const publishedRev = { ...draftRev, status: "published" };
  assert.deepEqual(getAvailableActions(publishedRev, moderator, liveProgram), ["withdraw"]);
  assert.deepEqual(getAvailableActions(publishedRev, reviewer, liveProgram), []);
});

test("buildSaveRpcCall passes revises_live_program_id_input only when creating a revision", () => {
  const values = { title_input: "Title" };
  assert.deepEqual(buildSaveRpcCall({ values, draftSpecs: {} }), {
    fn: "workspace_save",
    args: { title_input: "Title", proposal: null, expected_version: null },
  });

  assert.deepEqual(buildSaveRpcCall({ values, draftSpecs: {}, revisingLive: liveProgram }), {
    fn: "workspace_save",
    args: {
      title_input: "Title",
      proposal: null,
      expected_version: null,
      revises_live_program_id_input: "live-1",
    },
  });

  assert.deepEqual(
    buildSaveRpcCall({
      values,
      draftSpecs: { slug: "test-program", questions_spec: { resident: { label: "Resident?" } } },
      revisingLive: liveProgram,
    }),
    {
      fn: "workspace_save_spec",
      args: {
        title_input: "Title",
        proposal: null,
        expected_version: null,
        revises_live_program_id_input: "live-1",
        slug_input: "test-program",
        questions_input: { resident: { label: "Resident?" } },
        rulepack_input: {},
      },
    },
  );

  assert.deepEqual(
    buildSaveRpcCall({
      values,
      previous: { ...baseProposal, revises_live_program_id: "live-1", base_live_version: 2, version: 3 },
      draftSpecs: {},
      revisingLive: liveProgram,
    }),
    {
      fn: "workspace_save",
      args: { title_input: "Title", proposal: "prop-1", expected_version: 3 },
    },
  );
});
