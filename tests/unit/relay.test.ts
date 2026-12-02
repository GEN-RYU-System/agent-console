import { mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayManager, mentionsHandoff, nextRelayName, resolveRelayDir, type RelayTiming, type RelayView } from "../../server/relay.ts";
import { SessionConflictError, SessionInputError, SessionNotFoundError } from "../../server/sessions.ts";

describe("K8 nextRelayName", () => {
  const n = (display: string, app = "app") => nextRelayName(display, app);
  it("増やす・付ける", () => {
    expect(n("設計 09/15 10:30")).toBe("設計 09/15 10:30 2");
    expect(n("設計 09/15 10:30 2")).toBe("設計 09/15 10:30 3");
    expect(n("Agent Console2")).toBe("Agent Console3");
    expect(n("v9")).toBe("v10");
    expect(n("x009")).toBe("x010");
    expect(n("設計")).toBe("設計2");
    expect(n("設計２")).toBe("設計２2");
  });
  it("40 字を超えるときは数字より前を縮める。絵文字を途中で切らない", () => {
    const long = n("あ".repeat(40));
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long.endsWith("2")).toBe(true);
    const emoji = n("😀".repeat(20) + "9");
    expect(emoji.length).toBeLessThanOrEqual(40);
    expect(emoji.endsWith("10")).toBe(true);
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
  it("制御文字は除いて扱い、空になればアプリ側の名前", () => {
    expect(n("設計\u001b[31m3")).toBe("設計[31m4");
    expect(n("\u001b\u0007", "アプリ")).toBe("アプリ2");
    expect(n("   ", "アプリ5")).toBe("アプリ6");
  });
});

describe("resolveRelayDir", () => {
  it("config が優先。無ければポート未指定のときだけ既定", () => {
    expect(resolveRelayDir({ relayDir: "/x" }, { AGENT_CONSOLE_PORT: "1" })).toBe("/x");
    expect(resolveRelayDir({}, { AGENT_CONSOLE_PORT: "4400" })).toBeNull();
    expect(resolveRelayDir({}, {})).toBe(path.join(os.homedir(), "CC報告ファイル-keep", "relay"));
    expect(resolveRelayDir({}, { AGENT_CONSOLE_PORT: "" })).toBe(path.join(os.homedir(), "CC報告ファイル-keep", "relay"));
  });
});

type Verdict = { ok: boolean; hasClaude: boolean; reason?: string };
const TIMING: RelayTiming = { pollMs: 5, quietMs: 60, readyPollMs: 5, readyTimeoutMs: 100, namePollMs: 5, nameTimeoutMs: 20, handoffTimeoutMs: 400, doneKeepMs: 40, autoCloseDelayMs: 30 };
const MAX_SEATS = 16;
const OLD_ID = "abcdef12-0000-4000-8000-000000000001";
const NOW = () => new Date("2026-10-14T00:00:00.000Z"); // 09:00:00 JST

interface FakeSession { id: string; name: string; roleId: string; cwd: string; branch: string | null; exited: boolean }

const setup = async (opts: { noRelayDir?: boolean; capacity?: boolean | (() => boolean); restoreThrows?: Error; role?: string; oldExited?: boolean; pending?: boolean | (() => boolean); oldName?: string; closeThrows?: boolean; timing?: Partial<RelayTiming> } = {}) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ac-relay-"));
  const relayDir = path.join(root, "relay");
  const old: FakeSession = { id: OLD_ID, name: "設計 5", roleId: opts.role ?? "echo", cwd: "/work/tree", branch: "feat/x", exited: opts.oldExited ?? false };
  const all: FakeSession[] = [old];
  const sessions = {
    get: vi.fn((id: string) => all.find((s) => s.id === id)),
    close: vi.fn(async (id: string) => { if (opts.closeThrows) throw new Error("close failed"); const s = all.find((x) => x.id === id); if (s) s.exited = true; }),
    occupiedCount: vi.fn(() => (typeof opts.capacity === "function" ? (opts.capacity() ? 0 : MAX_SEATS) : opts.capacity === false ? MAX_SEATS : 0) + state.occupied),
    maxSessionCount: vi.fn(() => MAX_SEATS),
    restore: vi.fn((input: { role: { id: string }; name: string; cwd: string; branch: string | null; manualInitialName?: boolean }) => {
      if (opts.restoreThrows) throw opts.restoreThrows;
      const s: FakeSession = { id: `new-${all.length}`, name: input.name, roleId: "echo", cwd: input.cwd, branch: input.branch, exited: false };
      all.push(s);
      return s;
    }),
  };
  const calls: string[] = [];
  const state = { occupied: 0, oldVerdict: { ok: true, hasClaude: true } as Verdict, newVerdict: { ok: true, hasClaude: true } as Verdict, peekOk: true, submitOld: true, submitNew: true, sendName: true, names: new Map<string, string>(), relays: [] as RelayView[][] };
  const hub = {
    checkInput: vi.fn(async (id: string) => (id === OLD_ID ? state.oldVerdict : state.newVerdict)),
    peekInput: vi.fn(async () => ({ ok: state.peekOk, hasClaude: state.peekOk })),
    submitText: vi.fn(async (id: string, text: string) => { calls.push(`submit:${id}:${text}`); return id === OLD_ID ? state.submitOld : state.submitNew; }),
    sendName: vi.fn((id: string, name: string) => { calls.push(`name:${id}:${name}`); if (state.sendName) state.names.set(id, name); return state.sendName; }),
    displayNames: vi.fn(() => (opts.oldName ? new Map([[OLD_ID, opts.oldName], ...state.names]) : state.names)),
    hasPendingWork: vi.fn(() => (typeof opts.pending === "function" ? opts.pending() : opts.pending ?? false)),
    setRelays: vi.fn((r: RelayView[]) => { state.relays.push(JSON.parse(JSON.stringify(r)) as RelayView[]); }),
  };
  const config = { roles: [{ id: "echo", needsWorktree: false, command: ["echo"] }, { id: "account-login", needsWorktree: false, command: ["x"] }] };
  const manager = new RelayManager({ config: config as never, sessions: sessions as never, hub: hub as never, relayDir: opts.noRelayDir ? null : relayDir }, NOW, { ...TIMING, ...opts.timing });
  return { manager, sessions, hub, state, calls, relayDir, root, old, all };
};

