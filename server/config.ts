import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface RoleConfig {
  id: string;
  labelKey: string;
  command: string[];
  needsWorktree: boolean;
  /** 再開用の起動コマンド（config 固定）。id なしの `--resume` で Claude 公式の会話選択リストが開く。画面の文字列はコマンドに入れない。 */
  resumeCommand?: string[];
  /** 再開できる作業場所: main=本店そのもの（Opus 設計役）/ worktree=本店のワークツリー（Sonnet 実装役）。resumeCommand と対で指定する。 */
  resumeScope?: ResumeScope;
  /**
   * 前回の続きとして開き直す命令（config 固定）。環境変数 AC_RESUME_ID に Claude の sessionId（UUID）が入る。
   * 無い役割は、通常の command で開き直す。
   */
  restoreCommand?: string[];
  /** false なら予約で選べない。画面の選択肢から外し、予約の入口で 400。省くと true */
  reservable?: boolean;
  /** true なら件のセッション（Discord の不具合の件）。件ごとの写し・囲いの設定・見張りのフックを作って開く。needsWorktree:false・reservable:false・再開の命令なしが必須 */
  caseSandbox?: boolean;
}

/** アカウント切り替えの端末に付ける予約済みの役割 id（config の roles では使えない） */
export const ACCOUNT_LOGIN_ROLE_ID = "account-login";

export type ResumeScope = "main" | "worktree";
const RESUME_SCOPES: readonly string[] = ["main", "worktree"];

export interface NotifyConfig {
  /** 区切りの macOS 通知（既定 true） */
  macos: boolean;
  osascriptBin: string;
}

/** 同時に開ける窓の数の既定 */
export const DEFAULT_MAX_SESSIONS = 16;
export const DEFAULT_OSASCRIPT_BIN = "/usr/bin/osascript";
export const DEFAULT_RESTORE_STAGGER_MS = 3000;
export const DEFAULT_DATA_DIR = "~/Library/Application Support/agent-console";
export const DEFAULT_DIFF_BASE_REF = "origin/main";
export const DEFAULT_DIFF_MAX_FILE_BYTES = 1024 * 1024;
/** ファイルの表示（file-viewer）で読む上限。diff と同じ値 */
export const DEFAULT_FILE_VIEW_MAX_BYTES = 1024 * 1024;
export const DEFAULT_DIFF_SEND_MAX_BYTES = 16 * 1024;
export const DEFAULT_PASTE_SUBMIT_DELAY_MS = 2000;
export const DEFAULT_GH_BIN = "gh";
export const DEFAULT_PR_POLL_MS = 120000;
export const DEFAULT_METRICS_POLL_MS = 2000;
export const DEFAULT_PR_REFRESH_MIN_MS = 10000;
export const DEFAULT_PICK_MAX_KEEP = 50;
export const DEFAULT_PICK_SEND_MAX_BYTES = 16 * 1024;
export const DEFAULT_PICK_HTML_IN_PROMPT_CHARS = 1500;
export const DEFAULT_ACTIVITY_KEEP_DAYS = 7;
export const DEFAULT_CLAUDE_SETTINGS_PATH = "~/.claude/settings.json";
/** VS Code の端末と同じ値。物理的なマウスのホイールのときだけ使う（画面が判定する） */
export const DEFAULT_TERMINAL_SMOOTH_SCROLL_MS = 125;
export const DEFAULT_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_UPLOAD_MAX_KEEP = 100;
/** 引き継ぎ書を待つ上限（30 分） */
export const DEFAULT_RELAY_HANDOFF_TIMEOUT_MS = 30 * 60 * 1000;
/** 自動の引き継ぎ（設計 §37-10〜§37-13）。Claude が動き始めてからこれ以上たった会話が対象（24 時間） */
export const DEFAULT_AUTO_RELAY_AGE_MS = 24 * 60 * 60 * 1000;
/** idle がこれ以上続いた会話だけ引き継ぐ（30 分） */
export const DEFAULT_AUTO_RELAY_IDLE_MS = 30 * 60 * 1000;
/** 見回りの間隔（5 分） */
export const DEFAULT_AUTO_RELAY_SWEEP_MS = 5 * 60 * 1000;
/** 自動の引き継ぎが受付で断られたとき、同じ会話を次に試すまでの間隔（60 分）。受け付けた後の失敗は二度と試さない */
export const DEFAULT_AUTO_RELAY_RETRY_MS = 60 * 60 * 1000;
/** 自動の引き継ぎが done になってから古い会話を閉じるまでの待ち（60 秒） */
export const DEFAULT_AUTO_RELAY_CLOSE_DELAY_MS = 60 * 1000;
/** 子の命令がこれより長く生きていれば裏の作業と見なして引き継がない（60 秒） */
export const DEFAULT_AUTO_RELAY_CHILD_MIN_AGE_MS = 60 * 1000;
/** git に渡す基準の名前。`-` で始まるものはオプションと読まれるので許さない。 */
const DIFF_BASE_REF_PATTERN = /^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/;

