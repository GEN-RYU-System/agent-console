import { describe, expect, it, vi } from "vitest";
import { AutoRelay, type AutoRelayDeps } from "../../server/auto-relay.ts";
import { gapLimitMsFor } from "../../server/routine-closer.ts";
import { PO_QUESTION_MARK } from "../../server/idle-judge.ts";
import { parseEtime, parsePsAges, type PsAgeRow } from "../../server/process-tree.ts";
import type { SessionState } from "../../server/agents.ts";
import { mentionsHandoff, type RelayPhase, type RelayStartOpts } from "../../server/relay.ts";

const H = 60 * 60_000;
const M = 60_000;
const T0 = 1_000_000_000_000;
const TIMINGS = { ageMs: 24 * H, idleMs: 30 * M, sweepMs: 5 * M, retryMs: 60 * M, childMinAgeMs: 60_000, gapLimitMs: gapLimitMsFor(3000) };
const ID = "s1";
const CLAUDE_PID = 100;
const RELAY_DIR = "/work/relay";
const HANDOFF_PATH = `${RELAY_DIR}/20261129-101500-abcdef12/HANDOFF.md`;

interface Opts {
  reply?: string | null;
  truncated?: boolean;
  pending?: boolean;
  table?: PsAgeRow[] | "unreadable";
  phase?: RelayPhase | undefined;
  startThrows?: boolean;
  claudeSessionId?: string | undefined;
  source?: boolean;
  check?: { ok: boolean; hasClaude: boolean };
  peek?: { ok: boolean };
  timings?: Partial<typeof TIMINGS>;
}

const row = (pid: number, ppid: number, ageMs: number, comm: string): PsAgeRow => ({ pid, ppid, ageMs, comm });
/** pty の root(10) → shell(50) → Claude(100)。どれも 25 時間生きている */
const BASE_TABLE: PsAgeRow[] = [row(10, 1, 25 * H, "tmux"), row(50, 10, 25 * H, "/bin/zsh"), row(CLAUDE_PID, 50, 25 * H, "/Users/x/.local/bin/claude")];

