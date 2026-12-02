# 実装カード: v0.57.2 自動の引き継ぎを空き席の数だけ受け付け、失敗と飛ばした理由を記録に残す

- 設計: docs/handoff/terminal-smooth/design.md §39（39-3 が変更、39-6 の K1〜K5 が受入条件、K6 は本番で Opus が数える）
- PO 承認: 2026-12-02「1」（§39-1）
- 作業場所: origin/main から `release/auto-relay-capacity`。毎回その作業場所へ `cd` してから。コミット前に `git branch --show-current` を確かめる。
- 実装: Claude Sonnet（クラウド）／ 審査: Claude Opus

## 0. 約束
- 推測しない。カードと実物が食い違う・カードに無い判断 → NEEDS_DECISION: で止まる。フックで止まったら言い換えず BLOCKED:。
- 稼働中の 127.0.0.1:4319、tmux の -L agent-console、~/Library/Application Support/agent-console を触らない。
- PR は通常で作成、マージしない、CI は待たない。

## 1. 点検（先にやる）
- origin/main の server/relay.ts:125,207-246,277-312、server/auto-relay.ts:17,99-113,150-182、server/sessions.ts:692-709,716、tests/unit/relay.test.ts:50-70,150-160,255-270 を読み、§39-2・39-3 の行と中身が合うか確かめる。違えば NEEDS_DECISION:。

## 2. 変更（§39-3 のとおり）
1. server/relay.ts
   - `private reservedSeats(): number` を足す。views のうち phase が ACTIVE で newSessionId が undefined の数。
   - start: :226 の席の確かめを `sessions.occupiedCount() + this.reservedSeats() >= sessions.maxSessionCount()` なら "too many sessions" に変える。同じ確かめを mkdir（:238-239）の後、views.set の直前にもう 1 回行う。そこで断るときと :240 の busy で断るときは、作った空のフォルダを `rmdir(folder)` で消してから throw（rmdir の失敗は console.warn して throw は元の理由のまま）。
   - runSteps 手順 3（:303）: `sessions.occupiedCount() + (this.reservedSeats() - 1) >= sessions.maxSessionCount()` なら fail "full"。restore の中の確かめはそのまま。
   - fail: 先頭で、update の前の view.phase を控え、`console.warn(\`relay: failed at=${this.now().toISOString()} reason=${reason} phase=${prevPhase} old=${view.oldSessionId.slice(0, 8)} auto=${view.auto === true}\`)` を 1 行。名前・パス・本文は書かない。
2. server/auto-relay.ts
   - `private readonly lastSkip = new Map<string, string>()` と `private skip(id, why, at)`: 前と同じ why なら何もしない。違えば記録して `console.warn(\`auto-relay: skip at=${new Date(at).toISOString()} id=${id.slice(0, 8)} why=${why}\`)`。
   - replyOk を `replyWhy(claudeSessionId): string | null` に分ける（null が合格。理由語: no_reply・cut_reply・handoff_reply・not_close・po_question。claudeSessionId が無いときは no_reply）。判定の中身と順は変えない。
   - sweep の各 continue の前で skip を呼ぶ。語: source・inflight・relayed（:157 は当たった順に 1 つ）、young（:160）、busy（:161）、retry_wait（:163）、replyWhy の語（:164）、pending（:165）、ps_unread（table null）、children（childrenQuiet false）。start を呼ぶ直前に `why=start`。
   - :159 で会話を消すとき、sample で tracked から消すとき、lastSkip からも消す。
   - :176 の行を `auto-relay: start refused at=<ISO> id=<8字>: <理由>` にする。
   - :17 のコメントに「席の予約（relay.ts reservedSeats）で、受付の後に席が無くて止まるのは、引き継ぎ中に別の手段で席が埋まったときだけ」と足す。
3. 触らない: 引き継ぎの手順 1・2・4・5・6、closeGuard、closeOld、retryMs・ageMs・idleMs の値、sessions.ts、hub.ts、src/、RelayReason の種類、上限 16。

## 3. 試験（先に書く・tests/unit/relay.test.ts と auto-relay.test.ts）
- 偽物の sessions に `occupiedCount`・`maxSessionCount` を足す（既定は空きがある値。今ある試験の期待は変えない）。今の hasCapacity を使う "full" の試験（:150-160・:258-270）は、新しい数え方で同じ結果になるよう偽物の値で表す。直し方に迷えば NEEDS_DECISION:。
- K1 上限 16・開いている 15: 3 件を順に start → 1 件目だけ受け付け、2・3 件目は "too many sessions"、wasRelaySource が false。checkInput の待ちの間に 2 件目の start を重ねても通るのは 1 件で、断った方のフォルダが残らない。
- K2 受け付けた 1 件が send_failed・handoff_timeout・gone で失敗 → 次の start が通る。restore の後は予約を数えない（occupiedCount が 1 増えた偽物で、合計が 1 だけ増える）。
- K3 fail のたびに `relay: failed at=` の行が 1 行。reason・phase・old 8 字・auto が入り、oldName・newName・HANDOFF.md のパスが入らない。
- K4 sweep を 2 回、同じ理由 → skip の行は 1 行。理由が変わる → 2 行目。会話が消える → 覚えが消え、再び現れたら書く。行に返事の本文が入らない。

## 4. 仕上げ
- 版 0.57.2（package.json・package-lock.json・extension/manifest.json・CHANGELOG の 1 行）。
- typecheck / lint / vitest / build の最終行を記録。
- PR（base main、タイトル `fix: auto relay accepts only as many as free seats and logs failures (v0.57.2)`）。本文に `### 標準ワークフロー確認`、設計のパス、`触るファイル:`（diff 全件）、`削除するファイル:`（なし）。
- K5: `git diff --stat origin/main...HEAD` が server/relay.ts・server/auto-relay.ts・tests・CHANGELOG・package.json・package-lock.json・extension/manifest.json だけ。

## 5. 最終報告
1 行目 DONE / BLOCKED: / NEEDS_DECISION:。PR URL、HEAD、K1〜K4 の試験名と結果行の生出力、未解決点。