export interface Config {
  port: number;
  /** 同時に開ける窓の数（正の整数）。無ければ DEFAULT_MAX_SESSIONS */
  maxSessions?: number;
  salesanchorRoot: string;
  newWorktreeScript: string;
  /** 作業場所の作成の台本を動かす道具の写しの場所（`~` 可）。無ければ ~/.salesanchor-tools */
  salesanchorToolsRoot: string;
  ledgerLookupScript: string;
  ledgerDir: string;
  claudeBin: string;
  agentsPollMs: number;
  ledgerPollMs: number;
  ringBufferBytes: number;
  roles: RoleConfig[];
  /** ac-routine（AI による定期実行の登録・変更）を使ってよい役割の id（SSOT）。既定 ["opus-designer"]。roles に無い id は起動時エラー */
  routineManagerRoles: string[];
  /** ac-reserve（AI による予約）を使ってよい役割の id（SSOT）。既定 ["opus-designer","shell"]。roles に無い id は起動時エラー */
  reserveRoles: string[];
  /** ac-case-say（件のセッションへ決まった一文を送る）を呼んでよい役割の id。既定 ["opus-designer"]。roles に無い id・件の役割は起動時エラー */
  caseSayRoles: string[];
  /** 件の claude の版のうち、case-say で送ってよい物（`1.2.3` の形）。コードの既定は空＝どの件にも送らない。足す手順は README の「件へ一文を送る」 */
  caseSayClaudeVersions: string[];
  /** 「アカウントを切り替える」で動かす命令（config 固定）。無ければ切り替えボタンを出さない。roles には入れない */
  accountLoginCommand?: string[];
  /** よく使う指示などアプリが保存するデータの置き場 */
  dataDir: string;
  notify: NotifyConfig;
  /** 端末の子プロセスの環境へ重ねる変数（例 LANG）。TERM と BLOCKLIST のキーは指定できない。 */
  terminalEnv: Record<string, string>;
  /** 起動時の復元で、1 件ずつ開く間隔（ms） */
  restoreStaggerMs: number;
  /** 端末の置き場。tmux（既定。更新しても切れない）か direct（node-pty。今までの方式）。parseConfig は既定 tmux、未指定の手組み設定は direct として扱う */
  terminalHost?: "tmux" | "direct";
  /** tmux の場所。無ければ PATH と /opt/homebrew/bin・/usr/local/bin から探す */
  tmuxPath?: string;
  /** tmux の専用ソケット名（-L）。既定 agent-console */
  tmuxSocket?: string;
  /** 変更の基準にする git の参照（既定 origin/main。最後に取得した値で、アプリは fetch しない） */
  diffBaseRef: string;
  /** 1 ファイルの変更をこの大きさ（byte）まで表示する */
  diffMaxFileBytes: number;
  /** 「Claude に送る」文章の上限（byte） */
  diffSendMaxBytes: number;
  /** 文章を貼ってから Enter を送るまでの待ち（ms）。本物の claude で 1 つの依頼になると実測した値が既定 */
  pasteSubmitDelayMs: number;
  /** GitHub CLI の場所（既定 "gh"。PATH から探す）。PR と検査の状態を読むためだけに使う */
  ghBin: string;
  /** PR と検査の状態を取り直す間隔（ms） */
  prPollMs: number;
  /** Mac の CPU・RAM・Disk とセッションごとの CPU・RAM の定期計測の間隔（ms）。既定 5000 */
  metricsPollMs: number;
  /** PR タブの「更新」を受け付ける最小の間隔（ms）。連打で GitHub の利用上限を使い切らないため */
  prRefreshMinMs: number;
  /** 部品（Chrome で選んだ画面の一部）を残す件数。超えたら古い順に消す */
  pickMaxKeep: number;
  /** 部品を「Claude に送る」文章の上限（byte） */
  pickSendMaxBytes: number;
  /** 送る文章に入れる部品 1 件あたりの HTML の長さ（字）。保存は拡張が送った長さのまま */
  pickHtmlInPromptChars: number;
  /** セッションの様子の記録（dataDir/activity/events-YYYYMMDD.jsonl）を残す日数。これより古い日付のファイルは本番のポートのサーバーが消す */
  activityKeepDays: number;
  /** 記録の仕組み（hooks）が入っているかを点検するために読む Claude の設定ファイル。読むだけで書かない */
  claudeSettingsPath: string;
  /** マウスのホイールでスクロールするときのなめらかさ（ms）。0 で無し */
  terminalSmoothScrollMs: number;
  /** 端末の文字の描き方。"webgl" は GPU（WebGL2）、"dom" は今までの画面の部品での描画。WebGL を使えない環境では自動で DOM になる */
  terminalRenderer: "webgl" | "dom";
  /** 端末に貼る画像・ファイル 1 つの上限（byte） */
  uploadMaxBytes: number;
  /** 貼った画像・ファイルを残す数（画像とファイルは別に数える）。超えたら古い順に消す */
  uploadMaxKeep: number;
  /** 引き継ぎ書を置く場所（`~` 可）。無ければ本番のポートのときだけ既定を使う（server/relay.ts の resolveRelayDir） */
  relayDir?: string;
  /** 引き継ぎ書ができるのを待つ上限（ms）。既定 30 分 */
  relayHandoffTimeoutMs?: number;
  /** 自動の引き継ぎ（設計 §37）。既定は DEFAULT_AUTO_RELAY_* */
  autoRelayAgeMs?: number;
  autoRelayIdleMs?: number;
  autoRelaySweepMs?: number;
  autoRelayRetryMs?: number;
  autoRelayCloseDelayMs?: number;
  autoRelayChildMinAgeMs?: number;
}

