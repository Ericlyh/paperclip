import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { MAX_ISSUE_REQUEST_DEPTH } from "@paperclipai/shared";
import {
  DEFAULT_PRODUCTIVITY_REVIEW_MAX_REFRESH_COMMENTS,
  DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
  DEFAULT_PRODUCTIVITY_REVIEW_REFRESH_INTERVAL_MS,
  DEFAULT_PRODUCTIVITY_REVIEW_RESOLVED_SNOOZE_MS,
  PRODUCTIVITY_REVIEW_REFRESH_COMMENT_PREFIX,
  PRODUCTIVITY_REVIEW_ORIGIN_KIND,
  productivityReviewService,
} from "../services/productivity-review.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres productivity review tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("productivity review service", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-productivity-review-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.execute(sql.raw(`TRUNCATE TABLE "companies" CASCADE`));
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 30_000);

  async function seedAssignedIssue(opts?: {
    status?: "todo" | "in_progress";
    startedAt?: Date;
    parentId?: string | null;
    originKind?: string;
  }) {
    const companyId = randomUUID();
    const managerId = randomUUID();
    const coderId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `PR${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const createdAt = new Date("2026-04-28T10:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Productivity Review Co",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: managerId,
        companyId,
        name: "CTO",
        role: "cto",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: coderId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "idle",
        reportsTo: managerId,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Implement data import",
      status: opts?.status ?? "in_progress",
      priority: "medium",
      assigneeAgentId: coderId,
      parentId: opts?.parentId ?? null,
      originKind: opts?.originKind ?? "manual",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      startedAt: opts?.startedAt ?? createdAt,
      createdAt,
      updatedAt: createdAt,
    });

    return { companyId, managerId, coderId, issueId, issuePrefix, createdAt };
  }

  async function insertRuns(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    count: number;
    now: Date;
    withRunComments?: boolean;
    status?: "succeeded" | "failed" | "cancelled" | "running" | "queued";
    error?: string | null;
    errorCode?: string | null;
    spacingMs?: number;
    // A run that never dispatched (a scheduled retry suppressed because the
    // issue reached a terminal status) has no startedAt. The long-active arm
    // must not count it as an agent attempt.
    startedAt?: Date | null;
    // A run that is still going has no finishedAt; a run the control plane
    // killed during an outage was finalized long after its last output.
    finishedAt?: Date | null;
    lastOutputAt?: Date | null;
  }) {
    const runs: Array<typeof heartbeatRuns.$inferInsert> = [];
    for (let index = 0; index < input.count; index += 1) {
      const runId = randomUUID();
      const createdAt = new Date(input.now.getTime() - index * (input.spacingMs ?? 60_000));
      const status = input.status ?? "succeeded";
      const isActive = status === "running" || status === "queued";
      runs.push({
        id: runId,
        companyId: input.companyId,
        agentId: input.agentId,
        status,
        error: input.error ?? null,
        errorCode: input.errorCode ?? null,
        invocationSource: "assignment",
        triggerDetail: "system",
        startedAt: input.startedAt === undefined ? createdAt : input.startedAt,
        finishedAt:
          input.finishedAt === undefined
            ? isActive
              ? null
              : new Date(createdAt.getTime() + 30_000)
            : input.finishedAt,
        lastOutputAt: input.lastOutputAt ?? null,
        contextSnapshot: { issueId: input.issueId, taskId: input.issueId },
        livenessState: "advanced",
        nextAction: "Continue processing the next batch.",
        createdAt,
        updatedAt: createdAt,
      });
    }
    await db.insert(heartbeatRuns).values(runs);

    if (input.withRunComments) {
      await db.insert(issueComments).values(
        runs.map((run, index) => ({
          companyId: input.companyId,
          issueId: input.issueId,
          authorAgentId: input.agentId,
          createdByRunId: run.id,
          body: `Progress update ${index}`,
          createdAt: run.createdAt as Date,
          updatedAt: run.createdAt as Date,
        })),
      );
    }

    return runs;
  }

  async function listProductivityReviews(companyId: string) {
    return db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originKind, PRODUCTIVITY_REVIEW_ORIGIN_KIND)))
      .orderBy(issues.createdAt);
  }

  async function listRefreshComments(reviewIssueId: string) {
    return db
      .select()
      .from(issueComments)
      .where(and(
        eq(issueComments.issueId, reviewIssueId),
        sql`${issueComments.body} like ${`${PRODUCTIVITY_REVIEW_REFRESH_COMMENT_PREFIX}%`}`,
      ))
      .orderBy(issueComments.createdAt);
  }

  it("creates exactly one manager-assigned review for a no-comment run streak and rate-limits immediate refresh", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });

    const service = productivityReviewService(db);
    const first = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });
    const second = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(first.created).toBe(1);
    expect(second.updated).toBe(0);
    expect(second.existing).toBe(1);
    const reviews = await listProductivityReviews(seeded.companyId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.parentId).toBe(seeded.issueId);
    expect(reviews[0]?.assigneeAgentId).toBe(seeded.managerId);
    expect(reviews[0]?.assigneeAdapterOverrides).toEqual({ modelProfile: "cheap" });
    expect(reviews[0]?.originId).toBe(seeded.issueId);
    expect(reviews[0]?.originFingerprint).toBe(`productivity-review:${seeded.issueId}`);
    expect(reviews[0]?.description).toContain("Primary trigger: `no_comment_streak`");
    expect(reviews[0]?.description).toContain("No-comment completed-run streak: 10");

    expect(await listRefreshComments(reviews[0]!.id)).toHaveLength(0);
  });

  // The MiniMax token-plan refusal (HTTP 429, code 2056) kills the run at the
  // provider's first turn, so the run never had the chance to post a
  // run-linked comment. Scoring it as inactivity turned a provider-quota
  // window into a stream of false-positive review cards (OOP-8939).
  const QUOTA_RUN_ERROR =
    "Internal error: API Error: Request rejected (429) · Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)";
  // The same error code with a different text: a genuine provider-side failure
  // that is NOT a quota refusal, so the streak still has to count it.
  const ORDINARY_FAILURE_ERROR = "Internal error: Server error mid-response";
  // 15 minutes apart, so the runs stay under the high-churn arm (10 runs in the
  // last hour) and the no-comment streak is the only trigger under test.
  const RUN_SPACING_MS = 15 * 60_000;

  it("does not raise a no-comment review for a streak of provider-quota-killed runs", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now,
      status: "failed",
      error: QUOTA_RUN_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  it("still raises a no-comment review for the same number of ordinary failed runs", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now,
      status: "failed",
      error: ORDINARY_FAILURE_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(1);
    const reviews = await listProductivityReviews(seeded.companyId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.description).toContain("Primary trigger: `no_comment_streak`");
    expect(reviews[0]?.description).toContain("No-comment completed-run streak: 12");
  });

  it("counts only the runs that could have commented when quota-killed runs are interleaved", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    // Five quota-killed runs on top, ten ordinary failed runs below: the
    // streak must be 10, not 15.
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 5,
      now,
      status: "failed",
      error: QUOTA_RUN_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 10,
      now: new Date(now.getTime() - 75 * 60_000),
      status: "failed",
      error: ORDINARY_FAILURE_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(1);
    const reviews = await listProductivityReviews(seeded.companyId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.description).toContain("Primary trigger: `no_comment_streak`");
    expect(reviews[0]?.description).toContain("No-comment completed-run streak: 10");
  });

  it("refreshes open productivity reviews only once per interval and caps refresh comments", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });

    const service = productivityReviewService(db);
    await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });
    const [review] = await listProductivityReviews(seeded.companyId);

    const firstRefreshAt = new Date(now.getTime() + DEFAULT_PRODUCTIVITY_REVIEW_REFRESH_INTERVAL_MS);
    const firstRefresh = await service.reconcileProductivityReviews({
      now: firstRefreshAt,
      companyId: seeded.companyId,
    });
    const tooSoonRefresh = await service.reconcileProductivityReviews({
      now: new Date(firstRefreshAt.getTime() + 30 * 60 * 1000),
      companyId: seeded.companyId,
    });
    await service.reconcileProductivityReviews({
      now: new Date(firstRefreshAt.getTime() + DEFAULT_PRODUCTIVITY_REVIEW_REFRESH_INTERVAL_MS),
      companyId: seeded.companyId,
    });
    await service.reconcileProductivityReviews({
      now: new Date(firstRefreshAt.getTime() + 2 * DEFAULT_PRODUCTIVITY_REVIEW_REFRESH_INTERVAL_MS),
      companyId: seeded.companyId,
    });
    const cappedRefresh = await service.reconcileProductivityReviews({
      now: new Date(firstRefreshAt.getTime() + 3 * DEFAULT_PRODUCTIVITY_REVIEW_REFRESH_INTERVAL_MS),
      companyId: seeded.companyId,
    });

    expect(firstRefresh.updated).toBe(1);
    expect(tooSoonRefresh.updated).toBe(0);
    expect(tooSoonRefresh.existing).toBe(1);
    expect(cappedRefresh.updated).toBe(0);
    expect(cappedRefresh.existing).toBe(1);
    expect(await listRefreshComments(review!.id)).toHaveLength(DEFAULT_PRODUCTIVITY_REVIEW_MAX_REFRESH_COMMENTS);
  });

  it("allows only one productivity review per source issue in 24 hours", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });
    const createdAt = new Date(now.getTime() - 8 * 60 * 60 * 1000);
    await db.insert(issues).values({
      id: randomUUID(),
      companyId: seeded.companyId,
      title: "Completed productivity review",
      status: "done",
      priority: "high",
      originKind: PRODUCTIVITY_REVIEW_ORIGIN_KIND,
      originId: seeded.issueId,
      originFingerprint: `productivity-review:${seeded.issueId}`,
      parentId: seeded.issueId,
      issueNumber: 2,
      identifier: `${seeded.issuePrefix}-2`,
      createdAt,
      updatedAt: createdAt,
    });

    // OOP-8967: the shipped 24h resolved-review snooze pre-empts the rolling
    // creation cap. Both windows are 24h wide and the snooze is consulted
    // first (before evidence collection), so it always wins and the
    // `creationCapped` counter is unreachable under default thresholds.
    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(0);
    expect(result.snoozed).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(1);

    // Narrowing the snooze re-exposes the creation cap the snooze hides: the
    // seeded review is still inside the 24h creation window, so the second
    // review is refused by the cap rather than by the snooze.
    const capped = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
      thresholds: { resolvedSnoozeMs: 60 * 60 * 1000 },
    });

    expect(capped.created).toBe(0);
    expect(capped.snoozed).toBe(0);
    expect(capped.creationCapped).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(1);
  });

  it("suppresses creation after three consecutive completed reviews with no source action", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });
    await db.insert(issues).values(
      [96, 72, 48].map((hoursAgo, index) => {
        const createdAt = new Date(now.getTime() - hoursAgo * 60 * 60 * 1000);
        return {
          id: randomUUID(),
          companyId: seeded.companyId,
          title: `No-action productivity review ${index + 1}`,
          status: "done",
          priority: "high",
          originKind: PRODUCTIVITY_REVIEW_ORIGIN_KIND,
          originId: seeded.issueId,
          originFingerprint: `productivity-review:${seeded.issueId}`,
          parentId: seeded.issueId,
          issueNumber: index + 2,
          identifier: `${seeded.issuePrefix}-${index + 2}`,
          createdAt,
          updatedAt: new Date(createdAt.getTime() + 60 * 60 * 1000),
        };
      }),
    );

    // OOP-2420: the default 24h snooze would catch this case before the cap
    // path runs. Override the snooze so the test still exercises the rolling
    // creation-window cap in isolation.
    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
      thresholds: { resolvedSnoozeMs: 60 * 60 * 1000 },
    });

    expect(result.created).toBe(0);
    expect(result.noActionSuppressed).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(3);
  });

  it("resets no-action suppression for source action after a zero-duration review", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });
    const reviewWindows = [96, 72, 48].map((hoursAgo, index) => {
      const createdAt = new Date(now.getTime() - hoursAgo * 60 * 60 * 1000);
      return {
        id: randomUUID(),
        companyId: seeded.companyId,
        title: `Productivity review ${index + 1}`,
        status: "done" as const,
        priority: "high" as const,
        originKind: PRODUCTIVITY_REVIEW_ORIGIN_KIND,
        originId: seeded.issueId,
        originFingerprint: `productivity-review:${seeded.issueId}`,
        parentId: seeded.issueId,
        issueNumber: index + 2,
        identifier: `${seeded.issuePrefix}-${index + 2}`,
        createdAt,
        updatedAt: new Date(createdAt.getTime() + 60 * 60 * 1000),
      };
    });
    const actedReview = reviewWindows[1]!;
    actedReview.updatedAt = actedReview.createdAt;
    await db.insert(issues).values(reviewWindows);
    await db.insert(activityLog).values({
      companyId: seeded.companyId,
      actorType: "agent",
      actorId: seeded.coderId,
      agentId: seeded.coderId,
      action: "issue.updated",
      entityType: "issue",
      entityId: seeded.issueId,
      createdAt: new Date(actedReview.createdAt.getTime() + 2 * 60 * 60 * 1000),
    });

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(1);
    expect(result.noActionSuppressed).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(4);
  });

  it("uses review creation order for no-action streak windows", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });
    // The middle review carries the newest `updatedAt` while sitting in the
    // middle by `createdAt`, so ordering the no-action windows by update time
    // would pick a different review than ordering them by creation time — that
    // difference is what this test pins down. Its `updatedAt` stays outside
    // the 24h resolved-review snooze window so the snooze does not pre-empt
    // the no-action counter this test asserts (OOP-8967).
    const reviewWindows = [
      { hoursAgo: 96, updatedAt: new Date(now.getTime() - 95 * 60 * 60 * 1000) },
      { hoursAgo: 72, updatedAt: new Date(now.getTime() - 30 * 60 * 60 * 1000) },
      { hoursAgo: 48, updatedAt: new Date(now.getTime() - 47 * 60 * 60 * 1000) },
    ].map((window, index) => {
      const createdAt = new Date(now.getTime() - window.hoursAgo * 60 * 60 * 1000);
      return {
        id: randomUUID(),
        companyId: seeded.companyId,
        title: `Productivity review ordered window ${index + 1}`,
        status: "done" as const,
        priority: "high" as const,
        originKind: PRODUCTIVITY_REVIEW_ORIGIN_KIND,
        originId: seeded.issueId,
        originFingerprint: `productivity-review:${seeded.issueId}`,
        parentId: seeded.issueId,
        issueNumber: index + 2,
        identifier: `${seeded.issuePrefix}-${index + 2}`,
        createdAt,
        updatedAt: window.updatedAt,
      };
    });
    const middleReviewCreatedAt = reviewWindows[1]!.createdAt;
    await db.insert(issues).values(reviewWindows);
    await db.insert(activityLog).values({
      companyId: seeded.companyId,
      actorType: "agent",
      actorId: seeded.coderId,
      agentId: seeded.coderId,
      action: "issue.updated",
      entityType: "issue",
      entityId: seeded.issueId,
      createdAt: new Date(middleReviewCreatedAt.getTime() + 60_000),
    });

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
      thresholds: { maxConsecutiveNoActionReviews: 1 },
    });

    expect(result.created).toBe(0);
    expect(result.noActionSuppressed).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(3);
  });

  it("does not count cancelled productivity reviews toward the creation cap", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });
    await db.insert(issues).values(
      [8, 9, 10].map((hoursAgo, index) => {
        const createdAt = new Date(now.getTime() - hoursAgo * 60 * 60 * 1000);
        return {
          id: randomUUID(),
          companyId: seeded.companyId,
          title: `Cancelled productivity review ${index + 1}`,
          status: "cancelled",
          priority: "high",
          originKind: PRODUCTIVITY_REVIEW_ORIGIN_KIND,
          originId: seeded.issueId,
          originFingerprint: `productivity-review:${seeded.issueId}`,
          parentId: seeded.issueId,
          issueNumber: index + 2,
          identifier: `${seeded.issuePrefix}-${index + 2}`,
          createdAt,
          updatedAt: createdAt,
        };
      }),
    );

    // OOP-8967: a cancelled review inside the 24h snooze window suppresses a
    // fresh review before the creation cap is ever consulted, so the snooze is
    // narrowed here to isolate the counter this test names. The cancelled
    // reviews stay inside the 24h *creation* window, which is what makes
    // `creationCapped === 0` meaningful: if cancelled reviews were counted
    // toward the cap, the cap would fire and no review would be created.
    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
      thresholds: { resolvedSnoozeMs: 60 * 60 * 1000 },
    });

    expect(result.created).toBe(1);
    expect(result.snoozed).toBe(0);
    expect(result.creationCapped).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(4);
  });

  it("creates a long-active review without enabling a continuation hold", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    const service = productivityReviewService(db);

    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });
    const hold = await service.isProductivityReviewContinuationHoldActive({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      agentId: seeded.coderId,
      now,
    });

    expect(result.created).toBe(1);
    const [review] = await listProductivityReviews(seeded.companyId);
    expect(review?.description).toContain("Primary trigger: `long_active_duration`");
    expect(review?.priority).toBe("medium");
    expect(hold.held).toBe(false);
  });

  // OOP-8961: the long-active arm measures card age, so a card parked on a
  // provider-quota refusal read as an inactive agent. The provider rejected
  // every turn, so the agent never had the chance to work -- the card was
  // refused, not idle -- and the arm must not fire for it.
  // 12 runs, 15 minutes apart: 5 in the last hour and 12 in the last 6, so
  // the churn arm (10/1h, 30/6h) stays out of the way and the long-active
  // arm is the only trigger under test.
  it("does not raise a long-active review for a card whose every agent attempt was a provider-quota refusal", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now,
      status: "failed",
      error: QUOTA_RUN_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  it("does not raise a long-active review when a quota-refused card's last run never dispatched", async () => {
    // The live incident shape (OOP-8893): 34 quota-killed runs plus a final
    // scheduled retry that was suppressed because the issue reached a terminal
    // status. That cancelled run never dispatched the agent, so it is not an
    // agent attempt and must not read as evidence that the agent worked.
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now: new Date(now.getTime() - 60_000),
      status: "failed",
      error: QUOTA_RUN_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 1,
      now,
      status: "cancelled",
      error: "Cancelled because issue reached terminal status (done) before the queued run could start",
      errorCode: "issue_terminal_status",
      startedAt: null,
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  it("still raises a long-active review for a card whose runs were ordinary failures", async () => {
    // The arm is not weakened: the same aged card, with agent attempts that
    // were NOT provider refusals, still raises the review. The runs carry
    // run-linked comments so the no-comment-streak arm stays out of the way
    // and the assertion proves the long-active arm itself fired.
    //
    // Since OOP-9153 the episode is measured from the latest run rather than
    // from the card's age, so the card's newest attempt is the one that has
    // to be running: 12 ordinary failures followed by an attempt that started
    // 7h ago and never ended.
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now: new Date(now.getTime() - 7 * 60 * 60 * 1000 - RUN_SPACING_MS),
      status: "failed",
      error: ORDINARY_FAILURE_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
      withRunComments: true,
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 1,
      now: new Date(now.getTime() - 7 * 60 * 60 * 1000),
      status: "running",
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(1);
    const [review] = await listProductivityReviews(seeded.companyId);
    expect(review?.description).toContain("Primary trigger: `long_active_duration`");
    expect(review?.priority).toBe("medium");
  });

  it("still raises a long-active review when quota-killed runs are mixed with ordinary failures", async () => {
    // Mixed case: the card was refused for part of its life and idle for the
    // rest. The ordinary failures are real agent attempts, so the card was
    // never purely refused and the arm still fires. The ordinary runs sit on
    // top (most recent) so the arm cannot be suppressed by looking only at
    // the tail of the run history.
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 3,
      now: new Date(now.getTime() - 7 * 60 * 60 * 1000 - RUN_SPACING_MS),
      status: "failed",
      error: ORDINARY_FAILURE_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now: new Date(now.getTime() - 7 * 60 * 60 * 1000 - 45 * 60_000),
      status: "failed",
      error: QUOTA_RUN_ERROR,
      errorCode: "acpx_turn_failed",
      spacingMs: RUN_SPACING_MS,
    });
    // The newest attempt is the one still running past the threshold.
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 1,
      now: new Date(now.getTime() - 7 * 60 * 60 * 1000),
      status: "running",
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(1);
    const [review] = await listProductivityReviews(seeded.companyId);
    expect(review?.description).toContain("Primary trigger: `long_active_duration`");
  });

  // OOP-9153: the long-active arm measured card age on the manual branch, so
  // a card that merely stayed `in_progress` -- here through a control-plane
  // outage -- read as hours of agent inactivity. The episode is the agent's
  // own work, measured from its latest run; a terminal run means the agent is
  // done, so the card is idle and the arm must not fire.
  it("does not raise a long-active review for a manual card whose latest run is terminal", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    // 12 runs with run-linked comments, 15 minutes apart: the churn arm stays
    // out of the way and the no-comment streak is zero, so the long-active arm
    // is the only trigger under test. The newest run is terminal, so the card
    // carries 7h of age and 0 of agent inactivity.
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now,
      status: "succeeded",
      spacingMs: RUN_SPACING_MS,
      withRunComments: true,
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  // OOP-9153: a run whose child died while the control plane was unreachable
  // is only finalized when the server comes back, so the gap between its last
  // output and its finalization is the outage window. The agent never got a
  // turn: those runs are not evidence of an inactive agent, and a card whose
  // every attempt died that way was blocked, not idle.
  it("does not raise a review for a card whose every agent attempt was killed by a platform outage", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    // The OOP-9104 shape: the child died at 12:19 and the server only
    // finalized the run at 16:05, after the control plane came back.
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 12,
      now: new Date(now.getTime() - 3 * 60 * 60 * 1000),
      status: "failed",
      error: "Process exited unexpectedly",
      errorCode: "process_lost",
      spacingMs: RUN_SPACING_MS,
      lastOutputAt: new Date(now.getTime() - 3 * 60 * 60 * 1000),
      finishedAt: new Date(now.getTime() - 60_000),
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  // OOP-9153: outage time is not agent activity. An attempt that is still
  // running 7h after it started would trip the threshold on its own, but 3h of
  // that episode were a control-plane outage, in which no agent could have
  // worked at all.
  it("does not count platform-outage time as agent inactivity on a still-running attempt", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    // A sibling card carries the outage: its run stopped producing output at
    // now-6h and was only finalized at now-3h, when the control plane came
    // back.
    const siblingIssueId = randomUUID();
    await db.insert(issues).values({
      id: siblingIssueId,
      companyId: seeded.companyId,
      title: "Sibling card caught in the outage",
      status: "todo",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      parentId: null,
      originKind: "manual",
      issueNumber: 2,
      identifier: `${seeded.issuePrefix}-2`,
      startedAt: seeded.createdAt,
      createdAt: seeded.createdAt,
      updatedAt: seeded.createdAt,
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: siblingIssueId,
      count: 1,
      now: new Date(now.getTime() - 6 * 60 * 60 * 1000),
      status: "failed",
      error: "Process exited unexpectedly",
      errorCode: "process_lost",
      lastOutputAt: new Date(now.getTime() - 6 * 60 * 60 * 1000),
      finishedAt: new Date(now.getTime() - 3 * 60 * 60 * 1000),
    });
    // The card under review: one attempt started 7h ago and never ended.
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 1,
      now: new Date(now.getTime() - 7 * 60 * 60 * 1000),
      status: "running",
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  // OOP-9153: the production incident, replayed row for row. At 18:08:36 on
  // 2026-12-06 the review card OOP-9141 was raised against OOP-9104 reporting
  // "current active episode has lasted 6h 0m" -- six hours of card age, of
  // which three hours and forty-five minutes were a control-plane outage in
  // which no run could be dispatched. The rows below are the ones the
  // production database held for OOP-9104 at that moment.
  it("raises no review for the OOP-9104 production shape", async () => {
    const reviewGeneratedAt = new Date("2026-12-06T18:08:36.966Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date("2026-12-06T12:08:22.222Z"),
    });
    const runs: Array<typeof heartbeatRuns.$inferInsert> = [
      {
        id: randomUUID(),
        companyId: seeded.companyId,
        agentId: seeded.coderId,
        status: "failed",
        error: "Agent process exited unexpectedly",
        errorCode: "process_lost",
        invocationSource: "assignment",
        triggerDetail: "system",
        startedAt: new Date("2026-12-06T12:08:22.222Z"),
        lastOutputAt: new Date("2026-12-06T12:19:27.000Z"),
        finishedAt: new Date("2026-12-06T16:05:29.000Z"),
        contextSnapshot: { issueId: seeded.issueId, taskId: seeded.issueId },
        livenessState: "stalled",
        createdAt: new Date("2026-12-06T10:24:52.000Z"),
        updatedAt: new Date("2026-12-06T16:05:29.000Z"),
      },
      {
        id: randomUUID(),
        companyId: seeded.companyId,
        agentId: seeded.coderId,
        status: "succeeded",
        invocationSource: "assignment",
        triggerDetail: "system",
        startedAt: new Date("2026-12-06T16:45:06.000Z"),
        lastOutputAt: new Date("2026-12-06T16:50:32.000Z"),
        finishedAt: new Date("2026-12-06T16:50:32.000Z"),
        contextSnapshot: { issueId: seeded.issueId, taskId: seeded.issueId },
        livenessState: "advanced",
        createdAt: new Date("2026-12-06T16:05:30.000Z"),
        updatedAt: new Date("2026-12-06T16:50:32.000Z"),
      },
      {
        // Queued at 16:50:32 and still waiting for a slot when the review was
        // generated -- the agent had not begun this attempt.
        id: randomUUID(),
        companyId: seeded.companyId,
        agentId: seeded.coderId,
        status: "queued",
        invocationSource: "assignment",
        triggerDetail: "system",
        startedAt: null,
        contextSnapshot: { issueId: seeded.issueId, taskId: seeded.issueId },
        livenessState: "waiting",
        createdAt: new Date("2026-12-06T16:50:32.000Z"),
        updatedAt: new Date("2026-12-06T16:50:32.000Z"),
      },
    ];
    await db.insert(heartbeatRuns).values(runs);
    // The productive run posted its delivery comments.
    await db.insert(issueComments).values({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      authorAgentId: seeded.coderId,
      createdByRunId: runs[1]!.id,
      body: "Delivery comment",
      createdAt: new Date("2026-12-06T16:50:00.000Z"),
      updatedAt: new Date("2026-12-06T16:50:00.000Z"),
    });

    const service = productivityReviewService(db);
    const result = await service.reconcileProductivityReviews({
      now: reviewGeneratedAt,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  it("skips a long-active candidate while its assignee is paused and reviews it once unpaused", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, seeded.coderId));
    const service = productivityReviewService(db);

    const pausedResult = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(pausedResult.created).toBe(0);
    expect(pausedResult.skipped).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, seeded.coderId));
    const unpausedResult = await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });

    expect(unpausedResult.created).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(1);
  });

  it("creates a high-churn review even when every sampled run has a progress comment", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 10,
      now,
      withRunComments: true,
    });

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(1);
    const [review] = await listProductivityReviews(seeded.companyId);
    expect(review?.description).toContain("Primary trigger: `high_churn`");
    expect(review?.description).toContain("Runs in rolling windows: 10/1h");
  });

  it("ignores non-assignee comments when evaluating high-churn productivity reviews", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 9,
      now,
    });
    const managerRuns = await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.managerId,
      issueId: seeded.issueId,
      count: 10,
      now,
    });
    await db.insert(issueComments).values(
      managerRuns.map((run, index) => ({
        companyId: seeded.companyId,
        issueId: seeded.issueId,
        authorAgentId: seeded.managerId,
        createdByRunId: run.id,
        body: `Manager note ${index}`,
        createdAt: run.createdAt as Date,
        updatedAt: run.createdAt as Date,
      })),
    );

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  it("skips productivity-review descendants so reviews cannot recursively spawn reviews", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    const reviewId = randomUUID();
    const childId = randomUUID();
    await db.insert(issues).values({
      id: reviewId,
      companyId: seeded.companyId,
      title: "Existing productivity review",
      status: "todo",
      priority: "high",
      originKind: PRODUCTIVITY_REVIEW_ORIGIN_KIND,
      originId: seeded.issueId,
      originFingerprint: `productivity-review:${seeded.issueId}`,
      parentId: seeded.issueId,
      issueNumber: 2,
      identifier: `${seeded.issuePrefix}-2`,
    });
    await db.insert(issues).values({
      id: childId,
      companyId: seeded.companyId,
      title: "Review follow-up child",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.coderId,
      parentId: reviewId,
      issueNumber: 3,
      identifier: `${seeded.issuePrefix}-3`,
      startedAt: new Date(now.getTime() - 7 * 60 * 60 * 1000),
    });
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: childId,
      count: 10,
      now,
    });

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });
    const reviews = await listProductivityReviews(seeded.companyId);

    expect(result.created).toBe(0);
    expect(reviews).toHaveLength(1);
  });

  it("treats a recently completed review as a snooze window", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 10,
      now,
    });
    const service = productivityReviewService(db);
    await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });
    const [review] = await listProductivityReviews(seeded.companyId);
    await db
      .update(issues)
      .set({ status: "done", updatedAt: now })
      .where(eq(issues.id, review!.id));

    const result = await service.reconcileProductivityReviews({
      now: new Date(now.getTime() + 30 * 60 * 1000),
      companyId: seeded.companyId,
    });
    const reviews = await listProductivityReviews(seeded.companyId);

    expect(result.snoozed).toBe(1);
    expect(reviews).toHaveLength(1);
  });

  it("does not create long-active reviews for routine_execution issues idle between cron ticks", async () => {
    // OOP-2420 — a healthy daily-cron routine issue sits in `in_progress` with
    // `startedAt` set 12h ago (first-ever tick), but its latest run completed
    // minutes ago. The detector must look at the latest run, not the issue's
    // original `startedAt`, otherwise every recurring routine trips the
    // long-active threshold by construction.
    const now = new Date("2026-04-28T12:00:00.000Z");
    const routineStartedAt = new Date(now.getTime() - 12 * 60 * 60 * 1000);
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: routineStartedAt,
      originKind: "routine_execution",
    });
    // Latest run completed 5 minutes ago — issue is idle between ticks.
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 1,
      now: new Date(now.getTime() - 5 * 60 * 1000),
    });

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(0);
    expect(result.skipped).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  it("still creates long-active reviews for routine_execution issues whose latest run has been running past the threshold", async () => {
    // OOP-2420 — a routine whose latest run has been hung for 7h is a real
    // signal and must still trip the detector. This guards the new branch
    // against regressing into "never review routines".
    const now = new Date("2026-04-28T12:00:00.000Z");
    const routineStartedAt = new Date(now.getTime() - 7 * 60 * 60 * 1000);
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: routineStartedAt,
      originKind: "routine_execution",
    });
    // Latest run is still active — started 7h ago.
    const runs: Array<typeof heartbeatRuns.$inferInsert> = [
      {
        id: randomUUID(),
        companyId: seeded.companyId,
        agentId: seeded.coderId,
        status: "running",
        invocationSource: "cron",
        triggerDetail: "system",
        startedAt: routineStartedAt,
        contextSnapshot: { issueId: seeded.issueId, taskId: seeded.issueId },
        livenessState: "advanced",
        createdAt: routineStartedAt,
        updatedAt: routineStartedAt,
      },
    ];
    await db.insert(heartbeatRuns).values(runs);

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(1);
    const [review] = await listProductivityReviews(seeded.companyId);
    expect(review?.description).toContain("Primary trigger: `long_active_duration`");
  });

  it("does not create long-active reviews for routine_execution issues when startedAt and latest run startedAt are within 1s (terminal run)", async () => {
    // OOP-2553 — production cadence. `issues.startedAt` and the latest run's
    // `startedAt` are written in the same tick-fire DB transaction and differ
    // by tens of ms. The OOP-2420 fix (which only switched the source
    // timestamp) was a no-op here. With status-based gating, a terminal
    // latest run → elapsedMs = 0 → no review, regardless of how long the
    // issue has been in_progress.
    const now = new Date("2026-04-28T12:00:00.000Z");
    const tickFireAt = new Date(now.getTime() - 24 * 60 * 60 * 1000 + 500);
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: tickFireAt,
      originKind: "routine_execution",
    });
    // Latest run terminal and recent — within the routine's nominal cadence
    // window. startedAt is the same tick-fire timestamp (within 1s) so the
    // OOP-2420 escape had nothing to derive from.
    const runCompletedAt = new Date(now.getTime() - 5 * 60 * 1000);
    await db.insert(heartbeatRuns).values([
      {
        id: randomUUID(),
        companyId: seeded.companyId,
        agentId: seeded.coderId,
        status: "succeeded",
        invocationSource: "cron",
        triggerDetail: "system",
        startedAt: new Date(tickFireAt.getTime() + 137),
        finishedAt: runCompletedAt,
        contextSnapshot: { issueId: seeded.issueId, taskId: seeded.issueId },
        livenessState: "advanced",
        createdAt: tickFireAt,
        updatedAt: runCompletedAt,
      },
    ]);

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(0);
    expect(result.skipped).toBe(1);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(0);
  });

  it("still creates long-active reviews for routine_execution issues whose latest run is active past the threshold (production cadence)", async () => {
    // OOP-2553 — over-suppression guard. Mirrors the previous test's
    // production cadence (startedAt ~= latestRun.startedAt) but with the run
    // still in `running` state past the 6h long-active threshold. A genuinely
    // hung tick on a scheduler-driven routine must still trip the detector.
    const now = new Date("2026-04-28T12:00:00.000Z");
    const tickFireAt = new Date(now.getTime() - 7 * 60 * 60 * 1000);
    const seeded = await seedAssignedIssue({
      status: "in_progress",
      startedAt: tickFireAt,
      originKind: "routine_execution",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: randomUUID(),
        companyId: seeded.companyId,
        agentId: seeded.coderId,
        status: "running",
        invocationSource: "cron",
        triggerDetail: "system",
        startedAt: new Date(tickFireAt.getTime() + 97),
        contextSnapshot: { issueId: seeded.issueId, taskId: seeded.issueId },
        livenessState: "advanced",
        createdAt: tickFireAt,
        updatedAt: tickFireAt,
      },
    ]);

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.created).toBe(1);
    const [review] = await listProductivityReviews(seeded.companyId);
    expect(review?.description).toContain("Primary trigger: `long_active_duration`");
  });

  it("snoozes resolved productivity reviews for at least 24 hours", async () => {
    // OOP-2420 — the snooze window must be strictly longer than the long-active
    // threshold so a resolved review cannot immediately re-fire on an
    // unchanged condition. Defaults: longActiveMs = 6h, resolvedSnoozeMs = 24h.
    expect(DEFAULT_PRODUCTIVITY_REVIEW_RESOLVED_SNOOZE_MS).toBe(24 * 60 * 60 * 1000);

    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 10,
      now,
    });
    const service = productivityReviewService(db);
    await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });
    const [review] = await listProductivityReviews(seeded.companyId);
    await db
      .update(issues)
      .set({ status: "done", updatedAt: now })
      .where(eq(issues.id, review!.id));

    // 7h after — past the old 6h snooze, still inside the new 24h window.
    const result = await service.reconcileProductivityReviews({
      now: new Date(now.getTime() + 7 * 60 * 60 * 1000),
      companyId: seeded.companyId,
    });

    expect(result.snoozed).toBe(1);
    expect(result.created).toBe(0);
    expect(await listProductivityReviews(seeded.companyId)).toHaveLength(1);
  });

  it("treats a recently cancelled review as a snooze window", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 10,
      now,
    });
    const service = productivityReviewService(db);
    await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });
    const [review] = await listProductivityReviews(seeded.companyId);
    await db
      .update(issues)
      .set({ status: "cancelled", updatedAt: now })
      .where(eq(issues.id, review!.id));

    const result = await service.reconcileProductivityReviews({
      now: new Date(now.getTime() + 30 * 60 * 1000),
      companyId: seeded.companyId,
    });
    const reviews = await listProductivityReviews(seeded.companyId);

    expect(result.snoozed).toBe(1);
    expect(result.created).toBe(0);
    expect(reviews).toHaveLength(1);
  });

  it("reports and logs soft-stop holds for open no-comment reviews", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();
    const [latestRun] = await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: 10,
      now,
    });
    const service = productivityReviewService(db);
    await service.reconcileProductivityReviews({ now, companyId: seeded.companyId });
    const [review] = await listProductivityReviews(seeded.companyId);

    const hold = await service.isProductivityReviewContinuationHoldActive({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      agentId: seeded.coderId,
      now,
    });
    expect(hold.held).toBe(true);
    if (!hold.held) return;

    await service.recordContinuationHold({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      runId: latestRun!.id as string,
      agentId: seeded.coderId,
      reviewIssueId: review!.id,
      trigger: hold.trigger,
      reason: hold.reason,
    });
    const activities = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, "issue.productivity_review_continuation_held"));
    expect(activities).toHaveLength(1);
    expect(activities[0]?.entityId).toBe(seeded.issueId);
  });

  it("clamps poisoned requestDepth metadata instead of aborting productivity reconciliation", async () => {
    const now = new Date("2026-04-28T12:00:00.000Z");
    const seeded = await seedAssignedIssue();

    await db
      .update(issues)
      .set({ requestDepth: 2_147_483_647 })
      .where(eq(issues.id, seeded.issueId));

    await insertRuns({
      companyId: seeded.companyId,
      agentId: seeded.coderId,
      issueId: seeded.issueId,
      count: DEFAULT_PRODUCTIVITY_REVIEW_NO_COMMENT_STREAK_RUNS,
      now,
    });

    const result = await productivityReviewService(db).reconcileProductivityReviews({
      now,
      companyId: seeded.companyId,
    });

    expect(result.failed).toBe(0);
    const [review] = await listProductivityReviews(seeded.companyId);
    expect(review?.requestDepth).toBe(MAX_ISSUE_REQUEST_DEPTH);
  });
});
