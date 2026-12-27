# CI

**ローカルでの検証成功と GitHub Actions 上の成功は別物。** 実行結果は Actions タブで確認する。

| Workflow     | trigger               | 実行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ci.yml       | main push / PR / 手動 | 両 npm lock の install、typecheck、lint、format、INV trace、unit+ゴールデン+PBT+coverage、fold の有界全探索+negative control、既定 fixture の synth、全 fixture の LikeC4 validate、formal 型+モデル検査+negative control、Vite+ build、公開用 CLI の build、npm pack の tarball を repo 外に入れた `init` と設定ファイルの型検査と gen/check、1,000リソース超の合成 assembly での gen の性能（中央値5秒以内）。platforms job は、`engines` の下限の Node（ubuntu）と、`.nvmrc` の Node の Windows・macOS で、unit+ゴールデン+PBT（coverage なし）と `pack:smoke` だけを回す。mutation-smoke job は、小さなファイル1つ（`src/core/compare.ts`）の Stryker だけを回す |
| mutation.yml | 手動 / 日曜04:17 UTC  | src 全体の Stryker（`--force`）を12の shard に分けて4並列で回し、report job が統合して src 全体の95%を判定。shard ごとの HTML/JSON と統合 JSON の artifact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| compat.yml   | 手動 / 月曜03:41 UTC  | node_modules の likec4 だけを npm の最新版（`likec4@latest`）に差し替え、unit+ゴールデン+PBT（`check` が使う LikeC4 の API とパーステストを含む）と全 fixture の LikeC4 validate。版は job summary に出す                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| pbt.yml      | 手動 / 水曜03:29 UTC  | 毎回新しい seed で PBT だけを1,000回ずつ（`FC_RUNS=1000`、一部の性質はその一定割合）回す。再現用のコマンドは job summary に出す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| diagram.yml  | main push / PR / 手動 | 全 fixture の validate、LikeC4 DOT → 同梱 Graphviz WASM SVG、LikeC4 UI → AWS アイコン付き PNG（view ごとにアイコン数と空でないことを検査）、artifact、zip なしの代表 PNG                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| release.yml  | 手動（タグから）      | pack job が lifecycle script なしの install と `npm pack` だけで tarball を作り、verify job がタグと main・version の照合、`npm run check`、その tarball の `npm run pack:smoke`、`npm run perf` を行う。publish job（environment `npm`、id-token:write）は tarball の sha256 を pack の値と照合して `npm publish` するだけ（trusted publishing、provenance 付き）                                                                                                                                                                                                                                                                                                   |

いずれも timeout / concurrency を設定し、権限は job の contents:read のみ（release.yml の publish job だけ OIDC 用の id-token:write を足す）。
Actions は commit SHA 固定、checkout の資格情報永続化は無効。
検査の一覧は `package.json` の `check` が正本で、`tests/ci-steps.test.ts` が、ci.yml の check job の step にそのコマンドが同じ順で並ぶことと、release.yml の `npm run check` を回す job がちょうど1つで、その job が ci.yml の check job と同じ npm のコマンド（`check` を展開し、`--` 以降の引数を除く）を同じ順で回してから `npm publish` することを確かめる。`- run:`、`- name:` の下の `run:`、`run: |` の各行のどれに書いても読む。`check` か片方の workflow だけを変えると `npm test` が落ちる。
platforms job の Node の下限は `package.json` の `engines` と揃える（`tests/ci-steps.test.ts` が確かめる）。lint・verify:fold・formal・perf など OS によらない検査は check job だけで回す。
ルートと `formal/` の `.npmrc` の `engine-strict=true` により、`engines` の外の Node では `npm ci` が EBADENGINE で止まる。
`.gitattributes` により、どの OS でも LF で checkout する（期待図をバイト単位で比べるため）。
AWS 認証・デプロイ・CloudFormation API 呼び出し・外部クラウドへの図 publish は不要。
Dependabot は npm ルート、npm formal、github-actions を週次更新する。
ci.yml と diagram.yml は lock の likec4 で検証するので、新しい LikeC4 の破壊的変更は compat.yml が週次で見つける。失敗はスケジュール実行の失敗として GitHub が cron を最後に変えた人に通知する（issue は作らず、権限は contents:read のまま）。対応範囲（peerDependency の `^1.61.1`）を変えるときは README と spec 9章も直す。
ほかの workflow の PBT は、PR の結果が実行ごとに変わらないよう seed を42に固定しているので、新しい入力は pbt.yml が週次で試す。失敗したら、job summary のコマンド（`FC_SEED` は実行の run id）を同じ commit で手元で実行して再現する。ログに fast-check が出す `seed` は run id を32ビットに丸めた値で、run id とは違って見えるが、どちらを渡しても同じ入力になる。re-run は同じ seed、手動の起動は新しい seed になる。
Vite+ 関連は group 化するが、core alias / Vitest pin の整合性は更新 PR で人間も確認する。