const make = (o: Opts = {}) => {
  let clock = T0;
  let lastAt = T0;
  let startedAtAgo = 25 * H;
  let captured: RelayStartOpts | undefined;
  let pending = o.pending ?? false;
  let reply: string | null = "reply" in o ? (o.reply as string | null) : "完了しました。決めることはありません。";
  let truncated = o.truncated ?? false;
  let check = o.check ?? { ok: true, hasClaude: true };
  let checkThrows = false;
  let peek = o.peek ?? { ok: true };
  let table: PsAgeRow[] | "unreadable" = o.table ?? BASE_TABLE;
  // RelayManager と同じく、start が throw せずに戻った会話 id を引き継ぎ元として覚える（§37-18 判断 9）
  const accepted = new Set<string>();
  const start = vi.fn(async (id: string, opts: RelayStartOpts) => {
    captured = opts;
    // 引き継ぎの指示を受けた Claude は「パスだけ」を返す
    if (o.phase === "handoff") { reply = HANDOFF_PATH; truncated = false; }
    if (o.startThrows) throw new Error("not idle");
    accepted.add(id);
    const phase = "phase" in o ? o.phase : "failed";
    if (phase === "done" || phase === "failed") opts.onSettled?.(phase);
    return { relayId: "r1" };
  });
  const deps: AutoRelayDeps = {
    timings: { ...TIMINGS, ...o.timings },
    now: () => clock,
    session: () => ({ exited: false, ...("claudeSessionId" in o ? (o.claudeSessionId !== undefined ? { claudeSessionId: o.claudeSessionId } : {}) : { claudeSessionId: "c1" }) }),
    lastReply: () => (reply === null ? null : { text: reply, truncated }),
    wasRelaySource: (id) => o.source ?? accepted.has(id),
    isHandoffReply: (r) => mentionsHandoff(r, RELAY_DIR),
    hasPendingWork: () => pending,
    checkInput: async () => { if (checkThrows) throw new Error("check failed"); return check; },
    peekInput: async () => peek,
    readAges: async () => { if (table === "unreadable") throw new Error("ps failed"); return table; },
    start,
  };
  const ar = new AutoRelay(deps);
  const agents = (ago: number): ReadonlyMap<string, { startedAt: number; pid: number }> => new Map([[ID, { startedAt: T0 - ago, pid: CLAUDE_PID }]]);
  /** lastAt から to まで、1 分ごと（gapLimit 以内）に標本を取る。時計も to にそろえる */
  const ramp = (to: number, state: SessionState = "idle"): void => {
    const a = agents(startedAtAgo);
    for (let at = lastAt + M; at < to; at += M) ar.sample(new Map([[ID, state]]), at, a);
    ar.sample(new Map([[ID, state]]), to, a);
    lastAt = to;
    clock = to;
  };
  /** idle を idleFor だけ続けた標本を作り、時計をその時刻にそろえる */
  const idleFor = (idleFor: number, ago: number, state: SessionState = "idle"): void => {
    startedAtAgo = ago;
    ar.sample(new Map([[ID, state]]), T0, agents(ago));
    ramp(T0 + idleFor, state);
  };
  /** 1 回だけ標本を取る（間隔は呼ぶ側が決める） */
  const sampleAt = (at: number, state: SessionState = "idle"): void => {
    ar.sample(new Map([[ID, state]]), at, agents(startedAtAgo));
    lastAt = at;
    clock = at;
  };
  return { ar, start, idleFor, ramp, sampleAt, setPending: (v: boolean) => { pending = v; }, setReply: (text: string | null, trunc = false) => { reply = text; truncated = trunc; }, setCheck: (v: { ok: boolean; hasClaude: boolean }) => { check = v; }, setCheckThrows: (v: boolean) => { checkThrows = v; }, setPeek: (v: { ok: boolean }) => { peek = v; }, setTable: (v: PsAgeRow[] | "unreadable") => { table = v; }, setClock: (t: number) => { clock = t; }, getClock: () => clock, agents, opts: () => captured };
};

