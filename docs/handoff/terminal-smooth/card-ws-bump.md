# 実装カード: ws を 8.23.1 へ上げる（弱点 GHSA-37g9-w4hg-h9qr の直し）
- 設計: docs/handoff/terminal-smooth/design.md §39-9
- PO 承認: 2026-12-02「1」（部品の版上げだけを、先に別の小さな直しとして入れる）
- 作業場所: origin/main から `release/ws-8-23-1`。実装: Claude Sonnet（クラウド）／ 審査: Claude Opus

## 0. 約束
- 推測しない。カードと実物が食い違う・カードに無い判断 → NEEDS_DECISION: で止まる。見張りに止められたら言い換えず BLOCKED:。
- git は 1 命令ずつ。reset・rebase・force・merge・pull 禁止。マージしない。

## 1. 点検（直す前に確かめる）
- `git show origin/main:package.json | grep -n '"ws"'` → `"ws": "8.22.0"` の 1 行（dependencies の中）
- `git show origin/main:package-lock.json | grep -n '"node_modules/ws"'` → 1 か所。ほかに `node_modules/*/node_modules/ws` が無いこと
- `"@types/ws": "8.18.2"` は触らない

## 2. 直し
- package.json: `"ws": "8.22.0"` → `"ws": "8.23.1"`（固定のまま。^ を付けない）
- `npm install --package-lock-only --ignore-scripts` で package-lock.json を作り直す
- 差分が package.json の 1 行と package-lock.json の ws（ルートの dependencies の 1 行・node_modules/ws の version・resolved・integrity）だけであることを `git diff --stat` と `git diff package-lock.json` で確かめる。ほかの部品が動いたら NEEDS_DECISION:
- 版番号・CHANGELOG・コードは触らない

## 3. 確かめ
- `npm ci` → `npm audit --audit-level=moderate`（最終行と exit code）→ `npm audit signatures`（最終行）
- `npx tsc -p tsconfig.server.json --noEmit`（出力と exit code）
- `npx vitest run tests/unit` の最終行と、FAIL の試験名を全部写す（全件の確かめは PR の CI で見る）

## 4. 仕上げ
- commit 文: `fix(deps): bump ws to 8.23.1 for GHSA-37g9-w4hg-h9qr` ＋ 本文 1〜2 行 ＋ 最後の行 `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`
- `git push origin release/ws-8-23-1`
- PR: `gh api repos/GEN-RYU-System/agent-console/pulls -f title=... -f head=release/ws-8-23-1 -f base=main -F body=@<file>`（gh pr create は使えない）。本文に §39-9 と GHSA の URL、`git diff --stat origin/main...HEAD` の生出力。

## 5. 報告
- 1 行目 DONE/BLOCKED:/NEEDS_DECISION:。PR URL、最終 HEAD、§3 の各最終行、`git diff --stat` の生出力、未解決点。
