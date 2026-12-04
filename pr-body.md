## Thinking Path

> - Paperclip is the open source app people use to manage AI agents for work
> - The server keeps its recovery work honest with an ownership registry
> - A worker reads that registry every 30 seconds and writes a report
> - The maintenance server test watches a 30 second window while a task is on hold
> - The test required that the window produced no database statement at all
> - On a busy instance the worker runs inside the window, so the test failed
> - The worker only reads, so it cannot act on the held task
> - This pull request makes the test check the held row and forbid writes instead
> - The benefit is a test that fails only when the product misbehaves

## Linked Issues or Issue Description

No public issue describes this defect. The description below follows the bug report template.

**What happened?**

The case `releases an ordinary held task Retry into one real process execution` failed with this message:

```
AssertionError: expected 1090 to be 1029 // Object.is equality
 ❯ src/__tests__/maintenance-server-routes.test.ts:148:43
```

The difference is 61 statements. The 61 statements are one ownership reconciliation pass. The pass reads a fixed set of ownership tables, so the count is the same on every tree and on every run. The same case failed on another tree ten days earlier with `expected 1061 to be 1000`, and the difference was 61 there as well.

**Expected behavior**

The case must fail only when the product misbehaves. A background read by the server must not fail it.

**Steps to reproduce**

1. Check out `master`.
2. Run the server tests on a busy machine. The ownership pass then lands inside the observed window.
3. To get the same result on an idle machine, shorten the first observation window of the case from 31 seconds to 20 seconds. The pass then lands inside the second window.
4. The case fails with `expected 821 to be 760`.

**Paperclip version or commit**

`23ca89e37` (`master`).

**Deployment mode**

Local dev (pnpm dev).

**Node.js version**

24.22.1

**Operating system**

Linux arm64 (the CI container). The same result appears on macOS arm64.

A search of the public issues and pull requests found no report of this defect and no pull request that fixes it.

## What Changed

- The 30 second window now checks that the held request is still held and that the window wrote no row. It no longer counts every statement.
- The two idle windows of the same case use the same rule.
- The measurement file records the real statement count. It no longer writes a hard coded zero.

## Verification

- Red: on the unmodified tree, with the first window shortened to 20 seconds, the case fails with `expected 821 to be 760`.
- Green: on this branch, with the same change, the case passes.
- The 61 statements of the pass are reads. A classifier over the captured statements of two runs reports 0 writes out of 61, and it reports every `insert`, `update` and `delete` statement of those runs.
- `tsc --noEmit` on the server package reports no new error.

## Risks

- The case no longer fails when the server reads from the database during the window. A read cannot change the held task. The case still checks the held row and still forbids every write.
- The product code does not change.

## Model Used

- MiniMax M3.1 Flash (`MiniMax-M3.1-Flash`), run through the Claude Code CLI as an ACP agent.
- Context window: 200,000 tokens.
- Tool use: yes (shell, file edits, GitHub API).

## Checklist

- [x] I have included a thinking path that traces from project context to this change
- [x] I have specified the model used (with version and capability details)
- [x] I have checked ROADMAP.md and confirmed this PR does not duplicate planned core work
- [x] I have searched GitHub for duplicate or related PRs and linked them above
- [x] I have either (a) linked existing issues with `Fixes: #` / `Closes: #` / `Refs #` OR (b) described the issue in-PR following the relevant issue template
- [x] I have not referenced internal/instance-local Paperclip issues or links (only public GitHub `#NNN` / `github.com/paperclipai/paperclip` URLs)
- [x] My branch name describes the change (e.g. `docs/...`, `fix/...`) and contains no internal Paperclip ticket id or instance-derived details
- [x] I have run tests locally and they pass
- [x] I have added or updated tests where applicable
- [x] I have updated relevant documentation to reflect my changes
- [x] I have considered and documented any risks above
- [ ] All Paperclip CI gates are green
- [ ] Greptile is 5/5 with no open P2s, recommendations, or follow-ups
- [x] I will address all Greptile and reviewer comments before requesting merge
