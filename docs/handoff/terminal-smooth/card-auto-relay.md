# 実装カード: v0.57.0 24 時間で自動の引き継ぎ・古い会話を自動で閉じる

- 設計: docs/handoff/terminal-smooth/design.md §37（§37-10〜§37-13 が最終・§37-2・§37-10・§37-13 の K1〜K9 が受入条件）
- 作業場所: origin/main から `release/auto-relay-24h`。worktree は /Users/tanizawashingo/agent-console-wt/auto-relay。毎回 `cd` してから。コミット前に `git branch --show-current` を確かめる。
- 実装: Claude Sonnet（クラウド）／ 審査: Claude Opus
- 第2回（審査の指摘の直し）: 設計 §37-16 の判断 1〜6 と K10〜K14 を、同じ枝 release/auto-relay-24h（PR #113）に足す。en.json は作らない（main にも無い）。版は 0.57.0 のまま。

## 0. 約束
- 推測しない。カードと実物が食い違う・カードに無い判断 → NEEDS_DECISION: で止まる。フックで止まったら言い換えず BLOCKED:。
- 稼働中の 127.0.0.1:4319、tmux の -L agent-console、~/Library/Application Support/agent-console を触らない。試験は別の socket・別の port。
- 画面の文字は t()。ja.json と en.json に同じキー。金型（Callout・Button）を使う。
- PR は通常で作成、マージしない、CI は待たない。

## 1. 点検（先にやる・結果を docs/handoff/terminal-smooth/recon-auto-relay.md に生出力の要点で）
1. （§37-12 で済み。やらない）裏の命令が残っていても idle になることは公式の説明で確かめた。代わりに §2-1 の子の命令の条件で守る。
2. server/idle-judge.ts、server/config.ts:55-66,136-146,368-380、server/process-tree.ts、server/hub.ts:286,416、server/relay.ts:15-60,170-276、server/routine-closer.ts、server/hub.ts:286、server/agents.ts:1-90、server/index.ts:97,165、src/pages/ConsolePage.tsx:200-208,455-470 を読み、下の変更点の行が実物と合うか確かめる。

## 2. 変更（設計 §37-10〜§37-13）
1. server/config.ts: 既定値を `DEFAULT_RELAY_HANDOFF_TIMEOUT_MS`（62 行）と同じ形で足す。`DEFAULT_AUTO_RELAY_AGE_MS = 24h`、`DEFAULT_AUTO_RELAY_IDLE_MS = 30min`、`DEFAULT_AUTO_RELAY_SWEEP_MS = 5min`、`DEFAULT_AUTO_RELAY_RETRY_MS = 60min`、`DEFAULT_AUTO_RELAY_CLOSE_DELAY_MS = 60s`、`DEFAULT_AUTO_RELAY_CHILD_MIN_AGE_MS = 60s`。Config に同名の任意項目（autoRelayAgeMs 等）を足し、parsePositive で読む（relayHandoffTimeoutMs と同じ。374 行）。この値をほかのファイルに書かない。
2. server/idle-judge.ts: `export const PO_QUESTION_MARK = /決めてほしいこと|【おすすめ】/;` を足す（PO への質問の印。~/kb/00-rules/chat-layout.md の返事の型 3・4）。DECISION_MARK と replyVerdict は変えない（定期実行の自動クローズと Discord の見張りが使う）。
3. server/process-tree.ts: 既存の parsePsOutput・readProcessTable は変えない。新しく `readProcessAges()` を足す: `ps -axo pid=,ppid=,etime=,comm=` を読み、{pid, ppid, ageMs, comm} を返す（etime の `[[dd-]hh:]mm:ss` を ms に）。解析は純関数 `parseEtime`・`parsePsAges` に分けて試験する。
4. server/auto-relay.ts（新規）: `AutoRelay`。Hub.onAgentsSampled の標本で、会話ごとの idle の長さを idle-judge.ts の nextIdleMs で数える（自分で式を書かない）。状態はメモリの中だけ（ファイル・表に書かない）。SWEEP ごと（unref の timer）に、次の全部を満たす会話だけ `relay.start(id, { auto: true })`:
   (1) startedAt から AGE 以上 (2) idle が IDLE 以上 (3) 前回の失敗から RETRY 以上 (4) 最後の返事（index.ts:130 の lastReply と同じ読み方）が null でなく、replyVerdict が "close" で、PO_QUESTION_MARK に当たらない (5) hub.hasPendingWork が false (6) その会話の Claude の pid（§2-4-0 の標本の pid）の子孫（descendantPids(pid) から pid 自身を除いたもの）に、ageMs が CHILD_MIN_AGE より大きく comm が caffeinate でない命令が 1 つも無い（defunct は comm が空・`<defunct>` なので除く）。pty の root・シェル・Claude 本体は数えない。comm で Claude を見分けることはしない（Mac の実物で `claude` とフルパスの両方が出るため。設計 §37-15）。読めなければ引き継がない。
   どれか 1 つでも判断できなければ引き継がない側に倒す。throw は console.warn（token・本文は書かない）で次へ。時計・標本・表の読み取りは差し替えられる形にして試験する。
