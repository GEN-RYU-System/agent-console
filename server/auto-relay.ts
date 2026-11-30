// 24 時間たった古い会話の自動の引き継ぎ（設計 docs/handoff/terminal-smooth/design.md §37-10〜§37-15）。
// 標本は Hub.onAgentsSampled（claude agents --json の定期取得）。状態はメモリの中だけ（再起動で数え直し＝引き継ぎが遅れる側）。
// どの条件も、判断できなければ引き継がない側に倒す。token・本文は書かない。
import type { SessionState } from "./agents.ts";
import { nextIdleMs, PO_QUESTION_MARK, replyVerdict } from "./idle-judge.ts";
import type { PsAgeRow } from "./process-tree.ts";
import { descendantPids } from "./process-tree.ts";
import type { RelayPhase } from "./relay.ts";

export interface AutoRelayTimings {
  /** Claude が動き始めてからこれ以上 */
  ageMs: number;
  /** idle がこれ以上続いた */
  idleMs: number;
  /** 見回りの間隔 */
  sweepMs: number;
  /** 同じ会話の失敗から次を試すまで */
  retryMs: number;
  /** 子の命令がこれより長く生きていれば引き継がない */
  childMinAgeMs: number;
}

export interface AutoRelayDeps {
  timings: AutoRelayTimings;
  now: () => number;
  /** アプリのセッション id から、Claude 側の sessionId と終了済みかを引く。無ければ undefined */
  session: (id: string) => { claudeSessionId?: string; exited: boolean } | undefined;
  /** その Claude セッションの最後の返答（assistant）の本文。1 件も無ければ null */
  lastReply: (claudeSessionId: string) => string | null;
  hasPendingWork: (id: string) => boolean;
  /** ps の pid・ppid・年齢・comm。読めなければ throw */
  readAges: () => Promise<PsAgeRow[]>;
  start: (id: string, opts: { auto: true }) => Promise<{ relayId: string }>;
  /** 引き継ぎの今の段階。記録が消えていれば undefined */
  relayPhase: (relayId: string) => RelayPhase | undefined;
}

interface Tracked {
  prevAt: number | null;
  prevIdle: boolean;
  idleMs: number;
  startedAt: number;
  pid: number;
}

/** comm の最後の部分（Mac では `claude` と `/Users/.../claude` の両方が出るので、パスは落として比べる） */
const baseName = (comm: string): string => comm.slice(comm.lastIndexOf("/") + 1);

export class AutoRelay {
  private readonly tracked = new Map<string, Tracked>();
  private readonly inflight = new Map<string, string>();
  private readonly lastFailedAt = new Map<string, number>();
  /** 引き継ぎが done になった会話（閉じるのに失敗して残っても、2 度目はしない） */
  private readonly relayed = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: AutoRelayDeps) {}

  /** 標本 1 回分。states が null（取得失敗）なら全員 0 からやり直す */
  sample(states: ReadonlyMap<string, SessionState> | null, at: number, agents: ReadonlyMap<string, { startedAt: number; pid: number }>): void {
    if (states === null) { this.tracked.clear(); return; }
    for (const id of [...this.tracked.keys()]) if (!states.has(id)) this.tracked.delete(id);
    for (const [id, state] of states) {
      const agent = agents.get(id);
      if (agent === undefined) { this.tracked.delete(id); continue; }
      const prev = this.tracked.get(id) ?? { prevAt: null, prevIdle: false, idleMs: 0, startedAt: agent.startedAt, pid: agent.pid };
      const idle = state === "idle";
      prev.idleMs = nextIdleMs(prev, idle, at);
      prev.prevIdle = idle;
      prev.prevAt = at;
      prev.startedAt = agent.startedAt;
      prev.pid = agent.pid;
      this.tracked.set(id, prev);
    }
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => { void this.sweep().catch((e) => console.warn("auto-relay: sweep failed:", e instanceof Error ? e.message : e)); }, this.deps.timings.sweepMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** 動いている引き継ぎの結果を読み、失敗なら時刻を控える */
  private settle(): void {
    for (const [sessionId, relayId] of [...this.inflight]) {
      const phase = this.deps.relayPhase(relayId);
      if (phase === "done") { this.inflight.delete(sessionId); this.relayed.add(sessionId); continue; }
      if (phase === "handoff" || phase === "launching" || phase === "sending") continue;
      // failed、または記録が消えた（判断できない）→ 失敗として数える
      this.inflight.delete(sessionId);
      this.lastFailedAt.set(sessionId, this.deps.now());
    }
  }

  private replyOk(claudeSessionId: string | undefined): boolean {
    if (claudeSessionId === undefined) return false;
    const reply = this.deps.lastReply(claudeSessionId);
    if (reply === null || replyVerdict(reply) !== "close") return false;
    return !PO_QUESTION_MARK.test(reply);
  }

  /** Claude の pid の子孫（自身を除く）に、長く生きている命令が 1 つも無いとき true。表が読めなければ false */
  private childrenQuiet(pid: number, table: PsAgeRow[]): boolean {
    const rows = table.map((r) => ({ pid: r.pid, ppid: r.ppid, rssKb: 0, cpu: 0 }));
    const family = descendantPids(pid, rows);
    family.delete(pid);
    for (const r of table) {
      if (!family.has(r.pid)) continue;
      if (r.comm === "" || r.comm.includes("<defunct>")) continue;
      if (baseName(r.comm) === "caffeinate") continue;
      if (r.ageMs > this.deps.timings.childMinAgeMs) return false;
    }
    return true;
  }

  /** 見回り 1 回。条件を全部満たす会話だけ start を呼ぶ */
  async sweep(): Promise<void> {
    this.settle();
    const { timings, now } = this.deps;
    const at = now();
    let table: PsAgeRow[] | null | undefined;
    for (const [id, t] of [...this.tracked]) {
      try {
        if (this.inflight.has(id) || this.relayed.has(id)) continue;
        const info = this.deps.session(id);
        if (info === undefined || info.exited) { this.tracked.delete(id); continue; }
        if (at - t.startedAt < timings.ageMs) continue;
        if (t.idleMs < timings.idleMs) continue;
        const failed = this.lastFailedAt.get(id);
        if (failed !== undefined && at - failed < timings.retryMs) continue;
        if (!this.replyOk(info.claudeSessionId)) continue;
        if (this.deps.hasPendingWork(id)) continue;
        if (table === undefined) table = await this.deps.readAges().catch(() => null);
        if (table === null || !this.childrenQuiet(t.pid, table)) continue;
        try {
          const { relayId } = await this.deps.start(id, { auto: true });
          this.inflight.set(id, relayId);
        } catch (e) {
          // 受付で断られた（入力待ちでない・席が無い等）。失敗として数え、60 分は試さない
          this.lastFailedAt.set(id, now());
          console.warn("auto-relay: start refused:", e instanceof Error ? e.message : e);
        }
      } catch (e) {
        console.warn("auto-relay: check failed:", e instanceof Error ? e.message : e);
      }
    }
  }
}
