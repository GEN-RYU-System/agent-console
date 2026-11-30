# 実装カード: v0.57.0 24 時間で自動の引き継ぎ・古い会話を自動で閉じる

- 設計: docs/handoff/terminal-smooth/design.md §37（§37-10 が最終・§37-2 と §37-10 の K1〜K7 が受入条件）
- 作業場所: origin/main から `release/auto-relay-24h`。worktree は /Users/tanizawashingo/agent-console-wt/auto-relay。毎回 `cd` してから。コミット前に `git branch --show-current` を確かめる。
- 実装: Claude Sonnet（クラウド）／ 審査: Claude Opus

## 0. 約束
- 推測しない。カードと実物が食い違う・カードに無い判断 → NEEDS_DECISION: で止まる。フックで止まったら言い換えず BLOCKED:。
- 稼働中の 127.0.0.1:4319、tmux の -L agent-console、~/Library/Application Support/agent-console を触らない。試験は別の socket・別の port。
- 画面の文字は t()。ja.json と en.json に同じキー。金型（Callout・Button）を使う。
- PR は通常で作成、マージしない、CI は待たない。

## 1. 点検（先にやる・結果を docs/handoff/terminal-smooth/recon-auto-relay.md に生出力の要点で）
1. 試験用の socket で Claude を 1 つ動かし、`sleep 600` を裏で動かした状態（Bash の裏実行）で `claude agents --json` の status を読む。idle なら NEEDS_DECISION:（裏の作業を止めてしまうため）。busy/waiting なら続ける。
2. server/relay.ts:170-276、server/routine-closer.ts、server/hub.ts:286、server/agents.ts:1-90、server/index.ts:97,165、src/pages/ConsolePage.tsx:200-208,455-470 を読み、下の変更点の行が実物と合うか確かめる。

## 2. 変更
1. server/auto-relay.ts（新規）: `AutoRelay`。Hub.onAgentsSampled の標本で会話ごとに「idle が続いている長さ」を数える（idle 以外が来たら 0 に戻す）。5 分ごと（unref の timer）に、startedAt から 24 時間以上・idle 30 分以上・前回の失敗から 60 分以上の会話について `relay.start(id, { auto: true })` を呼ぶ。throw は記録して次へ（console.warn・token や本文は書かない）。数字は名前つきの定数（AUTO_RELAY_AGE_MS = 24h、AUTO_RELAY_IDLE_MS = 30min、AUTO_RELAY_SWEEP_MS = 5min、AUTO_RELAY_RETRY_MS = 60min、AUTO_CLOSE_DELAY_MS = 60s）。時計と標本は差し替えられる形にして試験する。
2. server/relay.ts: `start(sessionId, opts?: { auto?: boolean })`。RelayView に `auto?: boolean`・`closedOld?: boolean`。runSteps の done の後（今の 273-275 行）、auto のときだけ AUTO_CLOSE_DELAY_MS 待ち、古い会話が残っていて hub.hasPendingWork が false なら sessions.close(old.id)、成功で closedOld: true を publish。閉じる失敗は記録して古い会話を残す。手動（auto なし）の動きは変えない。
3. server/index.ts: RelayManager の後で AutoRelay を作り、onAgentsSampled に標本を渡し、停止時に止める。
4. src/pages/ConsolePage.tsx: `auto && closedOld` の relay を info の Callout で出す（失敗の知らせ 461-470 と同じ形・閉じるボタン）。キー `ac.relay.autoDone`（ja:「「{{old}}」を「{{new}}」へ自動で引き継ぎ、古い会話を閉じました」）、en も足す。
5. 触らない: 手動の引き継ぎボタンの文言と動き、routine-closer、memory.ts、セッションの上限。

## 3. 試験（先に書く）
- K5 24h 超・idle 30 分 → 見回り 1 回で start が呼ばれる。23h59m や idle 29 分では呼ばれない。
- K7 working / waiting は 24h 超でも呼ばれない。idle が途中で working になったら数え直し。
- K6 failed のとき close が呼ばれない。60 分以内は再試行しない。
- K3 auto で done → 60 秒後に close が 1 回。手動の done では close が呼ばれない。送信予約が残っていれば閉じない。
- 画面: autoDone の Callout が出て、閉じるボタンで消える。ja/en のキーがそろう。

## 4. 仕上げ
- 版 0.57.0（package.json・package-lock.json・extension/manifest.json・CHANGELOG、既存の置き場所すべて）。README の引き継ぎの説明に「24 時間で自動」の 1 段落。
- typecheck / lint / vitest / build / playwright / design governance の最終行を記録。
- PR（base main、タイトル `feat: auto relay after 24h and close the old session (v0.57.0)`）。本文に `### 標準ワークフロー確認`、設計・recon のパス、`触るファイル:`（diff 全件）、`削除するファイル:`（なし）。

## 5. 最終報告
1 行目 DONE / BLOCKED: / NEEDS_DECISION:。PR URL、HEAD、K3・K5・K6・K7 の試験名と結果行の生出力、§1-1 の status の生出力、未解決点。