4-0. server/hub.ts（§1 の点検で分かった食い違いの直し。設計 §37-14）: `onAgentsSampled` の listener に 3 つ目の引数 `agents: ReadonlyMap<string, { startedAt: number; pid: number }>` を足す（アプリのセッション id → `claude agents --json` の startedAt と pid）。detectBreaks（今の 890-908 行）で `agent` があり `agent.startedAt` が数のときだけ入れる。取得失敗（emitSample(null)）のときは空の Map。既存の listener（routine-closer など）は変えない。ps の etime で年齢を代わりに取ることはしない（状態と同じ標本・同じ出どころに揃えるため）。§2-4 の (1) はこの値を使い、値が無い会話は引き継がない。
5. server/relay.ts: `start(sessionId, opts?: { auto?: boolean })`。RelayView に `auto?: boolean`・`closedOld?: boolean`。runSteps の done の後（今の 273-275 行）、auto のときだけ CLOSE_DELAY 待ち、古い会話が残っていて hub.hasPendingWork が false なら sessions.close(old.id)、成功で closedOld: true を publish。閉じる失敗は記録して古い会話を残す。手動（auto なし）の動きは変えない。doneKeepMs（50 行・10 分）は変えない。
6. server/index.ts: RelayManager の後で AutoRelay を作り（lastReply・runningCount は 130-131 行と同じ式を関数にまとめて両方から使う。3 か所目の写しを作らない）、onAgentsSampled に標本を渡し、停止時に止める。
7. src/pages/ConsolePage.tsx: `auto && closedOld` の relay を `@sa/components/Callout` の variant="info" で出す（失敗の知らせ 455-470 と同じ形・閉じるボタンは `@sa/components/Button`）。新しい部品・CSS・色の直書きはしない。キー `ac.relay.autoDone`（ja:「「{{old}}」を「{{new}}」へ自動で引き継ぎ、古い会話を閉じました」、en:「Relayed "{{old}}" to "{{new}}" automatically and closed the old conversation」）。
8. 触らない: 手動の引き継ぎボタンの文言と動き、routine-closer、memory.ts、既存の readProcessTable、DECISION_MARK、セッションの上限。

## 3. 試験（先に書く）
- K5 24h 超・idle 30 分 → 見回り 1 回で start が呼ばれる。23h59m や idle 29 分では呼ばれない。
- K7 busy / waiting は 24h 超でも呼ばれない。idle が途中で busy になったら数え直し。
- K8 最後の返事に「決めてほしいこと」か「【おすすめ】」か NEEDS_DECISION: がある・返事が無い → 呼ばれない。「決めることはありません」だけなら呼ばれる。
- K9 Claude の pid の子孫に 61 秒の命令がある → 呼ばれない。Claude 本体・その上のシェルが 24 時間でも、子孫が無ければ → 呼ばれる。caffeinate だけ・59 秒の命令だけ・defunct だけ → 呼ばれる。表が読めない → 呼ばれない。parseEtime の `05`・`01:02`・`1-02:03:04` 形。
- K6 failed のとき close が呼ばれない。60 分以内は再試行しない。
- K3 auto で done → 60 秒後に close が 1 回。手動の done では close が呼ばれない。送信予約が残っていれば閉じない。
- 設定: 6 つの値が既定のまま読め、正でない値は既存の parsePositive と同じ扱い。
- 画面: autoDone の Callout が出て、閉じるボタンで消える。ja/en のキーがそろう。

## 4. 仕上げ
- 版 0.57.0（package.json・package-lock.json・extension/manifest.json・CHANGELOG、既存の置き場所すべて）。README の引き継ぎの説明に「24 時間で自動」の 1 段落。
- typecheck / lint / vitest / build / playwright / design governance の最終行を記録。
- PR（base main、タイトル `feat: auto relay after 24h and close the old session (v0.57.0)`）。本文に `### 標準ワークフロー確認`、設計・recon のパス、`触るファイル:`（diff 全件）、`削除するファイル:`（なし）。

## 5. 最終報告
1 行目 DONE / BLOCKED: / NEEDS_DECISION:。PR URL、HEAD、K3・K5〜K9 の試験名と結果行の生出力、未解決点。
