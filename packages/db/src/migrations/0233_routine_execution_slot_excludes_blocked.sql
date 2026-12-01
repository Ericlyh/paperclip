-- A `blocked` routine execution issue must not hold the routine's single
-- execution slot.
--
-- `issues_open_routine_execution_uq` is a PARTIAL unique index: at most one
-- routine execution issue per (company, origin_kind, origin_id,
-- origin_fingerprint) may be open AND bound to an execution run. Its
-- predicate listed `blocked` among the open statuses, so a blocked card
-- that still carried a run -- a zombie -- owned the slot.
--
-- A blocked execution is DEAD. The terminal-run recovery moves an issue
-- there when its run dies, and a routine's own escalation rule blocks a
-- failed tick on purpose; either way it will never deliver through that
-- issue. The missed-fire watchdog already reads it that way
-- (`DEAD_EXECUTION_STATUSES` is `("cancelled", "blocked")`).
--
-- The consequence of counting it as open was that the routine's next fire
-- had nowhere to go: the live-execution check found the zombie and
-- skipped against it ("Skipped because a live execution issue already
-- exists"), and -- once the scheduler stopped treating the blocked card as
-- live -- the new execution issue could not bind its run either, because
-- the unique index still refused the key. The routine went dark with no
-- run row and no issue to show for it.
--
-- `blocked` is removed from the predicate here, and from the scheduler's
-- live-execution status set in the same change, so the index and the
-- scheduler agree on what a dead execution is (OOP-8643).
--
-- The live index was replaced out of band with the same statement; this
-- migration is the durable record of the change for every other
-- environment.
DROP INDEX IF EXISTS "issues_open_routine_execution_uq";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "issues_open_routine_execution_uq" ON "issues" USING btree ("company_id","origin_kind","origin_id","origin_fingerprint") WHERE "issues"."origin_kind" = 'routine_execution'
          and "issues"."origin_id" is not null
          and "issues"."hidden_at" is null
          and "issues"."execution_run_id" is not null
          and "issues"."status" in ('backlog', 'todo', 'in_progress', 'in_review');
