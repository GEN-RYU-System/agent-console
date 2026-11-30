# recon: 自動の引き継ぎ（カード §1-2 の点検・実装役）

- 設計: docs/handoff/terminal-smooth/design.md §37-10〜§37-15（同じ枝 origin/release/terminal-smooth-measure）
- 作業場所: クラウドの写し。カードの Mac のフォルダの道は使わない。
- 基準: origin/main 2200624 の上に wip 9324fda（開始時の HEAD）。

## 読んで合っていた所
- server/config.ts: DEFAULT_RELAY_HANDOFF_TIMEOUT_MS と parsePositive（正でない値は throw）。同じ形で 6 つ足した。
- server/idle-judge.ts: nextIdleMs・replyVerdict・DECISION_MARK は変更なし。PO_QUESTION_MARK を足した。
- server/relay.ts: start・runSteps の done の後・doneKeepMs（600000）は実物どおり。
- server/index.ts: lastReply と runningCount の式が 2 か所（件の窓・RoutineCloser）にあり、同じ式。→ 関数 lastReplyOf・runningCountOf にまとめ、AutoRelay も使う。
- src/pages/ConsolePage.tsx: 失敗の知らせ（failedRelays・Callout＋Button）の形に合わせた。

## カードと実物の食い違い（設計 §37-14・§37-15 で決着済み）
- Hub.onAgentsSampled に startedAt が渡らない → listener の 3 つ目の引数 `ReadonlyMap<string, { startedAt, pid }>`。
- 子孫の判定が自分自身を含む → Claude の pid の子孫から pid 自身を除く。comm で Claude を見分けない。

## 新しい食い違い（未決・報告に記載）
- カード §2-7・§3 は「ja.json と en.json に同じキー」だが、src/locales には ja.json しか無い（git ls-files で確認。i18n.ts は ja のみ読む）。en.json は作っていない。ja.json にだけ `ac.relay.autoDone` を足した。
- `.sa-cache` が無い（クラウドの写しに Sales Anchor の frontend が無い）。typecheck・build・ConsolePage の試験・playwright はその影響を受ける。生の行は PR 報告に写す。
