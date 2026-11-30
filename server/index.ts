import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { createAuth, DEV_PAIRING_TTL_MS, isAuthPersistEnabled } from "./auth.ts";
import { startActivity } from "./activity-start.ts";
import { caseRoomMacosAccepted, readProductVersion, startCaseProxy, type CaseProxy } from "./case-proxy.ts";
import { caseProxyDomains } from "./case-sandbox.ts";
import { fetchClaudeVersion } from "./agents.ts";
import { AutoRelay } from "./auto-relay.ts";
import { DEFAULT_AUTO_RELAY_AGE_MS, DEFAULT_AUTO_RELAY_CHILD_MIN_AGE_MS, DEFAULT_AUTO_RELAY_IDLE_MS, DEFAULT_AUTO_RELAY_RETRY_MS, DEFAULT_AUTO_RELAY_SWEEP_MS, loadConfig } from "./config.ts";
import { DiffCommentStore } from "./diff-comments.ts";
import { Hub } from "./hub.ts";
import { createRequestHandler } from "./http.ts";
import { MemoryCollector } from "./memory.ts";
import { startPolling } from "./poll.ts";
import { writeSessionMetrics } from "../hooks/ac-statusline.mjs";
import { isPickerSetupEnabled, setupPicker } from "./picker-extension.ts";
import { PickStore } from "./picks.ts";
import { UploadStore } from "./uploads.ts";
import { QuickPromptStore } from "./quick-prompts.ts";
import { restoreHeldFiles } from "./held-merge.ts";
import { OpenSessionRecorder, isRestoreEnabled, startOpenSessionRestore } from "./restore.ts";
import { OpenSessionStore } from "./session-store.ts";
import { RoutineApprovals } from "./routine-approvals.ts";
import { RoutineAudit } from "./routine-audit.ts";
import { setupCaseVersionService } from "./case-say-probe-wiring.ts";
import { CLOSE_IDLE_MS, KEEP_WAITING_MS, RoutineCloser, gapLimitMsFor } from "./routine-closer.ts";
import { RoutineService, RoutineStore } from "./routines.ts";
import { ScheduleGate } from "./schedule-gate.ts";
import { ReservationService, ReservationStore } from "./reservations.ts";
import { ScheduleItemService, ScheduleItemStore } from "./schedule-items.ts";
import { RelayManager, mentionsHandoff, resolveRelayDir } from "./relay.ts";
import { setupReserveToken } from "./reserve-token.ts";
import { DiscordIntake, type CaseLauncher } from "./discord-intake.ts";
import { osascriptSender } from "./notify.ts";
import { resolveSecret, securityBinFor } from "./secret.ts";
import { CaseProbeRunningError, SessionInputError, SessionManager, SessionNotFoundError } from "./sessions.ts";
import { readCaseStateFile } from "./case-agents.ts";
import { descendantPids, readProcessAges, readProcessTable } from "./process-tree.ts";
import { readSaSource } from "./tokens.ts";
import { attachWebSockets, SESSION_SWEEP_MS } from "./ws.ts";

const LISTEN_HOST = "127.0.0.1";
const execFileAsync = promisify(execFile);

function assertSpawnHelperExecutable(): void {
  const helper = path.join(process.cwd(), "node_modules", "node-pty", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
  if (!existsSync(helper)) return;
  try {
    accessSync(helper, constants.X_OK);
  } catch {
    console.error(`node-pty の spawn-helper に実行権がありません: ${helper}\n  npm run postinstall を実行してください。`);
    process.exit(1);
  }
}

function readVersion(): string {
  try {
    return (JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { version?: string }).version ?? "";
  } catch {
    return "";
  }
}

async function readCommit(): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), timeout: 5000 });
    const sha = stdout.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : "";
  } catch {
    return "";
  }
}

