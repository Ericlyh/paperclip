import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTailscaleNetworkManager } from "./network.js";
import { parseTailscaleLoginStatus } from "./device-login-status.js";

async function publishState(statePath: string, state: unknown) {
  const nextPath = `${statePath}.next`;
  await fs.writeFile(nextPath, JSON.stringify(state));
  await fs.rename(nextPath, statePath);
}

// A connect-path failure has to report WHAT failed instead of burning the
// whole vitest budget. `persist()` only runs on the success path of `start()`,
// so a connect that fails first leaves the persist promise pending forever
// and the case dies as an opaque "Test timed out in 90000ms" with no
// diagnostic at all.
//
// The budget sits above the product's own deadlines (5s startup + 10s
// sign-in), so a genuine product timeout still reports its own message, and
// below the 30s default test timeout, so the case's message wins over
// vitest's.
const CONNECT_BUDGET_MS = 20_000;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error
      ? `${error.message} (cause: ${error.cause.message})`
      : error.message;
  }
  return String(error);
}

// Await `promise`, but fail with a message that names the step instead of
// letting the case time out with nothing to show for it.
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// A promise that rejects when the connect settles before `persist()` ran, so
// a case waiting on the save learns why it is waiting. The losing branch is
// swallowed so it can never surface as an unhandled rejection.
function connectFailure(connecting: Promise<unknown>): Promise<never> {
  const described = connecting.then(
    () => { throw new Error("connect() resolved before persist() was called"); },
    (error: unknown) => { throw new Error(`connect() failed before persist() was called: ${describeError(error)}`); },
  );
  described.catch(() => undefined);
  return described;
}