const STRING_KEYS = ["salesanchorRoot", "newWorktreeScript", "ledgerLookupScript", "ledgerDir", "claudeBin"] as const;
const NUMBER_KEYS = ["port", "agentsPollMs", "ledgerPollMs", "ringBufferBytes"] as const;

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseRole(raw: unknown, index: number): RoleConfig {
  if (typeof raw !== "object" || raw === null) throw new Error(`config: roles[${index}] must be an object`);
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id === "") throw new Error(`config: roles[${index}].id is required`);
  if (typeof r.labelKey !== "string" || r.labelKey === "") throw new Error(`config: roles[${index}].labelKey is required`);
  if (!Array.isArray(r.command) || r.command.length === 0 || !r.command.every((c) => typeof c === "string")) {
    throw new Error(`config: roles[${index}].command must be a non-empty string array`);
  }
  if (typeof r.needsWorktree !== "boolean") throw new Error(`config: roles[${index}].needsWorktree must be boolean`);
  if (r.reservable !== undefined && typeof r.reservable !== "boolean") throw new Error(`config: roles[${index}].reservable must be boolean`);
  if (r.caseSandbox !== undefined && typeof r.caseSandbox !== "boolean") throw new Error(`config: roles[${index}].caseSandbox must be boolean`);
  if (r.caseSandbox === true && (r.needsWorktree !== false || r.reservable !== false || r.resumeCommand !== undefined || r.resumeScope !== undefined)) {
    throw new Error(`config: roles[${index}] caseSandbox requires needsWorktree:false, reservable:false and no resumeCommand`);
  }
  const base: RoleConfig = {
    id: r.id,
    labelKey: r.labelKey,
    command: r.command as string[],
    needsWorktree: r.needsWorktree,
    ...(r.reservable === false ? { reservable: false } : {}),
    ...(r.caseSandbox === true ? { caseSandbox: true } : {}),
  };
  const role = r.restoreCommand === undefined ? base : { ...base, restoreCommand: parseCommand(r.restoreCommand, `roles[${index}].restoreCommand`) };
  if (r.resumeCommand === undefined) {
    if (r.resumeScope !== undefined) throw new Error(`config: roles[${index}].resumeScope requires resumeCommand`);
    return role;
  }
  const resumeCommand = parseCommand(r.resumeCommand, `roles[${index}].resumeCommand`);
  if (r.resumeScope === undefined) return { ...role, resumeCommand };
  if (typeof r.resumeScope !== "string" || !RESUME_SCOPES.includes(r.resumeScope)) {
    throw new Error(`config: roles[${index}].resumeScope must be "main" or "worktree"`);
  }
  return { ...role, resumeCommand, resumeScope: r.resumeScope as ResumeScope };
}

