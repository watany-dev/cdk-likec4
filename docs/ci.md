# CI

**ローカルでの検証成功と GitHub Actions 上の成功は別物。** 実行結果は Actions タブで確認する。

| Workflow     | trigger               | 実行                                                                                                                                                                                                                                                                                                          |
| ------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ci.yml       | main push / PR / 手動 | 両 npm lock の install、typecheck、lint、format、INV trace、unit+ゴールデン+PBT+coverage、fold の有界全探索+negative control、既定 fixture の synth、全 fixture の LikeC4 validate、formal 型+モデル検査+negative control、Vite+ build、公開用 CLI の build、npm pack の tarball を repo 外に入れた gen/check |
| mutation.yml | 手動 / 日曜04:17 UTC  | src 全体の Stryker（`--force` で incremental の結果を使わない）、HTML/JSON report artifact                                                                                                                                                                                                                    |
| diagram.yml  | main push / PR / 手動 | 全 fixture の validate、LikeC4 DOT → 同梱 Graphviz WASM SVG、LikeC4 UI → AWS アイコン付き PNG、artifact                                                                                                                                                                                                       |

いずれも timeout / concurrency を設定し、権限は job の contents:read のみ。
Actions は commit SHA 固定、checkout の資格情報永続化は無効。
AWS 認証・デプロイ・CloudFormation API 呼び出し・外部クラウドへの図 publish は不要。
Dependabot は npm ルート、npm formal、github-actions を週次更新する。
Vite+ 関連は group 化するが、core alias / Vitest pin の整合性は更新 PR で人間も確認する。

## ローカルで同じ検証

```sh
npm ci
npm run formal:install
FC_RUNS=100 FC_SEED=42 npm run check
npm run pack:smoke
FC_RUNS=100 FC_SEED=42 npm run mutation -- --force
npm run diagram:export
npx playwright install chromium   # 初回のみ
npm run diagram:png
```

カバレッジは `src/`（生成器）全体95%以上、mutation は `src/` 全体90%以上を要求する。mutation は PR ごとの CI では回さず、PR 前は変更したファイルに絞って手元で回し（AGENTS.md の「必要環境とコマンド」）、src 全体は週次の mutation.yml とリリース前に確かめる。`fixtures/` のサンプルアプリは対象外。
ゴールデンテストは Vitest の globalSetup で全 fixture を一度だけ in-process synth する。
formal は別プロジェクトで検査し、通常の Vitest や Stryker の対象に混ぜない。
fold の有界全探索（`npm run verify:fold`、1コアで約30秒）も Vitest の外の tsx スクリプトで、coverage と Stryker の対象に入れない。
図 SVG は Graphviz の表現であり LikeC4 UI の screenshot ではなく、アイコンを描かない。アイコン付きの確認は `diagram:png` の PNG（LikeC4 UI を Playwright の Chromium で撮影）で行う。Chromium は Playwright の配布元から取得し、AWS やクラウドへの publish は行わない。