describe("K5 24 時間・idle 30 分", () => {
  it("24 時間を超え idle 30 分なら、見回り 1 回で start が auto 付きで呼ばれる", async () => {
    const t = make();
    t.idleFor(30 * M, 24 * H);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    expect(t.start).toHaveBeenCalledWith(ID, expect.objectContaining({ auto: true }));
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
    t.idleFor(25 * M, 30 * H);
    t.ramp(T0 + 26 * M, "working");
    t.ramp(T0 + 40 * M);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
    t.ramp(T0 + 58 * M);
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
  it("受付後の failed は 61 分たっても再試行しない（引き継ぎ元として覚えられる）", async () => {
    const t = make({ phase: "failed" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep(); // start。失敗は onSettled で届く
    expect(t.start).toHaveBeenCalledTimes(1);
    const failAt = t.getClock();
    t.ramp(failAt + 5 * M);
    await t.ar.sweep();
    t.ramp(failAt + 59 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    t.ramp(failAt + 61 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
  it("start が断られたとき（409）は 60 分は試さず、61 分たてば再試行する", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const t = make({ startThrows: true });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    const rejectAt = t.getClock();
    t.ramp(rejectAt + 59 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    t.ramp(rejectAt + 61 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(2);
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

describe("K10 一度でも引き継ぎ元になった会話は引き継がない", () => {
  it("RelayManager が引き継ぎ元と覚えている会話は、24 時間・idle 30 分でも呼ばれない", async () => {
    const t = make({ source: true });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("再起動の後（Set が空）でも、最後の返事が relayDir の HANDOFF.md のパスなら呼ばれない", async () => {
    const t = make({ reply: `${RELAY_DIR}/20261129-101500-abcdef12/HANDOFF.md` });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("relayDir の外の HANDOFF.md や、ただの返事は引き継ぎの印にならない", async () => {
    const t = make({ reply: "/other/dir/HANDOFF.md を読みました。決めることはありません。" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
});

describe("K11 閉じる直前の見直し（closeGuard）", () => {
  /** 見回りで start まで進めたあと、閉じる直前の状態に変えて guard を呼ぶ */
  const guardOf = async (o: Opts, later?: { table?: PsAgeRow[] | "unreadable" }): Promise<boolean> => {
    const t = make({ ...o, phase: "handoff" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    const guard = t.opts()?.closeGuard;
    if (guard === undefined) throw new Error("closeGuard missing");
    if (later?.table !== undefined) t.setTable(later.table);
    return guard();
  };
  it("全部そろっていれば true", async () => {
    expect(await guardOf({})).toBe(true);
  });
  it("busy（checkInput が ok でない・Claude がいない）なら false", async () => {
    const t = make({ phase: "handoff" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    t.setCheck({ ok: false, hasClaude: true });
    expect(await t.opts()?.closeGuard?.()).toBe(false);
    t.setCheck({ ok: true, hasClaude: false });
    expect(await t.opts()?.closeGuard?.()).toBe(false);
    t.setCheck({ ok: true, hasClaude: true });
    expect(await t.opts()?.closeGuard?.()).toBe(true);
  });
  it("打ちかけの字がある（peekInput が ok でない）なら false", async () => {
    const t = make({ phase: "handoff" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    t.setPeek({ ok: false });
    expect(await t.opts()?.closeGuard?.()).toBe(false);
  });
  it("61 秒の子の命令があれば false。59 秒なら true", async () => {
    expect(await guardOf({}, { table: [...BASE_TABLE, row(200, CLAUDE_PID, 61_000, "sleep")] })).toBe(false);
    expect(await guardOf({}, { table: [...BASE_TABLE, row(200, CLAUDE_PID, 59_000, "sleep")] })).toBe(true);
  });
  it("送信予約が入っていれば false", async () => {
    const t = make({ phase: "handoff" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    const guard = t.opts()?.closeGuard;
    expect(await guard?.()).toBe(true);
    t.setPending(true);
    expect(await guard?.()).toBe(false);
  });
  it("表が読めない・入力の判定が throw したら false", async () => {
    expect(await guardOf({}, { table: "unreadable" })).toBe(false);
  });
});

describe("K15 閉じる直前に最後の返事がまだ引き継ぎ書のパスであること", () => {
  const start = async () => {
    const t = make({ phase: "handoff" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    return t;
  };
  it("パスの返事のままなら true", async () => {
    const t = await start();
    expect(await t.opts()?.closeGuard?.()).toBe(true);
  });
  it("パスでない返事（【おすすめ】付き）に変わったら false", async () => {
    const t = await start();
    t.setReply("どちらにしますか【おすすめ】A です");
    expect(await t.opts()?.closeGuard?.()).toBe(false);
  });
  it("返事が切られていたら false", async () => {
    const t = await start();
    t.setReply(HANDOFF_PATH, true);
    expect(await t.opts()?.closeGuard?.()).toBe(false);
  });
  it("返事が null なら false", async () => {
    const t = await start();
    t.setReply(null);
    expect(await t.opts()?.closeGuard?.()).toBe(false);
  });
  it("checkInput が throw したら false", async () => {
    const t = make({ phase: "handoff" });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    const guard = t.opts()?.closeGuard;
    expect(await guard?.()).toBe(true);
    t.setCheckThrows(true);
    expect(await guard?.()).toBe(false);
  });
});

describe("K12 標本の間が gapLimit を超えたら数え直す", () => {
  it("gapLimit を超える間（スリープ明け）の標本では idle を 0 から数え直し、呼ばれない", async () => {
    const t = make();
    t.idleFor(20 * M, 25 * H);
    t.sampleAt(T0 + 20 * M + TIMINGS.gapLimitMs + 1);
    t.ramp(T0 + 45 * M);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("ちょうど gapLimit の間隔（1 分刻み）の標本は数え直さず、30 分で呼ばれる", async () => {
    const t = make();
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
  it("gapLimit は routine-closer の式（agentsPollMs の 5 倍・下限 60 秒）", () => {
    expect(gapLimitMsFor(3000)).toBe(60_000);
    expect(gapLimitMsFor(20_000)).toBe(100_000);
  });
});

describe("K13 切られた返事は引き継がない", () => {
  it("返事が 64KiB で切られていれば呼ばれない", async () => {
    const t = make({ truncated: true });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).not.toHaveBeenCalled();
  });
  it("切られていなければ呼ばれる", async () => {
    const t = make({ truncated: false });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
});

describe("K14 見回りの間隔に結果の読みが縛られない", () => {
  it("見回り 15 分の設定で、記録が消えたあとに done が届いても失敗と読まず、再試行もしない", async () => {
    const t = make({ phase: "handoff", timings: { sweepMs: 15 * M } });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    // 10 分の記録保持を超える 15 分ごとの見回りの間も、動いている間は二重に始めない
    t.ramp(T0 + 45 * M);
    await t.ar.sweep();
    t.ramp(T0 + 60 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    t.opts()?.onSettled?.("done");
    t.ramp(T0 + 200 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
  it("見回り 15 分でも failed が届けば inflight が外れ、引き継ぎ元なので再試行しない", async () => {
    const t = make({ phase: "handoff", timings: { sweepMs: 15 * M } });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    t.ramp(T0 + 45 * M);
    t.opts()?.onSettled?.("failed");
    t.ramp(T0 + 100 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
    t.ramp(T0 + 106 * M);
    await t.ar.sweep();
    expect(t.start).toHaveBeenCalledTimes(1);
  });
});

describe("K4 飛ばした理由の記録（設計 §39-3）", () => {
  const skipLines = (spy: { mock: { calls: unknown[][] } }): string[] => spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("auto-relay: skip at="));
  const watch = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);

  it("同じ理由が続けば書かない。変われば 2 行目を書く。本文は入らない", async () => {
    const spy = watch();
    const t = make({ reply: "ひみつの本文です。どちらにしますか【おすすめ】A です" });
    t.idleFor(10 * M, 25 * H); // idle 10 分 → busy
    await t.ar.sweep();
    t.ramp(T0 + 12 * M);
    await t.ar.sweep();
    expect(skipLines(spy)).toEqual([`auto-relay: skip at=${new Date(T0 + 10 * M).toISOString()} id=${ID} why=busy`]);
    t.ramp(T0 + 31 * M); // idle 30 分以上・返事は PO への質問
    await t.ar.sweep();
    await t.ar.sweep();
    const lines = skipLines(spy);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`auto-relay: skip at=${new Date(T0 + 31 * M).toISOString()} id=${ID} why=po_question`);
    expect(lines.join("\n")).not.toContain("ひみつ");
  });

  it("返事が無ければ no_reply、受付に進むときは why=start、断られた行に at= が付く", async () => {
    const spy = watch();
    const t = make({ reply: null, startThrows: true });
    t.idleFor(30 * M, 25 * H);
    await t.ar.sweep();
    t.setReply("完了しました。決めることはありません。");
    t.setClock(T0 + 30 * M);
    await t.ar.sweep();
    const all = spy.mock.calls.map((c) => String(c[0]));
    expect(all).toContain(`auto-relay: skip at=${new Date(T0 + 30 * M).toISOString()} id=${ID} why=no_reply`);
    expect(all).toContain(`auto-relay: skip at=${new Date(T0 + 30 * M).toISOString()} id=${ID} why=start`);
    expect(all).toContain(`auto-relay: start refused at=${new Date(T0 + 30 * M).toISOString()} id=${ID}: not idle`);
  });

  it("会話が消えたら覚えを消し、再び現れて同じ理由でも書く", async () => {
    const spy = watch();
    const t = make({ reply: "ひみつの本文です。どちらにしますか【おすすめ】A です" });
    t.idleFor(10 * M, 25 * H);
    await t.ar.sweep();
    expect(skipLines(spy)).toHaveLength(1);
    t.ar.sample(new Map(), T0 + 11 * M, new Map()); // 一覧から消えた
    t.idleFor(10 * M, 25 * H);
    await t.ar.sweep();
    expect(skipLines(spy)).toHaveLength(2);
  });
});