function parseCommand(raw: unknown, key: string): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((c) => typeof c === "string")) {
    throw new Error(`config: ${key} must be a non-empty string array`);
  }
  return raw as string[];
}

function parseNotify(raw: unknown): NotifyConfig {
  if (raw === undefined) return { macos: true, osascriptBin: DEFAULT_OSASCRIPT_BIN };
  if (typeof raw !== "object" || raw === null) throw new Error("config: notify must be an object");
  const n = raw as Record<string, unknown>;
  if (n.macos !== undefined && typeof n.macos !== "boolean") throw new Error("config: notify.macos must be boolean");
  if (n.osascriptBin !== undefined && (typeof n.osascriptBin !== "string" || n.osascriptBin === "")) {
    throw new Error("config: notify.osascriptBin must be a non-empty string");
  }
  return { macos: (n.macos as boolean | undefined) ?? true, osascriptBin: (n.osascriptBin as string | undefined) ?? DEFAULT_OSASCRIPT_BIN };
}

function parseToolsRoot(raw: unknown): string {
  if (raw === undefined) return expandHome("~/.salesanchor-tools");
  if (typeof raw !== "string" || raw === "") throw new Error("config: salesanchorToolsRoot must be a non-empty string");
  return expandHome(raw);
}

function parseDataDir(raw: unknown): string {
  if (raw === undefined) return expandHome(DEFAULT_DATA_DIR);
  if (typeof raw !== "string" || raw === "") throw new Error("config: dataDir must be a non-empty string");
  return expandHome(raw);
}

function parseStagger(raw: unknown): number {
  if (raw === undefined) return DEFAULT_RESTORE_STAGGER_MS;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) throw new Error("config: restoreStaggerMs must be a non-negative number");
  return raw;
}

function parseDiffBaseRef(raw: unknown): string {
  if (raw === undefined) return DEFAULT_DIFF_BASE_REF;
  if (typeof raw !== "string" || !DIFF_BASE_REF_PATTERN.test(raw)) {
    throw new Error("config: diffBaseRef must match ^[A-Za-z0-9_./][A-Za-z0-9_./-]*$ (no leading '-')");
  }
  return raw;
}

function parsePositive(raw: unknown, key: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) throw new Error(`config: ${key} must be a positive number`);
  return raw;
}

function parsePositiveInt(raw: unknown, key: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) throw new Error(`config: ${key} must be a positive integer`);
  return raw;
}

function parseSmoothScroll(raw: unknown): number {
  if (raw === undefined) return DEFAULT_TERMINAL_SMOOTH_SCROLL_MS;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) throw new Error("config: terminalSmoothScrollMs must be a non-negative number");
  return raw;
}

function parsePasteDelay(raw: unknown): number {
  if (raw === undefined) return DEFAULT_PASTE_SUBMIT_DELAY_MS;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) throw new Error("config: pasteSubmitDelayMs must be a non-negative number");
  return raw;
}

function parseGhBin(raw: unknown): string {
  if (raw === undefined) return DEFAULT_GH_BIN;
  if (typeof raw !== "string" || raw === "") throw new Error("config: ghBin must be a non-empty string");
  return raw;
}

function parseClaudeSettingsPath(raw: unknown): string {
  if (raw === undefined) return expandHome(DEFAULT_CLAUDE_SETTINGS_PATH);
  if (typeof raw !== "string" || raw === "") throw new Error("config: claudeSettingsPath must be a non-empty string");
  return expandHome(raw);
}

function parseRelayDir(raw: unknown): string {
  if (typeof raw !== "string" || raw === "") throw new Error("config: relayDir must be a non-empty string");
  return expandHome(raw);
}