const folderOf = async (relayDir: string): Promise<string> => {
  const entries = await readdir(relayDir);
  expect(entries).toHaveLength(1);
  return path.join(relayDir, entries[0]);
};
const noFolder = async (relayDir: string): Promise<void> => {
  await expect(stat(relayDir)).rejects.toThrow();
};
let managers: RelayManager[] = [];
afterEach(() => { for (const m of managers) m.stop(); managers = []; vi.restoreAllMocks(); });
const track = <T extends { manager: RelayManager }>(x: T): T => { managers.push(x.manager); return x; };

describe("K9 RelayManager の流れ", () => {
  it("決まった順に進み、HANDOFF.md ができるまで launching に進まない。新しいセッションは古い cwd・branch・新しい名前・manualInitialName で開く", async () => {
    const t = track(await setup());
    const { relayId } = await t.manager.start(OLD_ID);
    const folder = await folderOf(t.relayDir);
    expect(path.basename(folder)).toBe("20261014-090000-abcdef12");
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect((await stat(t.relayDir)).mode & 0o777).toBe(0o700);
    const file = path.join(folder, "HANDOFF.md");
    // 書き終わっていない間は進まない
    await new Promise((r) => setTimeout(r, 120));
    expect(t.sessions.restore).not.toHaveBeenCalled();
    expect(t.manager.list()[0]).toMatchObject({ relayId, phase: "handoff", oldName: "設計 5", newName: "設計 6" });
    expect(t.calls[0]).toContain(`submit:${OLD_ID}:`);
    expect(t.calls[0]).toContain(file);
    await writeFile(file, "# 引き継ぎ\n");
    await t.manager.settled();
    expect(t.sessions.restore).toHaveBeenCalledTimes(1);
    expect(t.sessions.restore.mock.calls[0][0]).toMatchObject({ name: "設計 6", cwd: "/work/tree", branch: "feat/x", manualInitialName: true });
    expect(t.sessions.restore.mock.calls[0][0].role.id).toBe("echo");
    expect((t.sessions.restore.mock.calls[0][0] as unknown as { claudeSessionId?: string }).claudeSessionId).toBeUndefined();
    expect(t.calls[1]).toBe("name:new-1:設計 6");
    expect(t.calls[2]).toContain("submit:new-1:");
    expect(t.calls[2]).toContain(file);
    expect(t.calls[2]).toContain("「設計 5」");
    expect(t.manager.list()[0]).toMatchObject({ phase: "done", newSessionId: "new-1" });
    expect(t.old.exited).toBe(false);
    const phases = t.state.relays.map((r) => r[0].phase).filter((p, k, a) => k === 0 || a[k - 1] !== p);
    expect(phases).toEqual(["handoff", "launching", "sending", "done"]);
  });

  it("作業中を一度も見ないまま quietMs 過ぎたら完了する（書き終えが早かった道）", async () => {
    const t = track(await setup());
    await t.manager.start(OLD_ID);
    const folder = await folderOf(t.relayDir);
    await writeFile(path.join(folder, "HANDOFF.md"), "x");
    await t.manager.settled();
    expect(t.manager.list()[0].phase).toBe("done");
  });

  it("作業中を一度見て、手すきに戻ったら quietMs を待たずに完了する", async () => {
    const t = track(await setup());
    await t.manager.start(OLD_ID);
    const folder = await folderOf(t.relayDir);
    await writeFile(path.join(folder, "HANDOFF.md"), "x");
    t.state.peekOk = false;
    await new Promise((r) => setTimeout(r, 20));
    t.state.peekOk = true;
    const started = Date.now();
    await t.manager.settled();
    expect(t.manager.list()[0].phase).toBe("done");
    expect(Date.now() - started).toBeLessThan(TIMING.quietMs);
  });

  it("done・failed の記録は doneKeepMs 後に消える", async () => {
    const t = track(await setup());
    // start の時点では空きが必要なので、受け付け後に塞ぐ
    await t.manager.start(OLD_ID);
    t.state.occupied = MAX_SEATS;
    await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
    await t.manager.settled();
    expect(t.manager.list()[0]).toMatchObject({ phase: "failed", reason: "full" });
    await new Promise((r) => setTimeout(r, TIMING.doneKeepMs + 40));
    expect(t.manager.list()).toEqual([]);
  });

  it("古い名前の制御文字は新しい側の文に入れない", async () => {
    const t = track(await setup({ oldName: "設計\u001b[31m 5" }));
    await t.manager.start(OLD_ID);
    await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
    await t.manager.settled();
    const last = t.calls[t.calls.length - 1];
    expect(last).toContain("「設計[31m 5」");
    expect(last).not.toContain("\u001b");
  });
});

