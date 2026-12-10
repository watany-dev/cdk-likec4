# cdk-likec4

CDK の cloud assembly（`cdk.out`）から LikeC4 DSL を生成し、インフラ変更と図を同じ PR で同期させる CLI を目指すリポジトリです。
仕様とロードマップは [docs/spec.md](docs/spec.md)。**現状は P1（v0.1 MVP）の途中です。** 単一 Stage・単一スタックの `cdk.out` から
`model.c4` を決定的に生成します。畳み込みは既定規則の1と3、関係推論は IAM ポリシー、イベントソース、統合設定です。

```sh
npx cdk synth
npm run cli -- gen --assembly cdk.out --out architecture/generated
npm run cli -- check --assembly cdk.out --out architecture/generated   # CI 用。差分か参照切れがあれば終了コード 1
```

`gen` は既存の `cdk.out` を読むだけで、synth・AWS 認証・ネットワークアクセスを使いません。
`check` は同じ生成を行い、コミット済みの `model.c4` とバイト単位で比べます。一致したら `--out` の親ディレクトリ（例では `architecture/`）を
LikeC4 のワークスペースとして読み、手書きのビューなどが消えた ID を参照していれば `architecture/views.c4:4: <メッセージ>` の形で示して失敗します。
`check` は何も書き込みません。LikeC4 は peerDependency なので `likec4` も一緒にインストールしてください（読み込めなければ終了コード 2）。
終了コードは 0 = 成功（`check` では一致）、1 = `check` で差分あり・`model.c4` が未生成・LikeC4 のエラーあり、2 = 入力または引数のエラー（原因と直し方を stderr に出す）。警告も stderr に出し、生成物には含めません。
npm には未公開のため、`bin` はまだ定義していません（TypeScript をそのまま `tsx` で実行します）。

ゴールデンテスト用のサンプル CDK アプリ 4 種が `fixtures/` にあり、それぞれの生成済み期待図 `expected/model.c4` を
バイト単位で比較します。資格情報なしで synth・図の検証・テストが可能で、AWS への deploy は行いません。
CI は [docs/ci.md](docs/ci.md)。

## 必要環境・開始

Node.js **24.22.1**（`.nvmrc`、最低24.11）、npm 11.19.1（Node 同梱版）、git。
Vite+ の global install、AWS CLI/アカウント、Java、Graphviz の native binary は不要です。

```sh
git clone https://github.com/watany-dev/cdk-likec4.git
cd cdk-likec4
npm ci
npm run formal:install
npm run check
```

## 構成

```text
bin/cdk-likec4.ts             CLI の薄い入口
src/core/                     I/O なしの生成器 (assembly 解析、IR、extract、fold、IAM・イベントソース・統合設定推論、emit)
src/cli/                      Loader (cdk.out 読み込み)、model.c4 の読み書き、LikeC4 ワークスペースの検証、gen と check コマンド
fixtures/<name>/app.ts        環境に依存しないサンプル CDK app (インラインコード、lookup なし)
fixtures/<name>/expected/     生成済み期待図 model.c4 (1 fixture = 1 LikeC4 workspace)
fixtures/fixtures.ts          fixture 一覧と in-process synth
fixtures/cdk-app.ts           cdk.json 用の入口 (FIXTURE で選択、既定 artifact-store)
tests/                        unit + ゴールデン + fast-check PBT
scripts/                      INV trace、fold の有界全探索、ゴールデン再生成、fixture ごとの LikeC4 validate/DOT、SVG/PNG export
formal/                       別 npm/lock/tsconfig の tla-ts 仕様
web/                          Vite+ の最小説明ページ
docs/spec.md                  CLI の仕様とロードマップ
docs/invariants.md            INV の契約 (INV-1 は廃止)
.claude/skills/                construct 変更用と fold 検査用の skill
.claude/settings.json         Claude Code 用 pstack plugin の有効化
CLAUDE.md                     steering
.github/dependabot.yml        npm (root/formal) + Actions
```

## 全コマンド