const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
// eslint-disable-next-line no-control-regex
const ENV_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** 端末内のプロセスから見えてはいけない変数（サーバー秘密・認証方式・キーチェーン読込の差し替え口）。 */
export const CHILD_ENV_BLOCKLIST: ReadonlySet<string> = new Set(["AGENT_CONSOLE_TOKEN", "AGENT_CONSOLE_AUTH", "AC_SECURITY", "AC_STUB_LOG"]);
/** terminalEnv で指定できない変数（TERM は固定値 + BLOCKLIST）。 */
export const TERMINAL_ENV_FORBIDDEN: ReadonlySet<string> = new Set(["TERM", ...CHILD_ENV_BLOCKLIST]);

function parseTerminalEnv(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("config: terminalEnv must be an object");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ENV_KEY.test(k)) throw new Error(`config: terminalEnv key ${JSON.stringify(k)} is invalid (A-Z, 0-9, _)`);
    if (TERMINAL_ENV_FORBIDDEN.has(k)) throw new Error(`config: terminalEnv.${k} cannot be set`);
    if (typeof v !== "string" || v === "" || ENV_CONTROL_CHARS.test(v)) {
      throw new Error(`config: terminalEnv.${k} must be a non-empty string without control characters`);
    }
    out[k] = v;
  }
  return out;
}

