# Issue assignment and handoff

## Opening an issue

Publish issues with a user-facing problem or project outcome, known constraints, paths to inspect and a practical acceptance check. Set one type, one area and one difficulty label as described in the [rubric](LABELING.md). The [starter backlog](starter-backlog.md) contains proposals, and the [issue tracker](https://github.com/SynthReaper/Kenri/issues) shows availability.

## Requesting assignment

Star `SynthReaper/Kenri` first, then comment `/claim` on an unassigned issue to claim it automatically (or comment with your approach for maintainer review). Contributors may hold **at most 2 open assigned issues** at a time. A contributor can ask clarifying questions while an issue is assigned to someone else. Coordinate any joint work on the issue.

## Keeping work moving

Post a progress note if you are blocked or need more time. If the work grows, agree on a smaller deliverable or update the acceptance criteria before expanding it. The scheduled reminder posts a check-in after **3 days** of inactivity without adding a `status/stale` label. After **5 days** without a linked open PR, automated `/claim` assignments are automatically unassigned to keep the WOCS pool open (manual maintainer assignments are preserved). Reviewed PRs with **5+ days** of no author commit or reply are closed automatically, and closing an unmerged PR unassigns its author from linked open issues. CodeRabbit automatically reviews non-draft PRs once when opened (`.coderabbit.yaml`: `reviews.auto_review.enabled: true`, `auto_incremental_review: false`, `drafts: false`), skipping incremental push reviews to preserve quota.

To hand off an issue, explain what you checked and where someone else can resume. A draft PR or a concise issue update can preserve work in progress. Avoid posting private data in handoff notes.

## Review and handover

Open the PR with `Closes #N` and describe how its checks map to the issue. A maintainer reviews the latest commit and handles merge. For program credit, the PR author must be the assignee of the single linked issue. [Scoring labels](LABELING.md) · [Review and merge policy](../../GOVERNANCE.md#merge-rules-on-main)
