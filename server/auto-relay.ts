// 24 時間たった古い会話の自動の引き継ぎ（設計 docs/handoff/terminal-smooth/design.md §37-10〜§37-15）。
// 標本は Hub.onAgentsSampled（claude agents --json の定期取得）。状態はメモリの中だけ（再起動で数え直し＝引き継ぎが遅れる側）。
// どの条件も、判断できなければ引き継がない側に倒す。token・本文は書かない。
import type { SessionState } from "./agents.ts";
import { nextIdleMs, PO_QUESTION_MARK, replyVerdict } from "./idle-judge.ts";
import type { PsAgeRow } from "./process-tree.ts";
import { descendantPids } from "./process-tree.ts";
import type { RelayStartOpts } from "./relay.ts";

export interface AutoRelayTimings {
  /** Claude が動き始めてからこれ以上 */
  ageMs: number;
  /** idle がこれ以上続いた */
  idleMs: number;
  /** 見回りの間隔 */
  sweepMs: number;
  /** 受付で断られた会話を次に試すまで（受け付けた後の失敗は引き継ぎ元として覚えられ、二度と試さない。席の予約（relay.ts reservedSeats）で、受付の後に席が無くて止まるのは、引き継ぎ中に別の手段で席が埋まったときだけ） */
  retryMs: number;
  /** 子の命令がこれより長く生きていれば引き継がない */
  childMinAgeMs: number;
  /** 標本の間がこれを超えたら idle を 0 から数え直す（routine-closer の gapLimitMsFor と同じ式の値） */
  gapLimitMs: number;
}