/** 設定の検証。必須キー欠落・型違いは起動中止（例外）にする。 */
export function parseConfig(raw: unknown): Config {
  if (typeof raw !== "object" || raw === null) throw new Error("config: must be a JSON object");
  const o = raw as Record<string, unknown>;
  for (const key of STRING_KEYS) {
    if (typeof o[key] !== "string" || o[key] === "") throw new Error(`config: ${key} is required (string)`);
  }
  for (const key of NUMBER_KEYS) {
    const v = o[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) throw new Error(`config: ${key} is required (positive number)`);
  }
  if (!Array.isArray(o.roles) || o.roles.length === 0) throw new Error("config: roles is required (non-empty array)");
  const roles = o.roles.map(parseRole);
  const ids = new Set<string>();
  const scopes = new Set<string>();
  for (const role of roles) {
    if (role.id === ACCOUNT_LOGIN_ROLE_ID) throw new Error(`config: roles[${roles.indexOf(role)}].id "${ACCOUNT_LOGIN_ROLE_ID}" is reserved`);
    if (ids.has(role.id)) throw new Error(`config: duplicate role id ${role.id}`);
    ids.add(role.id);
    if (role.resumeScope === undefined) continue;
    if (scopes.has(role.resumeScope)) throw new Error(`config: duplicate resumeScope ${role.resumeScope}`);
    scopes.add(role.resumeScope);
  }
  const routineManagerRoles = parseRoutineManagerRoles(o.routineManagerRoles, ids);
  const reserveRoles = parseReserveRoles(o.reserveRoles, ids);
  const caseSayRoles = parseCaseSayRoles(o.caseSayRoles, ids);
  const caseSayClaudeVersions = parseCaseSayClaudeVersions(o.caseSayClaudeVersions);
  const caseRoleIds = new Set(roles.filter((r) => r.caseSandbox === true).map((r) => r.id));
  if (caseRoleIds.size > 1) throw new Error("config: only one role can have caseSandbox");
  for (const id of [...routineManagerRoles, ...reserveRoles]) {
    if (caseRoleIds.has(id)) throw new Error(`config: role ${id} (caseSandbox) cannot be in routineManagerRoles or reserveRoles`);
  }
  for (const id of caseSayRoles) {
    if (caseRoleIds.has(id)) throw new Error(`config: role ${id} (caseSandbox) cannot be in caseSayRoles`);
  }
  return {
    port: o.port as number,
    salesanchorRoot: expandHome(o.salesanchorRoot as string),
    newWorktreeScript: o.newWorktreeScript as string,
    salesanchorToolsRoot: parseToolsRoot(o.salesanchorToolsRoot),
    ledgerLookupScript: o.ledgerLookupScript as string,
    ledgerDir: o.ledgerDir as string,
    claudeBin: o.claudeBin as string,
    maxSessions: parsePositiveInt(o.maxSessions, "maxSessions", DEFAULT_MAX_SESSIONS),
    agentsPollMs: o.agentsPollMs as number,
    ledgerPollMs: o.ledgerPollMs as number,
    ringBufferBytes: o.ringBufferBytes as number,
    roles,
    routineManagerRoles,
    reserveRoles,
    caseSayRoles,
    caseSayClaudeVersions,
    ...(o.accountLoginCommand !== undefined ? { accountLoginCommand: parseCommand(o.accountLoginCommand, "accountLoginCommand") } : {}),
    dataDir: parseDataDir(o.dataDir),
    notify: parseNotify(o.notify),
    terminalEnv: parseTerminalEnv(o.terminalEnv),
    restoreStaggerMs: parseStagger(o.restoreStaggerMs),
    terminalHost: parseTerminalHost(o.terminalHost),
    ...(o.tmuxPath !== undefined ? { tmuxPath: parseTmuxPath(o.tmuxPath) } : {}),
    tmuxSocket: parseTmuxSocket(o.tmuxSocket),
    diffBaseRef: parseDiffBaseRef(o.diffBaseRef),
    diffMaxFileBytes: parsePositive(o.diffMaxFileBytes, "diffMaxFileBytes", DEFAULT_DIFF_MAX_FILE_BYTES),
    diffSendMaxBytes: parsePositive(o.diffSendMaxBytes, "diffSendMaxBytes", DEFAULT_DIFF_SEND_MAX_BYTES),
    pasteSubmitDelayMs: parsePasteDelay(o.pasteSubmitDelayMs),
    ghBin: parseGhBin(o.ghBin),
    prPollMs: parsePositive(o.prPollMs, "prPollMs", DEFAULT_PR_POLL_MS),
    metricsPollMs: parsePositive(o.metricsPollMs, "metricsPollMs", DEFAULT_METRICS_POLL_MS),
    prRefreshMinMs: parsePositive(o.prRefreshMinMs, "prRefreshMinMs", DEFAULT_PR_REFRESH_MIN_MS),
    pickMaxKeep: parsePositive(o.pickMaxKeep, "pickMaxKeep", DEFAULT_PICK_MAX_KEEP),
    pickSendMaxBytes: parsePositive(o.pickSendMaxBytes, "pickSendMaxBytes", DEFAULT_PICK_SEND_MAX_BYTES),
    pickHtmlInPromptChars: parsePositive(o.pickHtmlInPromptChars, "pickHtmlInPromptChars", DEFAULT_PICK_HTML_IN_PROMPT_CHARS),
    activityKeepDays: parsePositive(o.activityKeepDays, "activityKeepDays", DEFAULT_ACTIVITY_KEEP_DAYS),
    claudeSettingsPath: parseClaudeSettingsPath(o.claudeSettingsPath),
    terminalSmoothScrollMs: parseSmoothScroll(o.terminalSmoothScrollMs),
    terminalRenderer: parseTerminalRenderer(o.terminalRenderer),
    uploadMaxBytes: parsePositive(o.uploadMaxBytes, "uploadMaxBytes", DEFAULT_UPLOAD_MAX_BYTES),
    uploadMaxKeep: parsePositive(o.uploadMaxKeep, "uploadMaxKeep", DEFAULT_UPLOAD_MAX_KEEP),
    ...(o.relayDir !== undefined ? { relayDir: parseRelayDir(o.relayDir) } : {}),
    relayHandoffTimeoutMs: parsePositive(o.relayHandoffTimeoutMs, "relayHandoffTimeoutMs", DEFAULT_RELAY_HANDOFF_TIMEOUT_MS),
    autoRelayAgeMs: parsePositive(o.autoRelayAgeMs, "autoRelayAgeMs", DEFAULT_AUTO_RELAY_AGE_MS),
    autoRelayIdleMs: parsePositive(o.autoRelayIdleMs, "autoRelayIdleMs", DEFAULT_AUTO_RELAY_IDLE_MS),
    autoRelaySweepMs: parsePositive(o.autoRelaySweepMs, "autoRelaySweepMs", DEFAULT_AUTO_RELAY_SWEEP_MS),
    autoRelayRetryMs: parsePositive(o.autoRelayRetryMs, "autoRelayRetryMs", DEFAULT_AUTO_RELAY_RETRY_MS),
    autoRelayCloseDelayMs: parsePositive(o.autoRelayCloseDelayMs, "autoRelayCloseDelayMs", DEFAULT_AUTO_RELAY_CLOSE_DELAY_MS),
    autoRelayChildMinAgeMs: parsePositive(o.autoRelayChildMinAgeMs, "autoRelayChildMinAgeMs", DEFAULT_AUTO_RELAY_CHILD_MIN_AGE_MS),
  };
}

