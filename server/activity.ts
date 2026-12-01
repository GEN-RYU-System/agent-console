// セッションの様子（担当・やること・入力）の記録を読んで、セッションごとにまとめる。設計 §3-4。
// 正本は dataDir/activity/events-YYYYMMDD.jsonl（UTC の日付、hooks/activity-hook.mjs が追記する）。ここはその写しをメモリに持つだけ。
import { createHash, randomUUID } from "node:crypto";
import { open, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";

export const ACTIVITY_DIR_NAME = "activity";
/** 終わりが記録されない担当を「動いている」とみなす最長（L-a）。開始からこれを過ぎたら外す */
export const RUNNING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const TASKS_MAX = 50;
export const INPUTS_MAX = 3;
/** セッションごとに覚える担当・入力の上限（メモリが増え続けないため） */
const STARTS_KEEP = 400;
const STOPS_KEEP = 400;
const HANDBACKS_KEEP = 400;
const RESTARTS_KEEP = 400;
const TASKS_KEEP = 200;
const INPUTS_KEEP = 20;
const READ_CHUNK_BYTES = 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_FILE = /^events-(\d{4})(\d{2})(\d{2})\.jsonl$/;
const EVENTS = new Set(["PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop", "TaskCreated", "TaskCompleted", "UserPromptSubmit", "Stop", "StopFailure", "PermissionDenied"]);
/** 右の欄の「最近の入力」に出す文字数（表示のときに切る。記録は全文） */
const INPUT_PREVIEW_CHARS = 80;
/** チャットに残す会話の件数（1 セッション） */
export const CHAT_KEEP = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const AGENT_MESSAGE_PREFIX = /^\s*<agent-message\b/;
/** AI が自分で再開した入力の先頭の形（design §4-3 C2）。担当の報告の戻り・裏の作業の終わりの知らせ・別の会話からの知らせ・loop の定期の回 */
const SELF_RESUME_PREFIX = /^\s*(<agent-message\b|<task-notification\b|<cross-session-message\b|# Autonomous loop\b)/;
// 全文用: 改行（LF）とタブ以外の制御文字だけを除く（hooks/activity-hook.mjs の TEXT_CONTROL_CHARS と同じ）
// eslint-disable-next-line no-control-regex
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** 全文用の整形（hooks/activity-hook.mjs の fullText と同じ） */
function fullText(value: unknown): string {
  return typeof value === "string" ? value.replace(TEXT_CONTROL_CHARS, "") : "";
}

/** 予定の文と再開の文の突き合わせの鍵（hooks/activity-hook.mjs の promptKey と同じ式。design §4-6） */
export function promptKey(value: unknown): string {
  const body = fullText(value).replace(/… \[\+\d+ chars\]$/, "");
  return createHash("sha256").update(Array.from(body).slice(0, 200).join(""), "utf8").digest("hex").slice(0, 16);
}
/** 貼り付けの包みの行（工程0 (c)。`<pasted_content id="…">` と `</pasted_content id="…">`）。行ごと外す */
const PASTED_WRAPPER_LINE = /^[ \t]*<\/?pasted_content\b[^>\n]*>[ \t]*\n?/gm;
/** ファイルを書く 4 つのツール（file-viewer 設計 §3-1。hooks/activity-hook.mjs の FILE_TOOLS と同じ） */
export const FILE_TOOLS: readonly string[] = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/** セッションごとに覚える書いたファイルの上限（超えたら lastAt の古い順に落とす） */
export const FILES_KEEP = 500;
const PATH_MAX_CHARS = 4096;
// eslint-disable-next-line no-control-regex
const PATH_CONTROL = /[\u0000-\u001f\u007f]/;

/** 記録してよい path か（hooks/activity-hook.mjs の isRecordablePath と同じ判定。古い hook・手で書かれた行への備え） */
export function isRecordablePath(p: unknown): p is string {
  return typeof p === "string" && p.startsWith("/") && p.length <= PATH_MAX_CHARS && !PATH_CONTROL.test(p) && path.posix.normalize(p) === p && !p.endsWith("/");
}

/** 動いている担当 1 つ。終わった担当は画面に出さないので持たない（終わりは「動いている」の判定にだけ使う） */
export interface AgentItem {
  key: string;
  subagentType: string;
  model: string;
  resolvedModel: string;
  /** 頼んだ仕事の説明（Claude が書いた文のまま） */
  description: string;
  /** 動き始めた時刻。再開した担当は、再開（SubagentStart）の時刻 */
  startedAt: number;
}
export interface TaskItem {
  id: string;
  subject: string;
  done: boolean;
}
export interface InputItem {
  ts: number;
  text: string;
}
export interface SessionActivity {
  running: AgentItem[];
  tasks: TaskItem[];
  inputs: InputItem[];
  lastEventAt: number | null;
}
/** チャットの 1 件。user=しんごさんの入力、assistant=Claude の返事（Stop）、error=API エラー（StopFailure。error に種類） */
export interface ChatItem {
  /** そのセッションの中の連番（読み込んだ順）。画面は since=<seq> で続きだけ取る */
  seq: number;
  ts: number;
  role: "user" | "assistant" | "error";
  text: string;
  error?: string;
  /** 記録の時点で長さの上限（64KiB）により切られている */
  truncated?: boolean;
}
/** セッションが書いたファイル 1 つ（file-viewer 設計 §3-3） */
export interface FileItem {
  path: string;
  tool: string;
  lastAt: number;
  /** 担当（サブエージェント）が書いた記録がある */
  byAgent: boolean;
}
export interface ChatPage {
  items: ChatItem[];
  lastSeq: number;
}

/** 同じ会話かどうかの鍵（本文は最大 64KiB なので、そのまま持たずに要約する） */
function chatKey(entry: Omit<ChatItem, "seq">): string {
  return `${entry.role}:${entry.ts}:${entry.error ?? ""}:${createHash("sha1").update(entry.text).digest("base64")}`;
}

/** 貼り付けの包みの行・先頭と末尾の空行を外した表示用の本文。包みが無ければ、先頭と末尾の空行だけを外す */
export function unwrapPasted(body: string): string {
  return body.replace(PASTED_WRAPPER_LINE, "").replace(/^\n+|\n+$/g, "");
}

/** 右の欄の短い項目: 制御文字と連続する空白を空白 1 つにまとめ、先頭 INPUT_PREVIEW_CHARS 字（コードポイント単位） */
function previewOf(body: string): string {
  const flat = body.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return Array.from(flat).slice(0, INPUT_PREVIEW_CHARS).join("");
}

type Raw = Record<string, unknown>;
interface Start {
  toolUseId: string;
  ts: number;
  description: string;
  subagentType: string;
  model: string;
}
interface Post {
  ts: number;
  status: string;
  agentId: string;
  resolvedModel: string;
}
interface Task {
  id: string;
  subject: string;
  createdAt: number | null;
  completedAt: number | null;
  seq: number;
}
/** 返事の終わりの記録（未読用）。stopHookActive は別の Stop hook に止められて続けた後の終わりのとき true */
export interface TurnEndEvent {
  claudeSessionId: string;
  ts: number;
  failed: boolean;
  stopHookActive: boolean;
  /** AI が自分で続きを始める予定があるか。null = 欄が無かった（StopFailure も null） */
  pendingSelfResume: boolean | null;
}

/** AI が自分で再開した記録（UserPromptSubmit。design §4-3 C2） */
export interface SelfResumeEvent {
  claudeSessionId: string;
  ts: number;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Stop の記録から「AI が自分で続きを始める予定があるか」。2 つの欄がどちらも無ければ null（design §3・カード §2-4 (c)） */
function pendingOf(rec: Raw): boolean | null {
  const bg = rec.bg_tasks;
  const once = rec.crons_once;
  if (!isCount(bg) && !isCount(once)) return null;
  return (isCount(bg) && bg >= 1) || (isCount(once) && once >= 1);
}

/** Stop の記録の cron_once_hashes と cron_repeat_hashes を合わせたもの。欄が無ければ空 */
function cronKeysOf(rec: Raw): string[] {
  const pick = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return [...pick(rec.cron_once_hashes), ...pick(rec.cron_repeat_hashes)];
}

/** 1 会話で覚える返事の終わりの ts の上限 */
const TURN_ENDS_KEEP = 500;

interface SessionState {
  starts: Map<string, Start>;
  posts: Map<string, Post>;
  /** agent_id → 最後の SubagentStop の時刻 */
  stops: Map<string, number>;
  /** agent_id → 最後の SubagentHandback（報告）の時刻 */
  handbacks: Map<string, number>;
  /** agent_id → 最後の SubagentStart の時刻（担当を呼んだとき・再開したとき） */
  restarts: Map<string, number>;
  tasks: Map<string, Task>;
  /** 拒否された Agent 呼び出しの tool_use_id → 拒否の時刻（PermissionDenied が PreToolUse より先に書かれても外せるように） */
  denied: Map<string, number>;
  inputs: InputItem[];
  chat: ChatItem[];
  /** chat に入っている会話の重なり防止の鍵（同じ記録を読み直しても二重に出さない） */
  chatKeys: Set<string>;
  chatSeq: number;
  /** 返事の終わり（Stop / StopFailure）として通知済みの ts。読み直しても 2 度通知しない。新しい 500 個まで */
  turnEndTs: Set<number>;
  /** 同じ会話の最後の Stop の予定の文のハッシュ（一度きり＋繰り返し）。欄が無ければ空 */
  cronPromptKeys: string[];
  /** AI の再開として通知済みの ts（turnEndTs とは別） */
  resumeTs: Set<number>;
  /** path → 最後に書いた記録（当て方は順序に依存しない） */
  files: Map<string, Omit<FileItem, "path">>;
  lastEventAt: number;
}

const newSession = (): SessionState => ({
  starts: new Map(),
  posts: new Map(),
  stops: new Map(),
  handbacks: new Map(),
  restarts: new Map(),
  tasks: new Map(),
  denied: new Map(),
  inputs: [],
  chat: [],
  chatKeys: new Set(),
  chatSeq: 0,
  turnEndTs: new Set(),
  cronPromptKeys: [],
  resumeTs: new Set(),
  files: new Map(),
  lastEventAt: 0,
});

const emptyActivity = (): SessionActivity => ({ running: [], tasks: [], inputs: [], lastEventAt: null });

/** 渡された時刻（無いものは除く）のうち一番新しいもの。1 つも無ければ 0 */
const latestOf = (...times: Array<number | undefined>): number => Math.max(0, ...times.map((t) => t ?? 0));

/**
 * map の agent_id に、新しい方の時刻を覚える。件数が上限を超えたら古い時刻から落とす。
 * protectedIds（開始に結び付いた担当）は後回しにして、守る物以外の古い順に落とす。足りなければ残りを古い順に落とす
 */
function rememberLatest(map: Map<string, number>, agentId: string, ts: number, keep: number, protectedIds: () => ReadonlySet<string>): void {
  map.set(agentId, Math.max(map.get(agentId) ?? 0, ts));
  if (map.size <= keep) return;
  const guarded = protectedIds();
  const oldestFirst = [...map.entries()].sort((a, b) => a[1] - b[1]);
  const order = [...oldestFirst.filter(([id]) => !guarded.has(id)), ...oldestFirst.filter(([id]) => guarded.has(id))];
  for (const [id] of order.slice(0, map.size - keep)) map.delete(id);
}

/** 開始（starts）に結び付いた担当の agent_id。stop・handback・再開を落とさないために使う */
function linkedAgentIds(state: SessionState): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const [toolUseId, post] of state.posts) if (post.agentId !== "" && state.starts.has(toolUseId)) ids.add(post.agentId);
  return ids;
}

/** 件数が上限を超えたら、時刻（ts）の古いものから落とす */
function trimOldest<V>(map: Map<string, V>, keep: number, tsOf: (value: V) => number): void {
  if (map.size <= keep) return;
  const oldestFirst = [...map.entries()].sort((a, b) => tsOf(a[1]) - tsOf(b[1]));
  for (const [key] of oldestFirst.slice(0, map.size - keep)) map.delete(key);
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** events ファイルの名前（UTC の日付） */
export const dayFileName = (ts: number): string => `events-${new Date(ts).toISOString().slice(0, 10).replace(/-/g, "")}.jsonl`;

/** 1 行を読んで、形の合うものだけ返す。合わなければ null（数えて捨てる） */
function parseLine(line: string): Raw | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) return null;
  if (typeof parsed.event !== "string" || !EVENTS.has(parsed.event)) return null;
  if (typeof parsed.session_id !== "string" || !SESSION_ID.test(parsed.session_id)) return null;
  return parsed;
}