async function main(): Promise<void> {
  assertSpawnHelperExecutable();
  const config = loadConfig();
  const { token, mode } = await resolveSecret(process.env);
  const auth = createAuth(token, config.port, { sessionsFile: isAuthPersistEnabled(process.env) ? path.join(config.dataDir, "auth-sessions.json") : undefined });
  // 件の部屋（Seatbelt）: macOS の版が記録と同じか（サーバーの起動のときに 1 回読む）と、受付が待ち受けているか（⑪・⑨）
  const caseRoomMacosOk = caseRoomMacosAccepted(config.dataDir, await readProductVersion());
  let caseProxy: CaseProxy | null = null;
  const sessions = new SessionManager(config, { caseRoomMacosOk, caseProxyListening: () => caseProxy?.isListening() ?? false });
  const hub = new Hub(config, sessions);
  const openSessions = new OpenSessionStore(config.dataDir);
  const recorder = new OpenSessionRecorder(sessions, hub, openSessions);
  const routineAudit = new RoutineAudit(config.dataDir);
  // 件の外への通信の受付。本番のポートのときだけ待ち受ける（自己診断の 2 つ目のサーバーでは起こさない）。待ち受けに失敗してもサーバーは止めない
  caseProxy = startCaseProxy({ domains: caseProxyDomains(), mainOf: () => sessions.caseMainProcesses(), audit: (entry) => routineAudit.append(entry) });
  // 1時間の関門（設計 discord-pdca §4-3）。予約と定期実行を同じ順番待ちに並べる
  const gate = new ScheduleGate();
  const routines = new RoutineService(config, sessions, hub, new RoutineStore(config.dataDir), undefined, undefined, gate);
  const reservations = new ReservationService(config, sessions, hub, new ReservationStore(config.dataDir), undefined, undefined, false, { gate, audit: (entry) => routineAudit.append({ at: new Date().toISOString(), ...entry }) });
  gate.attach({ reservations: () => reservations.list(), reservationsReady: () => reservations.isLoaded(), routines: () => routines.list() });
  const scheduleItems = new ScheduleItemService(new ScheduleItemStore(config.dataDir));
  const relay = new RelayManager({ config, sessions, hub, relayDir: resolveRelayDir(config, process.env) });
  const meta = { saSource: await readSaSource(), claudeVersion: await fetchClaudeVersion(config.claudeBin), version: readVersion(), commit: await readCommit() };

  // 拡張の合言葉とフォルダの作り直しは、本番のポートで起動したときだけ（AGENT_CONSOLE_PORT があれば作らない）。作れなくてもサーバーは止めない
  const picker = await setupPicker({ env: process.env, dataDir: config.dataDir, port: config.port, sourceDir: path.join(process.cwd(), "extension") });
  const reserve = await setupReserveToken({ env: process.env, dataDir: config.dataDir, port: config.port });
  // Discord の受け口は本番のポートのときだけ作る（試験・自己診断が同じ dataDir を2つのサーバーで読まないため）。設定ファイルが無ければ動かない（設計 discord-pdca §4-1）
  // 順番待ちから件の窓を開く道具（activity は下で作る。呼ばれるのは起動のあとなので、そのときには揃っている）
  // 最後の返答・動いている担当の数（件の窓・定期実行の自動クローズ・自動の引き継ぎで共通。activity は下で作る）
  // 最後の返答の読み方はここ 1 か所。本文と、記録の時点で 64KiB に切られたか（truncated）を返す
  const lastReplyDetailOf = (cid: string): { text: string; truncated: boolean } | null => { const last = activity.store.chat(cid).items.filter((c) => c.role === "assistant").at(-1); return last === undefined ? null : { text: last.text, truncated: last.truncated === true }; };
  const lastReplyOf = (cid: string): string | null => lastReplyDetailOf(cid)?.text ?? null;
  const runningCountOf = (cid: string): number => activity.store.runningCount(cid);
  const caseLauncher: CaseLauncher = {
    open: async (name, request) => {
      try {
        return { ok: true, sessionId: (await sessions.createDiscordCase(name, request)).id };
      } catch (e) {
        if (e instanceof CaseProbeRunningError) return { ok: false, reason: "probe" };
        if (e instanceof SessionInputError && e.message === "too many sessions") return { ok: false, reason: "full" };
        return { ok: false, reason: "failed" };
      }
    },
    probeRunning: () => sessions.isVersionProbeActive(),
    probe: async (id) => {
      const s = sessions.get(id);
      if (s === undefined) return { exists: false, exited: false, status: "unknown", claudeSessionId: null };
      const claudeSessionId = s.claudeSessionId ?? null;
      if (s.exited) return { exists: true, exited: true, status: "unknown", claudeSessionId };
      const CH = sessions.caseHomeOf(id);
      const main = sessions.caseMainProcesses().get(id);
      if (CH === undefined || main === undefined) return { exists: true, exited: false, status: "unknown", claudeSessionId };
      const table = await readProcessTable().catch(() => null);
      if (table === null) return { exists: true, exited: false, status: "unknown", claudeSessionId };
      const state = readCaseStateFile(CH, descendantPids(main.pid, table));
      const status = state?.status === "idle" || state?.status === "busy" ? state.status : "unknown";
      return { exists: true, exited: false, status, claudeSessionId };
    },
    lastReply: lastReplyOf,
    runningCount: runningCountOf,
    close: async (id) => {
      try {
        await sessions.close(id);
        return "closed";
      } catch (e) {
        if (e instanceof SessionNotFoundError) return "gone";
        throw e;
      }
    },
    liveCaseIds: () => {
      const caseRoleId = config.roles.find((r) => r.caseSandbox === true)?.id;
      if (caseRoleId === undefined) return [];
      return sessions.list().filter((s) => !s.exited && s.roleId === caseRoleId && s.versionProbe !== true).map((s) => s.id);
    },
    discardRequest: (id) => sessions.removeCaseRequest(id),
  };
  const discordIntake = isPickerSetupEnabled(process.env) ? new DiscordIntake({ dataDir: config.dataDir, securityBin: securityBinFor(process.env), macos: config.notify.macos ? osascriptSender(config.notify.osascriptBin) : null, launcher: caseLauncher }) : null;
  const picks = new PickStore(config.dataDir, config.pickMaxKeep);
  hub.watchPicks(picks);
  const activity = startActivity({ config, hub, env: process.env, hooksSourceDir: path.join(process.cwd(), "hooks") });
  const routineApprovals = new RoutineApprovals();
  // 件の claude の版の自動の確かめ（記録・probe の件・版ずれの知らせ。設計 conversation-consent §14-14）
  const caseVersions = setupCaseVersionService({ config, sessions, hub, activity: activity.store, audit: (entry) => routineAudit.append(entry) });
  // closeWhenIdle の定期実行が開いたセッションを、idle が累計 10 分続いたら閉じる（標本は claude agents の定期取得）
  const closer = new RoutineCloser({
    session: (id) => { const s = sessions.get(id); return s === undefined ? undefined : { exited: s.exited, ...(s.claudeSessionId !== undefined ? { claudeSessionId: s.claudeSessionId } : {}) }; },
    lastReply: lastReplyOf,
    runningCount: runningCountOf,
    close: (id) => sessions.close(id),
    record: (routineId, event) => routines.recordClose(routineId, event),
    audit: (entry) => routineAudit.append({ at: new Date().toISOString(), ...entry }).catch((e) => console.error("routine-audit: write failed:", e instanceof Error ? e.message : e)),
  }, CLOSE_IDLE_MS, KEEP_WAITING_MS, gapLimitMsFor(config.agentsPollMs));
  routines.setCloser(closer);
  hub.onAgentsSampled((states, at) => { void activity.store.refresh().then(() => states, () => null).then((st) => closer.sample(st, at)).catch((e) => console.error("routine-closer: sample failed:", e instanceof Error ? e.message : e)); });
  // 24 時間たって idle の古い会話を自動で引き継ぎ、古い会話を閉じる（設計 §37。値は config.ts の既定値）
  const autoRelay = new AutoRelay({
    timings: {
      ageMs: config.autoRelayAgeMs ?? DEFAULT_AUTO_RELAY_AGE_MS,
      idleMs: config.autoRelayIdleMs ?? DEFAULT_AUTO_RELAY_IDLE_MS,
      sweepMs: config.autoRelaySweepMs ?? DEFAULT_AUTO_RELAY_SWEEP_MS,
      retryMs: config.autoRelayRetryMs ?? DEFAULT_AUTO_RELAY_RETRY_MS,
      childMinAgeMs: config.autoRelayChildMinAgeMs ?? DEFAULT_AUTO_RELAY_CHILD_MIN_AGE_MS,
      gapLimitMs: gapLimitMsFor(config.agentsPollMs),
    },
    now: () => Date.now(),
    session: (id) => { const s = sessions.get(id); return s === undefined ? undefined : { exited: s.exited, ...(s.claudeSessionId !== undefined ? { claudeSessionId: s.claudeSessionId } : {}) }; },
    lastReply: lastReplyDetailOf,
    wasRelaySource: (id) => relay.wasRelaySource(id),
    isHandoffReply: (reply) => mentionsHandoff(reply, resolveRelayDir(config, process.env)),
    hasPendingWork: (id) => hub.hasPendingWork(id),
    checkInput: (id) => hub.checkInput(id),
    peekInput: (id) => hub.peekInput(id),
    readAges: readProcessAges,
    start: (id, opts) => relay.start(id, opts),
  });
  hub.onAgentsSampled((states, at, agents) => autoRelay.sample(states, at, agents));
  autoRelay.start();
  const uploads = new UploadStore(config.dataDir, config.uploadMaxBytes, config.uploadMaxKeep);

  const memory = new MemoryCollector();
  let stopMetrics: (() => void) | null = null;
  const server = createServer(createRequestHandler({ config, auth, sessions, hub, quickPrompts: new QuickPromptStore(config.dataDir), diffComments: new DiffCommentStore(config.dataDir), picks, uploads, picker, activity: activity.store, checkHooks: activity.check, memory, staticDir: path.join(process.cwd(), "dist"), meta, routines, reservations, scheduleItems, schedule: gate, relay, reserve, routineApprovals, versionProbe: caseVersions.probe, ...(discordIntake ? { discordIntake } : {}) }));
  const controls = attachWebSockets(server, { config, auth, sessions, hub });
  // 期限切れ（12 時間）になったセッションの WebSocket を閉じる
  setInterval(() => controls.sweep(), SESSION_SWEEP_MS).unref();

  server.listen(config.port, LISTEN_HOST, () => {
    hub.start();
    // 起動の失敗でサーバーを止めない
    void discordIntake?.start().catch((e) => console.error("discord-intake: start failed:", e instanceof Error ? e.message : e));
    // Mac とセッションの CPU・RAM・Disk の定期計測。計測は MemoryCollector 1 か所、statusline への受け渡しは session-metrics.json（設計 docs/handoff/pc-meter/design.md §4.1-4.2）
    stopMetrics = startPolling(async () => {
      const names = hub.displayNames();
      const live = sessions.list();
      const snap = await memory.measure(live.map((s) => ({ id: s.id, name: names.get(s.id) ?? s.name, exited: s.exited, term: s.term })));
      const byId = new Map(snap.sessions.map((m) => [m.id, m]));
      const out: Record<string, { cpuPercent: number; ramPercent: number | null }> = {};
      for (const s of live) {
        const m = byId.get(s.id);
        if (s.exited || s.claudeSessionId === undefined || m === undefined) continue;
        out[s.claudeSessionId] = { cpuPercent: m.cpuPercent, ramPercent: m.ramPercent };
      }
      writeSessionMetrics(config.dataDir, out);
    }, config.metricsPollMs, (err) => console.error("metrics: poll failed:", err instanceof Error ? err.message : err));
    // 切戻しで退避された保存リストと routine を、つなぎ直しと routine の読込より先に元へ戻す（復元が有効な本番のポートのみ）
    const heldRestored = isRestoreEnabled(process.env) ? restoreHeldFiles(config.dataDir) : Promise.resolve(0);
    const routinesStarted = heldRestored.then(() => routines.start());
    void routinesStarted.catch((err) => console.error("routines failed:", err));
    if (mode === "fixed") console.warn("agent-console: 警告: AGENT_CONSOLE_TOKEN で固定したトークンを使用中です（テスト用途のみ）");
    if (mode === "keychain") {
      // 本番（起動アプリ経由）。秘密・セッション・コードはログに出さない
      console.log(`agent-console: ${LISTEN_HOST}:${config.port} で待受中（キーチェーン認証）`);
    } else {
      // 開発時のみ: 1 回限り・5 分で失効するペアリング URL を出す（長期秘密は出さない）
      const code = auth.issuePairingCode(DEV_PAIRING_TTL_MS);
      console.log(`agent-console: http://${LISTEN_HOST}:${config.port}/pair?code=${code}`);
    }
    // 前回開いていたセッションを開き直す（失敗してもサーバーは止めない）
    // 受付の待ち受けが始まってから（失敗したときも解ける。そのときは件が ⑨ で 503 になる）
    // 件の版の記録の読み込みと前回の probe の片付けは復元より前（片付けの順 (1)〜(4) → (5) 復元。設計 §14-14-3 D4）。本番のポート以外は読むだけ
    const caseVersionsActive = isPickerSetupEnabled(process.env);
    const versionsReady = caseVersionsActive ? caseVersions.startupCleanup() : caseVersions.store.load().then(() => undefined, () => undefined);
    const restored = Promise.all([heldRestored, caseProxy?.ready, versionsReady]).then(() => startOpenSessionRestore(process.env, { config, sessions, hub, store: openSessions, recorder })).catch((err) => console.error("restore failed:", err));
    // 復元と hub.start() の後に、PATH の claude の指紋が未記録なら probe を予約する（D4 t2）
    if (caseVersionsActive) void restored.then(() => caseVersions.start());
    // 順番待ちから件を開くのは、保存していた窓の復元が終わってから（復元前だと、まだ戻っていない件を閉じたとみなす）
    if (discordIntake) discordIntake.enableLaunch(restored);
    // 予約の時計は復元の完了を待ってから動かす（復元が先に席を取れるように）。復元の成否・無効に関わらず始まる
    void reservations.start(restored).catch((err) => console.error("reservations failed:", err));
    // 復元のあとで見張りに戻す（復元より前だと session が無く、すぐ外される）。失敗はログだけ
    void Promise.all([routinesStarted, restored]).then(() => { const names = routines.retrack(); console.log(`[routines] retrack ${names.length}: ${names.join(", ")}`); }).catch((e) => console.error("[routines] retrack failed", e));
  });

  const shutdown = (): void => {
    stopMetrics?.();
    hub.stop();
    autoRelay.stop();
    activity.stop();
    routines.stop();
    reservations.stop();
    discordIntake?.stop();
    void caseProxy?.close();
    // 停止で端末が終わっても、復元リストは書き換えない（再起動のあとに開き直すため）
    sessions.beginShutdown();
    sessions.killAll();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