describe("K10 失敗", () => {
  const rejects = async (p: Promise<unknown>, cls: new (m: string) => Error, msg: string) => {
    const e = await p.then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(cls);
    expect((e as Error).message).toBe(msg);
  };

  it("409 の各条件ではフォルダを作らない", async () => {
    const cases: [string, Parameters<typeof setup>[0], (t: Awaited<ReturnType<typeof setup>>) => void][] = [
      ["relay not configured", { noRelayDir: true }, () => undefined],
      ["session is stopped", { oldExited: true }, () => undefined],
      ["role cannot relay", { role: "account-login" }, () => undefined],
      ["role cannot relay", { role: "ghost" }, () => undefined],
      ["pending work", { pending: true }, () => undefined],
      ["too many sessions", { capacity: false }, () => undefined],
      ["not idle", {}, (t) => { t.state.oldVerdict = { ok: false, hasClaude: true }; }],
      ["not idle", {}, (t) => { t.state.oldVerdict = { ok: true, hasClaude: false }; }],
    ];
    for (const [message, opts, tweak] of cases) {
      const t = track(await setup(opts));
      tweak(t);
      await rejects(t.manager.start(OLD_ID), SessionConflictError, message);
      await noFolder(t.relayDir);
      expect(t.hub.submitText).not.toHaveBeenCalled();
    }
  });

  it("無いセッションは 404 相当", async () => {
    const t = track(await setup());
    await rejects(t.manager.start("nope"), SessionNotFoundError, "session not found");
    await noFolder(t.relayDir);
  });

  it("進行中の古い側・新しい側は relay in progress", async () => {
    const t = track(await setup());
    await t.manager.start(OLD_ID);
    await rejects(t.manager.start(OLD_ID), SessionConflictError, "relay in progress");
    await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
    await t.manager.settled();
    // 完了後は同じセッションからもう一度始められる（新しいフォルダ）
    expect(t.manager.list()[0].phase).toBe("done");
  });

  it("同時の 2 回の開始は片方だけが通る", async () => {
    const t = track(await setup());
    const results = await Promise.allSettled([t.manager.start(OLD_ID), t.manager.start(OLD_ID)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await readdir(t.relayDir)).toHaveLength(1);
  });

  const runToEnd = async (t: Awaited<ReturnType<typeof setup>>, write = true) => {
    await t.manager.start(OLD_ID);
    if (write) await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
    await t.manager.settled();
    return t.manager.list()[0];
  };

  it("send_failed（手順1）", async () => {
    const t = track(await setup());
    t.state.submitOld = false;
    expect(await runToEnd(t, false)).toMatchObject({ phase: "failed", reason: "send_failed" });
    expect(t.sessions.restore).not.toHaveBeenCalled();
  });

  it("send_failed（手順5）。開いたセッションは残る", async () => {
    const t = track(await setup());
    t.state.submitNew = false;
    expect(await runToEnd(t)).toMatchObject({ phase: "failed", reason: "send_failed", newSessionId: "new-1" });
  });

  it("handoff_timeout は新しいセッションを開かない（ファイルが途中まであっても）", async () => {
    const t = track(await setup());
    t.state.peekOk = false;
    expect(await runToEnd(t)).toMatchObject({ phase: "failed", reason: "handoff_timeout" });
    expect(t.sessions.restore).not.toHaveBeenCalled();
  });

  it("gone: 古いセッションが終了したら止まる", async () => {
    const t = track(await setup());
    await t.manager.start(OLD_ID);
    t.old.exited = true;
    await t.manager.settled();
    expect(t.manager.list()[0]).toMatchObject({ phase: "failed", reason: "gone" });
  });

  it("full: 手順 3 で席が埋まっている", async () => {
    const t = track(await setup());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await t.manager.start(OLD_ID);
    t.state.occupied = MAX_SEATS; // 受け付けた後に別の手段で埋まった
    await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
    await t.manager.settled();
    expect(t.manager.list()[0]).toMatchObject({ phase: "failed", reason: "full" });
    expect(t.sessions.restore).not.toHaveBeenCalled();
  });

  it("full: restore が too many sessions を投げる", async () => {
    const t = track(await setup({ restoreThrows: new SessionInputError("too many sessions") }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await runToEnd(t)).toMatchObject({ phase: "failed", reason: "full" });
  });

  it("start_failed: restore がそれ以外を投げる", async () => {
    const t = track(await setup({ restoreThrows: new Error("boom") }));
    expect(await runToEnd(t)).toMatchObject({ phase: "failed", reason: "start_failed" });
  });

  it("not_ready（手順4）。開いたセッションは残る", async () => {
    const t = track(await setup());
    const orig = t.hub.checkInput.getMockImplementation() as (id: string) => Promise<Verdict>;
    t.hub.checkInput.mockImplementation(async (id: string) => (id === OLD_ID ? orig(id) : { ok: false, hasClaude: true }));
    expect(await runToEnd(t)).toMatchObject({ phase: "failed", reason: "not_ready", newSessionId: "new-1" });
    expect(t.hub.submitText).toHaveBeenCalledTimes(1);
  });

  it("not_ready（手順5。名前の後に入力待ちに戻らない）", async () => {
    const t = track(await setup());
    t.hub.checkInput.mockImplementation(async (id: string) => {
      if (id === OLD_ID) return { ok: true, hasClaude: true };
      return t.hub.sendName.mock.calls.length > 0 ? { ok: false, hasClaude: true } : { ok: true, hasClaude: true };
    });
    expect(await runToEnd(t)).toMatchObject({ phase: "failed", reason: "not_ready", newSessionId: "new-1" });
    expect(t.hub.submitText).toHaveBeenCalledTimes(1);
  });
});

describe("K3 自動の引き継ぎで古い会話を閉じる", () => {
  const T = { doneKeepMs: 2000, autoCloseDelayMs: 150 };
  const finish = async (t: Awaited<ReturnType<typeof setup>>, auto: boolean): Promise<void> => {
    await t.manager.start(OLD_ID, auto ? { auto: true } : undefined);
    await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
  };
  it("auto で done → CLOSE_DELAY 後に close が 1 回。closedOld が publish される。待つ間は閉じない", async () => {
    const t = track(await setup({ timing: T }));
    await finish(t, true);
    await vi.waitFor(() => expect(t.manager.list()[0]?.phase).toBe("done"), { timeout: 2000 });
    expect(t.sessions.close).not.toHaveBeenCalled();
    await t.manager.settled();
    expect(t.sessions.close).toHaveBeenCalledTimes(1);
    expect(t.sessions.close).toHaveBeenCalledWith(OLD_ID);
    expect(t.manager.list()[0]).toMatchObject({ phase: "done", auto: true, closedOld: true });
  });
  it("手動の done では close が呼ばれない・auto も closedOld も付かない", async () => {
    const t = track(await setup({ timing: T }));
    await finish(t, false);
    await t.manager.settled();
    await new Promise((r) => setTimeout(r, 60));
    expect(t.sessions.close).not.toHaveBeenCalled();
    expect(t.manager.list()[0].auto).toBeUndefined();
    expect(t.manager.list()[0].closedOld).toBeUndefined();
  });
  it("failed のとき close が呼ばれない", async () => {
    const t = track(await setup({ timing: T }));
    t.state.submitOld = false;
    await t.manager.start(OLD_ID, { auto: true });
    await t.manager.settled();
    expect(t.manager.list()[0]).toMatchObject({ phase: "failed", auto: true });
    expect(t.sessions.close).not.toHaveBeenCalled();
  });
  it("送信予約が残っていれば閉じない", async () => {
    let pending = false;
    const t = track(await setup({ pending: () => pending, timing: T }));
    await finish(t, true);
    await vi.waitFor(() => expect(t.manager.list()[0]?.phase).toBe("done"), { timeout: 2000 });
    pending = true;
    await t.manager.settled();
    expect(t.sessions.close).not.toHaveBeenCalled();
    expect(t.manager.list()[0].closedOld).toBeUndefined();
  });
  it("閉じるのに失敗したら古い会話を残し、closedOld は付かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = track(await setup({ closeThrows: true, timing: T }));
    await finish(t, true);
    await t.manager.settled();
    expect(t.sessions.close).toHaveBeenCalledTimes(1);
    expect(t.manager.list()[0]).toMatchObject({ phase: "done", auto: true });
    expect(t.manager.list()[0].closedOld).toBeUndefined();
    expect(t.old.exited).toBe(false);
  });
});

describe("K10 引き継ぎ元の会話を覚える・K11 閉じる直前の見直し・onSettled", () => {
  const T = { doneKeepMs: 2000, autoCloseDelayMs: 150 };
  const finish = async (t: Awaited<ReturnType<typeof setup>>, opts?: Parameters<RelayManager["start"]>[1]): Promise<void> => {
    await t.manager.start(OLD_ID, opts);
    await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
  };
  it("K10 受け付けた引き継ぎの元は、手動でも自動でも wasRelaySource が true。done・failed の後も残る", async () => {
    const t = track(await setup({ timing: T }));
    expect(t.manager.wasRelaySource(OLD_ID)).toBe(false);
    await finish(t);
    expect(t.manager.wasRelaySource(OLD_ID)).toBe(true);
    await t.manager.settled();
    expect(t.manager.wasRelaySource(OLD_ID)).toBe(true);
    const f = track(await setup({ timing: T }));
    f.state.submitOld = false;
    await f.manager.start(OLD_ID, { auto: true });
    await f.manager.settled();
    expect(f.manager.list()[0]).toMatchObject({ phase: "failed" });
    expect(f.manager.wasRelaySource(OLD_ID)).toBe(true);
  });
  it("K10 受け付けられなかった（409）ときは覚えない", async () => {
    const t = track(await setup({ oldExited: true }));
    await expect(t.manager.start(OLD_ID)).rejects.toBeInstanceOf(SessionConflictError);
    expect(t.manager.wasRelaySource(OLD_ID)).toBe(false);
  });
  it("K11 待ちの間に busy などになり closeGuard が false なら、close は呼ばれず keptOld が付く。guard は待ったあとに呼ばれる", async () => {
    let ok = true;
    const guard = vi.fn(async () => ok);
    const t = track(await setup({ timing: T }));
    await finish(t, { auto: true, closeGuard: guard });
    await vi.waitFor(() => expect(t.manager.list()[0]?.phase).toBe("done"), { timeout: 2000 });
    expect(guard).not.toHaveBeenCalled();
    ok = false;
    await t.manager.settled();
    expect(guard).toHaveBeenCalledTimes(1);
    expect(t.sessions.close).not.toHaveBeenCalled();
    expect(t.manager.list()[0]).toMatchObject({ phase: "done", auto: true, keptOld: true });
    expect(t.manager.list()[0].closedOld).toBeUndefined();
    expect(t.old.exited).toBe(false);
  });
  it("K11 closeGuard が true なら閉じて closedOld。keptOld は付かない", async () => {
    const t = track(await setup({ timing: T }));
    await finish(t, { auto: true, closeGuard: async () => true });
    await t.manager.settled();
    expect(t.sessions.close).toHaveBeenCalledTimes(1);
    expect(t.manager.list()[0]).toMatchObject({ closedOld: true });
    expect(t.manager.list()[0].keptOld).toBeUndefined();
  });
  it("K11 closeGuard が throw したときも閉じず keptOld", async () => {
    const t = track(await setup({ timing: T }));
    await finish(t, { auto: true, closeGuard: async () => { throw new Error("ps failed"); } });
    await t.manager.settled();
    expect(t.sessions.close).not.toHaveBeenCalled();
    expect(t.manager.list()[0]).toMatchObject({ keptOld: true });
  });
  it("K11 送信予約が待ちの間に入ったときも閉じず keptOld", async () => {
    let pending = false;
    const t = track(await setup({ pending: () => pending, timing: T }));
    await finish(t, { auto: true, closeGuard: async () => true });
    await vi.waitFor(() => expect(t.manager.list()[0]?.phase).toBe("done"), { timeout: 2000 });
    pending = true;
    await t.manager.settled();
    expect(t.sessions.close).not.toHaveBeenCalled();
    expect(t.manager.list()[0]).toMatchObject({ keptOld: true });
  });
  it("K11 close が失敗したときも keptOld（closedOld は付かない）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = track(await setup({ closeThrows: true, timing: T }));
    await finish(t, { auto: true });
    await t.manager.settled();
    expect(t.sessions.close).toHaveBeenCalledTimes(1);
    expect(t.manager.list()[0]).toMatchObject({ keptOld: true });
    expect(t.manager.list()[0].closedOld).toBeUndefined();
  });
  it("K11 待ちの間に古い会話が消えたときは keptOld を付けない（閉じる物が無い）", async () => {
    const t = track(await setup({ timing: T }));
    await finish(t, { auto: true, closeGuard: async () => true });
    await vi.waitFor(() => expect(t.manager.list()[0]?.phase).toBe("done"), { timeout: 2000 });
    t.old.exited = true;
    await t.manager.settled();
    expect(t.sessions.close).not.toHaveBeenCalled();
    expect(t.manager.list()[0].keptOld).toBeUndefined();
  });
  it("K14 onSettled は done・failed を 1 回ずつ、done のときは古い会話を閉じる前に届く", async () => {
    const seen: string[] = [];
    const t = track(await setup({ timing: T }));
    await finish(t, { auto: true, onSettled: (p) => seen.push(`${p}:${t.sessions.close.mock.calls.length}`) });
    await t.manager.settled();
    expect(seen).toEqual(["done:0"]);
    const f = track(await setup({ timing: T }));
    f.state.submitOld = false;
    const failed: string[] = [];
    await f.manager.start(OLD_ID, { auto: true, onSettled: (p) => failed.push(p) });
    await f.manager.settled();
    expect(failed).toEqual(["failed"]);
  });
  it("K14 記録が消えた後でも onSettled は届いている（doneKeepMs と無関係）", async () => {
    const seen: string[] = [];
    const t = track(await setup({ timing: { doneKeepMs: 20, autoCloseDelayMs: 5 } }));
    await finish(t, { auto: true, onSettled: (p) => seen.push(p) });
    await t.manager.settled();
    await vi.waitFor(() => expect(t.manager.list()).toHaveLength(0), { timeout: 1000 });
    expect(seen).toEqual(["done"]);
  });
});