interface FileCursor {
  offset: number;
}

export class ActivityStore {
  /** このアプリの起動ごとに変わる id。チャットの seq はアプリを起動し直すと振り直されるので、画面は epoch が変わったら全件を取り直す */
  readonly epoch = randomUUID();
  /** 取り込んだ記録の版。変化があったときだけ進む（画面へは WebSocket の合図で伝える） */
  rev = 0;
  /** 読めなかった行の数（起動からの合計） */
  invalidLines = 0;
  private readonly sessions = new Map<string, SessionState>();
  private readonly cursors = new Map<string, FileCursor>();
  private readonly listeners = new Set<(rev: number) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private seq = 0;
  /** 再起動後の復元（loadFileHistory）を済ませたか。最初の readNew で 1 回だけ行う */
  private historyLoaded = false;
  private readonly keepDays: number;
  private readonly now: () => number;
  /** このストアを作った時刻（注入の now）。これより前の返事の終わりでは未読を足さない */
  private readonly startedAt: number;
  private readonly turnEndListeners = new Set<(e: TurnEndEvent) => void>();
  private readonly selfResumeListeners = new Set<(e: SelfResumeEvent) => void>();

  constructor(
    private readonly dataDir: string,
    options: { keepDays?: number; now?: () => number } = {},
  ) {
    this.keepDays = options.keepDays ?? 7;
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  /** 返事の終わり（Stop / StopFailure）を読んだとき。起動前の昔の記録・同じ（会話, ts）の読み直しでは呼ばない */
  onTurnEnd(listener: (e: TurnEndEvent) => void): () => void {
    this.turnEndListeners.add(listener);
    return () => this.turnEndListeners.delete(listener);
  }

  /** AI が自分で再開した記録を読んだとき。起動前の昔の記録・同じ（会話, ts）の読み直しでは呼ばない */
  onSelfResume(listener: (e: SelfResumeEvent) => void): () => void {
    this.selfResumeListeners.add(listener);
    return () => this.selfResumeListeners.delete(listener);
  }

  private emitSelfResume(state: SessionState, sessionId: string, ts: number): void {
    if (ts < this.startedAt || state.resumeTs.has(ts)) return;
    state.resumeTs.add(ts);
    if (state.resumeTs.size > TURN_ENDS_KEEP) {
      const oldestFirst = [...state.resumeTs].sort((a, b) => a - b);
      for (const old of oldestFirst.slice(0, state.resumeTs.size - TURN_ENDS_KEEP)) state.resumeTs.delete(old);
    }
    for (const listener of this.selfResumeListeners) listener({ claudeSessionId: sessionId, ts });
  }

  private emitTurnEnd(state: SessionState, sessionId: string, rec: Raw, ts: number, failed: boolean): void {
    if (ts < this.startedAt || state.turnEndTs.has(ts)) return;
    state.turnEndTs.add(ts);
    if (state.turnEndTs.size > TURN_ENDS_KEEP) {
      const oldestFirst = [...state.turnEndTs].sort((a, b) => a - b);
      for (const old of oldestFirst.slice(0, state.turnEndTs.size - TURN_ENDS_KEEP)) state.turnEndTs.delete(old);
    }
    for (const listener of this.turnEndListeners) listener({ claudeSessionId: sessionId, ts, failed, stopHookActive: rec.stop_hook_active === true, pendingSelfResume: failed ? null : pendingOf(rec) });
  }

  get activityDir(): string {
    return path.join(this.dataDir, ACTIVITY_DIR_NAME);
  }

  onChange(listener: (rev: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 今日と昨日のファイルを、前回の読み終わりの位置から読み足す。呼ぶ順に 1 つずつ実行する（重ならない） */
  refresh(): Promise<{ applied: number }> {
    const run = this.queue.then(() => this.readNew());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async readNew(): Promise<{ applied: number }> {
    const now = this.now();
    const names = [dayFileName(now - MS_PER_DAY), dayFileName(now)];
    for (const known of [...this.cursors.keys()]) if (!names.includes(known)) this.cursors.delete(known);
    let applied = 0;
    if (!this.historyLoaded) {
      this.historyLoaded = true;
      applied += await this.loadFileHistory(now, names);
    }
    for (const name of names) applied += await this.readFile(name);
    this.dropOldSessions(now);
    if (applied > 0) {
      this.rev += 1;
      for (const listener of this.listeners) listener(this.rev);
    }
    return { applied };
  }

  /**
   * 再起動後の復元（file-viewer 設計 §3-3）。readNew と同じ now で、names（今日・昨日）に無く、日付が cutoff（pruneOldFiles と同じ式）以上の
   * events-YYYYMMDD.jsonl を全部読み、ファイルと会話（UserPromptSubmit・Stop・StopFailure）の記録を当てる（一昨日も含む。terminal-smooth design §38）。cursor は残さない
   */
  private async loadFileHistory(now: number, names: string[]): Promise<number> {
    const todayStart = Math.floor(now / MS_PER_DAY) * MS_PER_DAY;
    const cutoff = todayStart - this.keepDays * MS_PER_DAY;
    const all = await readdir(this.activityDir).catch(() => [] as string[]);
    let applied = 0;
    for (const name of all.sort()) {
      const m = EVENT_FILE.exec(name);
      if (m === null || names.includes(name)) continue;
      const fileDay = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (!Number.isFinite(fileDay) || fileDay < cutoff) continue;
      applied += await this.readFile(name, (rec) =>
          (rec.event === "PostToolUse" && FILE_TOOLS.includes(text(rec.tool))) ||
          rec.event === "UserPromptSubmit" ||
          rec.event === "Stop" ||
          rec.event === "StopFailure",
        false);
    }
    return applied;
  }

  /** 1 つのファイルを cursor の位置から読み、filter に合う記録を当てる。keepCursor が false なら先頭から読み、位置は覚えない */
  private async readFile(name: string, filter: (rec: Raw) => boolean = () => true, keepCursor = true): Promise<number> {
    const file = path.join(this.activityDir, name);
    const info = await stat(file).catch(() => null);
    if (info === null || !info.isFile()) return 0;
    const cursor = (keepCursor ? this.cursors.get(name) : undefined) ?? { offset: 0 };
    // 小さくなっていたら作り直されたとみなして先頭から読み直す（担当・やることは id で上書きされ、入力は重複を除く）
    let offset = info.size < cursor.offset ? 0 : cursor.offset;
    let applied = 0;
    const handle = await open(file, "r");
    try {
      while (offset < info.size) {
        const want = Math.min(READ_CHUNK_BYTES, info.size - offset);
        const buf = Buffer.alloc(want);
        const { bytesRead } = await handle.read(buf, 0, want, offset);
        if (bytesRead === 0) break;
        const chunk = buf.subarray(0, bytesRead);
        // 書きかけの最後の行は、行が完成する（改行が付く）まで取り込まない
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline < 0) {
          if (bytesRead < want || offset + bytesRead >= info.size) break;
          // 1 行がチャンクより長い（想定外）。この行は読めないものとして飛ばす
          offset += bytesRead;
          this.invalidLines += 1;
          continue;
        }
        for (const line of chunk.subarray(0, lastNewline).toString("utf8").split("\n")) {
          if (line === "") continue;
          const record = parseLine(line);
          if (record === null) {
            this.invalidLines += 1;
            continue;
          }
          if (!filter(record)) continue;
          this.apply(record);
          applied += 1;
        }
        offset += lastNewline + 1;
      }
    } finally {
      await handle.close();
    }
    if (keepCursor) this.cursors.set(name, { offset });
    return applied;
  }

  private dropOldSessions(now: number): void {
    const cutoff = now - this.keepDays * MS_PER_DAY;
    for (const [id, state] of this.sessions) if (state.lastEventAt < cutoff) this.sessions.delete(id);
  }

  private apply(rec: Raw): void {
    const sessionId = rec.session_id as string;
    const ts = rec.ts as number;
    const state = this.sessions.get(sessionId) ?? newSession();
    this.sessions.set(sessionId, state);
    state.lastEventAt = Math.max(state.lastEventAt, ts);
    const agentId = text(rec.agent_id);
    switch (rec.event) {
      case "PreToolUse":
        this.applyPre(state, rec, ts, agentId);
        break;
      case "PostToolUse":
        if (FILE_TOOLS.includes(text(rec.tool))) this.applyFile(state, rec, ts, agentId);
        else this.applyPost(state, rec, ts);
        break;
      case "PermissionDenied":
        if (text(rec.tool) === "Agent" && text(rec.tool_use_id) !== "") {
          const id = text(rec.tool_use_id);
          state.denied.set(id, ts);
          trimOldest(state.denied, STARTS_KEEP, (v) => v);
          state.starts.delete(id);
        }
        break;
      case "SubagentStart":
        if (agentId !== "") rememberLatest(state.restarts, agentId, ts, RESTARTS_KEEP, () => linkedAgentIds(state));
        break;
      case "SubagentStop":
        if (agentId !== "") rememberLatest(state.stops, agentId, ts, STOPS_KEEP, () => linkedAgentIds(state));
        break;
      case "TaskCreated":
      case "TaskCompleted":
        this.applyTask(state, rec, ts);
        break;
      case "UserPromptSubmit":
        this.applyPrompt(state, sessionId, rec, ts);
        break;
      case "Stop":
        if (text(rec.last_assistant_message) !== "") this.addChat(state, { ts, role: "assistant", text: text(rec.last_assistant_message), ...(rec.truncated === true ? { truncated: true } : {}) });
        state.cronPromptKeys = cronKeysOf(rec);
        this.emitTurnEnd(state, sessionId, rec, ts, false);
        break;
      case "StopFailure":
        this.addChat(state, { ts, role: "error", text: "", error: text(rec.error) || "unknown" });
        this.emitTurnEnd(state, sessionId, rec, ts, true);
        break;
    }
  }

  /** 会話を 1 件足す。同じ内容（役割・時刻・本文・エラー）がすでにあれば足さない。上限を超えたら ts の古いものから落とす */
  private addChat(state: SessionState, entry: Omit<ChatItem, "seq">): void {
    const key = chatKey(entry);
    if (state.chatKeys.has(key)) return;
    state.chatKeys.add(key);
    state.chatSeq += 1;
    state.chat.push({ seq: state.chatSeq, ...entry });
    if (state.chat.length <= CHAT_KEEP) return;
    const oldestFirst = [...state.chat].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    const dropped = oldestFirst.slice(0, state.chat.length - CHAT_KEEP);
    const droppedSeqs = new Set(dropped.map((d) => d.seq));
    for (const d of dropped) state.chatKeys.delete(chatKey(d));
    state.chat = state.chat.filter((c) => !droppedSeqs.has(c.seq));
  }

  private applyPre(state: SessionState, rec: Raw, ts: number, agentId: string): void {
    if (rec.tool === "SubagentHandback") {
      if (agentId !== "") rememberLatest(state.handbacks, agentId, ts, HANDBACKS_KEEP, () => linkedAgentIds(state));
      return;
    }
    if (rec.tool !== "Agent") return;
    const toolUseId = text(rec.tool_use_id) || `noid-${(this.seq += 1)}`;
    // agent_id が付いた呼び出しは、担当がさらに呼んだ担当（孫）。出さない（開始として覚えない）
    if (agentId !== "") return;
    if (state.denied.has(toolUseId)) return;
    state.starts.set(toolUseId, { toolUseId, ts, description: text(rec.description), subagentType: text(rec.subagent_type), model: text(rec.model) });
    if (state.starts.size > STARTS_KEEP) {
      const oldest = [...state.starts.values()].sort((a, b) => a.ts - b.ts)[0];
      state.starts.delete(oldest.toolUseId);
      state.posts.delete(oldest.toolUseId);
    }
  }

  private applyPost(state: SessionState, rec: Raw, ts: number): void {
    if (rec.tool !== "Agent") return;
    const toolUseId = text(rec.tool_use_id);
    if (toolUseId === "") return;
    state.posts.set(toolUseId, { ts, status: text(rec.status), agentId: text(rec.agentId), resolvedModel: text(rec.resolvedModel) });
  }

  /** 書いたファイルを覚える。lastAt は新しい方、tool は lastAt が新しい方、byAgent は OR（順序に依存しない） */
  private applyFile(state: SessionState, rec: Raw, ts: number, agentId: string): void {
    if (!isRecordablePath(rec.path)) return;
    const previous = state.files.get(rec.path);
    const newer = previous === undefined || ts >= previous.lastAt;
    state.files.set(rec.path, {
      tool: newer ? text(rec.tool) : previous.tool,
      lastAt: newer ? ts : previous.lastAt,
      byAgent: (previous?.byAgent ?? false) || agentId !== "",
    });
    trimOldest(state.files, FILES_KEEP, (f) => f.lastAt);
  }

  private applyTask(state: SessionState, rec: Raw, ts: number): void {
    const id = text(rec.task_id);
    if (id === "") return;
    const previous = state.tasks.get(id);
    const created = rec.event === "TaskCreated";
    state.tasks.set(id, {
      id,
      subject: text(rec.task_subject) || previous?.subject || "",
      createdAt: created ? ts : (previous?.createdAt ?? null),
      completedAt: created ? (previous?.completedAt ?? null) : ts,
      seq: previous?.seq ?? (this.seq += 1),
    });
    trimOldest(state.tasks, TASKS_KEEP, (t) => t.createdAt ?? t.completedAt ?? 0);
  }

  private applyPrompt(state: SessionState, sessionId: string, rec: Raw, ts: number): void {
    const raw = text(rec.prompt);
    if (rec.source === "agent" || SELF_RESUME_PREFIX.test(raw) || (raw !== "" && state.cronPromptKeys.includes(promptKey(raw)))) this.emitSelfResume(state, sessionId, ts);
    // 担当の報告の戻りは人の入力ではない（記録は残るが、右の欄にもチャットにも出さない）
    if (rec.source === "agent" || AGENT_MESSAGE_PREFIX.test(raw)) return;
    const shown = unwrapPasted(raw);
    if (shown === "") return;
    this.addChat(state, { ts, role: "user", text: shown, ...(rec.truncated === true ? { truncated: true } : {}) });
    const preview = previewOf(shown);
    if (preview === "" || state.inputs.some((i) => i.ts === ts && i.text === preview)) return;
    state.inputs = [...state.inputs, { ts, text: preview }].sort((a, b) => b.ts - a.ts).slice(0, INPUTS_KEEP);
  }

  /** そのセッションの会話（ts の順、同じ ts は seq の順）。since より後の seq だけ。lastSeq は今の最大の seq */
  chat(sessionId: string, since = 0): ChatPage {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return { items: [], lastSeq: 0 };
    const items = state.chat.filter((c) => c.seq > since).sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return { items, lastSeq: state.chatSeq };
  }

  /** そのセッションが書いたファイル（lastAt の新しい順）。別のセッションの記録は入らない */
  files(sessionId: string): FileItem[] {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return [];
    return [...state.files.entries()].map(([p, f]) => ({ path: p, ...f })).sort((a, b) => b.lastAt - a.lastAt || a.path.localeCompare(b.path));
  }

  /** メモリに持っている件数（上限の試験用） */
  sizes(sessionId: string): { starts: number; stops: number; handbacks: number; restarts: number; tasks: number } {
    const s = this.sessions.get(sessionId);
    return { starts: s?.starts.size ?? 0, stops: s?.stops.size ?? 0, handbacks: s?.handbacks.size ?? 0, restarts: s?.restarts.size ?? 0, tasks: s?.tasks.size ?? 0 };
  }

  /** その担当（agent_id）の SubagentStart・SubagentStop の数（読み取りだけ。別のセッション・別の担当は 0）。版の確かめ（P2）が使う */
  agentLifecycle(sessionId: string, agentId: string): { starts: number; stops: number } {
    const s = this.sessions.get(sessionId);
    return { starts: s?.restarts.has(agentId) ? 1 : 0, stops: s?.stops.has(agentId) ? 1 : 0 };
  }

  /** そのセッションの、画面に出すまとめ。別のセッションの記録は入らない（K7） */
  view(sessionId: string): SessionActivity {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return emptyActivity();
    const now = this.now();
    const running: AgentItem[] = [];
    // 動いているのは、Agent の呼び出し（PreToolUse）から始まる担当だけ。SubagentStart だけで呼び出しと結べない担当
    // （Claude の内部の担当・孫の担当）は、ここに入らない
    for (const start of state.starts.values()) {
      const post = state.posts.get(start.toolUseId);
      const agentId = post?.agentId ?? "";
      // 始まり = 呼び出しと最後の SubagentStart（再開）の新しい方。終わり = 最後の停止・報告・前景の担当の完了の新しいもの
      // （agent_id が空のキーは Map に入れていないので、結べていない担当は call の時刻だけ・終わりなしになる）
      const startedAt = latestOf(start.ts, state.restarts.get(agentId));
      const endedAt = latestOf(state.stops.get(agentId), state.handbacks.get(agentId), post?.status === "completed" ? post.ts : undefined);
      const isRunning = endedAt === 0 || startedAt > endedAt;
      if (!isRunning || now - startedAt > RUNNING_MAX_AGE_MS) continue;
      running.push({ key: start.toolUseId, subagentType: start.subagentType, model: start.model, resolvedModel: post?.resolvedModel ?? "", description: start.description, startedAt });
    }
    running.sort((a, b) => a.startedAt - b.startedAt);
    const tasks = [...state.tasks.values()]
      .sort((a, b) => (a.createdAt ?? a.completedAt ?? 0) - (b.createdAt ?? b.completedAt ?? 0) || a.seq - b.seq)
      .slice(-TASKS_MAX)
      .map((t): TaskItem => ({ id: t.id, subject: t.subject, done: t.completedAt !== null }));
    return { running, tasks, inputs: state.inputs.slice(0, INPUTS_MAX), lastEventAt: state.lastEventAt };
  }

  /** そのセッション（claudeSessionId）で動いている担当の数。ac-routine の書き込みを止めるかの判定に使う（設計 ac-hardening §3-1） */
  runningCount(sessionId: string): number {
    return this.view(sessionId).running.length;
  }

  /** activityKeepDays より古い日付の events-YYYYMMDD.jsonl だけを消す。消した名前を返す（本番のポートのサーバーだけが呼ぶ） */
  async pruneOldFiles(): Promise<string[]> {
    const now = this.now();
    const todayStart = Math.floor(now / MS_PER_DAY) * MS_PER_DAY;
    const cutoff = todayStart - this.keepDays * MS_PER_DAY;
    const names = await readdir(this.activityDir).catch(() => [] as string[]);
    const removed: string[] = [];
    for (const name of names.sort()) {
      const m = EVENT_FILE.exec(name);
      if (m === null) continue;
      const fileDay = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (!Number.isFinite(fileDay) || fileDay >= cutoff) continue;
      await unlink(path.join(this.activityDir, name)).then(
        () => removed.push(name),
        () => undefined,
      );
    }
    return removed;
  }
}