## ローカルで同じ検証

```sh
npm ci
npm run formal:install
FC_RUNS=100 FC_SEED=42 npm run check
npm run pack:smoke
npm run perf
FC_RUNS=100 FC_SEED=42 npm run mutation -- --force
npm run diagram:export
npx playwright install chromium   # 初回のみ
npm run diagram:png
```

カバレッジは `src/`（生成器）全体95%以上、mutation は `src/` 全体95%以上を要求する。PR ごとの CI は、Stryker が起動して最後まで動くことだけを、`src/core/compare.ts`（11 mutant、手元の4コアで約3分）で確かめる（ci.yml の mutation-smoke job）。依存の更新で Stryker が壊れたら PR で落ちる。PR が変えた `src/` のスコアは CI では測らない（週次の実測で src の12分の1に5〜39分かかり、PR の待ち時間が長くなるため）。代わりに PR 前に変更したファイルに絞って手元で回し（AGENTS.md の「必要環境とコマンド」）、src 全体は週次の mutation.yml とリリース前に確かめる。src 全体は6897 mutant（2026-12-14）あり 1 job では2時間を超えるので、mutation.yml は `scripts/mutation-shards.ts` の表で src を mutant 数がほぼ均等な12に分ける（表にないファイルは最後の shard に入る）。shard 単体ではスコアで落とさず、report job が shard の数・重複・未完了の mutant を確かめてから src 全体のスコアを `stryker.config.json` の break と比べる。大きなファイルを足して shard が偏ったら表を組み替える。モジュール読み込み時に評価される表の mutant（static mutant。`registry.ts` はほぼすべて）は、mutant ごとに全テストを回し、最初に落ちたテストで打ち切られる。そこで Stryker のテストランナーの中（`STRYKER_MUTATOR_WORKER` がある）だけ、`vite.config.ts` がテストファイルをゴールデンテスト → ほかの単体テスト → PBT の順に回し、`tests/setup.ts` が fast-check の反例の縮小を止める（`endOnFailure`）。どちらも mutant が死ぬかどうかは変えず、死ぬまでの時間だけを縮める。以前は単体テストでしか落ちない mutant が PBT の後まで待たされ、4並列の負荷で Stryker の時間切れ（Timeout）になって shard の90分の上限にかかっていた。`fixtures/` のサンプルアプリは対象外。
ゴールデンテストは Vitest の globalSetup で全 fixture を一度だけ in-process synth する。
formal は別プロジェクトで検査し、通常の Vitest や Stryker の対象に混ぜない。
fold の有界全探索（`npm run verify:fold`、1コアで約30秒）も Vitest の外の tsx スクリプトで、coverage と Stryker の対象に入れない。
性能（`npm run perf`）も tsx スクリプトで、build:cli と6つの大きさの合成アプリの synth・5回ずつの `gen` を合わせて4 vCPU で約30秒かかる。途中の負荷の変化が1つの大きさに偏らないよう、6つの大きさを1回ずつ順に測り、それを5巡する。時間は子プロセスの起動から終了までの wall time で、Node の起動と `lib/` の読み込みを含む。検査は2つある。1つは spec の目標で、基準の大きさ（9スタック、1,059リソース）の中央値が5秒を超えたら落ちる。実測は CI で300 ms前後なので、これだけでは10倍遅くなっても落ちない。もう1つは伸び方で、基準からスタック数を3倍にした版とスタックごとのサービス数を3倍にした版、それに1スタック1サービスの小さいスタック40個の版からスタック数を3倍にした版を測り、共有スタックだけの版の時間（Node の起動など大きさで変わらない分）を引いた時間がそれぞれの元の版の3.5倍を超えたら落ちる。ほかの負荷は時間を増やすだけなので、ここでは5回の最小値で比べる。共有スタック以外の各スタックは export を100件ずつ余分に持つ。小さいスタックの版は、スタック数×export 数の処理（#295）を拾うためにある。基準の大きさでは、ほかの処理に埋もれて落ちない。線形なら約3倍、2乗なら約9倍になる。比を見るので runner の速さには左右されにくい。同じコードでの実測（4 vCPU、Node 24.22.1、#300）は、ほかの負荷がない10回で2.17〜2.61倍、CPU を使い切る負荷を断続的にかけた7回で2.03〜2.77倍だった。大きさごとにまとめて5回測って中央値で比べる以前の方法は、同じ負荷の7回で0.75〜7.20倍と揺れた。拾えるのは、元の版の大きさで2乗の部分がその時間（共有スタックだけの分を引いたもの）の6分の1ほどを超える退行で、それより小さい2乗は大きいアプリでしか効かず、ここでは落ちない。スタックごとのサービス数を3倍より大きくすると1スタックが CloudFormation の上限500リソースを超える。
図 SVG は Graphviz の表現であり LikeC4 UI の screenshot ではなく、アイコンを描かない。アイコン付きの確認は `diagram:png` の PNG（LikeC4 UI を Playwright の Chromium で撮影）で行う。Chromium は Playwright の配布元から取得し、AWS やクラウドへの publish は行わない。
`diagram:png` は、view ごとに描いたアイコンの数が LikeC4 の computed view でアイコンを持つノードの数と一致しないとき（30秒待っても揃わないとき）と、書く PNG を読み直して寸法が100px未満か色が16色未満のときに失敗する。PNG のピクセル比較はしない（runner のフォントや LikeC4 のレイアウトで揺れるため）。
diagram.yml は `api-lambda-dynamodb` の `index` view を `archive: false` で zip なしの artifact にも上げ、job summary にリンクを書く。この artifact は GitHub の実行ページからブラウザで画像として開ける（GitHub にログインした人だけ）。画像を PR や summary に埋め込むには公開 URL と `contents: write` が要るので、ここではしない（ロードマップ P3 の GitHub Action で扱う）。