describe("mentionsHandoff", () => {
  it("relayDir の中の HANDOFF.md のパスが入っていれば true。外・別名・relayDir 無しは false", () => {
    expect(mentionsHandoff("/r/relay/20261129-101500-abcdef12/HANDOFF.md", "/r/relay")).toBe(true);
    expect(mentionsHandoff("書きました: /r/relay/x/HANDOFF.md", "/r/relay/")).toBe(true);
    expect(mentionsHandoff("/other/x/HANDOFF.md", "/r/relay")).toBe(false);
    expect(mentionsHandoff("/r/relay/x/notes.md", "/r/relay")).toBe(false);
    expect(mentionsHandoff("/r/relay/x/HANDOFF.md", null)).toBe(false);
  });
});

describe("K1〜K3 席の予約と失敗の記録（設計 §39）", () => {
  const warns = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const failedLines = (spy: ReturnType<typeof warns>) => spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("relay: failed at="));
  const second = async (t: Awaited<ReturnType<typeof setup>>, id: string) => {
    t.all.push({ id, name: `別 ${id}`, roleId: "echo", cwd: "/w", branch: null, exited: false });
  };
  const ID2 = "bcdef123-0000-4000-8000-000000000002";
  const ID3 = "cdef1234-0000-4000-8000-000000000003";

  it("K1 上限 16・開いている 15: 3 件を順に start → 1 件目だけ受け付け、残りは too many sessions で wasRelaySource が false", async () => {
    const t = track(await setup());
    t.state.occupied = 15;
    await second(t, ID2);
    await second(t, ID3);
    await t.manager.start(OLD_ID);
    for (const id of [ID2, ID3]) {
      await expect(t.manager.start(id)).rejects.toThrow("too many sessions");
      expect(t.manager.wasRelaySource(id)).toBe(false);
    }
    expect(t.manager.wasRelaySource(OLD_ID)).toBe(true);
    expect(await readdir(t.relayDir)).toHaveLength(1);
  });

  it("K1 checkInput の待ちの間に重ねた 2 件の start は 1 件だけ通り、断った方の空のフォルダは残らない", async () => {
    const t = track(await setup());
    t.state.occupied = 15;
    await second(t, ID2);
    const release: Array<() => void> = [];
    t.hub.checkInput.mockImplementation(() => new Promise<Verdict>((resolve) => { release.push(() => resolve({ ok: true, hasClaude: true })); }));
    const a = t.manager.start(OLD_ID).then(() => "ok", (e: Error) => e.message);
    const b = t.manager.start(ID2).then(() => "ok", (e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 10));
    release.forEach((f) => f());
    const results = await Promise.all([a, b]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "too many sessions")).toHaveLength(1);
    expect(await readdir(t.relayDir)).toHaveLength(1);
  });

  it("K1 busy で断るときも作った空のフォルダを消す", async () => {
    const t = track(await setup());
    let n = 0;
    t.hub.checkInput.mockImplementation(async () => { if (++n === 1) await new Promise((r) => setTimeout(r, 10)); return { ok: true, hasClaude: true }; });
    const results = await Promise.all([t.manager.start(OLD_ID).then(() => "ok", (e: Error) => e.message), t.manager.start(OLD_ID).then(() => "ok", (e: Error) => e.message)]);
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(await readdir(t.relayDir)).toHaveLength(1);
  });

  const gate = { open: () => undefined as void };
  for (const [label, setupFn, reason] of [
    ["send_failed", (t: Awaited<ReturnType<typeof setup>>) => { gate.open(); void t; }, "send_failed"],
    ["gone", (t: Awaited<ReturnType<typeof setup>>) => { t.old.exited = true; }, "gone"],
    ["handoff_timeout", (t: Awaited<ReturnType<typeof setup>>) => { t.state.peekOk = false; }, "handoff_timeout"],
  ] as const) {
    it(`K2 ${label} で失敗したら予約が消え、次の start が通る`, async () => {
      const t = track(await setup());
      warns();
      t.state.occupied = 15;
      await second(t, ID2);
      // 手順 1 の送信を、失敗させる合図が来るまで止めておく
      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => { release = r; });
      t.hub.submitText.mockImplementation(async (id: string) => { await held; return label !== "send_failed" || id !== OLD_ID; });
      gate.open = release;
      await t.manager.start(OLD_ID);
      await expect(t.manager.start(ID2)).rejects.toThrow("too many sessions");
      setupFn(t);
      if (label !== "send_failed") release();
      await t.manager.settled();
      expect(t.manager.list()[0]).toMatchObject({ phase: "failed", reason });
      await expect(t.manager.start(ID2)).resolves.toBeDefined();
    });
  }

  it("K2 restore の後は予約を数えず、開いた会話として 1 つだけ数える", async () => {
    const t = track(await setup());
    t.state.occupied = 14; // 上限 16。予約 1 + 開いている 14 = 15 < 16
    const seen: number[] = [];
    const orig = t.sessions.restore.getMockImplementation() as Parameters<typeof t.sessions.restore.mockImplementation>[0];
    t.sessions.restore.mockImplementation((input) => { const r = orig(input); t.state.occupied += 1; return r; });
    t.hub.checkInput.mockImplementation(async (id: string) => { if (id !== OLD_ID) seen.push(t.sessions.occupiedCount()); return { ok: true, hasClaude: true }; });
    await t.manager.start(OLD_ID);
    await writeFile(path.join(await folderOf(t.relayDir), "HANDOFF.md"), "x");
    await t.manager.settled();
    expect(t.manager.list()[0]).toMatchObject({ phase: "done" });
    expect(t.state.occupied).toBe(15);
    expect(seen.length).toBeGreaterThan(0);
    // 受付の席の確かめは、空き 1 に予約 1 を足して埋まる（16 開いている + 0 でなく 15 + 1）
    t.state.occupied = 15;
    await second(t, ID2);
    await expect(t.manager.start(ID2)).resolves.toBeDefined();
  });

  it("K3 fail のたびに `relay: failed at=` が 1 行。理由・段階・id 8 字・auto が入り、名前とパスは入らない", async () => {
    const spy = warns();
    const t = track(await setup({ oldName: "秘密の名前" }));
    await t.manager.start(OLD_ID, { auto: true });
    const folder = await folderOf(t.relayDir);
    t.state.occupied = MAX_SEATS;
    await writeFile(path.join(folder, "HANDOFF.md"), "x");
    await t.manager.settled();
    const lines = failedLines(spy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("relay: failed at=2026-10-14T00:00:00.000Z reason=full phase=launching old=abcdef12 auto=true");
    expect(lines[0]).not.toContain("秘密の名前");
    expect(lines[0]).not.toContain("設計");
    expect(lines[0]).not.toContain("HANDOFF.md");
    expect(lines[0]).not.toContain(t.relayDir);
  });

  it("K3 手順 1 の失敗は phase=handoff、手動は auto=false", async () => {
    const spy = warns();
    const t = track(await setup());
    t.state.submitOld = false;
    await t.manager.start(OLD_ID);
    await t.manager.settled();
    expect(failedLines(spy)).toEqual(["relay: failed at=2026-10-14T00:00:00.000Z reason=send_failed phase=handoff old=abcdef12 auto=false"]);
  });
});
