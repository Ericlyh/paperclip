import { describe, expect, it } from "vitest";
import { readHeartbeatRunErrorFamily } from "../services/heartbeat.ts";
import { classifyAdapterFailureForRecovery } from "../services/recovery/service.ts";

// The MiniMax token-plan refusal (HTTP 429, code 2056). The adapter reports
// it under a generic turn-failure code, so both error classifiers have to
// recognise it from its text.
const TOKEN_PLAN_REFUSAL =
  "Internal error: API Error: Request rejected (429) · Token Plan usage limit reached: " +
  "Upgrade your Token Plan or purchase Credits for more usage. (2056)";

const TOKEN_PLAN_RESULT_JSON = {
  mode: "persistent",
  status: "failed",
  summary:
    "API Error: Request rejected (429) · Token Plan usage limit reached: " +
    "Upgrade your Token Plan or purchase Credits for more usage. (2056)",
  stopReason: "adapter_failed",
};

describe("readHeartbeatRunErrorFamily", () => {
  it("classifies the MiniMax token-plan refusal as provider_quota", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "acpx_turn_failed",
        error: TOKEN_PLAN_REFUSAL,
        resultJson: TOKEN_PLAN_RESULT_JSON,
      }),
    ).toBe("provider_quota");
  });

  it("classifies the token-plan refusal under claude_transient_upstream as provider_quota, not transient_upstream", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "claude_transient_upstream",
        error: TOKEN_PLAN_REFUSAL,
        resultJson: TOKEN_PLAN_RESULT_JSON,
      }),
    ).toBe("provider_quota");
  });

  it("reads the refusal from the adapter summary when the run error is empty", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "acpx_turn_failed",
        error: null,
        resultJson: TOKEN_PLAN_RESULT_JSON,
      }),
    ).toBe("provider_quota");
  });

  it("does not classify an unrelated turn failure as provider_quota", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "acpx_turn_failed",
        error: "Internal error: the adapter process exited with code 1",
        resultJson: { status: "failed", summary: "adapter process exited with code 1" },
      }),
    ).toBeNull();
  });

  it("keeps the existing families", () => {
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "provider_quota",
        error: "usage limit reached",
        resultJson: null,
      }),
    ).toBe("provider_quota");
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "codex_harness_crash",
        error: "harness crashed",
        resultJson: null,
      }),
    ).toBe("transient_upstream");
    expect(
      readHeartbeatRunErrorFamily({
        errorCode: "acpx_turn_failed",
        error: "boom",
        resultJson: { errorFamily: "transient_upstream" },
      }),
    ).toBe("transient_upstream");
  });

  it("agrees with the recovery service classifier on the same run", () => {
    // The two classifiers used to disagree: the recovery service learned to
    // recognise the token-plan refusal (fbe67b6be) while the heartbeat
    // service did not, so a quota-killed issue was blocked with a generic
    // notice before the recovery service could park it with a quota monitor
    // (OOP-6225).
    const latestRun = {
      errorCode: "acpx_turn_failed",
      error: TOKEN_PLAN_REFUSAL,
      resultJson: TOKEN_PLAN_RESULT_JSON,
    };
    expect(readHeartbeatRunErrorFamily(latestRun)).toBe("provider_quota");
    expect(classifyAdapterFailureForRecovery(latestRun)?.kind).toBe("provider_quota");
  });
});