## リリース

npm への公開は release.yml が npm の trusted publishing（OIDC）で行う。npm のトークンは発行せず、GitHub の secret にも置かない。
npmjs.com の cdk-likec4 の Settings → Trusted publishing に、リポジトリ `watany-dev/cdk-likec4`、workflow のファイル名 `release.yml`、environment `npm` を登録しておく（大文字小文字まで一致させる）。
GitHub の Settings → Environments の `npm` に承認者（Required reviewers）を設定し、承認するまで publish job が始まらないようにする。
`v*` のタグは ruleset で更新と削除を禁じ、公開したあとでタグを動かせないようにする。

release.yml は3つの job に分かれる。OIDC のトークンは同じ job のどのプロセスからも取り出せるので、トークンを持つ job では依存を入れず、テストも走らせない。公開する tarball も、テストを走らせる job では作らない。テストで動く依存が `lib/` や tarball を書き換えても、公開物に届かないようにするため。

- pack（contents:read だけ）: `npm ci --ignore-scripts` のあと `npm pack` で tarball を作る。動くのは `prepack` の `build:cli`（Node と tsc）と npm だけで、信頼するのは TypeScript と npm になる。tarball を artifact に上げ、名前と sha256 を job の output と summary に出す
- verify（contents:read だけ）: タグの commit が `origin/main` の祖先か、タグと `package.json` の version が一致するかを確かめ、`npm ci`、`npm run check` を行い、pack の tarball を `npm run pack:smoke -- --tarball <file>` で試す
- publish（id-token:write、environment `npm`）: artifact の tarball の sha256 が pack の output と一致するかを確かめて summary に出し、`npm publish <tarball> --ignore-scripts` で公開する。verify の中で artifact を上げ直されても、sha256 の照合で止まる。tarball をそのまま公開するので `prepack` は走らない。checkout は setup-node が読む `.nvmrc` だけ

artifact は30日残す。environment の承認を待てる上限（30日）より先に消えないようにするため。

1. `package.json` と `package-lock.json` の version を上げる PR を出し、main に入れる（`npm version <x.y.z> --no-git-tag-version`）
2. main で src 全体の mutation を確かめる（mutation.yml を手動で起動するか、手元で `npm run mutation -- --force`。手元では2時間以上かかる）
3. main の先頭に `v<x.y.z>` のタグを打って push する
4. `gh workflow run release.yml --ref v<x.y.z>` で起動し、pack と verify が通ったら environment `npm` の承認で公開する。タグ以外から起動した実行、main の履歴にないタグ、タグと version が合わない実行は verify で止まる
5. `gh release create v<x.y.z> --generate-notes` で GitHub Release を作る

v0.1.0 だけは、まだ npm にパッケージがなく trusted publishing を登録できなかったので、メンテナが手元から `npm publish --access public` で公開した（provenance なし）。
