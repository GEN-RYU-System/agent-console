import { describe, expect, it, vi } from "vitest";
import { AutoRelay, type AutoRelayDeps } from "../../server/auto-relay.ts";
import { PO_QUESTION_MARK } from "../../server/idle-judge.ts";
import { parseEtime, parsePsAges, type PsAgeRow } from "../../server/process-tree.ts";
import type { SessionState } from "../../server/agents.ts";
import type { RelayPhase } from "../../server/relay.ts";

const H = 60 * 60_000;
const M = 60_000;
const T0 = 1_000_000_000_000;
const TIMINGS = { ageMs: 24 * H, idleMs: 30 * M, sweepMs: 5 * M, retryMs: 60 * M, childMinAgeMs: 60_000 };
const ID = "s1";
const CLAUDE_PID = 100;

interface Opts { reply?: string | null; pending?: boolean; table?: PsAgeRow[] | "unreadable"; phase?: RelayPhase | undefined; startThrows?: boolean; claudeSessionId?: string | undefined }

const row = (pid: number, ppid: number, ageMs: number, comm: string): PsAgeRow => ({ pid, ppid, ageMs, comm });
/** pty の root(10) → shell(50) → Claude(100)。どれも 25 時間生きている */
const BASE_TABLE: PsAgeRow[] = [row(10, 1, 25 * H, "tmux"), row(50, 10, 25 * H, "/bin/zsh"), row(CLAUDE_PID, 50, 25 * H, "/Users/x/.local/bin/claude")];

const make = (o: Opts = {}) => {
  let clock = T0;
  const start = vi.fn(async (_id: string, _opts: { auto: true }) => { if (o.startThrows) throw new Error("not idle"); return { relayId: "r1" }; });
  const deps: AutoRelayDeps = {
    timings: TIMINGS,
    now: () => clock,
    session: () => ({ exited: false, ...("claudeSessionId" in o ? (o.claudeSessionId !== undefined ? { claudeSessionId: o.claudeSessionId } : {}) : { claudeSessionId: "c1" }) }),
    lastReply: () => ("reply" in o ? (o.reply as string | null) : "完了しました。決めることはありません。"),
    hasPendingWork: () => o.pending ?? false,
    readAges: async () => { if (o.table === "unreadable") throw new Error("ps failed"); return o.table ?? BASE_TABLE; },
    start,
    relayPhase: () => ("phase" in o ? o.phase : "failed"),
  };
  const ar = new AutoRelay(deps);
  const agents = (startedAtAgo: number): ReadonlyMap<string, { startedAt: number; pid: number }> => new Map([[ID, { startedAt: T0 - startedAtAgo, pid: CLAUDE_PID }]]);
  /** idle を idleFor だけ続けた標本を作り、時計をその時刻にそろえる */
  const idleFor = (idleFor: number, startedAtAgo: number, state: SessionState = "idle"): void => {
    const a = agents(startedAtAgo);
    ar.sample(new Map([[ID, state]]), T0, a);
    ar.sample(new Map([[ID, state]]), T0 + idleFor, a);
    clock = T0 + idleFor;
  };
  return { ar, start, idleFor, setClock: (t: number) => { clock = t; }, getClock: () => clock, agents };
};