export interface AutoRelayDeps {
  timings: AutoRelayTimings;
  now: () => number;
  /** アプリのセッション id から、Claude 側の sessionId と終了済みかを引く。無ければ undefined */
  session: (id: string) => { claudeSessionId?: string; exited: boolean } | undefined;
  /** その Claude セッションの最後の返答（assistant）。1 件も無ければ null。truncated は記録の時点で 64KiB に切られている */
  lastReply: (claudeSessionId: string) => { text: string; truncated: boolean } | null;
  /** 一度でも引き継ぎ元になった会話か（RelayManager が覚える） */
  wasRelaySource: (id: string) => boolean;
  /** 返事が relayDir の HANDOFF.md のパスを含むか（再起動の後の、手動で引き継いだ会話の印） */
  isHandoffReply: (reply: string) => boolean;
  hasPendingWork: (id: string) => boolean;
  /** 入力待ちか（hasClaude も） */
  checkInput: (id: string) => Promise<{ ok: boolean; hasClaude: boolean }>;
  /** 打ちかけの字が無いか */
  peekInput: (id: string) => Promise<{ ok: boolean }>;
  /** ps の pid・ppid・年齢・comm。読めなければ throw */
  readAges: () => Promise<PsAgeRow[]>;
  start: (id: string, opts: RelayStartOpts & { auto: true }) => Promise<{ relayId: string }>;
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
  /** 引き継ぎが動いている会話（結果は start の onSettled で届く） */
  private readonly inflight = new Set<string>();
  private readonly lastFailedAt = new Map<string, number>();
  /** 会話ごとに最後に記録へ書いた「飛ばした理由」（変わったときだけ書くため） */
  private readonly lastSkip = new Map<string, string>();
  /** 引き継ぎが done になった会話（閉じるのに失敗して残っても、2 度目はしない） */
  private readonly relayed = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: AutoRelayDeps) {}

  /** 標本 1 回分。states が null（取得失敗）なら全員 0 からやり直す */
  sample(states: ReadonlyMap<string, SessionState> | null, at: number, agents: ReadonlyMap<string, { startedAt: number; pid: number }>): void {
    if (states === null) { this.tracked.clear(); this.lastSkip.clear(); return; }
    for (const id of [...this.tracked.keys()]) if (!states.has(id)) { this.tracked.delete(id); this.lastSkip.delete(id); }
    for (const [id, state] of states) {
      const agent = agents.get(id);
      if (agent === undefined) { this.tracked.delete(id); this.lastSkip.delete(id); continue; }
      const prev = this.tracked.get(id) ?? { prevAt: null, prevIdle: false, idleMs: 0, startedAt: agent.startedAt, pid: agent.pid };
      const idle = state === "idle";
      // スリープ明けなど標本の間が空きすぎたら、idle を 0 から数え直す（routine-closer と同じ）
      const gapped = prev.prevAt !== null && at - prev.prevAt > this.deps.timings.gapLimitMs;
      prev.idleMs = gapped ? 0 : nextIdleMs(prev, idle, at);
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

  /** RelayManager から届いた結果。done は 2 度目をしない印、failed は時刻を控える（受付後は wasRelaySource が先に飛ばすので、今は控えるだけ）（一覧は読まない） */
  private settled(sessionId: string, phase: "done" | "failed"): void {
    this.inflight.delete(sessionId);
    if (phase === "done") this.relayed.add(sessionId);
    else this.lastFailedAt.set(sessionId, this.deps.now());
  }

  /** 見回りが飛ばした理由を、前と変わったときだけ 1 行書く（本文・名前は書かない） */
  private skip(id: string, why: string, at: number): void {
    if (this.lastSkip.get(id) === why) return;
    this.lastSkip.set(id, why);
    console.warn(`auto-relay: skip at=${new Date(at).toISOString()} id=${id.slice(0, 8)} why=${why}`);
  }

  /** 返事が引き継ぎに足りない理由。null が合格 */
  private replyWhy(claudeSessionId: string | undefined): string | null {
    if (claudeSessionId === undefined) return "no_reply";
    const reply = this.deps.lastReply(claudeSessionId);
    if (reply === null) return "no_reply";
    if (reply.truncated) return "cut_reply";
    if (this.deps.isHandoffReply(reply.text)) return "handoff_reply";
    if (replyVerdict(reply.text) !== "close") return "not_close";
    return PO_QUESTION_MARK.test(reply.text) ? "po_question" : null;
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

  /** 閉じる直前の見直し。見回りと同じ条件を取り直し、1 つでも外れる・判断できなければ false */
  private async closeGuard(id: string): Promise<boolean> {
    try {
      const info = this.deps.session(id);
      const t = this.tracked.get(id);
      if (info === undefined || info.exited || t === undefined) return false;
      if (this.deps.hasPendingWork(id)) return false;
      // 待ちの間にやり取りがあれば最後の返事はパスでなくなる。その古い会話は閉じない
      if (info.claudeSessionId === undefined) return false;
      const reply = this.deps.lastReply(info.claudeSessionId);
      if (reply === null || reply.truncated || !this.deps.isHandoffReply(reply.text)) return false;
      const verdict = await this.deps.checkInput(id);
      if (!verdict.ok || !verdict.hasClaude) return false;
      if (!(await this.deps.peekInput(id)).ok) return false;
      if (this.deps.hasPendingWork(id)) return false;
      return this.childrenQuiet(t.pid, await this.deps.readAges());
    } catch {
      return false;
    }
  }

  /** 見回り 1 回。条件を全部満たす会話だけ start を呼ぶ */
  async sweep(): Promise<void> {
    const { timings, now } = this.deps;
    const at = now();
    let table: PsAgeRow[] | null | undefined;
    for (const [id, t] of [...this.tracked]) {
      try {
        if (this.inflight.has(id)) { this.skip(id, "inflight", at); continue; }
        if (this.relayed.has(id)) { this.skip(id, "relayed", at); continue; }
        if (this.deps.wasRelaySource(id)) { this.skip(id, "source", at); continue; }
        const info = this.deps.session(id);
        if (info === undefined || info.exited) { this.tracked.delete(id); this.lastSkip.delete(id); continue; }
        if (at - t.startedAt < timings.ageMs) { this.skip(id, "young", at); continue; }
        if (t.idleMs < timings.idleMs) { this.skip(id, "busy", at); continue; }
        const failed = this.lastFailedAt.get(id);
        if (failed !== undefined && at - failed < timings.retryMs) { this.skip(id, "retry_wait", at); continue; }
        const why = this.replyWhy(info.claudeSessionId);
        if (why !== null) { this.skip(id, why, at); continue; }
        if (this.deps.hasPendingWork(id)) { this.skip(id, "pending", at); continue; }
        if (table === undefined) table = await this.deps.readAges().catch(() => null);
        if (table === null) { this.skip(id, "ps_unread", at); continue; }
        if (!this.childrenQuiet(t.pid, table)) { this.skip(id, "children", at); continue; }
        this.skip(id, "start", at);
        // 結果が start の戻りより先に届いても取りこぼさないよう、呼ぶ前に動いている印を付ける
        this.inflight.add(id);
        try {
          await this.deps.start(id, { auto: true, closeGuard: () => this.closeGuard(id), onSettled: (phase) => this.settled(id, phase) });
        } catch (e) {
          // 受付で断られた（入力待ちでない・席が無い等）。失敗として数え、60 分は試さない
          this.inflight.delete(id);
          this.lastFailedAt.set(id, now());
          console.warn(`auto-relay: start refused at=${new Date(at).toISOString()} id=${id.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`);
        }
      } catch (e) {
        console.warn("auto-relay: check failed:", e instanceof Error ? e.message : e);
      }
    }
  }
}
