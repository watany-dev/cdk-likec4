---
name: change-construct
description: ゴールデンテスト用サンプルの CDK construct や stack を追加・変更するとき、期待図（LikeC4）・不変条件・PBT・形式仕様を同期し、資格情報なしで検証する。
---

# サンプルの construct を安全に変更する

1. `AGENTS.md` と `docs/invariants.md` を読み、影響する既存 ID を選ぶ。新しい条件だけ末尾に新番号を追加し、既存 ID を再利用しない。
2. `tests/stack.pbt.test.ts` または unit test に失敗ケースを先に足す。図に関する検証は生成した `.c4` を LikeC4 API で読むこと。テスト側に同じ図を別途ハードコードして照合したふりをしない。
3. `fixtures/<name>/` の construct/stack を変更する。新しいサンプルは `fixtures/fixtures.ts` の一覧に足す。入力検証は pure function に保ち、AWS lookup や account/region 固定を入れない。
4. `npm run golden:update` で `fixtures/<name>/expected/model.c4` を再生成し、差分（要素・kind・関係の向き）をレビューする。期待図は手編集しない。生成結果が誤っていれば、期待図ではなく生成器（`src/`）を直す。
5. INV の本文・PBT 名・アサーションを同期する。`npm run trace` を実行。削除 ID は履歴に残し再利用しない。
6. 依存関係や状態遷移が変わるなら `formal/src/deployment.ts` の有限状態モデル・negative control を更新する。抽象化の境界と有限インスタンスを `formal/README.md` に記録する。生成 `.tla/.cfg` は編集しない。
7. `npm run check && npm run diagram:export` を実行し、`src/` を変えたなら AGENTS.md の手順で変更したファイルに絞った mutation を回す。失敗時の fast-check seed/path とモデル検査の反例を保存し、閾値を下げず原因を直す。
8. AGENTS.md の構成・コマンドを同期し、利用者に見える挙動が変わるなら README も直す。変更した INV、検証結果、証明していないこと、push/CI の実態を報告する。
