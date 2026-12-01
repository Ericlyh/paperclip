## What is broken

`server/src/__tests__/browser-use-connection.test.ts` → **"Browser Use connection and lifecycle > dates a new cumulative delta in its capture month and keeps that receipt's retry time stable"** fails on every run once the wall clock is past **2026-12-01T00:02:59.900Z**. It is not a flake, and it does not clear at the end of the month.

The test freezes the JavaScript clock at a fixed calendar instant:

```ts
const before = new Date("2026-11-30T23:59:59.900Z"), after = new Date("2026-12-01T00:00:00.100Z");
vi.useFakeTimers({ toFake: ["Date"] });
```

The browser-use session lease that guards accounting is derived from that frozen clock but validated against the **database** clock:

| | source | clock |
|---|---|---|
| `server/src/services/browser-use.ts:1476` — `leaseUntil: new Date(Date.now() + 180_000)` | JS | frozen by the test |
| `server/src/services/browser-use.ts:1176` — `sessionLeaseFence` → `sessions.leaseUntil > clock_timestamp()` | SQL | the database's real clock |

So the lease deadline is `2026-11-30T23:59:59.900Z + 180s = 2026-12-01T00:02:59.900Z`. From that instant on the fence is false for every run of the test, and `reconcile` returns at its lease check before accounting runs at all:

```ts
const [ownedLease] = await db.select({ id: sessions.id }).from(sessions).where(sessionLeaseFence(s));
if (!ownedLease) return;
```

The run therefore keeps the dispatch hold it was created with, and the assertion sees

```
received { paperclipBudgetHold: { amountCents: "0.0000000", dispatchCommittedAt: "...", state: "held", uncapped: true } }
```

instead of the captured receipt — no `accountedCentsExact`, no `receipt`.

## Evidence

Three consecutive CI runs of the same file, same tree, only the wall clock differing:

| time the file ran (UTC) | lease fence | result |
|---|---|---|
| 2026-11-30 21:10 | true | pass |
| 2026-12-01 00:22 | false | **fail** |
| 2026-12-01 02:50 | false | **fail** |

The boundary is exactly `frozen clock + 180 s`. Every run of this file before 2026-12-01T00:03:00Z passes; every run after it fails, permanently — the fixed dates in the test are in the past, so the lease they imply expired for good.

The file is otherwise untouched by upstream between the passing and the failing runs, and no other suite in the lane fails.

## Fix

Anchor the rollover to the next UTC month boundary instead of fixed calendar dates:

```ts
const realNow = new Date();
const monthStart = Date.UTC(realNow.getUTCFullYear(), realNow.getUTCMonth() + 1, 1, 0, 0, 0, 0);
const before = new Date(monthStart - 100), after = new Date(monthStart + 100);
```

`monthStart` is the start of the month after the current one, so `before` is the last 100 ms of the current UTC month and `after` the first 100 ms of the next — the same month rollover the test exercises today. The third step becomes `new Date(after.getTime() + 5_000)`.

Because `monthStart` is always in the future, the frozen clock is always ahead of the database clock, so the 180 s lease can never read as expired. Checking the invariant `frozenNow + 180s > realNow` for every minute of 17 months gives 0 failures (minimum slack 239.9 s).

No production code changes: with real clocks the lease deadline and the fence both come from the same wall clock, which is why this is the only affected test — it is the only one that freezes the clock while driving a lease-fenced sweep.