describe("K5 24 時間・idle 30 分", () => {
  it("24 時間を超え idle 30 分なら、見回り 1 回で start が auto 付きで呼ばれる", async () => {
    const t = make();
    t.idleFor(30 * M, 24 * H);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.start).toHaveBeenCalledWith(ID, { auto: true });
  });
  it("23 時間 59 分では呼ばれない", async () => {
    const t = make();
    t.idleFor(30 * M, 24 * H - 30 * M - M);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("idle 29 分では呼ばれない", async () => {
    const t = make();
    t.idleFor(29 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("startedAt が標本に無い会話は呼ばれない", async () => {
    const t = make();
    t.ar.sample(new Map([[ID, "idle" as SessionState]]), T0, new Map());
    t.ar.sample(new Map([[ID, "idle" as SessionState]]), T0 + 40 * M, new Map());
    t.setClock(T0 + 40 * M);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("取得失敗の標本（null）で数え直し", async () => {
    const t = make();
    t.idleFor(40 * M, 30 * H);
    t.ar.sample(null, T0 + 41 * M, new Map());
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
});

describe("K7 busy / waiting", () => {
  it.each(["working", "waiting", "unknown"] as SessionState[])("%s は 24 時間超でも呼ばれない", async (state) => {
    const t = make();
    t.idleFor(2 * H, 30 * H, state);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("idle が途中で busy になったら数え直し", async () => {
    const t = make();
    const a = new Map([[ID, { startedAt: T0 - 30 * H, pid: CLAUDE_PID }]]);
    t.ar.sample(new Map([[ID, "idle" as SessionState]]), T0, a);
    t.ar.sample(new Map([[ID, "idle" as SessionState]]), T0 + 25 * M, a);
    t.ar.sample(new Map([[ID, "working" as SessionState]]), T0 + 26 * M, a);
    t.ar.sample(new Map([[ID, "idle" as SessionState]]), T0 + 27 * M, a);
    t.ar.sample(new Map([[ID, "idle" as SessionState]]), T0 + 40 * M, a);
    t.setClock(T0 + 40 * M);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
    t.ar.sample(new Map([[ID, "idle" as SessionState]]), T0 + 58 * M, a);
    t.setClock(T0 + 58 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
});

describe("K8 最後の返事", () => {
  const cases: Array<[string, string | null, boolean]> = [
    ["決めてほしいこと", "調べました。\n決めてほしいこと: A か B か", false],
    ["【おすすめ】", "【おすすめ】案A", false],
    ["NEEDS_DECISION:", "NEEDS_DECISION: どちらにしますか", false],
    ["BLOCKED:", "BLOCKED: 権限がありません", false],
    ["返事が無い", null, false],
    ["決めることはありません", "完了しました。決めることはありません。", true],
  ];
  it.each(cases)("%s → 呼ばれる=%s", async (_name, reply, called) => {
    const t = make({ reply });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(called ? 1 : 0);
  });
  it("Claude の sessionId が分からなければ呼ばれない", async () => {
    const t = make({ claudeSessionId: undefined });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("送信予約が残っていれば呼ばれない", async () => {
    const t = make({ pending: true });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("PO_QUESTION_MARK の式", () => {
    expect(PO_QUESTION_MARK.test("決めることはありません")).toBe(false);
    expect(PO_QUESTION_MARK.test("決めてほしいこと")).toBe(true);
  });
});

describe("K9 子の命令", () => {
  const run = async (table: PsAgeRow[] | "unreadable"): Promise<number> => {
    const t = make({ table });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    return t.start.mock.calls.length;
  };
  it("Claude の子孫に 61 秒の命令がある → 呼ばれない（孫でも）", async () => {
    expect(await run([...BASE_TABLE, row(200, CLAUDE_PID, 61_000, "sleep")])).toBe(0);
    expect(await run([...BASE_TABLE, row(200, CLAUDE_PID, 5_000, "zsh"), row(201, 200, 61_000, "python")])).toBe(0);
  });
  it("Claude 本体・その上のシェルが 24 時間でも、子孫が無ければ呼ばれる", async () => {
    expect(await run(BASE_TABLE)).toBe(1);
  });
  it("Claude 本体の comm が claude でもフルパスでも結果は同じ", async () => {
    expect(await run([row(10, 1, 25 * H, "tmux"), row(50, 10, 25 * H, "zsh"), row(CLAUDE_PID, 50, 25 * H, "claude")])).toBe(1);
  });
  it("caffeinate だけ→ 呼ばれる", async () => {
    expect(await run([...BASE_TABLE, row(200, CLAUDE_PID, 200_000, "caffeinate"), row(201, CLAUDE_PID, 200_000, "/usr/bin/caffeinate")])).toBe(1);
  });
  it("59 秒の命令だけ → 呼ばれる", async () => {
    expect(await run([...BASE_TABLE, row(200, CLAUDE_PID, 59_000, "sleep")])).toBe(1);
  });
  it("defunct だけ（comm が空・<defunct>）→ 呼ばれる", async () => {
    expect(await run([...BASE_TABLE, row(200, CLAUDE_PID, 500_000, ""), row(201, CLAUDE_PID, 500_000, "(sh) <defunct>")])).toBe(1);
  });
  it("別の会話の子（Claude の子孫でない）は数えない", async () => {
    expect(await run([...BASE_TABLE, row(300, 1, 10 * H, "node")])).toBe(1);
  });
  it("表が読めない → 呼ばれない", async () => {
    expect(await run("unreadable")).toBe(0);
  });
});

describe("parseEtime / parsePsAges", () => {
  it("05・01:02・1-02:03:04・01:02:03 の形", () => {
    expect(parseEtime("05")).toBe(5000);
    expect(parseEtime("00:05")).toBe(5000);
    expect(parseEtime("01:02")).toBe(62_000);
    expect(parseEtime("01:02:03")).toBe(3_723_000);
    expect(parseEtime("1-02:03:04")).toBe(((24 + 2) * 3600 + 3 * 60 + 4) * 1000);
    expect(parseEtime("abc")).toBeNull();
  });
  it("行を解析し、comm が空・空白入りでも読み、解釈できない行は捨てる", () => {
    const rows = parsePsAges("  10     1 1-00:00:01 /bin/zsh\n  11    10    00:30 claude\n  12    10    01:00\nnonsense\n  13  10 xx:yy foo\n  14  10 00:05 /Applications/My App/x\n");
    expect(rows).toEqual([
      { pid: 10, ppid: 1, ageMs: 86_401_000, comm: "/bin/zsh" },
      { pid: 11, ppid: 10, ageMs: 30_000, comm: "claude" },
      { pid: 12, ppid: 10, ageMs: 60_000, comm: "" },
      { pid: 14, ppid: 10, ageMs: 5000, comm: "/Applications/My App/x" },
    ]);
  });
});

describe("K6 失敗", () => {
  it("failed のあと 60 分以内は再試行せず、60 分たてば再試行する", async () => {
    const t = make({ phase: "failed" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep(); // start
    expect(t.start).toHaveBeenCalledTimes(1);
    await t.ar.sweep(); // 失敗を読む
    const failAt = t.getClock();
    const keep = (at: number): void => { t.ar.sample(new Map([[ID, "idle" as SessionState]]), at, t.agents(25 * H)); t.setClock(at); };
    keep(failAt + 5 * M);
    await t.ar.sweep();
    keep(failAt + 59 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    keep(failAt + 61 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(2);
  });
  it("start が断られたとき（409）も 60 分は試さない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const t = make({ startThrows: true });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
  it("動いている間（handoff）は二重に始めない。done のあとは同じ会話をもう引き継がない", async () => {
    const t = make({ phase: "handoff" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    const d = make({ phase: "done" });
    d.idleFor(30 * M, 25 * H);
    await d.ar.sweep();
    await d.ar.sweep();
    await d.ar.sweep();
    expect(d.start).toHaveBeenCalledTimes(1);
  });
});
