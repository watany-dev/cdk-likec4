# AGENTS.md — cdk-likec4

開発者とコーディングエージェント向けの文書です。ツールの使い方は [README](README.md)、仕様とロードマップは [docs/spec.md](docs/spec.md) を参照してください。

## 目的・構成

CDK の cloud assembly（`cdk.out`）から LikeC4 DSL を生成し、インフラ変更と図を同じ PR で同期させる CLI。
仕様は `docs/spec.md`、フェーズと完了条件は同ファイルの「ロードマップ」。現在は **P1（MVP）**。版番号はフェーズに結びつけない（npm の 0.1.0・0.2.0・0.2.1・0.2.2・0.2.3・0.2.4 はどれも P1 の途中）。
Node 24 / npm / strict TypeScript / Vite+。単一 npm パッケージで始め、分割は P3 で再検討する。

- 図のモデル部分の正本は CDK（cloud assembly）。人が書くのはビュー・説明文・外部システムと利用者だけ。
- 処理は Loader → Extractor → Inference → Mapper → Emitter の一方向。I/O は Loader と Emitter に限り、
  ほかは純粋関数にする。`src/core/`（I/O なし）と `src/cli/`（Loader・Emitter・CLI）に分ける。
  `src/core/` では Node の組み込みモジュール（`node:` の有無とサブパスを問わない。`node:crypto` の `createHash` だけは許す）と
  `cli/` の import、`globalThis`・`process`・`Date`・`performance`・`fetch`・`crypto`・`Math.random`・`console` を
  `vite.config.ts` の lint の overrides が禁じる。
- `src/` では型を狭める `as` も lint が禁じる。必ずある値（同じ一覧から作った Map の値など）は `src/core/must.ts` の `must()` で取り出し、
  無ければ内部エラーで止める。入力しだいで無くなる値には使わず、`InputError` か分岐で扱う。
- `fixtures/<name>/` はゴールデンテスト用サンプル CDK アプリで、`expected/model.c4` はその生成済み期待図。
  期待図は手編集せず `npm run golden:update` で再生成し、差分をレビューする。
- `tests/` unit/PBT、`formal/` 独立 npm プロジェクト（tla-ts）、`web/` 最小説明ページ。

## ハードルール

- 決定性: 同じ cloud assembly と設定から、バイト単位で同じ出力を得る。時刻・乱数・絶対パス・OS 依存の改行を出力しない。
- `generated/` 配下の生成物を手編集しない。手書きファイルは生成要素を ID で参照するだけにする。
- 生成時に AWS 認証・ネットワークアクセス・AWS lookup を使わない。資格情報、env 固定 account、deploy ステップを追加しない。
  例外は npm 公開の workflow のみで、追加する PR でトークンの扱いを明記する。
- 環境変数の値・シークレットを出力しない。account ID は既定でマスクする。
- 推論した関係はすべて根拠（evidence）と確度を持つ。根拠なしの矢印を出さない。
- `docs/invariants.md` の INV 番号は再採番・再利用しない。変更・追加は実装・テストと同じ PR で行う。
- formal は抽象モデル。証明の範囲を明記し、`formal/src/` に生成される `.tla/.cfg` を手編集しない。`formal/specs/*.tla` は手書きで、写した `src/` の処理を変えるときは一緒に直す。
- カバレッジ95%、mutation95%の閾値を、単に通す目的で下げない。
- PR 前の mutation は変更した `src/` のファイルに絞ってよい（95%の閾値は絞った範囲にもかかる）。src 全体の mutation は週次の workflow とリリース前に確認する。PR の CI は Stryker が動くことだけを小さなファイル1つで確かめ、変更したファイルのスコアは測らない。
- Vite+ を更新するときは overrides の core alias / Vitest / coverage も公式 bundled version と揃える。

## 必要環境とコマンド

Node.js **24.22.1**（`.nvmrc`、最低24.11）、npm 11.19.1（Node 同梱版）、git。
Vite+ の global install、AWS CLI/アカウント、Java、Graphviz の native binary は不要。

```sh
git clone https://github.com/watany-dev/cdk-likec4.git
cd cdk-likec4
npm ci
npm run formal:install
npm run check        # typecheck/lint/format/trace/unit+PBT/verify:fold/synth/validate/formal/build/build:cli
npm run pack:smoke   # npm pack の tarball を別ディレクトリに入れて型検査と gen/check（check の synth の後）
npm run perf         # 1,000リソース超の合成 assembly で gen を測り、中央値が5秒を超えるか、3倍の大きさで3.5倍を超えて伸びたら失敗
npm run diagram:export
npm run diagram:png    # AWS アイコン付き PNG（初回は npx playwright install chromium）
FC_RUNS=1000 FC_SEED=42 npm run test:pbt
```

