# cdk-likec4

AWS CDK アプリの cloud assembly（`cdk.out`）から [LikeC4](https://likec4.dev/) のモデル（`model.c4`）を生成する CLI です。
図のモデル部分を CDK から作るので、インフラの変更と図の更新を同じ PR でレビューできます。

![BLEA の 6 つの CDK アプリから生成した図を LikeC4 で順に表示するデモ](docs/images/demo.gif)

[BLEA（Baseline Environment on AWS）](https://github.com/aws-samples/baseline-environment-on-aws) の 6 つの CDK アプリを `cdk synth` しておき、`cdk-likec4 gen --root usecases` から `likec4 start` で開くまでをノーカットで撮った画面です。図は手で描いていません。

- **生成は `cdk.out` を読むだけ**です。synth の実行、AWS 認証、ネットワークアクセス、CDK アプリのソースコードは使いません。CDK の記述言語は問いません。
- **出力は決定的**です。同じ `cdk.out` からはバイト単位で同じ `model.c4` ができるので、Git で差分をレビューできます。
- **矢印には根拠があります**。リソース間の関係は IAM ポリシー、イベントソース、統合設定、プロパティの参照、セキュリティグループの規則から推論し、根拠（evidence）と確度を metadata に残します。
- 人が書くのはビューや説明文、外部システムなどだけです。手書きのファイルは生成した要素を ID で参照します。

> **v1.0 までは開発中の版です。** 今はロードマップの P1（MVP）で、v1.0 までは出力する `model.c4` の形や要素の ID が変わることがあります。

## 導入

Node.js 24（24.11 以上）と npm が必要です。Linux・macOS・Windows で動きます。CDK アプリのディレクトリで、開発用の依存として入れます。

```sh
npm i -D cdk-likec4
```

`check` が手書きのファイルを読むのに使う [likec4](https://www.npmjs.com/package/likec4) は peerDependency です。npm 7 以降は自動で一緒に入ります。
対応する likec4 は `^1.61.1`（1.61.1 以上 2 未満）です。生成する `model.c4` は 1.62.0 で確かめ、npm の最新版でも毎週確かめています。
`--omit=peer` などで入れなかった場合、`gen` は動き、`check` は `npm i -D likec4` を促して終了コード 2 で止まります。
cdk-likec4 自身は実行時の依存を持たず、`aws-cdk-lib` も読み込みません。

```sh
npx cdk-likec4 init    # 任意。設定ファイルと手書きファイルの雛形を作る
npx cdk synth
npx cdk-likec4 gen     # cdk.out → architecture/generated/model.c4
npx cdk-likec4 check   # CI 向け。差分か LikeC4 のエラーがあれば終了コード 1
```

`model.c4` の改行はどの OS でも LF です。`check` はバイト単位で比べるので、改行を CRLF に変えて checkout する設定の Git（Windows の `core.autocrlf=true`）では差分になります。`.gitattributes` に次の行を足してください。

```text
*.c4 text eol=lf
```

`--assembly` と `--out` の相対パスはカレントディレクトリから解決します。
入れていないディレクトリでも、`npx cdk-likec4 gen` は一時的に取得して（likec4 も含めて）動きます。
以降の例では `cdk-likec4 <command>` と書きます。`npx cdk-likec4 <command>` か、package.json の scripts から呼んでください。

## 使い方

```text
cdk-likec4 <gen|check> [--assembly <dir>] [--out <dir>] [--config <file>] [--verbose]
cdk-likec4 <gen|check> --root <dir> [--out <dir>] [--verbose]
cdk-likec4 explain <id> [<to>] [--assembly <dir>] [--config <file>]
cdk-likec4 explain <id> [<to>] --root <dir>
cdk-likec4 init [--out <dir>]

  --assembly <dir>  読み込む cloud assembly（既定: cdk.out）
  -r, --root <dir>  <dir> の下の cloud assembly をすべて、アプリごとに gen・check する（explain は 1 つだけのとき）
  --out <dir>       model.c4 を置くディレクトリ（既定: architecture/generated）
  --config <file>   読み込む設定ファイル（既定: cdk-likec4.config.ts があればそれ）
  --verbose         まとめの行が数えた警告も 1 件ずつ出す
  -h, --help        使い方を表示
```

### `gen`: 図のモデルを生成する

```sh
cdk-likec4 gen
# Wrote architecture/generated/model.c4
```

`--out` に `model.c4` を書きます。再生成のたびに上書きするので、このファイルは手で編集しないでください。
ビューや外部システムなどは `--out` の外（例: `architecture/views.c4`）に書き、生成した要素を ID で参照します。

```text
architecture/
  generated/
    model.c4      gen が生成する。編集しない
  views.c4        手書き: チームのビューなど
  context.c4      手書き: 外部システムと利用者
```

手書きのファイルの雛形は [`init`](#init-設定ファイルと手書きファイルの雛形を作る) で作れます。

LikeC4 の CLI でそのまま描画できます（例: `npx likec4 start architecture`）。他の形式への変換は「[他の形式に変換する](#他の形式に変換する)」を参照してください。

### `check`: 図が CDK と揃っているか確かめる

```sh
cdk-likec4 check
```

CI で `cdk synth` の後に実行する想定のコマンドです。何も書き込みません。

1. `gen` と同じ生成を行い、コミット済みの `model.c4` とバイト単位で比べます。違えば最初に違う行と、直すための `gen` のコマンドを示して失敗します。
2. 一致したら、`--out` の親ディレクトリ（例では `architecture/`）を LikeC4 のワークスペースとして読みます。
   手書きのファイルが、CDK から消えた要素の ID を参照しているなどのエラーがあれば、ファイルと行を示して失敗します。

```text
cdk-likec4: architecture/views.c4:2: Could not resolve reference to Referenceable named 'gone'.
Fix: Update the listed lines so the hand-written files reference only ids in architecture/generated/model.c4.
```

### `--root`: 複数のアプリを一度に回す

CDK アプリを並べたモノレポでは、親フォルダを `--root` に渡すと、その下の cloud assembly をすべて見つけてアプリごとに `gen`・`check` します。
例えば [BLEA](https://github.com/aws-samples/baseline-environment-on-aws) のように `usecases/` の下にアプリが並んでいれば、各アプリで `cdk synth` した後に次を実行します。

```sh
cdk-likec4 gen --root usecases
# blea-gov-base-standalone: Wrote architecture/generated/model.c4
# blea-guest-ecs-app-sample: Wrote architecture/generated/model.c4
```

- 結果は、各アプリのフォルダ（`cdk.out` より上で最も近い `cdk.json` のあるフォルダ）で 1 つずつ実行したときと同じです。`--out` と `cdk-likec4.config.ts` もアプリのフォルダから解決するので、図は各アプリの横にできます。
- 途中のアプリが失敗しても最後まで回し、終了コードはアプリごとの最大値です。
- `node_modules`、`.` で始まるディレクトリ、シンボリックリンクの下は探しません。
- `--assembly`・`--config` とは同時に使えません。
- `explain` では、`--root` の下の cloud assembly がちょうど 1 つのときに使えます。2 つ以上あれば、見つけたアプリを並べて終了コード 2 で止まるので、アプリのフォルダを `--root` に渡すか、`--assembly` で 1 つに絞ってください。

### `explain`: 矢印や要素が出た根拠を見る

```sh
cdk-likec4 explain <要素>          # 要素・module・リソース
cdk-likec4 explain <元> <先>       # 関係。'<元> -> <先>' の 1 引数でもよい
```

`gen` と同じ生成を行い、その判断の根拠を stdout に出します。何も書き込みません。

関係を指定すると、`model.c4` の関係の metadata と同じ via・確度・根拠を出し、根拠の logicalId を宣言したテンプレートと construct path を添えます。

```text
$ cdk-likec4 explain site.seedHandler site.seeds
relation site.seedHandler -[write]-> site.seeds
  via: iam
  confidence: high
  evidence:
    - SeedHandlerServiceRoleDefaultPolicy1F098B8A: dynamodb:BatchWriteItem, dynamodb:DeleteItem, dynamodb:DescribeTable, dynamodb:PutItem, dynamodb:UpdateItem
      AWS::IAM::Policy at Site/SeedHandler/ServiceRole/DefaultPolicy/Resource in Site.template.json
```

要素を指定すると、kind を決めた CloudFormation の種別、要素に入ったリソース（付属物として畳まれたものは、畳まれる前の要素も）、出入りする関係を出します。
要素にならなかったリソースを construct path か logicalId で指定すると、どの要素に入ったか、なぜ図にないか（CDK が足すハンドラとして隠した、要素のない補助型、NestedStack のリソース）を出します。`internals` ビューだけに描く kind `internal` の要素に入ったリソースは、その要素も出します。construct path を指定すると、その下のリソースをすべて出します。

```text
$ cdk-likec4 explain Site/DeployWebsite
element site.deployWebsite
  cdkPath: Site/DeployWebsite
  kind: internal, from Custom::CDKBucketDeployment
  resources (1):
    DeployWebsiteCustomResourceD116527B Custom::CDKBucketDeployment at Site/DeployWebsite/CustomResource/Default in Site.template.json
  relations (1):
    -[invoke]-> site.customCDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C (service-token, high)

$ cdk-likec4 explain Site/DeployWebsite/AwsCliLayer
resource DeployWebsiteAwsCliLayer17DBC421 (AWS::Lambda::LayerVersion)
  cdkPath: Site/DeployWebsite/AwsCliLayer/Resource
  template: Site.template.json
  hidden: only hidden resources or hidden nested stacks use it: CustomCDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C81C01536 (INV-18)
```

ID は `model.c4` のビューで使う `<module>.<要素>` のほか、1 つの module にしかなく、module の ID とも重ならない要素なら要素の ID だけでも、`cdkPath` の construct path（Stage の中のスタックなら Stage から始まる path も）でも指定できます。
どれにも一致しなければ、近い候補を添えて終了コード 2 で止まります。
根拠として出すのは生成器が持っている情報だけです。プロパティの参照から推論した関係の根拠は、参照を持つリソースの logicalId と型で、どのプロパティかは出ません。

### `init`: 設定ファイルと手書きファイルの雛形を作る

```sh
cdk-likec4 init
# Wrote cdk-likec4.config.ts
# Wrote architecture/context.c4
# Wrote architecture/views.c4
```

設定ファイル `cdk-likec4.config.ts` をカレントディレクトリに、外部システムと利用者を書く `context.c4` とビューを書く `views.c4` を `--out` の親ディレクトリに作ります。
`cdk.out` は読まないので、`cdk synth` の前でも後でも実行できます。

- 例はすべてコメントにしてあるので、作っただけでは図も `check` の結果も変わりません。使う行のコメントを外し、ID を自分の `model.c4` のものに書き換えてください。
- すでにあるファイルは上書きせずに残し、足りないファイルだけを作ります（`Kept <ファイル>, which already exists` と表示し、終了コードは 0）。
- 設定ファイルは `cdk-likec4` を import するので、先に `npm i -D cdk-likec4` で入れてください。入れずに `npx` で取得しただけだと、設定ファイルを読む `gen`・`check`・`explain` が終了コード 2 で止まります。
- `--assembly`・`--root`・`--config`・`--verbose` とは同時に使えません。

### 設定ファイル `cdk-likec4.config.ts`

作業ディレクトリに `cdk-likec4.config.ts` を置くと、`gen`・`check`・`explain` が読みます（別の名前なら `--config` で指定）。
ID の付け替え（`rename`）、タイトル（`title`）と説明文（`describe`）、描く関係の確度（`relations.minConfidence`）を指定できます。

```ts
import { defineConfig } from "cdk-likec4";

export default defineConfig({
  rename: { ApiStack: "api", "ApiStack/Handler": "api.orderHandler" },
  title: { "api.orderHandler": "注文ハンドラ" },
  describe: { "api.orderHandler": "注文を受け付ける", api: "注文 API" },
  relations: { minConfidence: "medium" },
});
```

- `rename` のキーはスタックか要素の `cdkPath`、値は新しい ID です（要素なら `<module>.<id>` か `<id>`）。変わるのは ID だけで、construct の名前を変えても ID を保てます。
- `title`・`describe` のキーは rename した後の ID（`<module>` か `<module>.<要素>`。Service Catalog の製品テンプレートの箱とその中の要素は `<module>.<箱>`・`<module>.<箱>.<要素>`）です。LikeC4 の `extend` ではタイトルと説明文を変えられないので、ここで与えます。
  `describe` は要素の `description`（既定は親の construct path）を置き換えます。
- `relations.minConfidence`（`low`・`medium`・`high`、既定 `medium`）より確度の低い関係は `model.c4` に描きません。`explain <元> <先>` では理由とともに見られます。
- 何も指さないキー、知らないキー、まだ対応していないキー（`fold`・`kinds` など）があれば、終了コード 2 で止まります。何も指さないキーと知らないキーには近い候補を添えます。
- 設定ファイルは Node.js が型を取り除いて ES module として実行します。`cdk synth` が CDK アプリを実行するのと同じく、あなたの権限で動くコードです。
  CI で信頼できない PR に `check` を実行すると、その PR の設定ファイルも実行されます。
- 設定ファイルから import する作業ディレクトリの `.ts`（`node_modules` の外）も、その先も、package.json の `type` によらず同じく型を取り除いて ES module として読みます。
  CDK アプリの定数や環境の定義（`lib/constants.ts` など）を import するときは、そのファイルとその先に次の書き方があると読み込めず、終了コード 2 で止まります。
  - 拡張子のない相対 import（`./other`、ディレクトリの `./config`）と `.js` の相対 import。`./other.ts` のように `.ts` まで書きます。
  - 型だけのものを `type` なしで import すること（`import { StackProps } from "aws-cdk-lib"`）。`import type` か `import { type StackProps }` と書きます。
  - `enum`、値を持つ `namespace`、constructor の引数プロパティ（`constructor(private readonly name: string)`）。
  - `with { type: "json" }` のない JSON の import。
  - CommonJS の書き方（`require()`、`module.exports`、`export =`、`import x = require()`）と、読み込むときに評価される `__dirname`・`__filename`。関数の中で使うだけなら読めます。

  当たるときは、設定ファイルに値を直接書くか、使う値だけを上の書き方を避けたファイルに分けて、CDK アプリと設定ファイルの両方からそれを import してください。

詳しい規則は [docs/spec.md の 8 章](docs/spec.md#8-インターフェース) にあります。

### 他の形式に変換する

cdk-likec4 が出力するのは `model.c4` だけですが、LikeC4 の CLI を通せば他の形式に変換できます。
ワークスペース（例では `architecture/`）を渡すと、ビューごとに 1 ファイルを書きます。

```sh
npx likec4 gen mermaid  --outdir diagrams/mermaid  architecture   # .mmd
npx likec4 gen plantuml --outdir diagrams/plantuml architecture   # .puml
npx likec4 gen d2       --outdir diagrams/d2       architecture   # .d2
npx likec4 gen dot      --outdir diagrams/dot      architecture   # Graphviz の .dot
npx likec4 export drawio --outdir diagrams/drawio  architecture   # draw.io で編集できる .drawio
npx likec4 export png    --outdir diagrams/png     architecture   # PNG（jpg もある）
npx likec4 export json   --outfile diagrams/model.json architecture
```

- `gen` はワークスペース内のフォルダ構成を保つので、出力は `diagrams/mermaid/generated/index.mmd` のようになります。
- `export png` は Playwright の Chromium を使います。初回は `npx playwright install chromium` が必要です。
  この PNG には AWS アイコンが描かれません（アイコンの読み込み前に撮るため）。アイコン付きの図は `npx likec4 start architecture` の UI で見てください。
- `.drawio` には書き出した時刻が入るので、同じ `model.c4` からでも毎回差分が出ます。
- `npx likec4 export markdown architecture` は、ビューを Mermaid で埋め込んだ `architecture/README.md` を書きます。

likec4 1.61.1 で確かめたコマンドです。オプションの詳細は [LikeC4 の CLI のドキュメント](https://likec4.dev/tooling/cli/) を参照してください。

### 終了コード

| コード | 意味                                                                                                                                                                                    |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | 成功。`check` では生成結果と一致し、LikeC4 のエラーもない                                                                                                                               |
| 1      | `check` で、`model.c4` に差分がある・`model.c4` がない・LikeC4 のエラーがある                                                                                                           |
| 2      | 入力・引数・設定ファイルのエラー。対応していない `cdk.out`、`likec4` を読み込めない、`explain` の ID に一致するものがない、設定ファイルのキーが何も指さないなど。原因と直し方を表示する |

警告とエラーは stderr に出し、生成物には含めません。利用者のコードでは消せない警告は、種類ごとに件数だけの 1 行にまとめます。`--verbose` を付けると、まとめた警告も 1 件ずつ出します（生成物は同じ）。

## 生成される図

L2 construct（主リソースを持つ construct）が 1 つの要素になり、スタックごとに `module` の下に並びます。
IAM ロール、ロググループ、`Lambda::Permission` などの補助リソースは単独の要素にせず、それを使う要素に含めます。
CDK が自分のために足す Lambda（`logRetention`、`addEventNotification`、`AwsCustomResource`、`BucketDeployment`、`autoDeleteObjects` やクロスリージョン参照など aws-cdk-lib 自身の custom resource provider）は図に出しません。自分で `CustomResourceProvider` を作った場合は図に残ります。
`custom_resources.Provider` は framework の Lambda とステートマシンをまとめた1つの箱になり、そこから自分の onEvent・isComplete ハンドラへ `invokes` の矢印が出ます。
要素の kind は主リソースのサービスから決まります（Lambda → `function`、DynamoDB のテーブルと RDS のクラスタ・インスタンス → `database`、S3 のバケット → `bucket`、SQS のキュー → `queue`、SNS・EventBridge のバス → `topic`、API Gateway・AppSync → `api`、ECS Service → `service`、Step Functions → `workflow`、EventBridge（バス以外）・RDS のイベントサブスクリプション → `rule`、ELB → `loadbalancer`、CloudFront → `cdn`、ECS（Service 以外） → `ecs`、ECR → `registry`、KMS キー → `key`、CloudWatch の Alarm・Dashboard → `alarm`、VPC の部品・Route 53（Resolver を含む） → `network`、セキュリティグループ・WAF・GuardDuty・Security Hub・Lake Formation・Cognito・Secrets Manager・ACM → `security`、CloudWatch（Alarm・Dashboard 以外）・CloudWatch Logs・Synthetics・CloudTrail・Config・Chatbot・Systems Manager・Service Catalog・Backup → `management`、FSx・EFS → `filesystem`、Glue・Athena・OpenSearch Service・OpenSearch Serverless のコレクション・Kinesis・Firehose・MSK → `analytics`、Bedrock・Bedrock AgentCore・Kendra・SageMaker → `ai`、EC2 インスタンス・Auto Scaling グループ・EKS・Batch → `instance`、CodePipeline・CodeBuild・CodeCommit・CodeDeploy → `devtools`、CDK が足すハンドラとどの箱にも入らない CustomResource → `internal`、その他 → `resource`）。
要素のタイトルは construct path の最後の部分で、親のパスを説明文に出します。kind ごとに色と形が、関係の kind ごとにラベル（`reads`、`routes` など）・色・線種が付きます。

関係は次の 7 つから推論します。

| 根拠                 | 例                                                                                                                                            | 関係の kind                                                                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IAM ポリシー         | Lambda のロールにテーブルへの `dynamodb:PutItem`                                                                                              | `read` / `write` / `readwrite` / `publish` / `invoke` / `uses`                                                                                                                                                  |
| イベントソース       | EventSourceMapping、S3 通知、SNS サブスクリプション、EventBridge ルール                                                                       | `trigger`（イベントを出す側 → 受け取る側）                                                                                                                                                                      |
| 統合設定             | API Gateway の統合、CloudFront のオリジン、ALB・NLB のターゲットグループ                                                                      | `route`（リクエストを振り分ける側 → 振り分け先）                                                                                                                                                                |
| プロパティの参照     | Alarm の通知先と監視先、KMS キー、Web ACL、ログの書き込み先 bucket                                                                            | `trigger`（Alarm → 通知先）/ `monitor`（Alarm → `Dimensions` が指す監視先、Dashboard → グラフのメトリクスと Alarm）/ `uses`（使う側 → キー）/ `write`（ログを書く側 → bucket、CloudTrail → メトリクスフィルタ） |
| メトリクスの名前     | メトリクスフィルタが出すメトリクスを Alarm が見る                                                                                             | `publish`（メトリクスフィルタ → Alarm、確度 medium）                                                                                                                                                            |
| セキュリティグループ | Aurora の SG の ingress の source が ECS サービスの SG                                                                                        | `connect`（通信を許された側 → 許した側、確度 medium）                                                                                                                                                           |
| デプロイアクション   | CDK Pipelines の Stage のスタックを CloudFormation でデプロイするアクション、ECS・S3・CodeDeploy のデプロイアクション、CodeBuild のアクション | `deploy`（Pipeline → デプロイ先のスタック・サービス・bucket・Auto Scaling グループ）/ `uses`（Pipeline → CodeBuild）                                                                                            |

IAM の `Describe*`・`GetQueueUrl`・`GetQueueAttributes` はメタデータの取得なので read に数えません。書き込み用の grant は `write` に、KMS キーだけへの権限は `uses` になります。
プロパティの参照は、型ごとに「このプロパティは別のリソースを指す」と決めた表に載ったものだけを読みます。SSM パラメータの `Description` のような、表にないプロパティの `Ref` からは矢印を出しません。
EventBridge ルールの `EventPattern.source` が `aws.guardduty`・`aws.securityhub` なら、同じスタックに GuardDuty の Detector・Security Hub の Hub の箱がちょうど 1 つのときだけ、その箱 → ルールに `trigger` の矢印（確度 medium）を引きます。CloudTrail 経由の API 呼び出しだけを見るルールと、既定でないバスのルールには引きません。
セキュリティグループは、相手が別の SG のルールだけを読み、CIDR やプレフィックスリストのルールからは矢印を出しません。SG を使う要素が 1 つなら SG はその要素に畳まれているので、矢印は使う要素どうしを結びます。複数の要素が使う SG は畳まれずに盾のアイコンの箱で残り、矢印はその SG の箱に付きます。SG を使う各要素からは、その箱へ `uses` の矢印（確度 high）が出ます。
Auto Scaling グループの LaunchConfiguration・ScalingPolicy と、1 つのグループだけが使う LaunchTemplate はグループの箱に畳まれます。複数のグループが共有する LaunchTemplate は箱で残り、各グループから `uses` の矢印が出ます。EC2 のキーペアも、1 つのインスタンスかグループだけが使うならその箱に畳まれ、複数の要素が共有するなら箱で残って各要素から `uses` の矢印が出ます。
CloudFront の Function・OriginAccessControl・各種ポリシー・KeyGroup などと、WAF の IPSet・RegexPatternSet・RuleGroup は、1 つの Distribution・WebACL だけが使うならその箱に畳まれます。複数で共有するものは箱で残り、それぞれから `uses` の矢印が出ます。
API Gateway（REST・HTTP・WebSocket）と AppSync の Route・Integration・Stage・Authorizer・Resolver などの部品は、construct の中でなく横に L1 で並べても、必須の親 ID（`RestApiId`・`ApiId`）が指す API の箱に畳まれます。FSx の部品、Bedrock の AgentAlias・DataSource、Kendra の DataSource・Faq など、Cognito の UserPoolClient・UserPoolGroup・UserPoolDomain なども同じで、親 ID（`FileSystemId`・`AgentId`・`KnowledgeBaseId`・`IndexId`・`UserPoolId` など）が指す親の箱に入ります。

ビューはスタックごとの `index` に加えて、次の 3 つを該当する要素があるときだけ出します。どの要素と関係もモデルには残るので、手書きのビューから参照できます。

| ビュー       | 中身                                                                                                                                                                                                                                 | `index` から外す理由                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `internals`  | CDK が足すハンドラ（バケットの自動削除、`BucketDeployment`、クロスリージョン参照など）と、どの箱にも入らない CustomResource（kind `internal`）、`ServiceToken` が指すハンドラへの関係（via `service-token`）。スタックごとの枠で囲む | デプロイ時だけ動くもので、主経路を読むときには要らない         |
| `alarms`     | CloudWatch の Alarm・Dashboard と、その通知先（SNS トピックなど）・監視先・メトリクスを出すメトリクスフィルタとの関係                                                                                                                | Alarm は監視するリソースの数だけ増える                         |
| `encryption` | KMS キーと、キーへの関係（`uses`）とその使う側                                                                                                                                                                                       | 暗号鍵への依存は二次的な情報で、使う側の数だけ点線が増えるため |

スタックごとのビューでは、要素を construct ごとに LikeC4 の `group` の枠にまとめます。BLEA の ECS アプリなら `EcsApp`・`Datastore`・`Monitoring`・`Networking` の 4 つの枠に、サーバーレス API なら同じ名前の Lambda が `Api` の中の `LambdaNodejs` と `LambdaPython` の枠に分かれます。
枠はビューにだけ書くので、要素の ID は変わらず、手書きのビューや関係はそのまま使えます。要素が 1 つしかない construct には枠を作らず、スタック直下の要素はスタックの枠に直接置きます。枠が 1 つもできないスタックは、今までどおり module の箱で描きます。

CDK の図は矢印が 2〜3 段と浅く、箱が増えると横 1 行が伸びます。そこで各ビューの最後に `autoLayout TopBottom 90 50` を書き、行と箱の間隔を LikeC4 の既定（120px と 110px）より詰めます。矢印のある箱を矢印の段数で行に分け、最上行か最下行に 5 箱以上並ぶときは、その行の ID 順の後半を `rank sink`（最上行）か `rank source`（最下行）で反対の端に移し、2 行にします（例: トピックを指す 10 個のアラームは、トピックの上に 5 個、下に 5 個）。生成時にレイアウトは計算しません。LikeC4 1.61 のレイアウトは module の箱や枠の中の箱には `rank` を効かせないので、箱が移るのは `index`（スタックが 2 つ以上）・`alarms`・`encryption` のように箱が枠の外に並ぶビューです。

KMS キーの箱は、キーへの関係を `index` から外すと矢印のない孤立した箱になるので、箱ごと `index` から外します。Alarm からキーへの関係は `alarms` にだけ描きます。手書きのビューには `index`・`internals`・`alarms`・`encryption` の名前を使えません。

出力の例（API Gateway + Lambda + DynamoDB、抜粋）:

```text
// @generated by cdk-likec4. DO NOT EDIT.
model {
  ordersApi = module 'OrdersApi' {
    handler = function 'Handler' {
      #generated
      icon aws:lambda
      metadata {
        cdkPath 'OrdersApi/Handler'
        cfnTypes 'AWS::IAM::Policy, AWS::IAM::Role, AWS::Lambda::Function'
      }
    }
    orders = database 'Orders' { ... }

    api -[route]-> handler {
      metadata {
        via 'integration'
        confidence 'high'
        evidence 'ApiANY40671C4F: AWS::ApiGateway::Method'
        evidence 'ApiproxyANY4946669B: AWS::ApiGateway::Method'
      }
    }
    handlerErrors = alarm 'HandlerErrors' { ... }

    handler -[readwrite]-> orders {
      metadata {
        via 'iam'
        confidence 'high'
        evidence 'HandlerServiceRoleDefaultPolicyCBD0CC91: dynamodb:BatchGetItem, ...'
      }
    }
  }
}
views {
  view index of ordersApi {
    include *
    exclude ordersApi.* where kind is alarm
    exclude ordersApi.* where kind is key
    autoLayout TopBottom 90 50
  }

  view alarms of ordersApi {
    title 'Alarms'
    include ordersApi.* where kind is alarm
    include ordersApi.* -> * where source.kind is alarm
    include * -> ordersApi.* where target.kind is alarm
    autoLayout TopBottom 90 50
  }

  view encryption of ordersApi {
    title 'Encryption'
    include ordersApi.* where kind is key
    include * -> ordersApi.* where target.kind is key
    include ordersApi.* -> * where source.kind is key
    exclude * -> * where source.kind is alarm
    exclude * -> * where target.kind is alarm
    autoLayout TopBottom 90 50
  }
}
```

スタックが 2 つ以上なら、スタックごとの `module` に加えて、`Fn::ImportValue` と相手スタックの export を名前で照合した、スタックをまたぐ関係（`api.handler -[readwrite]-> data.orders`）も出します。
ビューは全体の `view index` とスタックごとの `view <module> of <module>` になり、`internals`・`alarms`・`encryption` は全スタックの分を 1 つにまとめます。照合できない import（同じ名前の export が複数ある、export が assembly にないなど）は警告して飛ばします。

Stage を含む `cdk.out` は、Stage を除いた construct path でスタックと要素をまとめます。`Dev/Api/Handler` と `Prod/Api/Handler` は、どちらも `api` module の要素 `handler`（`cdkPath 'Api/Handler'`）になります。
一部の Stage にしかない construct も載せます。Stage によって同じ construct の種別が変わる場合は終了コード 2 で止まります。

どの Stage のどのスタックに何があるかは、LikeC4 のデプロイモデル（`deployment`）に出します。
Stage ごとに `environment` のノードを 1 つ作り（ID は Stage の construct path、タイトルはその最後の部分）、その中にスタックごとの `cfnStack` のノードを置き、その Stage のスタックにある要素を `instanceOf` で並べます。
Stage の外のスタック（Stage のないアプリのスタックや、CDK Pipelines のパイプラインのスタック）は `default` の `environment` に入れます。
manifest がスタックのリージョンを書いていれば、`cfnStack` をそのリージョンの `region` ノードの下に置きます。環境に依存しないスタック（`unknown-region`）はリージョンを推測せず、`environment` の直下に置きます。
account は `cfnStack` の metadata に `************` とマスクして書き、manifest が `unknown-account` なら書きません。
`environment` ごとに `deployment view <ID>` を出します。LikeC4 は子が1つだけのノードの枠を描かないので、ビューは `environment`・`region`・`cfnStack` のノードをすべて名前で `include` します。Alarm とキーは、スタックごとのビューと同じくデプロイビューからも外します（`instanceOf` には残ります）。CDK の内部（kind `internal`）はデプロイモデルに置きません。

```text
deployment {
  prod = environment 'Prod' {
    apNortheast1 = region 'ap-northeast-1' {
      api = cfnStack 'Api' {
        metadata {
          cdkPath 'Prod/Api'
          stackName 'Prod-Api'
        }
        instanceOf api.handler
      }
    }
  }
}
```

`NestedStack` のリソースは親スタックの `module` に入れます。親が `Parameters` で渡す値と、親が `Fn::GetAtt` で読む `Outputs` をたどるので、親子や兄弟のネストしたスタックをまたぐ関係（`jobs -[trigger]-> workersWorker`）も出ます。

Service Catalog の製品（`CloudFormationProduct`）のテンプレートが `ProductStack` なら、そのリソースも製品を持つスタックの `module` の中の、`ProductStack` の名前の箱（kind `module`）に入れ、製品からその箱へ `deploy` の矢印を引きます。中の要素の ID は `<module>.<ProductStack>.<要素>` です。製品がポートフォリオに入っていれば（`PortfolioProductAssociation`）、製品 → ポートフォリオの `depends` の矢印も引きます。
`ProductStackHistory` の古いバージョン、`CloudFormationTemplate.fromAsset` のファイル、`fromUrl` の URL は中身を描けないので、バージョンごとに警告します。

要素の ID は、スタックからの construct path を lowerCamelCase にしたものです（`Artifacts/Bucket` → `artifactsBucket`）。
construct の名前を変えると ID も変わり、`check` が手書きファイルの参照切れとして知らせます。設定ファイルの `rename` で ID を指定することもできます。

12 桁の account ID は、`model.c4`・警告・エラーのどれでも `************` にマスクします。環境変数の値は出力しません。

## 今の制限

- `aws:cdk:path` metadata が必要です。`NestedStack` があれば、テンプレートの場所を示す `aws:asset:path` metadata も必要です。`cdk synth` はどちらも既定で付けます。コード内で `new App()` から synth する場合は context `aws:cdk:enable-path-metadata: true` と `aws:cdk:enable-asset-metadata: true` を渡してください。
- 出力は `model.c4` の 1 ファイルです。デプロイモデルもその中に書きます。
- `instanceOf` は `_` と数字で始まる ID（`_1abc`）を参照できないので、そのような要素はデプロイモデルに置かず、警告します。Stage の ID が既定のビューの名前（`index`・`alarms`・`encryption`、スタックが 2 つ以上なら module の ID）や別の Stage の ID と重なると、終了コード 2 で止まります。
- 同じ両端の関係を Stage ごとに推論すると、Stage の construct path 順で最初の Stage の関係を残します。根拠の logicalId が Stage 名を含む場合（`WorkerSqsEventSourceDevApiJobs...`）、その Stage 名が出ます。
- 要素には LikeC4 同梱の AWS アイコン（`icon aws:lambda` など）を付けます。セキュリティグループは AWS のアイコンが LikeC4 に同梱されていないため、盾のアイコン（`icon bootstrap:shield-lock`）にします。合うアイコンがない種別には付けません。アイコンは LikeC4 の UI（`likec4 start`）で描かれ、Graphviz の SVG には描かれません。
- 推論できない関係（IAM の `Resource: "*"`、スタック外の ARN や外部 URL など）は警告して飛ばします。CDK Pipelines（`pipelines.CodePipeline`）が自分で作るロールの警告は、パイプラインごとに件数だけの 1 行にまとめます。特定のリソースを指さない文（リソースタイプのないアクション `xray:PutTraceSegments` などへの `Resource: "*"` はどのロールでも、`key/*` のようにリソース名がワイルドカードの ARN は Lambda の `ServiceRole` などライブラリの construct が作るロールだけ）の警告と、AWS 管理キー（`alias/aws/*`、名前でも ARN でも）を指す参照の警告と、CDK の bootstrap スタックの asset bucket・ECR リポジトリ（`cdk-<qualifier>-assets-*`・`cdk-<qualifier>-container-assets-*`、qualifier は既定以外も）を指す IAM の警告も、それぞれ件数だけの 1 行にまとめます。IAM のグループ・ユーザー（人）と、スタックのどこからも参照されないロールにだけ付くポリシーは、図に出ない相手への権限なので警告しません。環境変数の参照から推論するのは Synthetics Canary の `RunConfig.EnvironmentVariables`（確度 medium）だけです。
- CodePipeline の CloudFormation デプロイアクションの `TemplatePath` が同じ cloud assembly のスタックのテンプレートを指すとき、Pipeline → そのスタックに `deploys` の矢印を出します（CDK Pipelines の Stage のスタックが、別のアカウントやリージョンでもつながります）。ECS（`ServiceName`）・S3（`BucketName`）のデプロイアクションはその先へ、CodeDeploy のデプロイアクションはデプロイグループの先の ECS サービスか Auto Scaling グループへ `deploys` を、CodeBuild のアクションはプロジェクトへ `uses` を出します。名前の文字列だけで指す先やタグで選ぶ先には矢印を出しません。パイプラインに畳まれたアーティファクト bucket・キーへの権限は、パイプラインへの逆向きの矢印になるので出しません。

今後の予定は [docs/spec.md のロードマップ](docs/spec.md#10-ロードマップ) にあります。仕様の詳細も同じ文書を参照してください。

## License

MIT — [LICENSE](LICENSE)。