export const DEFAULT_ROUTINE_MANAGER_ROLES: readonly string[] = ["opus-designer"];

function parseRoutineManagerRoles(raw: unknown, roleIds: ReadonlySet<string>): string[] {
  // 明示が無いときは、既定のうち roles に実在するものだけを使う（無ければ空＝全員 403。起動は止めない）
  if (raw === undefined) return DEFAULT_ROUTINE_MANAGER_ROLES.filter((id) => roleIds.has(id));
  const list = raw;
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || x === "")) throw new Error("config: routineManagerRoles must be an array of role ids");
  for (const id of list as string[]) if (!roleIds.has(id)) throw new Error(`config: routineManagerRoles has unknown role id ${id}`);
  return [...new Set(list as string[])];
}

export const DEFAULT_RESERVE_ROLES: readonly string[] = ["opus-designer", "shell"];

function parseReserveRoles(raw: unknown, roleIds: ReadonlySet<string>): string[] {
  // 明示が無いときは、既定のうち roles に実在するものだけを使う（無ければ空＝全員 403。起動は止めない）
  if (raw === undefined) return DEFAULT_RESERVE_ROLES.filter((id) => roleIds.has(id));
  const list = raw;
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string" || x === "")) throw new Error("config: reserveRoles must be an array of role ids");
  for (const id of list as string[]) if (!roleIds.has(id)) throw new Error(`config: reserveRoles has unknown role id ${id}`);
  return [...new Set(list as string[])];
}

export const DEFAULT_CASE_SAY_ROLES: readonly string[] = ["opus-designer"];

function parseCaseSayRoles(raw: unknown, roleIds: ReadonlySet<string>): string[] {
  if (raw === undefined) return DEFAULT_CASE_SAY_ROLES.filter((id) => roleIds.has(id));
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || x === "")) throw new Error("config: caseSayRoles must be an array of role ids");
  for (const id of raw as string[]) if (!roleIds.has(id)) throw new Error(`config: caseSayRoles has unknown role id ${id}`);
  return [...new Set(raw as string[])];
}

/** claude の版の形（実体の道の最後の名前）。case-say の判定 4b と config の要素の確かめで使う */
export const CLAUDE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

function parseCaseSayClaudeVersions(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("config: caseSayClaudeVersions must be an array of version strings (e.g. \"2.1.318\")");
  for (const x of raw) if (typeof x !== "string" || !CLAUDE_VERSION_PATTERN.test(x)) throw new Error(`config: caseSayClaudeVersions has an invalid version ${JSON.stringify(x)} (expected N.N.N)`);
  return [...new Set(raw as string[])];
}

const TMUX_SOCKET = /^[A-Za-z0-9_-]+$/;

function parseTerminalHost(raw: unknown): "tmux" | "direct" {
  if (raw === undefined) return "tmux";
  if (raw === "tmux" || raw === "direct") return raw;
  throw new Error('config: terminalHost must be "tmux" or "direct"');
}

function parseTerminalRenderer(raw: unknown): "webgl" | "dom" {
  if (raw === undefined) return "webgl";
  if (raw === "webgl" || raw === "dom") return raw;
  throw new Error('config: terminalRenderer must be "webgl" or "dom"');
}

function parseTmuxPath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0 || !path.isAbsolute(raw)) throw new Error("config: tmuxPath must be an absolute path");
  return raw;
}

function parseTmuxSocket(raw: unknown): string {
  if (raw === undefined) return "agent-console";
  if (typeof raw !== "string" || !TMUX_SOCKET.test(raw)) throw new Error("config: tmuxSocket must match [A-Za-z0-9_-]+");
  return raw;
}

export function defaultConfigPath(): string {
  return process.env.AGENT_CONSOLE_CONFIG ?? path.join(process.cwd(), "agent-console.config.json");
}

/** 自己診断（別ポートで起動確認）用に AGENT_CONSOLE_PORT でポートだけ上書きできる。 */
export function applyPortOverride(config: Config, raw: string | undefined): Config {
  if (raw === undefined || raw === "") return config;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("AGENT_CONSOLE_PORT は 1〜65535 の整数にしてください");
  return { ...config, port };
}

export function loadConfig(file: string = defaultConfigPath()): Config {
  return applyPortOverride(parseConfig(JSON.parse(readFileSync(file, "utf8"))), process.env.AGENT_CONSOLE_PORT);
}