mutation（Stryker）は時間がかかるので、PR 前は変更した `src/` のファイルだけを対象にする。src に変更がなければ回さない。

```sh
files=$(git diff --name-only --diff-filter=d --merge-base origin/main -- 'src/*.ts' | paste -sd, -)
[ -n "$files" ] && npm run mutation -- --mutate "$files"   # PR 前: 変更した src だけ
npm run mutation -- --force                                  # src 全体: 週次 workflow とリリース前
```

Stryker は incremental モードで、前回の結果を `.cache/stryker-incremental.json`（コミットしない）に残し、
変わっていない mutant の結果を再利用する。`--force` は再利用せず全 mutant を測り直す。

個別コマンドは下の「全コマンド」を参照。サンプル construct の変更手順は `.claude/skills/change-construct/SKILL.md`。
feature branch で作業し、修正は失敗テストから始め、push 前に上記検証を回す。
CI は `docs/ci.md` を参照。ローカル成功と GitHub Actions 実行を混同しない。

## ディレクトリ構成

```text
bin/cdk-likec4.ts             CLI の薄い入口
lib/                          build:cli の出力 (npm に載せる CLI、コミットしない)
tsconfig.build.json           build:cli 用。bin と src だけを lib/ に出力
src/core/                     I/O なしの生成器 (assembly 解析、親フォルダの下で cloud assembly とみなすディレクトリの判定、CDK 内部リソースの除去と internals ビュー用の要素、IR、extract、fold、付属物の畳み込み、スタック間参照（crossRegionReferences を含む）の解決、IAM・イベントソース・統合設定・プロパティ参照・SG 規則・Canary の環境変数・メトリクスフィルタ・CodePipeline のデプロイ先の推論、設定ファイルのデータの検査と ID・タイトル・説明文の決定、論理モデル・デプロイモデル・ビューの emit)
src/index.ts                  パッケージの入口。設定ファイル用の defineConfig
src/cli/                      Loader (cdk.out と設定ファイルの読み込み、親フォルダの下の cloud assembly の探索)、model.c4 の読み書き、LikeC4 ワークスペースの検証、設定ファイルと手書きファイルの雛形、gen・check・explain・init コマンド
fixtures/<name>/app.ts        環境に依存しないサンプル CDK app (インラインコード、lookup なし)
fixtures/<name>/expected/     生成済み期待図 model.c4 (1 fixture = 1 LikeC4 workspace)
fixtures/fixtures.ts          fixture 一覧と in-process synth
fixtures/cdk-app.ts           cdk.json 用の入口 (FIXTURE で選択、既定 artifact-store)
tests/                        unit + ゴールデン + fast-check PBT
scripts/                      IAM アクション表の再生成、INV trace、mutation の shard 分割と統合、fold の有界全探索、ゴールデン再生成、gen の性能計測、fixture ごとの LikeC4 validate/DOT、SVG/PNG export、npm pack の smoke test
scripts/browser/              ブラウザで動くコードを含むスクリプト (DOM の型を使うので tsconfig を分ける)
formal/                       別 npm/lock/tsconfig の tla-ts 仕様と、生成器の繰り返し処理の TLA+ モデル (specs/)
web/                          Vite+ の最小説明ページ
docs/spec.md                  CLI の仕様とロードマップ
docs/invariants.md            INV の契約 (INV-1 は廃止)
.claude/skills/                construct 変更用と fold 検査用の skill
.claude/settings.json         Claude Code 用 pstack plugin の有効化
AGENTS.md                     steering と開発者向けガイド (この文書)
CLAUDE.md                     Claude Code 用。AGENTS.md の import と pstack の設定
.github/dependabot.yml        npm (root/formal) + Actions
```

## 全コマンド