describe("Tailscale interactive device enrollment", () => {
  let dir: string;
  let manager: ReturnType<typeof createTailscaleNetworkManager>;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ts-login-test-"));
    await fs.writeFile(path.join(dir, "daemon"), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(process.argv.find(arg => arg.startsWith('--socket=')).slice(9));
fs.writeFileSync(path.join(dir, 'pid'), String(process.pid));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    await fs.writeFile(path.join(dir, "cli"), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = path.dirname(args[0].slice(9));
const statePath = path.join(dir, 'state');
if (!fs.existsSync(path.join(dir, 'pid'))) process.exit(4);
let state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
if (args[1] === 'up') {
  if (args.some(arg => arg.startsWith('--auth-key'))) process.exit(5);
  if (state.BackendState === 'Running') process.exit(0);
  state = { MachineKey: state.MachineKey || path.basename(dir), BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/fixture' };
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.watch(dir, () => {
    if (JSON.parse(fs.readFileSync(statePath, 'utf8')).BackendState === 'Running') process.exit(0);
  });
} else if (args[1] === 'status') console.log(JSON.stringify(state));
`, { mode: 0o700 });
    manager = createTailscaleNetworkManager({ daemon: path.join(dir, "daemon"), cli: path.join(dir, "cli") });
  });
  afterEach(async () => { await manager.close(); await fs.rm(dir, { recursive: true, force: true }); });

  const emptyState = "paperclip-tailscale-state-v1:" + Buffer.from("{}").toString("base64");
  it("returns a login URL without a key, persists consent, and restores the same device", async () => {
    let credential = emptyState;
    const authorized = vi.fn().mockResolvedValue(undefined);
    const input = { identity: "company:secret", credential, persist: async (value: string) => { credential = value; },
      login: { expiresAt: Date.now() + 60_000, onAuthorized: authorized, onFailure: vi.fn() } };
    const socket = await within(manager.connect(input), CONNECT_BUDGET_MS, `connect() for ${input.identity}`);
    expect(await manager.loginStatus(input.identity)).toEqual({ status: "authorizing", authorizationUrl: "https://login.tailscale.com/a/fixture" });
    const statePath = path.join(path.dirname(socket), "state");
    const state = JSON.parse(await fs.readFile(statePath, "utf8"));
    expect(credential).not.toBe(emptyState);
    expect(authorized).not.toHaveBeenCalled();
    await publishState(statePath, { ...state, BackendState: "Running", AuthURL: "" });
    await vi.waitFor(() => expect(authorized).toHaveBeenCalledOnce());
    await manager.close();
    const restored = await within(manager.connect({ identity: input.identity, credential, persist: input.persist }), CONNECT_BUDGET_MS, `connect() for ${input.identity}`);
    expect(JSON.parse(await fs.readFile(path.join(path.dirname(restored), "state"), "utf8")).MachineKey).toBe(state.MachineKey);
  });

  it("reports device approval separately and cancels pending enrollment", async () => {
    const authorized = vi.fn();
    const input = { identity: "awaiting-approval", credential: emptyState, persist: vi.fn(),
      login: { expiresAt: Date.now() + 60_000, onAuthorized: authorized, onFailure: vi.fn() } };
    const socket = await within(manager.connect(input), CONNECT_BUDGET_MS, `connect() for ${input.identity}`);
    const statePath = path.join(path.dirname(socket), "state");
    await publishState(statePath, { BackendState: "NeedsMachineAuth" });
    expect(await manager.loginStatus(input.identity)).toEqual({ status: "needs_approval" });
    await manager.disconnect(input.identity);
    expect(await manager.loginStatus(input.identity)).toBeNull();
    expect(authorized).not.toHaveBeenCalled();
    expect(input.login.onFailure).not.toHaveBeenCalled();
    await expect(fs.stat(path.dirname(socket))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stops an expired sign-in without accepting late consent", async () => {
    const authorized = vi.fn();
    const failure = vi.fn().mockResolvedValue(undefined);
    const socket = await within(manager.connect({ identity: "expires", credential: emptyState, persist: vi.fn(),
      login: { expiresAt: Date.now() + 1200, onAuthorized: authorized, onFailure: failure } }), CONNECT_BUDGET_MS, "connect() for expires");
    await vi.waitFor(() => expect(failure).toHaveBeenCalledOnce(), { timeout: 4000 });
    await vi.waitFor(async () => expect(await manager.loginStatus("expires")).toBeNull());
    expect(authorized).not.toHaveBeenCalled();
    await expect(fs.stat(path.dirname(socket))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets secret deletion cancel a blocked credential save", async () => {
    let saveEntered!: () => void, releaseSave!: () => void;
    const entered = new Promise<void>(resolve => { saveEntered = resolve; });
    const blocked = new Promise<void>(resolve => { releaseSave = resolve; });
    const connecting = manager.connect({ identity: "deleted-secret", credential: emptyState,
      persist: async () => { saveEntered(); await blocked; },
      login: { expiresAt: Date.now() + 60_000, onAuthorized: vi.fn(), onFailure: vi.fn() } });
    const settled = connecting.catch(() => undefined);
    try {
      // `persist()` only runs on the success path of `start()`.  A connect
      // that fails first leaves `entered` pending forever, and the case then
      // burns the whole vitest budget and reports "Test timed out in
      // 90000ms" instead of the failure that actually happened.  Race the
      // save against the connect so the case fails fast with the real cause.
      await within(Promise.race([entered, connectFailure(connecting)]), CONNECT_BUDGET_MS, "persist() was not called");
      await manager.disconnect("deleted-secret", { discardState: true });
      await expect(connecting).rejects.toThrow("Tailscale");
      expect(await manager.loginStatus("deleted-secret")).toBeNull();
    } finally { releaseSave(); await settled; }
  });

  it.each(["http://login.tailscale.com/a/fixture", "https://attacker.example/a/fixture", "https://login.tailscale.com/a/fixture?redirect=elsewhere",
    "https://user:password@login.tailscale.com/a/fixture", "https://login.tailscale.com/a/fixture#token"])("rejects an unexpected sign-in address: %s", AuthURL => {
    expect(() => parseTailscaleLoginStatus({ BackendState: "NeedsLogin", AuthURL })).toThrow("Invalid Tailscale");
  });
});