| コマンド                                                | 内容                                                                                                                                            |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`                                           | `vp dev`、説明ページの dev server                                                                                                               |
| `npm run build` / `npm run preview`                     | `vp build` / `vp preview`、説明ページを dist に生成/表示                                                                                        |
| `npm run cli -- gen [--assembly <dir>] [--out <dir>]`   | `cdk-likec4 gen`。既定は `cdk.out` → `architecture/generated/model.c4`                                                                          |
| `npm run cli -- check [--assembly <dir>] [--out <dir>]` | `cdk-likec4 check`。再生成して `model.c4` と比べ、一致したら `--out` の親を LikeC4 で検証する。差分かエラーがあれば終了コード 1（書き込まない） |
| `npm run golden:update`                                 | 全 fixture を in-process synth し、CLI で `expected/model.c4` を再生成                                                                          |
| `npm run typecheck`                                     | strict tsc、生成器/fixture/test/web/config                                                                                                      |
| `npm run lint`                                          | `vp lint`、Oxlint + type-aware/typecheck                                                                                                        |
| `npm run format` / `npm run format:check`               | Oxfmt の書き込み / チェック                                                                                                                     |
| `npm run trace`                                         | docs の INV と PBT テスト名の対応                                                                                                               |
| `npm run verify:fold`                                   | fold の有界全探索 (5ノードまでの全 construct ツリーで INV-7/INV-10) + negative control                                                          |
| `npm test`                                              | unit + ゴールデン + PBT + coverage (src 全体95%以上)                                                                                            |
| `npm run test:watch` / `npm run test:pbt`               | watch / PBT のみ                                                                                                                                |
| `npm run synth`                                         | `cdk synth --no-lookups --quiet`、既定 fixture を cdk.out に生成（`FIXTURE=<name>` で切替）                                                     |
| `npm run diagram:validate`                              | 各 `fixtures/*/expected` を `likec4 validate`                                                                                                   |
| `npm run diagram:export`                                | 各 fixture の LikeC4 DOT + SVG を `diagrams/<name>/` に生成（WASM Graphviz 表現）                                                               |
| `npm run diagram:png`                                   | 各 fixture の view を LikeC4 の UI で描画し、AWS アイコン付き PNG を `diagrams/<name>/` に生成（初回は `npx playwright install chromium`）      |
| `npm run formal:install`                                | 独立 formal の `npm ci`                                                                                                                         |
| `npm run formal:check`                                  | formal の型検査 + 全状態モデル検査 + negative control                                                                                           |
| `npm run mutation`                                      | src 全体の Stryker、90%以上、reports/mutation に HTML/JSON                                                                                      |
| `npm run check`                                         | typecheck → lint → format → trace → test → verify:fold → synth → validate → formal → build                                                      |

```sh
FC_RUNS=1000 FC_SEED=42 npm run test:pbt
npm run mutation
npm run diagram:export
# formal だけ独立で:
cd formal && npm ci && npm test
```

ゴールデンテストは各 fixture を in-process で synth し、実際の Loader と生成器の出力を `expected/model.c4` と
バイト単位で比べます。生成器の PBT は、JSON のキー順・リソース順を入れ替えても出力が変わらないこと、
補助型でないリソースがちょうど1つの葉要素に入ること、ID 衝突がエラーになること、関係がすべて根拠と確度を持ち
IAM の関係は principal → 対象、イベントソースの関係はイベントを出す側 → 受け取る側、統合設定の関係は振り分ける側 → 振り分け先を向くことを検査します。artifact-store の PBT は、生成した project/stage ごとに synth し、
タグ、S3 の保護設定、SSM 名、CloudFormation Ref と生成図の関係を検査します。
fold の性質（INV-7 と、主リソースを持つ construct を分割しない INV-10）は、5ノードまでの construct ツリーとリソース配置の
全通り（777,105 通り）でも `npm run verify:fold` が実際の `extract`/`fold` を通して検査し、fold を壊した変種で反例が出ることも確かめます。
INV 番号は再利用しません。[不変条件](docs/invariants.md)を参照してください。

形式検査は「参照元 catalog があるなら参照先 bucket が存在する」という有限モデルの安全性。
作成 guard を外した仕様で反例が出ることも確認します。
実 AWS の障害・IAM・データ保全・任意サイズのグラフを証明するものではありません。
S3 の Retain とモデルの削除の意味の違いも [formal/README](formal/README.md) に記載しています。

## CI/CD・依存更新

[CI の設計](docs/ci.md)。用意した定義は ci（PR/main/手動）、mutation（手動/週次）、
diagram（PR/main/手動、図の artifact）。デプロイ資格情報が要る処理は入れていません。
3つの workflow は `.github/workflows/` にあります。実行結果は GitHub Actions を確認してください。
Dependabot の設定は公開し、npm ルート・formal・Actions を週次更新します。

Vite+ は npm の安定版1.8.0を採用し、Vite/Vitest の alias/pin を公式手順に合わせています。
更新時は `npm exec -- vp toolchain` と overrides の整合性を確認してください。

## License

MIT — [LICENSE](LICENSE)。