| コマンド                                                | 内容                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`                                           | `vp dev`、説明ページの dev server                                                                                                                         |
| `npm run build` / `npm run preview`                     | `vp build` / `vp preview`、説明ページを dist に生成/表示                                                                                                  |
| `npm run build:cli`                                     | 公開用の CLI を `lib/` に出力（`tsc -p tsconfig.build.json`、前回の `lib/` は消す）                                                                       |
| `npm run pack:smoke`                                    | `npm pack` の tarball を repo 外の空アプリに入れ、`init` の雛形と設定の型検査、`gen`/`check`（`--root` も）を実行（先に `npm run synth`、要ネットワーク） |
| `npm run cli -- gen [--assembly <dir>] [--out <dir>]`   | `cdk-likec4 gen`。既定は `cdk.out` → `architecture/generated/model.c4`                                                                                    |
| `npm run cli -- check [--assembly <dir>] [--out <dir>]` | `cdk-likec4 check`。再生成して `model.c4` と比べ、一致したら `--out` の親を LikeC4 で検証する。差分かエラーがあれば終了コード 1（書き込まない）           |
| `npm run cli -- <gen\|check> --root <dir>`              | `<dir>` の下の cloud assembly をすべて見つけ、アプリのフォルダごとに `gen`・`check` を回す（`explain` は1つだけのとき）                                   |
| `npm run cli -- init [--out <dir>]`                     | `cdk-likec4 init`。`cdk-likec4.config.ts` と、`--out` の親に `context.c4`・`views.c4` の雛形を書く。あるファイルは残す                                    |
| `npm run golden:update`                                 | 全 fixture を in-process synth し、CLI で `expected/model.c4` を再生成                                                                                    |
| `npm run perf`                                          | build:cli の後、1,000リソース超の合成アプリと3倍の版を synth し、`gen` を順に5巡測る。中央値が5秒超か、伸びが3.5倍超で終了コード 1（`-- <回数>`）         |
| `npm run iam-actions:update`                            | AWS の Service Authorization Reference から `src/core/iam-actions.ts`（リソースタイプのない IAM アクションと ARN 形式）を再生成。要ネットワーク           |
| `npm run typecheck`                                     | strict tsc、生成器/fixture/test/web/config                                                                                                                |
| `npm run lint`                                          | `vp lint`、Oxlint + type-aware/typecheck                                                                                                                  |
| `npm run format` / `npm run format:check`               | Oxfmt の書き込み / チェック                                                                                                                               |
| `npm run trace`                                         | docs の INV の番号（重複・抜け）と PBT テスト名の対応                                                                                                     |
| `npm run verify:fold`                                   | fold の有界全探索 (5ノードまでの全 construct ツリーで INV-7/INV-10/INV-26) + negative control                                                             |
| `npm test`                                              | unit + ゴールデン + PBT + coverage (src 全体95%以上)                                                                                                      |
| `npm run test:watch` / `npm run test:pbt`               | watch / PBT のみ                                                                                                                                          |
| `npm run synth`                                         | `cdk synth --no-lookups --quiet`、既定 fixture を cdk.out に生成（`FIXTURE=<name>` で切替）                                                               |
| `npm run diagram:validate`                              | 各 `fixtures/*/expected` を `likec4 validate`                                                                                                             |
| `npm run diagram:export`                                | 各 fixture の LikeC4 DOT + SVG を `diagrams/<name>/` に生成（WASM Graphviz 表現）                                                                         |
| `npm run diagram:png`                                   | 各 fixture の view を LikeC4 の UI で描画し、AWS アイコン付き PNG を `diagrams/<name>/` に生成（初回は `npx playwright install chromium`）                |
| `npm run formal:install`                                | 独立 formal の `npm ci`                                                                                                                                   |
| `npm run formal:check`                                  | formal の型検査 + 全状態モデル検査（S3/SSM の順序と `formal/specs/`）+ negative control                                                                   |
| `npm run mutation`                                      | Stryker（既定は src 全体、incremental）、95%以上、reports/mutation に HTML/JSON。`--mutate <files>` で絞り、`--force` で全 mutant を測り直す              |
| `npm run check`                                         | typecheck → lint → format → trace → test → verify:fold → synth → validate → formal → build → build:cli                                                    |

formal だけを独立で回すときは `cd formal && npm ci && npm test`。
開発中は `npm run cli` が `bin/cdk-likec4.ts` を `tsx` でそのまま実行する。npm に載せる CLI は `npm run build:cli` が `tsc -p tsconfig.build.json` で `lib/` に出力する JS で、`package.json` の `bin` と `files` はそこを指す。
`npm pack`・`npm publish` は `prepack` で `build:cli` を実行する。実行時の依存はなく、`likec4` は `check` だけが使う peerDependency にする。

## テストと検証の範囲

ゴールデンテストは各 fixture を in-process で synth し、実際の Loader と生成器の出力を `expected/model.c4` と
バイト単位で比べます。期待図は生成器の出力を写すだけなので、`tests/references.test.ts` が生成器とは独立に、
各 fixture のテンプレートで要素どうしを指す `Ref`・`Fn::GetAtt`・`Fn::Sub` が、どちら向きかの関係になるか、
VPC への配置か、同じファイルの `OPEN` に理由つきで載っているかを検査します。`OPEN` はまだ決めていない参照の一覧で、
どの fixture も使わなくなった行はテストが落とします。生成器の PBT は、JSON のキー順・リソース順を入れ替えても出力が変わらないこと、
補助型でないリソースがちょうど1つの葉要素に入ること、ID 衝突がエラーになること、関係がすべて根拠と確度を持ち
IAM の関係は principal → 対象、イベントソースの関係はイベントを出す側 → 受け取る側を向き、受け取る側がポーリングに使うだけの IAM 許可が逆向きの関係にならないこと、GuardDuty・Security Hub を `source` に書いた、自分の account・region の既定のバスのルールへの関係が、スタックにイベントを出す型の要素がちょうど1つのときだけ確度 medium で出ること、統合設定の関係は振り分ける側 → 振り分け先を向くこと、プロパティ参照の関係は表に載ったプロパティからだけ作られること、
スタックが2つ以上なら要素が自分のスタックの module にだけ入り、import（crossRegionReferences の読む側の属性も、SSM パラメータのパスを名前とする import として）がちょうど1つの export の要素にだけ解決されること、
スタックごとのビューの `group` の枠が construct path どおりで、枠を除いた出力と要素の ID・箱・矢印が同じになること、Stage ごとのスタックが Stage なしの和集合と同じ図になり、NestedStack が普通の construct と同じ図になる（Parameters・Outputs 経由の参照も直接参照と同じ関係になる）こと、API・AppSync の部品を親の construct の外に置いても中に置いたのと同じ図になること、Service Catalog の製品が読む ProductStack の今のテンプレートが普通の construct と同じ図になり、ほかのバージョン（古いスナップショット、URL）がちょうど1件ずつ警告になること、construct・NestedStack の名前と Stage の順を変えても付属物の行き先・参照の解決・関係の kind が変わらないこと、CodePipeline のデプロイアクションの関係がテンプレートを指されたスタックの論理 module にだけ1本ずつ出て、ほかの出力と警告を変えないこと、CDK が足すハンドラと吸収されないカスタムリソースが kind `internal` の要素として `internals` ビューにだけ出て、それを除いた出力がハンドラのない assembly と同じこと、Stage ごと（Stage の外は `default`）のデプロイモデルの `cfnStack` がその Stage のスタックの要素をちょうど `instanceOf` し、manifest がリージョンを書くときだけ `region` ノードの下に入り、デプロイモデルを除いた出力を変えないことを検査します。artifact-store の PBT は、生成した project/stage ごとに synth し、
タグ、S3 の保護設定、SSM 名、CloudFormation Ref と生成図の関係を検査します。
設定ファイルの PBT は、`rename` が ID だけを変え、`title`・`describe` が指した module と要素のタイトルと説明文の行だけを変え、`relations.minConfidence` が確度の低い関係だけを外し、設定のキーの順序と設定項目のない設定が出力を変えないことを検査します。
`--root` の PBT は、fixture と、数えてはいけないもの（`node_modules` の中の assembly など）を任意のフォルダの木に置き、各アプリの `model.c4` と出力の行が単体実行と同じで、ほかに何も書かないことを検査します。
fold の性質（INV-7 と、主リソースを持つ construct を分割しない INV-10、`custom_resources.Provider` を分割しない INV-26）は、5ノードまでの construct ツリーとリソース配置の
全通り（777,105 通り、Provider の有無で2回）でも `npm run verify:fold` が実際の `extract`/`fold` を通して検査し、fold を壊した変種で反例が出ることも確かめます。
INV 番号は再利用しません。[不変条件](docs/invariants.md)を参照してください。

形式検査は「参照元 catalog があるなら参照先 bucket が存在する」という有限モデルの安全性。
作成 guard を外した仕様で反例が出ることも確認します。
実 AWS の障害・IAM・データ保全・任意サイズのグラフを証明するものではありません。
S3 の Retain とモデルの削除の意味の違いも [formal/README](formal/README.md) に記載しています。

## CI/CD・依存更新

[CI の設計](docs/ci.md)。用意した定義は ci（PR/main/手動）、mutation（手動/週次）、
diagram（PR/main/手動、図の artifact）、compat（手動/週次、最新の likec4 での互換テスト）、pbt（手動/週次、毎回新しい seed の PBT）、release（タグから手動、npm 公開）。デプロイ資格情報が要る処理は入れていません。
release は npm の trusted publishing（OIDC）で公開し、npm のトークンを secret に置きません。手順は [docs/ci.md](docs/ci.md) の「リリース」。
6つの workflow は `.github/workflows/` にあります。実行結果は GitHub Actions を確認してください。
Dependabot の設定は公開し、npm ルート・formal・Actions を週次更新します。

Vite+ は npm の安定版1.11.1を採用し、Vite/Vitest の alias/pin を公式手順に合わせています。
更新時は `npm exec -- vp toolchain` と overrides の整合性を確認してください。
