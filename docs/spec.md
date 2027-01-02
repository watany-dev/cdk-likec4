# cdk-likec4 仕様書とロードマップ

## 1. 概要

cdk-likec4(仮称)は、CDKアプリのcloud assemblyからLikeC4 DSLを生成し、インフラの変更と図を同じPRで同期させるCLIです。

対象は、CDKでAWSインフラを管理しながら、アーキテクチャ図を手作業で保守しているチームです。

**ゴール**

- CDKを唯一の正とし、図のモデル部分をすべて生成する
- 同じ入力から常に同じ出力を得る(バイト一致)。生成物はGitでレビューできる
- 人が書くのはビュー、説明文、外部システムと利用者だけにする
- CDKの記述言語(TypeScript、Pythonなど)に依存しない

**非ゴール**

- 図からCDKへの逆変換
- 独自のレンダラやレイアウトエンジン(LikeC4に任せる)
- デプロイ済みリソースとの差分(drift)検出
- Terraformなど他のIaCへの対応(v1.0まで)

## 2. 全体構成

処理は一方向の6段で、状態を持ちません。各段は純粋関数として実装し、I/OはLoaderとEmitterに限ります。

1. **Loader**: cloud assemblyを読む。既存の `cdk.out` を `node:fs` で読むだけで、synthは実行しない
2. **Extractor**: construct木とテンプレートを突き合わせ、中間モデル(IR)を作る
3. **Inference**: IRからリソース間の関係(エッジ)を推論する
4. **Mapper**: 設定ルールでIRを畳み、LikeC4の要素・関係・デプロイノードに写像する
5. **Emitter**: `.c4` ファイルを決定的な順序で出力する
6. **LikeC4**: 生成物と手書きファイルを読み、描画・エクスポートする(本ツールの範囲外)

当面は単一の npm パッケージ `cdk-likec4` で始め、下表の境界は `src/core/` と `src/cli/` のディレクトリで守ります。`hints` を足す P3 で、パッケージ分割を再検討します。

| 将来のパッケージ(当面はディレクトリ) | 役割                               | 主な依存                                             |
| ------------------------------------ | ---------------------------------- | ---------------------------------------------------- |
| `@cdk-likec4/core`                   | IR、推論、Mapper、Emitter。I/Oなし | なし                                                 |
| `cdk-likec4`                         | CLIとLoader                        | なし(`check` だけがpeerDependencyの `likec4` を使う) |
| `@cdk-likec4/hints`                  | CDK側のヒントAPI(任意導入)         | `constructs`                                         |

cdk-likec4はsynthを実行しません。利用者が `cdk synth` を先に回し、その `cdk.out` を `gen` と `check` に渡します。synthは任意のコマンドを動かし、lookupで資格情報やネットワークを使うことがあり、生成時にAWSとネットワークを使わない規則(9章)の外にあるためです。CDKの記述言語に依存しないことは、`cdk.out` だけを読むことで満たします。

## 3. 入力仕様

入力はcloud assembly(`cdk.out`)だけです。AWS認証もネットワークアクセスも不要で、CDKアプリのソースコードは読みません。

| ファイル          | 読む項目                                                                                  | 用途                             |
| ----------------- | ----------------------------------------------------------------------------------------- | -------------------------------- |
| `manifest.json`   | スタックのartifact、`environment`(account/region)、ネストしたassembly、pathごとのmetadata | StageとStackの列挙、ヒントの取得 |
| `tree.json`       | `id`、`path`、`children`、`attributes`、`constructInfo.fqn`                               | construct木と、L1/L2/L3の判別    |
| `*.template.json` | `Resources` の `Type`・`Properties`・`DependsOn`・`Metadata`、`Outputs` の `Export`       | リソースの実体と参照関係         |
| `*.assets.json`   | `files` の `source.path`・`packaging`                                                     | 製品テンプレートの特定           |

CloudFormationが同じに読む書き方は、同じ値として読む。

- `Fn::GetAtt` は配列でも文字列(`<論理ID>.<属性>`)でもよい。ネストしたスタックの `Outputs.<キー>` は、その出力だけを指し、ネストしたスタックは指さない。テンプレートがassemblyにないスタック(`TemplateURL` に外のURLを書いた `CfnStack` など)の出力は、そのスタックの要素を指す
- `Fn::Sub` は文字列でも、変数を持つ配列でもよい。`${...}` は変数の名前と丸ごと一致するときだけ変数の値になる(変数 `Queue` は `${Queue.Arn}` を置き換えない)。`${!...}` は文字のまま
- `Fn::If` は、値だけでなく配列の要素やオブジェクト(IAMの文、イベントのターゲットなど)を包んでいても、両方の枝を読む。どちらの枝を使うかはデプロイ時に決まるため。`AWS::NoValue` は値がないのと同じ
- `Resources` のないテンプレートは、リソースのない `module` になる。リソースのないスタックを、`analyticsReporting` を切って synth するとこの形になる

construct木のノードが持つ項目は、[toolkit-libの型定義](https://cdn.jsdelivr.net/npm/@aws-cdk/toolkit-lib@1.26.2/lib/api/tree.d.ts) で確認したものです。

**突き合わせの規則**

- テンプレートの各リソースは、`Metadata` の `aws:cdk:path` でconstruct木のノードに紐づける
- `aws:cdk:path` のないリソースは、`tree.json` のノードの `attributes` にある `aws:cdk:cloudformation:logicalId` で探す(`CfnInclude` のリソースや、`cfnOptions.metadata` を置き換えたL1はパスを持たない)。この属性はL1クラスの `inspect()` だけが書くので、カスタムリソースなどの素の `CfnResource` は持たない。`tree.json` に logicalId がない葉のノードは、CDK の `Stack.allocateLogicalId`(`makeUniqueId`)がスタック(ネストしたスタック、ProductStack を含む)からの construct ID の列に与える既定の logicalId でも探す。`tree.json` の logicalId を優先し、同じ既定の logicalId になる葉が2つ以上あればどれにも紐づけない。どちらにもなければ(`overrideLogicalId` した素の `CfnResource` など)エラーで停止し、有効化の方法を案内する
- Stageはネストしたcloud assemblyとして現れる。Stageがないアプリは `default` という1つのStageとして扱う
- `NestedStack` のテンプレートは、親テンプレートの `AWS::CloudFormation::Stack` の `Metadata` にある `aws:asset:path`(`aws:asset:property` が `TemplateURL`)で探す。ネストしたスタックのリソースは、`tree.json` のネストしたスタックのノード(`P/X`)の下にあり、そのスタックのリソースは親テンプレートの `P/X.NestedStack/X.NestedStackResource` にある。ネストしたスタックのノードは、fqnが `aws-cdk-lib.NestedStack` のノードと、兄弟の `X.NestedStack` の下に `X.NestedStackResource`(`tree.json` の `aws:cdk:cloudformation:type` が `AWS::CloudFormation::Stack`)を持つノード。jsiiのライブラリにある `NestedStack` のサブクラス(aws-eksの `KubectlProvider` など)は、`tree.json` でそのクラスのfqnになるため、後者で見つけるlogicalIdはテンプレートごとの名前空間なので、logicalIdからのパスの探索はテンプレートの範囲(ネストしたスタックの中に入らない部分木)に限る
- Service Catalog の `ProductStack` のテンプレートは、製品(`AWS::ServiceCatalog::CloudFormationProduct`)の `ProvisioningArtifactParameters[].Info.LoadTemplateFromURL`(文字列か `Fn::Sub`)にある asset hash(`.json` の前の64桁の16進)で探す。スタックのartifactの `dependencies` にある `cdk:asset-manifest` の `properties.file` を読み、`files[hash].source.path`(`packaging` が `file`)をテンプレートとする。そのリソースが `tree.json` の `aws-cdk-lib.aws_servicecatalog.ProductStack` のノードの配下のL1とちょうど一致する(各リソースが配下のconstruct pathにあり、そのノードにlogicalIdがあれば同じで、logicalIdを持つ配下のL1がすべてある)ときだけ、そのProductStackの今のテンプレートとみなす。`ProductStackHistory` の古いスナップショット、`CloudFormationTemplate.fromAsset` のファイル、`fromUrl` のURLはこれに当たらない。logicalIdからのパスの探索はProductStackの中にも入らない
- 未解決のTokenはテンプレート上で `Ref`、`Fn::GetAtt`、`Fn::ImportValue` などの組み込み関数になっている。これを参照として解析する
- `manifest.json` のスキーマバージョン(`version`)を検査し、メジャーが対応する版(15から55)でなければ警告する。最も古い対応版は、aws-cdk-lib 2.0.0 が書く15。次の2つで確かめた。(1) npmに公開された `@aws-cdk/cloud-assembly-schema` の各メジャーの最終版(2.0.0〜55.7.0)の `cloud-assembly.schema.json`・`assets.schema.json` で、読むフィールド(artifactの `type`・`displayName`・`environment`・`dependencies`・`properties` の `templateFile`・`stackName`・`directoryName`・`displayName`・`file`、asset manifestの `files[].source` の `path`・`packaging`)の定義が55と同じ。43以前は読まないartifact種別 `cdk:feature-flag-report` がないだけ。(2) aws-cdk-lib 2.0.0〜2.260.0(manifest 15〜54)でfixtureをsynthし、今の生成器に通した。synthできたfixture(2.170.0以降は全12件、それより前はAPIのあるものだけ)で読み込みは失敗せず、期待図との違いはaws-cdk-libが出すリソースの違い(`AWS::IAM::Policy`・`AWS::Logs::LogGroup`・`LaunchConfiguration` が増える、など)だけだった。aws-cdk-lib 2.210.0 以前のDynamoDBの `grant*` は、ポリシーの `Resource` に `{"Ref":"AWS::NoValue"}` を入れるので、関係を作れない参照の警告が1件増える(図は変わらない)。14以前はaws-cdk-libの安定版が書かない版なので対応しない。aws-cdk v1は対象外で、v1の後期(1.204.0は21)は15以上を書くため、この検査では見分けない。manifestの版はaws-cdk-libの版でなく、synthで解決された `@aws-cdk/cloud-assembly-schema` の `revision` で決まる。新しい版は、読むフィールドの定義を同じ方法で確かめてから加える

**PoCで確定した入力の形**(aws-cdk-lib 2.278.0、manifestスキーマ 55.0.0 の実物で確認)

- テンプレートの各リソースは `Metadata["aws:cdk:path"]` に、スタックのconstruct pathから始まるパスを持つ(例: `CdkLikec4Sample/Artifacts/Bucket/Resource`)
- CDK CLIの `cdk synth` は既定で `aws:cdk:path` を付ける。コード内で `new App()` を作ってsynthする場合は、context `aws:cdk:enable-path-metadata: true` を渡さないと付かない
- `manifest.json` のスタックは `type: aws:cloudformation:stack` のartifactで、`displayName` がスタックのconstruct path、`properties.templateFile` がテンプレートのファイル名。construct木は `type: cdk:tree` のartifactの `properties.file`(既定 `tree.json`)
- `tree.json` のノードは `id`、`path`(Appは空文字)、子のidをキーにした `children`、`constructInfo.fqn` を持つ。L1のノードは `attributes` に `aws:cdk:cloudformation:type` と `aws:cdk:cloudformation:logicalId` を持つ
- `*.metadata.json` は `aws:cdk:creationStack` に絶対パスを含むため読まない
- `manifest.json` の `version` は、synthで使われた `@aws-cdk/cloud-assembly-schema` の `revision` を `<revision>.0.0` にしたもの(`Manifest.version()`)。aws-cdk-lib 2.275.0 だけを入れたアプリは55.0.0を書く。GenUとBLEA(どちらもaws-cdk-lib 2.275.0)のassemblyは53.0.0を書いていた(#241。どちらも `gen`・`check` は成功した)
- 現在の実装は既存の `cdk.out` だけを `node:fs` で読む。ルートの `manifest.json` から、Stage(`cdk:cloud-assembly` の `properties.directoryName` にあるネストしたassembly、入れ子も含む)の `manifest.json`、各スタックのテンプレート、`NestedStack` のテンプレート、Service Catalog の製品が読むテンプレート(製品を持つスタックだけasset manifestを読む)をたどって読み、スタックごとに処理する(§6のスタック間の参照、§7の `model.c4` の形)。Stageごとのスタックは論理モデルで1つにまとめる(§5「論理要素の同一性」)。テンプレートを特定できない `NestedStack`(`aws:asset:path` がない)、パスを特定できないリソース、`tree.json` とテンプレートの不一致、Stageによって種別かアイコンが変わる要素は、原因と直し方を示して終了コード2で止める。manifestのメジャーバージョンが15から55の外なら警告する。製品のバージョンが読むテンプレートがassemblyのファイルでないか、ProductStackの今のテンプレートでなければ、製品のconstruct path(Stageを除く。Stageごとの同じ製品は1件にまとまる)とバージョン名(なければ位置)を示して、そのリソースを図に描かないことを警告する。`--out` に書き込めない場合も終了コード2で止める。`check` は同じ生成を行い、`--out` の `model.c4` とバイト単位で比べる。違うか存在しなければ最初に違う行番号と `gen` の実行例を示して1、`model.c4` を読めなければ2。一致したら `--out` の親ディレクトリ(§7の `architecture/`)をLikeC4のAPIでワークスペースとして読み、手書きファイルが消えたIDを参照しているなどエラーが1件でもあれば、`<ファイル>:<行>: <メッセージ>` を(ファイル, 行, メッセージ)の順に重複なく示して1、なければ0。各エラーは1行で、複数行のメッセージ(行はLikeC4と同じくCR・LF・CRLFで区切る)は空でない最初と最後の行を前後に空白を置いた `...` でつなぎ、メッセージ中のワークスペースの絶対パスは `--out` から作るパスに置き換える。LikeC4自身のコンソール出力は抑える。`likec4`(peerDependency)を読み込めなければ2。どの場合も何も書き込まない。警告とエラーはstderrに出す。`gen` と `check` は `--verbose` を受け付け、まとめの行(§6のCDK Pipelinesと、描く対象のない警告)が数えた警告を、今までの形で1件ずつ並べて出す。まとめの行も残し、全体を文字列順に並べる。`model.c4` は `--verbose` の有無で変わらない。12桁のaccount IDは、`model.c4`(ID、タイトル、`description`、`cdkPath`、根拠)と警告・エラーのどれでも `************` にマスクする

## 4. 中間モデル(IR)

IRは、出力形式に依存しない型付きグラフです。生成器の内部の型(`src/core/ir.ts`)で、ファイルには書き出しません。関係の根拠と確度は `model.c4` の関係のmetadataに出ます。cdk-likec4自身は `.c4` 以外のEmitterを持たず、Mermaidなど他の形式へは生成した `.c4` をLikeC4のCLIで変換します(READMEの「他の形式に変換する」)。

```ts
interface Model {
  nodes: Node[]; // 1スタック分。Stageは StackLayout.stagePath が持つ
}

interface Node {
  id: string; // construct path。例: 'Prod/ApiStack/Handler'
  parent?: string;
  level: "stack" | "construct" | "resource";
  fqn?: string; // constructInfo.fqn
  cfnType?: string; // 例: 'AWS::Lambda::Function'
  logicalId?: string;
  templateFile?: string; // リソースを宣言したテンプレート。NestedStackとProductStackは親と別のファイル
  namedByRef?: true; // 補助型でないリソースが Ref で名前を指すカスタムリソース(INV-39)
}

interface Edge {
  from: string; // 呼び出す側
  to: string; // 呼び出される側
  kind:
    | "invoke"
    | "read"
    | "write"
    | "readwrite"
    | "publish"
    | "trigger"
    | "route"
    | "connect"
    | "uses"
    | "monitor"
    | "deploy"
    | "hosts"
    | "depends";
  via:
    | "iam"
    | "event-source"
    | "integration"
    | "security-group"
    | "env"
    | "ref"
    | "metric"
    | "cache"
    | "pipeline"
    | "product"
    | "service-token"
    | "hint"; // CDK側ヒントAPI(8章)の予定。今は作らない
  confidence: "high" | "medium" | "low";
  evidence: string[]; // 根拠にしたlogicalIdやポリシー文
}

interface InferResult {
  edges: Edge[];
  warnings: string[];
  unlisted?: string[]; // どのスタックにも載らない警告。--verbose のときだけ1件ずつ出す
}
```

- Inferenceは `Model` を変えず、関係を `InferResult` で返す
- すべてのエッジは `evidence` を持つ。`explain` コマンドはこれを表示する
- IRは公開しないので凍結しない。予告なく変わる

## 5. マッピング仕様

L2/L3 constructを論理モデルの要素に、StageとStackをデプロイモデルのノードに写像し、`instanceOf` で結びます。LikeC4の [デプロイモデル](https://likec4.dev/dsl/deployment/model/) は論理モデルの関係を引き継ぐため、関係は論理モデルに1回書けば足ります。

| CDK                       | LikeC4 DSL                                                                   | 規則                                        |
| ------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- |
| Stage                     | デプロイノード(kind `environment`)                                           | Stageの外のスタックは `default` に入れる    |
| Stack                     | デプロイノード(kind `cfnStack`)と、論理モデルの最上位グループ(kind `module`) | regionは `region` ノード、accountはmetadata |
| L3・ユーザー定義construct | moduleのビューの枠(`group`)                                                  | 要素にしない。IDにも入らない(7章)           |
| L2 construct              | 論理モデルの葉要素                                                           | kindは主リソースの種別から決める            |
| L1(Cfn)リソース           | 親要素のmetadata                                                             | 既定では要素にしない                        |
| 推論した関係              | relationship(`-[kind]->`)                                                    | 論理モデル側にだけ出力する                  |
| Stage内の配置             | `instanceOf`                                                                 | Stackのデプロイノードの下に置く             |
| Tags、ヒント              | tag、metadata、link                                                          | 優先順位は ヒント > 設定 > 既定             |

**論理要素の同一性**

- 論理要素のIDは、construct pathからStageの部分を除いたもの。`Dev/ApiStack/Handler` と `Prod/ApiStack/Handler` は同じ要素 `apiStack.handler` になる
- Stageによって存在しないconstructは、論理モデルには載せ、そのStageのデプロイモデルには置かない
- 同じ論理要素の `cfnTypes` はStageの和集合。kindかアイコンがStageによって変わる場合はエラーで止める。`cdkPath` もStageを除いたパスにする
- 同じ両端の関係がStageごとにあれば、Stageのconstruct path順で最初のものを残す。両端がStageを除くと同じ要素になる関係は出さない
- `NestedStack` は親スタックの中のconstructとして扱い、そのリソースは親スタックの `module` に入る。ネストしたスタック自身の `AWS::CloudFormation::Stack` は要素にしない
- Service Catalog の `ProductStack` も、製品がその今のテンプレートを読むなら、製品を持つスタックの中のconstructとして扱い、そのリソースはそのスタックの `module` に入る。ただし `ProductStack` ごとに kind `module` の要素(以下、製品テンプレートの箱)を1つ置き、その配下の要素はその箱の中に入れる(7章)。製品からその箱へ `deploy` の関係を引き(6章「Service Catalog の製品とテンプレート」)、製品が配る中身を矢印1本で示すため。テンプレートはService Catalogが後で別の場所にデプロイするので、その `Outputs` の `Export` はexportとして数えない

**畳み込みの既定規則**

1. 主リソース(子IDが `Resource` または `Default` のL1)を持つconstructを葉要素にする。その配下のリソースはすべて葉要素に吸収する
2. 欠番。主リソースを持たないconstructを、葉要素を含むコンテナ要素にする案だった。要素のIDが変わって手書きの `extend` が壊れ、moduleのビューの `include *` は葉を描かなくなるので、代わりにmoduleのビューの枠でまとめる(7章)
3. 補助リソース(`AWS::IAM::*`、`AWS::Logs::LogGroup`、`AWS::Lambda::Permission`、`AWS::LakeFormation::PrincipalPermissions`、`AWS::LakeFormation::Permissions`、`AWS::LakeFormation::TagAssociation`、`AWS::OpenSearchServerless::AccessPolicy`、`AWS::OpenSearchServerless::SecurityPolicy`、`AWS::OpenSearchServerless::LifecyclePolicy`、`AWS::CDK::Metadata`、`Custom::*`、`AWS::CloudFormation::CustomResource`、Service Catalog の関連付け `AWS::ServiceCatalog::PortfolioProductAssociation`・`PortfolioPrincipalAssociation`・`TagOptionAssociation`)は単独では要素にしない。Lake FormationのPermissions・PrincipalPermissionsはIAMのポリシーと同じく「誰に何を許すか」の設定で、TagAssociationはLF-Tagを付けるだけなので、箱にしない。権限から関係も作らない。主体はIAMロールで、Lake Formationで読むにはそのロールのIAMポリシーも同じデータベース・テーブル・S3の場所(Glueのカタログ、`lakeformation:GetDataAccess`)を許す必要があり、関係はIAMの推論(6章)に任せるため。`AWS::LakeFormation::Resource`(データの場所の登録)・`DataLakeSettings`・`Tag`・`DataCellsFilter` は補助型にせず、kind `security` の要素のまま。OpenSearch ServerlessのAccessPolicy・SecurityPolicy・LifecyclePolicyは、コレクションの権限・暗号化・ネットワーク・保持期間の設定で、対象を `Policy` のJSON文字列の中の名前(`collection/<名前>`、`index/<名前>/*`)で指す。`Ref` でコレクションと結べず、残すと矢印のない箱になるので、箱にしない。名前にはワイルドカードも書け、1つのポリシーが複数のコレクションを対象にできるため、名前を照合してコレクションに畳むこともしない。AccessPolicyの `Principal` から関係も作らない。データを読み書きするには、そのロールのIAMポリシーもコレクションへの `aoss:APIAccessAll` を許す必要があり、関係はIAMの推論(6章)に任せるため。`AWS::OpenSearchServerless::Collection`・`CollectionGroup`・`Index`・`VpcEndpoint`・`SecurityConfig` は補助型にせず、要素のまま。CustomResourceは `resourceType` を付けると `Custom::*`、付けないと `AWS::CloudFormation::CustomResource` になるが、どちらも同じく隠す。`ServiceToken` は既定のビューでは推論の根拠にしないので、残すと矢印のない箱になるため。どの要素にも吸収されないものは、`internals` ビューにだけkind `internal` の要素として描く(下の「CDKの内部を描く規則」)。providerのLambdaや `custom_resources.Provider` の要素、利用者のハンドラは残る。ただし、補助型でないリソースがプロパティの中で `Ref` で指すカスタムリソースは、補助型でないリソースと同じく要素にする(INV-39)。カスタムリソースの `Ref` は物理IDで、ほかのリソースがそれを名前として使うなら、カスタムリソースは作ったもの(aws-eks v1の `Custom::AWSCDK-EKS-Cluster` が作るEKSクラスタなど)を表すため。`Ref` はネストしたスタックの `Parameters`・`Outputs` を通ってもよく、渡す値が `Fn::Join` などで包んでいてもたどる。`Fn::GetAtt` で属性を読むだけ(`CfnJson` の `Value`、`AwsCustomResource` の応答、`Custom::CrossRegionExportReader` の値など)、指すのが補助型か別のカスタムリソースだけ、別スタックからの `Fn::ImportValue` だけなら隠したまま。kindは `resource`、アイコンは `ICON_RULES` に型があれば付く(`Custom::AWSCDK-EKS-Cluster` はEKS)
4. 欠番。階層が `maxDepth` を超えたら親に畳む案だった。葉要素は入れ子にしないので、畳む階層がない
5. 畳んだリソースに付く関係は、吸収先の要素に付け替える。自分自身への関係は捨てる

**kindの既定対応**(設定で上書き可)

kind はサービス(`AWS::<サービス>::*`)ごとに1つ決め、サービスの中で kind が分かれるもの(ECS、EventBridge、CloudWatch、EC2、Auto Scaling)と、型を限って付ける kind(データを持つ型の形の `database`・`bucket`・`queue`、ビューを分ける `key`)だけを型ごとに決める。型の行はサービスの行より先に照合する。新しいサービスは表に1行足せばよい。表は `src/core/registry.ts` の `KIND_RULES`。

| CloudFormationの種別                                                                                                                                                                                   | kind           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| `AWS::Lambda::*`                                                                                                                                                                                       | `function`     |
| `AWS::DynamoDB::Table`・`GlobalTable`、`AWS::RDS::DBCluster`・`DBInstance`・`GlobalCluster`                                                                                                            | `database`     |
| `AWS::S3::Bucket`                                                                                                                                                                                      | `bucket`       |
| `AWS::SQS::Queue`                                                                                                                                                                                      | `queue`        |
| `AWS::SNS::*`、`AWS::Events::EventBus`                                                                                                                                                                 | `topic`        |
| `AWS::ApiGateway::*`、`AWS::ApiGatewayV2::*`、`AWS::AppSync::*`                                                                                                                                        | `api`          |
| `AWS::ECS::Service`                                                                                                                                                                                    | `service`      |
| `AWS::StepFunctions::*`                                                                                                                                                                                | `workflow`     |
| `AWS::Events::*`(EventBus以外)、`AWS::RDS::EventSubscription`                                                                                                                                          | `rule`         |
| `AWS::ElasticLoadBalancing::*`、`AWS::ElasticLoadBalancingV2::*`                                                                                                                                       | `loadbalancer` |
| `AWS::CloudFront::*`                                                                                                                                                                                   | `cdn`          |
| `AWS::ECS::*`(Service以外)                                                                                                                                                                             | `ecs`          |
| `AWS::ECR::*`                                                                                                                                                                                          | `registry`     |
| `AWS::KMS::Key`                                                                                                                                                                                        | `key`          |
| `AWS::CloudWatch::Alarm`、`CompositeAlarm`、`Dashboard`                                                                                                                                                | `alarm`        |
| `AWS::EC2::VPC`・`Subnet`・`NatGateway`・`InternetGateway`・`VPCEndpoint`、`AWS::Route53::*`、`AWS::Route53Resolver::*`                                                                                | `network`      |
| `AWS::EC2::SecurityGroup`、`AWS::WAFv2::*`、`AWS::GuardDuty::*`、`AWS::SecurityHub::*`、`AWS::LakeFormation::*`、`AWS::Cognito::*`、`AWS::SecretsManager::*`、`AWS::CertificateManager::*`             | `security`     |
| `AWS::CloudWatch::*`(Alarm・Dashboard以外)、`AWS::Logs::*`、`AWS::Synthetics::*`、`AWS::CloudTrail::*`、`AWS::Config::*`、`AWS::Chatbot::*`、`AWS::SSM::*`、`AWS::ServiceCatalog::*`、`AWS::Backup::*` | `management`   |
| `AWS::FSx::*`、`AWS::EFS::*`                                                                                                                                                                           | `filesystem`   |
| `AWS::Glue::*`、`AWS::Athena::*`、`AWS::OpenSearchService::*`、`AWS::OpenSearchServerless::Collection`、`AWS::Kinesis::*`、`AWS::KinesisFirehose::*`、`AWS::MSK::*`                                    | `analytics`    |
| `AWS::Bedrock::*`、`AWS::BedrockAgentCore::*`、`AWS::Kendra::*`、`AWS::SageMaker::*`                                                                                                                   | `ai`           |
| `AWS::EC2::Instance`、`AWS::AutoScaling::AutoScalingGroup`、`AWS::EKS::*`、`AWS::Batch::*`                                                                                                             | `instance`     |
| `AWS::CodePipeline::*`、`AWS::CodeBuild::*`、`AWS::CodeCommit::*`、`AWS::CodeDeploy::*`                                                                                                                | `devtools`     |
| その他(`AWS::RDS::DBSubnetGroup`・`DBProxy`・パラメータグループなどRDSの付属物、S3・SQSのバケット・キュー以外、表にないサービスを含む)                                                                 | `resource`     |

- C4の手書きモデルでよく使う `container`・`component`・`system`・`person` はkind名に使わない(手書きの `specification` と同じkindを宣言するとLikeC4が重複エラーにする)
- `network` 以降の kind は、AWS のサービス分類（ネットワーク、セキュリティ、管理とガバナンス、ストレージ、分析、機械学習、コンピュート）ごとに、既存の kind と同じ色を使う（`network`・`analytics` は `api`・`loadbalancer` と同じ indigo、`ai` は `database` と同じ blue で形は rectangle、`security` は `alarm` と同じ red、`management` は `key` と同じ slate、`filesystem` は `bucket` と同じ green で形は storage、`instance` は `function` と同じ amber、開発者ツールの `devtools` は `workflow` と同じ secondary）。LikeC4 のテーマで見分けられる色は8つで、すべて使っているため。`resource` の灰色は、対応していない種別だけに残す
- `AWS::EC2::*` は名前空間が広いため、VPCの部品・インスタンス・`SecurityGroup` だけを対応させる(`LaunchTemplate`・`KeyPair` はアイコン `aws:ec2` を持つが kind は `resource`)。`SecurityGroup` の箱は、付属物の畳み込みで使う要素に入らずに残った SG(共有された SG など)だけで、新しい色は使わず `security` の red にする。Auto Scaling は `AutoScalingGroup` だけで、`LaunchConfiguration`・`ScalingPolicy`・`LaunchTemplate` は付属物としてASGに畳む(「付属物の畳み込み」)。`KeyPair` も付属物として、使うインスタンスやASGに畳む
- RDSは名前空間全体でなく、データを持つ種別だけを `database` にする。`EventSubscription` を `database` にするとRDSのアイコンと合わせてDBが増えたように見えるため `rule` にする。DynamoDB の `Table`・`GlobalTable`、S3 の `Bucket`、SQS の `Queue` も同じ理由で型だけにする(ポリシーやアクセスポイントがテーブル・バケット・キューの形になるのを避ける)。KMS は `Key` だけを `key` にする。`key` の要素は `encryption` ビューに分かれるので、キーに畳まれずに残った `Alias`(読み込んだキーのエイリアスなど)まで `key` にすると、その箱が既定ビューから消えるパラメータグループなどの部品は、kind を付けるより親の要素に畳む方がよいので `resource` に残す
- アイコンを持つサービスのうち、データを持つ型と部品が同じ名前空間に混ざる ElastiCache・DocumentDB・Neptune・Redshift、合う分類の kind がない Application Auto Scaling・Amazon MQ・SES は、サービスの行を持たず `resource` になる
- Bedrock・AgentCore・Kendra・SageMaker は AWS のサービス分類で機械学習に入るため、`analytics` と分けて `ai` にする。Bedrock と AgentCore には同梱のアイコンがないので、対応していない種別との違いは kind の色で見分ける
- OpenSearch Serverless は `Collection` だけを `analytics` にする。`SecurityPolicy`・`AccessPolicy` などのポリシーの扱いはまだ決めておらず(issue #243)、`resource` のまま残す

**kindと関係の見た目**

- kindごとの色と形は `src/core/registry.ts` の `KIND_STYLES`、関係のkindごとのラベル・色・線種は同じファイルの `RELATION_STYLES` で決め、`model.c4` の `specification` に書く。要素と関係のブロックにはスタイルを書かない
- 色はおおむねAWSのカテゴリに合わせる(コンピュートはamber、データベースはblue、ストレージはgreen、連携はsecondary、ネットワークの入口はindigo、キーはslate、Alarmはred、その他はgray、CDKの内部の `internal` はほかのkindに使っていないmuted)。形はdatabaseがstorage、bucketがbucket、queueがqueue、ほかはrectangle
- 関係のラベルは `technology` で付ける(`reads`、`writes`、`reads/writes`、`invokes`、`routes`、`connects`、`triggers`、`publishes`、`uses`、`monitors`、`deploys`、`hosts`、`depends on`)。データの読み書きと呼び出し・振り分けは実線、イベント(`trigger`・`publish`)、セキュリティグループの許可(`connect`)、Alarm・Dashboardの監視(`monitor`、Alarmと同じred)、パイプラインのデプロイ(`deploy`、indigo)は破線、`uses`・`hosts`・`depends` は点線

**PoCで確定した畳み込みの挙動**

- 主リソースの子IDは、多くのL2で `Resource`。`Default` は `CfnResource` を直接使うconstruct(CustomResourceなど。CustomResourceは補助リソースなので要素にならない)、RDSの `SubnetGroup`、`VpnGateway` などが使う。ECSの `FargateService`/`Ec2Service` は子ID `Service` のL1を持つため規則1に当たらず、`Web/Service/Service` のような単独の葉要素になる
- 主リソースが補助リソースの場合(例: 単独の `Role`)、そのconstructは葉要素にしない
- fqnが `aws-cdk-lib.custom_resources.Provider` のconstructは、主リソースを持つconstructと同じく分割しない(表は `src/core/registry.ts` の `UNSPLIT_CONSTRUCT_FQNS`)。framework-onEvent・framework-isComplete・framework-onTimeoutのLambda、waiterのステートマシン、それらのロールをまとめて1つの葉要素にし、kindとアイコンは配下でパス順に最初の補助型でないリソース(実際はframeworkのLambda)から決める。frameworkのロールの `lambda:InvokeFunction` から、Providerの要素 → 利用者のonEvent・isCompleteハンドラの `invoke` が残る。配下が補助型だけなら葉要素にしない。fqnで照合するので、`Provider` を使わずに利用者が自作したproviderのconstructは分割される。`Provider` を継承したクラスはfqnを受け継ぐので畳まれる(INV-26)
- CDK Pipelines(fqnが `aws-cdk-lib.pipelines.CodePipeline` のconstruct)の子 `Assets` も、Providerと同じく分割しない(表は `src/core/registry.ts` の `UNSPLIT_CHILDREN`)。CDK PipelinesはアセットごとにCodeBuildのプロジェクト(`Assets/FileAsset1`〜、`Assets/DockerAsset1`〜)を足すので、分割すると箱の数がアセットの数に比例するため。FileAsset・DockerAssetのプロジェクトとそのロールをまとめて1つの葉要素 `Assets` にし、kindとアイコンは配下でパス順に最初の補助型でないリソース(CodeBuildのプロジェクト)から決める。Pipeline → 各プロジェクトの `uses` は Pipeline → `Assets` の1本になる。セルフミューテーションの `UpdatePipeline/SelfMutation` は利用者が図で確かめたいので、分割しないのは `Assets` だけにする。Synthのプロジェクトはもとから `Pipeline/Pipeline` の配下にあり、Pipelineの要素に入る。配下が補助型だけなら葉要素にしない(INV-54)
- 規則1の葉要素の外にある補助リソース以外のリソースは、それ自体を葉要素にし、配下のリソースを吸収する。葉要素は入れ子にしない
- 葉要素はスタックの `module` の直下に平らに並ぶ。`ProductStack` の中の葉要素だけは、製品テンプレートの箱の直下に並ぶ(7章)

**CDK内部リソースを隠す規則**

- CDKが自前のハンドラ用にスタック直下へ足すconstructの配下にあるリソースは、畳み込みと推論の前に取り除く。既定のビュー(moduleのビュー、`index`、`alarms`、`encryption`)には要素も関係も出さず、そこから警告も出さない。隠したものは `internals` ビューにだけ描く(下の「CDKの内部を描く規則」)。表は `src/core/registry.ts` の `INTERNAL_CONSTRUCT_RULES` で、construct IDの正規表現と、必要ならtree.jsonのfqnで照合する
  - `LogRetention<32桁の16進>` でfqnが `constructs.Construct` のもの(`logRetention` のLambda。利用者が `lambdaPurpose: "LogRetention"` で作る `SingletonFunction` はfqnが `aws-cdk-lib.aws_lambda.Function` なので隠さない)
  - `BucketNotificationsHandler<32桁の16進>` でfqnが `constructs.Construct` のもの(`addEventNotification` のLambda)
  - `AWS679f53fac002430cb0da5b7982bd2287`(`AwsCustomResource` のLambda)
  - `Custom::CDKBucketDeployment8693BB64968944B69AAFB0CC9EB8756C` で始まり、残りが英数字だけで、fqnが `aws-cdk-lib.aws_lambda.Function` のもの(`BucketDeployment` のシングルトンLambda。続く英数字は `memoryLimit`・`ephemeralStorageSize`・VPCごとの別のシングルトン)。uuidは `BucketDeployment` が固定で渡す値なので、利用者が `lambdaPurpose: "Custom::CDKBucketDeployment"` と別のuuidで作る `SingletonFunction` は隠さない。配備先バケットへの `readwrite` は配備時だけのデータの流れなので出さない
  - IDが `CustomResourceProvider` で終わり、fqnが `aws-cdk-lib.CustomResourceProviderBase` のもの。aws-cdk-libが自分で定義するprovider(`autoDeleteObjects`、VPCの `restrictDefaultSecurityGroup`、クロスリージョン参照、`Trigger`、`CfnJson`、OIDCプロバイダなど)はこのfqnになる。利用者が `CustomResourceProvider.getOrCreateProvider` で作るproviderはfqnが `aws-cdk-lib.CustomResourceProvider` なので隠さない
  - IDが `@aws-cdk--aws-eks.ClusterResourceProvider` でfqnが `aws-cdk-lib.NestedStack` のもの、IDが `@aws-cdk--aws-eks.KubectlProvider` でfqnが `aws-cdk-lib.aws_eks.KubectlProvider` のもの(aws-eks v1の `Cluster` がスタック直下に置く、ハンドラだけのネストしたスタック)。ネストしたスタックそのものが規則に合うので、そのテンプレートのリソース(中にさらにネストしたスタックがあればそのリソースも)をすべて取り除く。親がその `Parameters` に渡すロール・レイヤー・セキュリティグループは、隠したハンドラが使うものとして下の規則で数える(`kubectlLayer` に渡すレイヤーや `KubectlHandlerRole` は、使うのがハンドラだけなら取り除く)
- 照合するのはスタック(ネストしたスタックを含むテンプレートの根)の直下のconstructだけ。同じIDでも、ほかのconstructの下にあれば隠さない
- 隠したロールを `Roles` で指すか、`ManagedPolicyArns` で付けられたIAMポリシー(`AWS::IAM::Policy`・`AWS::IAM::ManagedPolicy`)のうち、付いた先がすべて隠したロールのものも取り除く(`addEventNotification` がバケットの下に置く `HandlerPolicy`、`AwsCustomResource` の `CustomResourcePolicy` など)。利用者のロールにも付いたポリシーは残す
- 利用者が作ったロールでも、`Role`・`RoleArn` で終わるプロパティでそれを使うリソースがすべて隠したリソースなら、そのロールもインラインポリシーごと取り除く(`AwsCustomResource` の `role`、`logRetentionRole`、`notificationsHandlerRole`)
- `Layers` でLambdaレイヤー(`AWS::Lambda::LayerVersion`)を読み込むリソースがすべて隠したリソースなら、そのレイヤーも取り除く(`BucketDeployment` が自分の下に置く `AwsCliLayer`)。利用者のLambdaも読み込むレイヤーは残す。設定が同じ `BucketDeployment` はハンドラを共有し、ハンドラは最初の1つの `AwsCliLayer` しか読み込まないので、fqnが `BucketDeployment`・`DeployTimeSubstitutedFile` のconstructの直下にある `AwsCliLayer` は、読み込むリソースがなくても取り除く
- `Role`・`RoleArn` と同じく、利用者が作ったセキュリティグループでも、どのプロパティであれそれを指すリソースがすべて隠したリソースなら取り除く(`BucketDeployment` の `securityGroups`)。ingressルールなど隠していないリソースが指すものは残す
- 利用者のリソースが隠したリソースを指す場合(隠したLambdaへの `grantInvoke`、EventBridgeルールのターゲット、隠したリソースだけを指すexportの `Fn::ImportValue` など)は、関係も警告も出さずにその値を捨てる。exportはimporterのStageでの解決の規則(Stageに同名があればそれ、なければassembly全体で1つ)で選んだものを見る。端点のほかの値は今までどおり解決し、スタック内の要素を指せば関係を作り、どれも解決しなければ警告する。NestedStackのParameters・Outputsを経由した参照も同じに捨てる
- `custom_resources.Provider` のLambdaは隠さず、Providerごと1つの要素に畳む(「PoCで確定した畳み込みの挙動」)
- パスはテンプレートの `aws:cdk:path` を使い、なければtree.jsonのlogicalIdか既定のlogicalIdから引く(要素への対応づけと同じ)
- 利用者が書いたリソースから隠したリソースへの関係(`Custom::S3BucketNotifications` の `ServiceToken` など)は、もともと推論の根拠にしない。`ServiceToken` の関係は `internals` ビューにだけ描く

**CDKの内部を描く規則**

「デプロイ時に何が動くか」(バケットの自動削除、`BucketDeployment`、クロスリージョン参照のハンドラ、`CustomResource` など)を確かめられるように、隠したものとどの要素にも吸収されないカスタムリソースを、kind `internal` の要素としてモデルに残す。CLIのフラグや設定はなく、いつも出す。導出は `src/core/internals.ts`。

- 上の規則で隠すconstruct(テンプレートの根の直下で `INTERNAL_CONSTRUCT_RULES` に合うもの。ハンドラだけのネストしたスタックなら、そのネストしたスタックのconstruct)のうち、隠したリソースを1つ以上持つものは、そのconstruct pathの要素1つになる。`cfnTypes` は配下の隠したリソースの型。規則に合うconstructの中に規則に合うconstructがあれば(ハンドラだけのネストしたスタックの中のLogRetentionなど)、外側の1つにまとめる。constructの外で隠したリソース(隠したロールだけに付いたポリシー、`AwsCliLayer`、隠したリソースだけが指すセキュリティグループ)は描かない
- どの要素にも吸収されないカスタムリソース(規則3)は、自身と祖先のconstruct pathのうち、ほかの要素のパスと同じでなく、ほかの要素のパスを配下に持たない最も外側のものの要素に入る。`BucketDeployment` なら `DeployWebsite`、`new CustomResource(stack, "Seed", ...)` なら `Seed` になる。同じパスに入るカスタムリソースは1つの要素を共有する。そうしたパスがない(カスタムリソースのパスの下に別の要素がある)ものは描かない
- アイコンは、`AWS::Lambda::Function` を持てばLambdaのもの、持たなければ型を辞書順に並べた最初のものから `ICON_RULES` で決まる。カスタムリソースだけの要素には、ふつう付かない
- カスタムリソースの `ServiceToken` が `Ref`・`Fn::GetAtt` で指すリソース(ネストしたスタックの `Parameters`・`Outputs` を通るものを含む)が別の要素に入るとき、カスタムリソースの要素 → その要素の関係を、kind `invoke`、via `service-token`、confidence `high`、evidence `<カスタムリソースのlogicalId>: <型>` で作る。どちらかの端が `internal` の要素のときだけ作り、`internal` でない要素どうしの関係は増やさない。IAM・セキュリティグループ・イベントソースの推論は、隠したリソースには行わない
- 推論は `internal` の要素を見ないので、ほかの要素・関係・警告は今までと同じ(INV-18)。`internal` の要素はStageの統合、account IDのマスク、IDの衝突検査を、普通の要素と同じに通る。Stageによって同じパスの要素のkindかアイコンが変わればエラーで止める
- `internal` の要素とそれを端点とする関係は、`internals` ビューにだけ出す(7章、INV-42)

**付属物の畳み込み**

construct の木で決めた要素のうち、単独では構成を説明しない付属物は、それを使う要素がちょうど1つなら、その要素に畳む。規則は `src/core/registry.ts` の `ATTACH_RULES`。

| 付属物(kind を決めた型)                                                                                                       | 所有者になれる型                                                                                                                | 使う要素                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AWS::EC2::SecurityGroup`                                                                                                     | すべて(使う要素が付属物なら、それが畳まれる先)                                                                                  | `SecurityGroups`・`SecurityGroupIds`・`VpcSecurityGroupIds`・`VPCSecurityGroups`・`GroupSet`・`Groups` で SG を指す要素                                                                                       |
| `AWS::ECS::TaskDefinition`                                                                                                    | `AWS::ECS::Service`                                                                                                             | `TaskDefinition`・`TaskDefinitionArn`(EventBridge の ECS ターゲットなど)でタスク定義を指す要素                                                                                                                |
| `AWS::SNS::Subscription`                                                                                                      | `AWS::SNS::Topic`                                                                                                               | Subscription の `TopicArn` が指す Topic                                                                                                                                                                       |
| `AWS::EC2::NetworkAcl`                                                                                                        | `AWS::EC2::VPC`                                                                                                                 | NetworkAcl の `VpcId` が指す VPC                                                                                                                                                                              |
| `AWS::EC2::VPCEndpoint`                                                                                                       | `AWS::EC2::VPC`                                                                                                                 | VPCEndpoint の `VpcId` が指す VPC                                                                                                                                                                             |
| `AWS::ApplicationAutoScaling::ScalableTarget`                                                                                 | `AWS::ECS::Service`、`AWS::DynamoDB::*`、`AWS::Lambda::*`、`AWS::RDS::*`                                                        | ScalableTarget の `ResourceId` が指す、所有者になれる型の要素(Cluster は数えない)                                                                                                                             |
| `AWS::WAFv2::WebACLAssociation`                                                                                               | すべて(使う要素が付属物なら、それが畳まれる先)                                                                                  | WebACLAssociation の `ResourceArn` が指す要素(ALB、API Gateway のステージなど)。`WebACLArn` の Web ACL は数えない                                                                                             |
| `AWS::KMS::Alias`                                                                                                             | `AWS::KMS::Key`                                                                                                                 | Alias の `TargetKeyId` が指す Key。`kms.Alias` を Key と別の construct に置いたとき(CodePipeline の cross-region support stack など)に、Alias が単独の箱にならないようにする                                  |
| `AWS::AutoScaling::LaunchConfiguration`                                                                                       | `AWS::AutoScaling::AutoScalingGroup`                                                                                            | `LaunchConfigurationName` で LaunchConfiguration を指す要素                                                                                                                                                   |
| `AWS::AutoScaling::ScalingPolicy`                                                                                             | `AWS::AutoScaling::AutoScalingGroup`                                                                                            | ScalingPolicy の `AutoScalingGroupName` が指す ASG                                                                                                                                                            |
| `AWS::EC2::LaunchTemplate`                                                                                                    | `AWS::AutoScaling::AutoScalingGroup`、`AWS::EC2::Instance`                                                                      | `LaunchTemplateId`・`LaunchTemplateName`・`Version` で LaunchTemplate を指す要素(ASG の `LaunchTemplate`、`MixedInstancesPolicy` の `LaunchTemplateSpecification` など)                                       |
| `AWS::EC2::KeyPair`                                                                                                           | `AWS::EC2::Instance`、`AWS::AutoScaling::AutoScalingGroup`、`AWS::AutoScaling::LaunchConfiguration`、`AWS::EC2::LaunchTemplate` | `KeyName`・`Ec2SshKey`(EKS の Nodegroup)・`Ec2KeyPair`(Batch の ComputeEnvironment)・`Ec2KeyName`(EMR の Cluster)・`KeyPair`(Image Builder の InfrastructureConfiguration)でキーペアを指す要素                |
| `AWS::RDS::DBClusterParameterGroup`・`AWS::RDS::DBParameterGroup`・`AWS::RDS::OptionGroup`                                    | `AWS::RDS::DBCluster`、`AWS::RDS::DBInstance`                                                                                   | `DBClusterParameterGroupName`・`DBParameterGroupName`・`DBInstanceParameterGroupName` でパラメータグループを、`OptionGroupName` でオプショングループを指す要素(INV-44)                                        |
| `AWS::Neptune::DBClusterParameterGroup`・`AWS::Neptune::DBParameterGroup`                                                     | `AWS::Neptune::DBCluster`、`AWS::Neptune::DBInstance`                                                                           | `DBClusterParameterGroupName`・`DBParameterGroupName`・`DBInstanceParameterGroupName` でパラメータグループを指す要素(INV-44)                                                                                  |
| `AWS::DocDB::DBClusterParameterGroup`                                                                                         | `AWS::DocDB::DBCluster`                                                                                                         | `DBClusterParameterGroupName` でパラメータグループを指す要素(INV-44)                                                                                                                                          |
| `AWS::CloudFront::Function`・`OriginAccessControl`・`ResponseHeadersPolicy`・`CachePolicy`・`OriginRequestPolicy`・`KeyGroup` | `AWS::CloudFront::Distribution`                                                                                                 | 順に `FunctionARN`・`OriginAccessControlId`・`ResponseHeadersPolicyId`・`CachePolicyId`・`OriginRequestPolicyId`・`TrustedKeyGroups` で指す要素(INV-44)                                                       |
| `AWS::CloudFront::KeyValueStore`                                                                                              | `AWS::CloudFront::Function`、`AWS::CloudFront::Distribution`                                                                    | `KeyValueStoreARN` で指す要素(INV-44)                                                                                                                                                                         |
| `AWS::CloudFront::PublicKey`                                                                                                  | `AWS::CloudFront::KeyGroup`、`AWS::CloudFront::Distribution`                                                                    | KeyGroup の `Items` と FieldLevelEncryptionProfile の `PublicKeyId` で指す要素(INV-44)                                                                                                                        |
| `AWS::WAFv2::IPSet`・`AWS::WAFv2::RegexPatternSet`                                                                            | `AWS::WAFv2::RuleGroup`、`AWS::WAFv2::WebACL`                                                                                   | WebACL・RuleGroup の `Rules` の中の文が `Arn` で指す要素(INV-44)                                                                                                                                              |
| `AWS::WAFv2::RuleGroup`                                                                                                       | `AWS::WAFv2::WebACL`                                                                                                            | WebACL の `Rules` の中の文が `Arn` で指す要素(INV-44)                                                                                                                                                         |
| `AWS::ElasticLoadBalancingV2::TargetGroup`                                                                                    | `AWS::ElasticLoadBalancingV2::LoadBalancer`                                                                                     | Listener・ListenerRule の `TargetGroupArn`(`ForwardConfig.TargetGroups` を含む)と、CodeDeploy の DeploymentGroup の `Name`(`TargetGroupPairInfoList`・`TargetGroupInfoList`)で TargetGroup を指す要素(INV-44) |

- 付属物を指す側のプロパティ(SG、TaskDefinition、LaunchConfiguration、LaunchTemplate、KeyPair、パラメータグループ、オプショングループ、CloudFront の設定)では、指す要素を型を問わずすべて数える。TargetGroup では、指すリソースが Listener か ListenerRule のときだけ数える(規則の `incomingFrom`)。CloudFront の PublicKey と WAF の設定も、`Items`・`Arn` というプロパティ名だけでは何を指すか決まらないので、上の表に書いた型のリソースが指すときだけ数える。ECS Service の `LoadBalancers[].TargetGroupArn` と ASG の `TargetGroupARNs` は、ターゲットが自分を登録する参照で、TargetGroup の持ち主を表さない。付属物から指す側のプロパティ(Subscription、NetworkAcl、VPCEndpoint、ScalableTarget、WebACLAssociation、Alias、ScalingPolicy)では、所有者になれる型の要素だけを数える
- プロパティ名は `Ref`・`Fn::GetAtt`・`Fn::Sub` のすぐ上の名前で見る(`NetworkConfiguration.AwsvpcConfiguration.SecurityGroups` は `SecurityGroups`)。`Fn::Join`・`Fn::If` などは、それを持つプロパティの名前を引き継ぐ。SG ingress・egress の `SourceSecurityGroupId` などは使う側に数えない
- ECS タスクを実行するターゲットの `EcsParameters`(EventBridge ルールの `Targets[]`、Scheduler のスケジュールの `Target`)では、`TaskDefinitionArn` 以外の参照(`NetworkConfiguration.AwsVpcConfiguration.SecurityGroups` など)はターゲットではなく実行するタスク定義の要素が使う、と数える。タスクの SG はタスクが通信に使うため。`TaskDefinitionArn` が指すタスク定義がちょうど1つでなければ(リテラルの ARN、`Fn::If` で2つを切り替えるなど)ターゲットを持つ要素が使う、と数える。`TaskDefinitionArn` 自身は今までどおりターゲットを持つ要素が使う
- 使う要素がちょうど1つで、それが所有者になれる型のときだけ畳む。0個か2個以上(SG の共有、サービスとスケジュール実行の両方が使うタスク定義など)なら要素のまま残す。使う要素が付属物で、それ自身も畳まれるなら、畳まれる先をたどった最後の要素に畳む(ASG が自分で作る SG は、使う要素の LaunchConfiguration・LaunchTemplate ごと ASG に入る)。たどる先が輪になる付属物は要素のまま残す。使う要素は畳まれた先の要素に置き換えて数え直し、畳まれる付属物が増えなくなるまで繰り返す(LaunchTemplate とそれを使うインスタンスの両方が指す SG は、使う要素が1つになるのでインスタンスに畳む)
- 判定はスタックごとに行う。他スタックが `Fn::ImportValue` で使っていても数えない。NestedStack を含むスタックでは、`Parameters`・`Outputs` を通る参照を、渡した値がちょうど1つの要素を指すときその要素への参照として数える(NestedStack を普通の construct にした図と同じにするため。INV-22)。Stage ごとのスタックも Stage ごとに判定し、同じ論理 module のスタックの間で判定を揃える(下の項目)
- 同じ論理 module のスタック(Stage ごとのスタックと、Stage の外の同じ名前のスタック)の間で、付属物の行き先が食い違えば、すべてのスタックで箱のまま残す。どのスタックでも同じ要素に畳まれるときだけ畳む。1つの Stage で持ち主が決まっても、別の Stage で決まらないなら、論理モデルの付属物の持ち主は確実に1つとは言えないため(issue #133、INV-50)。箱に残すと別の付属物の行き先が変わることがあるので、食い違いがなくなるまで繰り返し、そのあと、畳んでも行き先が揃う付属物は畳み直す(起動テンプレートだけが使う SG は、起動テンプレートを残せば全 Stage で起動テンプレートに畳む)。揃えるのは関係の推論の前なので、関係、`uses`、`explain` の行き先、デプロイモデルの `instanceOf` は、すべて揃えた後の要素で作る。Stage を除いた和集合の assembly と比べると、ある Stage でだけ使う要素がない付属物(Stage によって CodeDeploy の有無が違い、ECS Service がタスク定義を指さないなど)は、和集合では畳まれるがここでは箱になる
- INV-50 で箱に残した付属物は、各 Stage を単独で生成すると畳まれて ID を持たないことがある。その ID が、別の Stage にだけある construct の ID とぶつかれば、ほかの ID の衝突と同じく `gen` はエラーで止まる(issue #142)。衝突を避けるために付属物を畳む側には倒さない。Stage ごとに畳む先が違えば畳む先を1つに決められず、畳むかどうかが ID と `rename` で変わってしまうため。`rename` でどちらかに別の ID を付ければ通る
- ある Stage で付属物に畳まれるパスに、別の Stage で CDK の内部の要素(INV-42。どの要素にも入らないカスタムリソースなど)があるときも、付属物を箱に残す。同じパスに違う型の construct を置くのは Stage ごとに分岐するコードで、まれだが書ける。残した箱と内部の要素は kind が違うので、primary resource の型が Stage ごとに違うほかの construct と同じく `gen` はエラーで止まる(issue #143)。畳んだまま通すと、同じ construct path が内部の箱と吸収の両方に出る。どちらかの Stage で construct の ID を変えれば通る
- 畳んだ要素の吸収リソースは所有者の要素に移り、関係もそこに付け替わる。所有者の kind・icon は変えない
- `ApplicationLoadBalancedFargateService` では、タスク定義とサービスの SG がサービスの要素に入り、タスクロールの IAM 関係はサービスから出る
- 共有された付属物(規則に `drawUsers` を付けた SG・LaunchTemplate・EC2 KeyPair・ECS TaskDefinition・RDS と Neptune と DocumentDB のパラメータグループとオプショングループ・KMS Alias・CloudFront と WAF の設定)が要素のまま残るときは、`incoming` のプロパティで指す各要素(使う要素。畳まれていれば畳まれる先の要素)→ 付属物の要素へ、kind `uses`・via `ref`・確度 high の関係を出す(INV-35)。根拠は指したリソースの `<logicalId>: <CloudFormationの型>`(ECS ターゲットの SG なら、使う要素はタスク定義、根拠はターゲットを持つルール)。使う要素が1つで畳まれた付属物からは出さない。同じ向きに SG の規則の `connect` もあれば、確度の高い `uses` を残す。見せ方は使う要素の数や SG の規則の相手の数で切り替えない(SG を消して `connect` を使う要素に張り替える案は、相手と使う要素の掛け算で矢印が増えるため採らない)。要素の ID は畳み込みの前と同じ
  - SG の箱は kind `security`・アイコン `bootstrap:shield-lock` になり、「使う要素 -\[uses\]-> SG」と「相手 -\[connect\]-> SG」の2段で、誰が誰と通信できるかを読む
  - LaunchTemplate は ASG が自分で作るもの(feature flag `@aws-cdk/aws-autoscaling:generateLaunchTemplateInsteadOfLaunchConfig`)も利用者が作って渡すものも、LaunchConfiguration と同じく起動設定で、単独では構成を説明しないので、使う ASG・インスタンスが1つなら畳む。2つ以上の ASG が共有するものは要素のまま残し、`uses` で結ぶ(矢印がないと、どの ASG の起動設定か図から読めないため)。kind は `resource` のまま
  - KeyPair は、使うインスタンスが1つならそのインスタンスに畳む。LaunchTemplate か LaunchConfiguration が使うものは、それが畳まれる先の ASG に入る。複数の要素が共有するものは要素のまま残し、`uses` で結ぶ。所有者になれない EKS の Nodegroup・Batch・EMR・Image Builder のプロパティも読むのは、それらも使う要素に数え、共有されたキーペアをインスタンスに畳まないため。kind は `resource` のまま
  - TaskDefinition・パラメータグループ・Alias も、残ると何の設定かが図から読めない孤立した箱になるので結ぶ。Neptune の2つのインスタンスが共有するパラメータグループは各インスタンス → グループ、サービスとスケジュール実行の両方が使うタスク定義は各利用者 → タスク定義になる。Alias は `outgoing` の `TargetKeyId` で所有者を決めるので、向きは Alias → 指す Key の要素(所有者が畳まれていれば畳まれる先)、根拠は Alias の `<logicalId>: AWS::KMS::Alias`。Stage ごとに指す Key が違う Alias は INV-50 で箱に残り、各 Key へ1本ずつ引く(畳むと Stage によって畳む先が変わるため、畳まない)
- VPCEndpoint(Interface・Gateway とも)は、VPC の construct の外で作っても(`new ec2.InterfaceVpcEndpoint(this, id, { vpc })`)VPC に畳み、`vpc.addInterfaceEndpoint`・`addGatewayEndpoint` で中に作ったのと同じ図にする(issue #244)。中に作ったもの(BLEA の `Networking` など)は、もともと construct の木で VPC の要素に入っているため
  - construct が VPCEndpoint・SG・SG ingress・egress・補助型のほかのリソース(利用者が同じ construct に置いた Lambda など)を持つときは畳まない。そのリソースの箱が VPC の中に消えないようにするため。SG を許すのは、L2 が VPCEndpoint の construct の中に自分の SG を作るため。複数の VPCEndpoint だけが共有する SG も、使う要素が VPC の1つになるので VPC に畳む
  - `VpcId` を持つ型をすべて畳むのではなく、VPCEndpoint だけを足す。SG も `VpcId` を持つが、共有された SG は `uses` と `connect` で誰が誰と通信できるかを読む箱なので、VPC には畳まない。VPCEndpoint とほかの要素が共有する SG は箱のまま残り、VPC -\[uses\]-> SG を引く
  - どのサービスのエンドポイントがあるかは図に出ない。VPC の要素の `cfnTypes` に `AWS::EC2::VPCEndpoint` が残り、どの VPCEndpoint がどこに入ったかは `cdk-likec4 explain` で分かる
  - `VpcId` が他スタックの import やリテラルの ID なら、VPCEndpoint は箱のまま残る
- `ScheduledFargateTask` では、タスク定義はルールも使うので要素のまま残り、`securityGroups` で渡した SG はタスク定義の要素に入る(SG を渡さないときに CDK が作る SG は、もともとタスク定義の construct の下にあるので同じ要素に入る)。ルールの要素には入らない

**親 ID の参照で畳む部品**

API の Route・Integration・Stage のように、親リソースの ID を必須のプロパティで持つ部品は、construct の入れ子の外で作られても親の要素に畳む。CDK のコードを L1 で並べても L2 の中に作っても、同じ図にするため(issue #77)。規則は `src/core/registry.ts` の `PART_RULES` で、付属物の畳み込みの `outgoing` の規則として同じ仕組みで判定する(INV-40)。

| 親 ID のプロパティ        | 親の型                                                                        | 部品の型                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RestApiId`               | `AWS::ApiGateway::RestApi`                                                    | `Authorizer`・`Deployment`・`DocumentationPart`・`DocumentationVersion`・`GatewayResponse`・`Method`・`Model`・`RequestValidator`・`Resource`・`Stage`                                                                                                                                                                                                                                                                                                                    |
| `ApiId`                   | `AWS::ApiGatewayV2::Api`                                                      | `ApiGatewayManagedOverrides`・`Authorizer`・`Deployment`・`Integration`・`IntegrationResponse`・`Model`・`Route`・`RouteResponse`・`Stage`                                                                                                                                                                                                                                                                                                                                |
| `ApiId`                   | `AWS::AppSync::GraphQLApi`、`AWS::AppSync::Api`                               | `ApiCache`・`ApiKey`・`ChannelNamespace`・`DataSource`・`FunctionConfiguration`・`GraphQLSchema`・`Resolver`・`Type`                                                                                                                                                                                                                                                                                                                                                      |
| `FileSystemId`            | `AWS::FSx::FileSystem`                                                        | `ClusterPeer`・`DataRepositoryAssociation`・`StorageVirtualMachine`                                                                                                                                                                                                                                                                                                                                                                                                       |
| `StorageVirtualMachineId` | `AWS::FSx::StorageVirtualMachine`                                             | `StorageVirtualMachinePeer`・`Volume`(`OntapConfiguration` の中)                                                                                                                                                                                                                                                                                                                                                                                                          |
| `VolumeId`                | `AWS::FSx::Volume`、`AWS::FSx::FileSystem`(ルートボリュームの `RootVolumeId`) | `S3AccessPointAttachment`(`OntapConfiguration`・`OpenZFSConfiguration` の中)・`SnapmirrorRelationship`(`Destination` の中)・`Snapshot`                                                                                                                                                                                                                                                                                                                                    |
| `ParentVolumeId`          | `AWS::FSx::Volume`、`AWS::FSx::FileSystem`(ルートボリュームの `RootVolumeId`) | `Volume`(`OpenZFSConfiguration` の中)                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AgentId`                 | `AWS::Bedrock::Agent`                                                         | `AgentAlias`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `KnowledgeBaseId`         | `AWS::Bedrock::KnowledgeBase`                                                 | `DataSource`・`KnowledgeBasePolicy`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IndexId`                 | `AWS::Kendra::Index`                                                          | `DataSource`・`Faq`・`FeaturedResultsSet`・`QuerySuggestionsBlockList`・`Thesaurus`                                                                                                                                                                                                                                                                                                                                                                                       |
| `UserPoolId`              | `AWS::Cognito::UserPool`                                                      | `CIMDPolicy`・`LogDeliveryConfiguration`・`ManagedLoginBranding`・`Terms`・`UserPoolClient`・`UserPoolClientSessionConfigurationAttachment`・`UserPoolDomain`・`UserPoolGroup`・`UserPoolIdentityProvider`・`UserPoolRegionalConfigurationAttachment`・`UserPoolReplica`・`UserPoolResourceServer`・`UserPoolRiskConfigurationAttachment`・`UserPoolSessionConfigurationAttachment`・`UserPoolUICustomizationAttachment`・`UserPoolUser`・`UserPoolUserToGroupAttachment` |

- 表の部品の型は、親のサービスの型のうち CloudFormation が親 ID のプロパティを必須にしている型から、カスタムドメインへの対応づけ(`domainMappings`)を除いたものに一致する。aws-cdk-lib の L1 が constructor で必須を検査している型(FSx の `OntapConfiguration.VolumeId` のように、設定ブロックの中で必須のものを含む。Bedrock の Agent の `AgentKnowledgeBases[].KnowledgeBaseId` や Flow のノードのように、リストの要素の中でだけ必須のものは、親を1つに決めないので含まない)を unit test(`attach.test.ts` の `PART_RULES`)で両方向に照合するので、表の足し忘れも余計な型も検出する。部品の名前の文字列や construct ID では判定しない
- `domainMappings`(`ApiMapping`・`BasePathMapping`・`BasePathMappingV2`・`DomainNameApiAssociation`、カスタムドメインのルーティング規則 `RoutingRule`)はカスタムドメインと API の2つを結ぶので畳まない。ただし CDK はこれを Stage の construct の下に作るので(`WebSocketStage` の `domainMapping` など)、部品の要素がこれを持っていても畳む。リストの中に親 ID を持つ型(`UsagePlan` の `ApiStages`)も畳まない
- 部品の要素が同じサービスの部品の型・`domainMappings`・補助型のほかのリソース(利用者が同じ construct に置いた Lambda など)を持つときは畳まない。部品と一緒に箱が消えないようにするため
- 同じサービスの表の行は1つの規則として扱う。部品の要素は、サービスのどの行の親 ID のプロパティも数え、サービスのどの行の親の型にも畳む。FSx の Volume の construct が別の Volume の S3AccessPointAttachment も持つときは、指す親が2つになるので畳まない。StorageVirtualMachine の construct が Volume を持つときは、その Volume を指す S3AccessPointAttachment もその要素に畳む
- 部品の親がそれ自身部品として畳まれるとき(FSx の S3AccessPointAttachment → Volume → StorageVirtualMachine → FileSystem)は、畳まれた先の要素に畳む。BLEA の guest-fsxn-data-analytics-sample では、別の construct に置いた3つの部品がすべて FileSystem に入り、Glue Crawler の `read` は FileSystem を指す
- OpenZFS のルートボリュームは CloudFormation のリソースでなく FileSystem の属性(`Fn::GetAtt [Fs, RootVolumeId]`)なので、それを指す `ParentVolumeId`・`VolumeId` は FileSystem への参照として数える。子の Volume は `ParentVolumeId` で何段入れ子になっても、親をルートボリュームまでたどって FileSystem に畳む。その Snapshot・S3AccessPointAttachment も同じ。ONTAP の Volume を StorageVirtualMachine を越えて FileSystem に畳むのと同じ扱いで、Volume の木は1つの FileSystem の中の構造なので、深さで箱を残し分けない。途中の Volume が畳まれずに残るとき(親が他スタックの import など)は、その下の Volume はその箱に畳む
- 親 ID が他スタックの import やリテラルの ID なら畳まない。NestedStack の `Parameters`・`Outputs` を通る親 ID は、渡した値が指す親への参照として数える(aws-apigateway の README が勧める、Method を NestedStack に分ける構成)。親の型の要素がちょうど1つのときだけ畳む
- 親の API が、kind を別のリソースが決める要素(利用者の construct が `Resource` という ID の Lambda と API を持つなど)に入っているときは、外に置いた部品は畳まない。中に置いた部品は construct の木で畳まれるので、このときだけ置き場所で図が変わる
- 畳まれた部品の要素 ID は消え、部品から出ていた関係は親の要素から出る(Integration が指す Lambda への `route` は、もともと API から出ていて変わらない)
- ALB の TargetGroup とデータベースのパラメータグループ・オプショングループは親 ID を持たず、親の側から指されるので、この表でなく上の付属物の表で扱う(INV-44)

**持ち主が1つのときだけ畳む付属物(TargetGroup・パラメータグループ・オプショングループ・CloudFront と WAF の設定)**

TargetGroup、パラメータグループ・オプショングループ、CloudFront と WAF の設定は、1つを複数の親で共有できる。Blue/Green では、CodeDeploy や ECS が本番の向き先を2つの TargetGroup の間で入れ替える。パラメータグループ・オプショングループは複数のクラスタやインスタンスが、CloudFront のポリシーや WAF の IPSet は複数の Distribution や WebACL が使える。そこで、指す要素がちょうど1つで所有者になれる型のときだけ畳み、共有されていれば箱のまま残す(INV-44)。

- TargetGroup は、指す Listener・ListenerRule がすべて1つの LoadBalancer の要素にあり、入れ替えの設定が指さないときだけ、その LoadBalancer に畳む。Listener の `route` は LoadBalancer → TargetGroup の先(ECS Service など)へ付け替わり、L2 の `listener.addTargets` で TargetGroup を ALB の中に作ったときと同じ図になる。同じ向きに SG の規則の `connect` もあれば、優先する `route` を残す(関係の向きごとに1本)
- 入れ替えの設定は `registry.ts` の `TRAFFIC_SWAPS` で、CodeDeploy の DeploymentGroup の `LoadBalancerInfo` と、ECS Service の `LoadBalancers[]` のうち `AdvancedConfiguration.AlternateTargetGroupArn` を持つ項目の2つ。その項目では `TargetGroupArn` と `AlternateTargetGroupArn` の両方を数える。入れ替えの設定が指す TargetGroup は、Listener が今指している側も含めて箱のまま残す。片方だけを畳むと、対の片側だけが図から消えるため
- 2つ以上の LoadBalancer の Listener が指すもの、どの Listener も指さないもの(Listener を L1 で別の construct に置いたときを含む)も箱のまま残す
- 判定はスタックごとに行うが、この節の付属物に限り、ほかのスタックが `Fn::ImportValue` で指す参照も数える。数えるのは、入れ替えの設定と、規則が数えるプロパティ(TargetGroup なら Listener・ListenerRule の `TargetGroupArn`)。ほかのスタックの Listener やクラスタや DeploymentGroup が指すものは箱のまま残す。ほかのスタックの ECS Service が `TargetGroupArn` で登録するだけなら畳む。数える import は、INV-16 と同じく同名の export がちょうど1つに決まるもの(Stage の中を先に探す)だけで、同名の export が2つ以上あって何も指さない import は数えない
- Stage によって入れ替えの設定の有無が違う TargetGroup は、すべての Stage で箱のまま残す(INV-50)
- パラメータグループは、`DBClusterParameterGroupName`・`DBParameterGroupName`・`DBInstanceParameterGroupName` で指す DBCluster・DBInstance の要素がちょうど1つのとき、その要素に畳む。Aurora のクラスタとその中のインスタンスが同じグループを指すときは、インスタンスがクラスタの要素にあるので1つと数える。RDS・Neptune・DocumentDB で同じ。RDS の `OptionGroup` は `OptionGroupName` で指す要素で同じく数える
- 所有者になれるのは同じサービスのクラスタ・インスタンスだけ。DocumentDB のグループを Neptune のクラスタが指すような、サービスをまたぐ参照では畳まない。同じサービスのパラメータグループとオプショングループは1つの construct にあっても畳む
- CloudFront と WAF の設定は、指すプロパティが深い入れ子(`DistributionConfig.CacheBehaviors[]` や、`AndStatement`・`NotStatement` を重ねた WebACL の `Statement`)にある。パスの表は作らず、ほかの付属物と同じくすぐ上のプロパティ名で見るので、入れ子の深さによらない
- KeyValueStore → Function → Distribution、PublicKey → KeyGroup → Distribution、IPSet・RegexPatternSet → RuleGroup → WebACL は、途中の要素が畳まれるなら畳まれた先に入る。途中の要素が共有されて箱に残れば、その箱に入る。Distribution → WebACL は設定ではなく別のリソースへの関係なので畳まず、`uses` で結ぶ
- 2つ以上の Distribution・WebACL が指す設定は箱に残し、指す側から `uses` で結ぶ(INV-35)。設定の construct が、同じサービスのこの表の型と補助型のほかのリソース(IPSet を更新する Lambda など)を持つときも畳まない
- 畳んだ KeyValueStore や IPSet を更新する Lambda などの IAM の関係は、畳まれた先の Distribution・WebACL を指す
- fixture `cdn-waf` が、1つの Distribution・WebACL だけが使う設定と、2つが共有する ResponseHeadersPolicy・IPSet を持つ
- 名前の文字列(`TargetGroupName` のリテラルなど)や construct ID では判定しない。パラメータグループの名前をリテラルで書いたクラスタは数えない
- Neptune は aws-cdk-lib に L2 がない。`@aws-cdk/aws-neptune-alpha` の `DatabaseCluster` が書くテンプレート(クラスタの `DBClusterParameterGroupName`・インスタンスの `DBParameterGroupName` がグループを `Ref` で指す)と同じ形を、fixture `databases` が L1 で作る

**アイコンの既定対応**

- kindを決めたリソース(主リソース、なければ要素自身のリソース、Providerなら配下でパス順に最初の補助型でないリソース)のCloudFormation種別から、LikeC4同梱のAWSアイコン(`aws:` で始まるもの)を1つ選び、要素に `icon aws:<名前>` を出力する。`AWS::EC2::SecurityGroup` は LikeC4 に AWS のアイコンが同梱されていないため、同梱の Bootstrap の盾(`bootstrap:shield-lock`)を使う。`aws:` 以外のアイコンはこれだけ。表は `src/core/registry.ts` の `ICON_RULES` で、先に合った規則を使う。`KIND_RULES` と同じくサービスの行が中心だが、型の例外が kind と違う(EC2 の `LaunchTemplate`・`KeyPair` はアイコンだけ、RDS・S3・SQS はアイコンがサービス単位で kind は型単位)ため、2つの表は分けたままにする。アイコンを持つサービスに kind の行がないとテストが失敗する(上の `resource` に残すサービスを除く)
- 規則はおおむねサービスの名前空間単位(`AWS::Lambda::*` → `aws:lambda`)。`AWS::EC2::*` は名前空間が広いため、`VPC`・`Subnet`・`NatGateway`・`InternetGateway`(`aws:virtual-private-cloud`)、`VPCEndpoint`(`aws:private-link`)、`Instance`・`LaunchTemplate`・`KeyPair`(`aws:ec2`)だけを対応させる
- 合うアイコンがない種別(`AWS::Bedrock::*`・`AWS::BedrockAgentCore::*` など)の要素は `icon` 行を出さない。推測でアイコンを当てない
- 表のアイコンはすべて同梱パッケージ(`@likec4/icons`)にあることをunit testで、LikeC4のパーサが受け付けることをパーステストで確かめる
- アイコンはGraphvizのDOT/SVG(`diagram:export`)には描かれない。アイコン付きの図は `npm run diagram:png` でLikeC4のUIを描画して確かめる(`likec4 export png` はアイコンの読み込み前に撮るため使わない)

## 6. 関係推論

関係の向きは「呼び出す側 → 呼び出される側」に統一します。CloudFormationの参照(`Ref`)の向きは依存の向きであり、データの流れとは一致しないため、そのままは使いません。

| 根拠                     | 例                                                                       | 導く関係                        | 確度   |
| ------------------------ | ------------------------------------------------------------------------ | ------------------------------- | ------ |
| IAMポリシー              | Lambdaのロールに、テーブルARNへの `dynamodb:PutItem`                     | function -\[write\]-> database  | high   |
| リソースポリシー         | `AWS::Lambda::Permission` のPrincipalがAPI Gateway                       | api -\[invoke\]-> function      | high   |
| イベントソース           | EventSourceMapping、S3通知、SNSサブスクリプション、EventsルールのTargets | queue -\[trigger\]-> function   | high   |
| イベントパターン         | GuardDutyのDetectorと、`source` が `aws.guardduty` のEventsルール        | detector -\[trigger\]-> rule    | medium |
| 統合設定                 | API GatewayのIntegration、CloudFrontのOrigin、ALBのTargetGroup           | api -\[route\]-> function       | high   |
| プロパティの参照(表)     | Alarmの `AlarmActions`、テーブルの `KMSMasterKeyId`                      | alarm -\[trigger\]-> topic      | high   |
| セキュリティグループ     | Auroraのセキュリティグループのingressのsourceが、ECSサービスのSG         | service -\[connect\]-> database | medium |
| 共有された付属物         | 2つのEC2インスタンスが同じSGを `SecurityGroupIds` で指す                 | instance -\[uses\]-> sg         | high   |
| 環境変数の参照           | Canaryの環境変数がCloudFrontのドメイン名を参照                           | canary -\[uses\]-> cdn          | medium |
| 名前・ARNの文字列        | タスク実行ロールのポリシーがECRリポジトリのARNを文字列で書く             | 元の根拠の関係(IAM、表)         | medium |
| メトリクスの名前         | MetricFilterの出すメトリクスをAlarmが見る                                | resource -\[publish\]-> alarm   | medium |
| 表にない `Ref`・`GetAtt` | SSMパラメータの `Description` など                                       | depends                         | low    |
| ヒント                   | `Diagram.relate(a, b, 'calls')`                                          | 指定どおり                      | high   |

**IAMアクションの分類**

- read: `Get*`、`List*`、`Query`、`Scan`、`Receive*`
- write: `Put*`、`Update*`、`Delete*`、`Send*`
- publish: `Publish`、`PutEvents`
- invoke: `InvokeFunction`、`StartExecution`
- readとwriteの両方があれば `readwrite` にまとめる
- 1つの関係にinvokeがあれば `invoke`、なければpublishがあれば `publish` を優先する
- `*` と `<service>:*` はreadとwriteの両方として扱う
- ほかのワイルドカードは展開しない。アクション名(`:` の後ろ)を文字列として上の表のパターンに当てる。`s3:GetObject*` は `Get*` に前方一致するので `read` になり、`lambda:Invoke*`・`states:Start*`・`s3:G*` は完全一致の `InvokeFunction`・`StartExecution` にも前方一致のパターンにも当たらないので分類されない。表はサービスを区別しないため、ワイルドカードが含むアクションで分類すると `s3:Put*` が `PutEvents` に当たって誤ってpublishになる
- メタデータ取得の `Describe*`、`GetQueueUrl`、`GetQueueAttributes`、`GetBucketLocation` は、grantが書き込み権限にも付けるためどの分類にも数えない。`grantWriteData` は `write`、`grantSendMessages` は `write`、`s3:PutObject` と `s3:GetBucketLocation` だけの権限は `write`、KMSキーだけへの権限(`kms:Describe*` を含む)は `uses` になる
- どの分類にも当たらないアクション(`kms:Decrypt`、`dynamodb:BatchGetItem`、`s3:Abort*` など)はkindを決めないが、根拠には残す。当たらないアクションだけの関係は `uses` にする

**IAMポリシーからの推論(P0の実装)**

- 対象は `AWS::IAM::Policy`、`AWS::IAM::ManagedPolicy`(`Roles` か、ロールの `ManagedPolicyArns` で付いたもの)、`AWS::IAM::Role` の `Policies`(インラインポリシー)の `Effect: Allow` の文。`NotAction`・`NotResource` の文は警告して飛ばす
- `Effect: Deny` の文は読まず、警告もしない。関係はAllowの文が許す範囲を上から見積もったもので、実効権限ではない。IAMの評価では明示的なDenyが勝つが、同じポリシーのDenyだけを差し引いても、`Condition`(Allowの文の `Condition` も読まず、条件なしと同じに扱う)、permission boundary、SCP、リソースポリシーはテンプレートから評価できず、矢印が意図とも実効権限ともつかなくなるため。ワイルドカードのAllowからDenyを差し引いた残りの分類は、アクションの全一覧がないとオフラインで決められないことも理由。CDKの `grant*` はDenyの文を作らない
- 根拠は `<ポリシーのlogicalId>: <アクション>`。インラインポリシーは `<ロールのlogicalId>/<PolicyName>` を使う
- 呼び出す側は、ポリシーの `Roles` が参照するロールを、トップレベルのプロパティ名が `Role` または `RoleArn` で終わるプロパティ(Lambdaの `Role`、ECSタスク定義の `TaskRoleArn`・`ExecutionRoleArn` など)で参照するリソースの要素(API Gatewayの統合が引き受けるロール、`AWS::ApiGateway::Method` の `Integration.Credentials` と `AWS::ApiGatewayV2::Integration` の `CredentialsArn` も同じく数え、要素はAPIになる。`AWS::EC2::FlowLog` の `DeliverLogsPermissionArn` と、`AWS::Config::RemediationConfiguration` の `Parameters.AutomationAssumeRole.StaticValue.Values`(SSM Automationの修復が引き受けるロール)も数える。表は `src/core/infer-iam.ts` の `NESTED_ROLE_PROPERTIES`)。ECSでは関係の起点はタスク定義の要素で、タスク定義がサービスに畳まれていればサービスの要素になる。ロールとポリシーとロールを使うリソースは、同じスタックのどのテンプレート(NestedStackを含む)にあってもよい。該当がなければロールを吸収した要素、それもなければ警告する
- ただし、ポリシーが付く先(`Roles`・`Groups`・`Users`、ロール・グループ・ユーザーの `ManagedPolicyArns`)がすべて同じスタック(NestedStackを含む)のリソースで、IAMのグループ・ユーザーと、ポリシー(`AWS::IAM::Policy`・`ManagedPolicy`)以外のリソースからも出力(`Outputs`)からも参照されないロールだけなら、警告しない。グループ・ユーザーは人で、図に人は出ない。どこからも参照されないロールは、スタックの外のもの(スタックの外で起動するEC2インスタンスや、AssumeRoleする人)が使うので、図に欠けている関係はない。付く先がない、付く先に同じスタックのリソースを指さないもの(リテラルの名前、`Fn::ImportValue`、テンプレートの外から渡すパラメータ)がある、ロールをほかのリソースか出力が参照する(読まないプロパティで使っている、別のスタックに渡している)ポリシーは、今までどおり `IAM policy <logicalId>: no element in this stack uses its roles; ...` と警告する
- 呼び出される側は、Resourceの `Ref`・`Fn::GetAtt`・`Fn::Join`・`Fn::Sub` が指すlogicalIdを吸収した要素と、`Fn::ImportValue` が指す他スタックの要素(後述の解決の規則)、リテラルのARNが名前で指す要素(後述の「名前・ARNの文字列で指す参照」)。スタック外のARNは警告して飛ばす。警告は「スタックにあるリソースなら、`Ref`・`Fn::GetAtt`(CDKではconstructのARNの属性)からARNを組むか、名前をそのリソースに合わせる」と次の一手を添える。`Resource: "*"` の警告も「スタックにあるリソースのための文なら、`*` の代わりにそのリソースを書く」と添える
- `Fn::Join`・`Fn::Sub` で組んだARNは、そのARNが何のARNかを決める参照だけを呼び出される側とする。先頭が参照なら(`${Bucket.Arn}/${Fn}/*`)その参照だけ。`arn:` で始まるなら、アカウントの後の部分を Service Authorization Reference のARN形式に当て、形式の変数を丸ごと占める参照だけ(名前の後ろに続くワイルドカードと区切り(`/*`、`:*` など)は除いて比べる)。`${BucketName}/${ObjectName}` のように名前から始まる形式では、最初の変数だけを見る。合う形式がなければ、アカウントの後の部分にある参照すべて。オブジェクトのキーやロググループの名前の途中に別のリソースの名前を使っても、権限はそのリソースには及ばないため。途中の参照しか要素を指さないARNは、スタック外のARNと同じく警告する。ただし、呼び出す側自身の名前で組んだARN(自分のロググループなど)は警告しない
- 根拠は `<ポリシーのlogicalId>: <アクション, ...>` の形で、ポリシーごとに1件。アクションはコードポイント順に並べ、大文字小文字だけが違うアクション(`dynamodb:GetItem` と `dynamodb:getitem`)はIAMでは同じなので、コードポイント順で最初の表記を1つだけ残す。イベントソースの trigger の根拠に足すポーリングの許可も同じ
- CDK Pipelines(fqnが `aws-cdk-lib.pipelines.CodePipeline` のconstruct)が自分で作るロールの `DefaultPolicy` の警告は、1件ずつ出さずに CodePipeline ごとに1行 `CDK Pipelines <constructのパス>: IAM warnings on the roles it creates are not listed (<件数>); ...` にまとめる。これらはbootstrapロール、CodeStar接続、別リージョンのreplicationバケット、`Resource "*"` を指し、利用者のコードを変えても消えないため。関係の推論は変えないので図は同じになる
  - 対象のロールは、CodePipelineの下のconstruct pathとfqn(`aws-cdk-lib.aws_iam.Role`)で決める。表は `src/core/registry.ts` の `CDK_PIPELINES_ROLES` で、`Pipeline/Role`(CodePipelineのサービスロール)、`CodeBuildActionRole`、`UpdatePipeline/SelfMutation/Role`、`Assets/FileRole`・`Assets/DockerRole`、`Pipeline/Source/<アクション>/CodePipelineActionRole`(ソース接続などのアクションのロール)。ロール名やARNの文字列では判定しない
  - まとめるのは、パスが対象のロールの `DefaultPolicy/Resource` で、`Roles` が解決するロールがちょうど1つのポリシーだけ。利用者が `new iam.Policy` で対象のロールに付けたポリシー、利用者のロールにも付いたポリシー、利用者が渡したロール(`CodeBuildStep` の `role` など)、利用者が足したステージのアクションのロールの警告は今までどおり1件ずつ出す。各Stepが作るプロジェクトのロールは次項のライブラリのロールに当たり、特定のリソースを指さない文の警告は次項のまとめの行に入り、それ以外は1件ずつ出す
  - 利用者のコードが対象のロールに足す文(`codeBuildDefaults` などの `rolePolicy`、`addToRolePolicy`、`grant*`、`dockerCredentials`、利用者が渡す artifact バケットなど)は、CDK Pipelinesの文と同じ `DefaultPolicy` に入り、テンプレートからは見分けられない。その警告も件数に入るので、まとめの行でこれらに触れる
- 特定のリソースを指さない文の警告は、1件ずつ出さずに全体で1行 `IAM warnings on statements that name no specific resource are not listed (<件数>); ...` にまとめ、`--verbose` で1件ずつ出す。まとめるのは、(1) リソースタイプを持たないアクションだけの `Resource: "*"` の文(誰のロールでも。`*` 以外を書けないため)と、(2) ライブラリのconstructが作るロールと、ライブラリのconstructに渡したロールの、名前にワイルドカードのあるARNの文(利用者のコードを変えても消えないため)。どちらも図に欠けているものはない。それ以外の利用者のロールの (2) は今までどおり1件ずつ出す。関係の推論は変えないので図は同じになる
  - 「ライブラリのconstructが作るロール」は、fqnが `aws-cdk-lib.aws_iam.Role` のconstructで、その親のconstructのfqnがjsiiのクラス(`aws-cdk-lib.aws_lambda.Function`、`@aws-solutions-constructs/...` など)のもの。親が `constructs.Construct`(利用者の Construct クラスや CodePipeline のステージ・アクションの scope)、App、Stage、Stack、NestedStack、Service Catalog の ProductStack、`aws-cdk-lib.Resource`(利用者が L2 風の construct を書くときの基底クラス)、fqnなしなら利用者のロールとして扱う。「ライブラリのconstructに渡したロール」は、利用者のロール(fqnが `aws-cdk-lib.aws_iam.Role`)のうち、ライブラリのconstruct(親のfqnが上のjsiiのクラス)のL1が、IAMの推論と同じロールのプロパティ(`Role`・`RoleArn` で終わるプロパティと `NESTED_ROLE_PROPERTIES`)で指すもの(AgentCore の `Runtime` の `executionRole` が `AWS::BedrockAgentCore::Runtime` の `RoleArn` になる、`lambda.Function` の `role` など)。ライブラリのconstructは渡されたロールの `DefaultPolicy` に文を足す(`addToPrincipalPolicy`)ので、そのロールではその `DefaultPolicy` だけを対象にし、インラインポリシーは利用者が書くものとして1件ずつ出す。利用者が書いたL1(`new lambda.CfnFunction` など)が指すだけのロールは渡したロールに当たらない。ロールとポリシーは、そのテンプレートのリソースを `aws:cdk:path` の construct path で tree.json と突き合わせて決める。対象のポリシーは、ライブラリのconstructが作るロールのインラインポリシーと、対象のロール(かライブラリのconstruct)の子のポリシー(`DefaultPolicy`)で、`Roles` が解決するロールがすべて対象のロールのもの。利用者が `new iam.Role`・`new iam.Policy`・`new iam.ManagedPolicy` で書いたロールとポリシー、利用者のロールにも付いたポリシーの警告は今までどおり1件ずつ出す。ロール名やlogicalIdの文字列では判定しない
  - 「特定のリソースを指さない文」は次の2つ。(1) `Resource: "*"` で、アクションがすべて、AWSの Service Authorization Reference でリソースタイプを持たないもの(`xray:PutTraceSegments`、`ecr:GetAuthorizationToken`、`logs:CreateLogDelivery` など。ワイルドカードを含むアクションは当たらない)。(2) 文字列と擬似パラメータ(`AWS::Partition` など)だけで組んだARNで、そのサービスのARN形式のうち一致するすべてで、アカウントの後の最初の変数(`key/${KeyId}` の `KeyId`、`log-group:${LogGroupName}` の `LogGroupName`)にワイルドカード(`*`、`?`)があるもの(`key/*`、`log-group:/aws/lambda/*`)。`arn:aws:s3:::<bucket>/*` はバケットを名指すので当たらない。名前の後ろの修飾で別のリソースを指さないもの、ロググループの `:*`(そのストリーム)と Secrets Manager がシークレット名に付ける6文字の `-??????` は、ワイルドカードとして数えない(`log-group:/aws/lambda/<関数>:*` はそのロググループを名指す)。CloudFormationのパラメータやリソースを参照するARNも当たらない
  - リソースタイプを持たないアクションの一覧とARN形式は、`npm run iam-actions:update`(`scripts/update-iam-actions.ts`)が Service Authorization Reference の機械可読版(https://servicereference.us-east-1.amazonaws.com/)から `src/core/iam-actions.ts` に生成する。生成時(`gen`/`check`)にはネットワークを使わない。生成物は手編集しない
  - 利用者のコードが対象のロールに足す文(`addToRolePolicy`、渡したロールの `addToPolicy`、`CodeBuildStep` の `rolePolicyStatements`、`grant*`)は、ライブラリの文と同じ `DefaultPolicy` に入り、テンプレートからは見分けられない(文をどのconstructが足したかは、テンプレートにも tree.json にも残らない)。その警告も件数に入るので、まとめの行でこれらに触れる。また、利用者のクラスがライブラリのconstruct(`lambda.Function` など)を継承して自分の子にロールを作ると、tree.json のfqnが親クラスのものになるため、対象のロールとして扱う
  - CDK Pipelinesのまとめ(前項)に入る警告は、こちらには数えない
- CDK の bootstrap スタックが作る file asset の bucket `cdk-<qualifier>-assets-<account>-<region>`(その下のオブジェクトの `/...` も)と container asset の ECR リポジトリ `cdk-<qualifier>-container-assets-<account>-<region>` を指すARNは、アプリのスタックに置けないため関係を作らず、警告は1件ずつ出さずに全体で1行 `References to CDK bootstrap resources (cdk-<qualifier>-assets-*, cdk-<qualifier>-container-assets-*) are not listed (<件数>); ...` にまとめ、`--verbose` で1件ずつ出す(誰のロールでも)。判定は文字列と擬似パラメータだけで組んだARNの名前の形で行い、qualifier は `cdk bootstrap` の `Qualifier` パラメータが許す `[A-Za-z0-9_-]{1,10}` なら既定の `hnb659fds` に限らない。account は12桁か `AWS::AccountId`、region はリージョン名の形(先頭は英字2文字か、European Sovereign Cloud の `eusc`)か `AWS::Region`。manifest から qualifier を読まないのは、スタックの中にない名前だけがこの判定に届き、同じ形の名前は bootstrap のリソースのものだから。`cdk bootstrap --bootstrap-bucket-name` などで名前を変えた bucket・リポジトリは当てない。名前の形で見分けられず、見分けるには各スタックの asset manifest の `destinations`(`bucketName`・`repositoryName`、`${AWS::AccountId}` などのプレースホルダ付き)を読んでテンプレートの値と照合する必要がある。`repositoryName` は Docker のアセットを持つスタックにしか載らず、名前を指定した bucket は組織で共有する既存の bucket のこともあり、その許可の警告まで隠すおそれがあるため、今の警告のまま1件ずつ出す。bootstrap のロール(`cdk-<qualifier>-deploy-role-*` など)も当てない。CDK Pipelinesのまとめに入る警告は、こちらには数えない。関係の推論は変えないので図は同じになる

**イベントソースからの推論(P1の実装)**

- 関係はイベントを出す側の要素 → 受け取る側の要素を向き、kindは `trigger`、確度はhigh
- 端点は型ごとに次のプロパティの `Ref`・`Fn::GetAtt`・`Fn::Join`・`Fn::Sub` が指すlogicalIdを吸収した要素
  - `AWS::Lambda::EventSourceMapping`: `EventSourceArn` → `FunctionName`
  - `AWS::SNS::Subscription`: `TopicArn` → `Endpoint`。`Protocol` が `email`・`email-json`・`sms`・`http`・`https` なら Endpoint はふつう宛先のアドレスなので、スタック外でも警告しない。Endpoint がスタック内の要素を指せば(API Gateway のURLなど)関係を作る
  - `AWS::S3::Bucket`: バケット自身 → `NotificationConfiguration` の `LambdaFunctionConfigurations[].Function`・`QueueConfigurations[].Queue`・`TopicConfigurations[].Topic`
  - `Custom::S3BucketNotifications`(CDKの `addEventNotification`): `BucketName` → `NotificationConfiguration` の `LambdaFunctionArn`・`QueueArn`・`TopicArn`。`ServiceToken` のハンドラは端点にしない
  - `AWS::Events::Rule`: ルール自身 → `Targets[].Arn`。`DeadLetterConfig` と `RoleArn` は端点にしない
- 根拠は `<logicalId>: <CloudFormationの型>`。同じ両端の根拠は1本の関係にまとめる
- 端点がスタック外なら警告して飛ばす。警告には値を持つプロパティのパス(`Targets.Arn`、アラームの `OKActions` など)だけを、そのプロパティごとに1件出し、値(メールアドレスやARN)は出さない。宛先を書いていないバケットとルールは警告しない
- `AWS::Events::Rule` の `EventPattern.source` がAWSのサービスを指すときは、そのサービスのイベントを出す要素 → ルールの関係も作る。表は `src/core/infer-events.ts` の `EMITTER_TYPES_BY_SOURCE` で、`aws.guardduty` → `AWS::GuardDuty::Detector`、`aws.securityhub` → `AWS::SecurityHub::Hub` の2行。ルールと同じスタック(NestedStackを含む)で表の型のリソースが入る要素がちょうど1つで、ルール自身の要素でないときだけ、その要素 → ルールの要素を kind `trigger`、via `event-source` で結ぶ。テンプレートの参照でなく型の対応から決めるので、確度はmedium
  - `source` はリテラルの文字列(1つの文字列か、配列の要素)だけを読む。`prefix`・`anything-but` などの条件は読まない
  - 根拠は `<ルールのlogicalId>: AWS::Events::Rule` と、合ったリソースごとの `<logicalId>: <型> source <source>`。同じ両端の根拠は1本の関係にまとめて辞書順に並べる
  - `EventBusName` が既定のバス以外のルール(AWSのサービスのイベントは既定のバスにだけ届く。`EventBusName` は名前と ARN のどちらも受け付けるので、リテラルと擬似パラメータだけで書いた `default` と、同じく `arn:…:events:…:event-bus/default` のうち、ルールのスタックと同じ account・region のものだけを既定のバスとみなす。別の account・region の既定のバスには、スタックのDetectorやHubのイベントは直接届かない。ARN の account・region は、`AWS::AccountId`・`AWS::Region` ならスタックのものとみなし、リテラルなら manifest の `environment` の値と比べる。`environment` が `unknown-account`・`unknown-region` のスタックや、Service Catalog の製品のテンプレートでは、リテラルが同じ場所だと確かめられないので、既定のバスとみなさない)、`detail-type` がすべて `AWS API Call via CloudTrail` のルール(そのイベントはCloudTrailが出し、DetectorやHubは出さない)、表にない `source`(`aws.ec2`・`aws.health` など)、表の型の要素が0か2つ以上のときは、関係も警告も作らない
  - `aws.config` は表に載せない。Configのルールはふつうスタックに複数あり、1つに絞るには `detail-type` や `configRuleName` の名前の照合が要るため。別のスタックで有効にしたDetectorやHubも数えない
- EventSourceMappingは、受け取る関数のロールでイベントソースを読みに行く(ポーリング)。そのためのIAMの許可は、関数 → イベントソースの関係にせず、trigger の根拠に `<ポリシーのlogicalId>: <アクション, ...>` として足す。表は `src/core/infer-iam.ts` の `POLLERS` で、イベントソースの方式(CloudFormationの型)ごとに、ソースと受け取る側のプロパティ、ポーリングが使うアクション(SQSの `ReceiveMessage`・`DeleteMessage`・`ChangeMessageVisibility`・`GetQueueAttributes`・`GetQueueUrl`、DynamoDB Streamsの `DescribeStream`・`GetRecords`・`GetShardIterator`・`ListStreams`、Kinesisの `DescribeStream`・`DescribeStreamConsumer`・`DescribeStreamSummary`・`GetRecords`・`GetShardIterator`・`ListShards`・`ListStreams`・`SubscribeToShard`)を持つ
  - 吸収するのは、文の `Resource` がマッピングの `EventSourceArn` と同じlogicalId(または import)を指し、principal がマッピングの `FunctionName` の要素であるアクションだけ。アクション名は大文字小文字を区別せずに完全一致で比べ、`sqs:*` や `sqs:Receive*` のようなワイルドカードは吸収しない
  - 残ったアクション(同じキューへの `SendMessage` など)があれば、残りだけで kind を決めた IAM の関係を今までどおり出す。マッピングのない principal の許可は吸収しない

**統合設定からの推論(P1の実装)**

- 関係はリクエストを振り分ける側の要素 → 振り分け先の要素を向き、kindは `route`、確度はhigh
- 端点の読み方、根拠の形、両端ごとのまとめ方、スタック外の端点の警告はイベントソースと同じ。端点は型ごとに次のとおり
  - `AWS::ApiGateway::Method`: `RestApiId` → `Integration.Uri`。Uriが `AWS::` の疑似パラメータ以外を参照しなければ(`AwsIntegration`、`StepFunctionsRestApi`)、`Integration.RequestTemplates` が参照するリソース。どちらも参照しなければ `Integration.Uri`
  - `AWS::ApiGatewayV2::Integration`: `ApiId` → `IntegrationUri`・`RequestParameters`(`IntegrationSubtype` のある統合はキューやステートマシンを `RequestParameters` に書く)
  - `AWS::CloudFront::Distribution`: ディストリビューション自身 → `DistributionConfig.Origins[].DomainName`
  - `AWS::ElasticLoadBalancingV2::Listener`: `LoadBalancerArn` → `DefaultActions[]` の `TargetGroupArn`・`ForwardConfig.TargetGroups[].TargetGroupArn`
  - `AWS::ElasticLoadBalancingV2::ListenerRule`: `ListenerArn` → `Actions[]` の同じ2か所
  - `AWS::ElasticLoadBalancingV2::TargetGroup`: ターゲットグループ自身 → `Targets[].Id`
  - `AWS::ECS::Service`: `LoadBalancers[].TargetGroupArn` → サービス自身
  - `AWS::AutoScaling::AutoScalingGroup`: `TargetGroupARNs` → Auto Scalingグループ自身
- ELBv2の3つの型はALBとNLBのどちらにも当てはまる
- ロードバランサ → ターゲットグループ → サービスの2段は、ターゲットグループがロードバランサの要素に吸収されていれば(`ApplicationLoadBalancedFargateService` など)1本の関係になる
- MOCKのように振り分け先を書いていない統合は警告しない。組み込み関数のないHTTPのURL(`Integration.Uri`、`IntegrationUri`)や、IPアドレスのターゲットはスタック外として警告する
- 1つの端点に複数の値があり、一部だけがスタック内なら、スタック内の値への関係だけを作り、警告しない(イベントソースと同じ。例外はBedrock Agentの `ActionGroups` で、次の節の `invoke` を参照)

**プロパティの参照からの推論(P1の実装)**

- 型ごとに「このプロパティは別のリソースを指す」と決めた表(`src/core/infer-refs.ts` の `REFS`)に載ったプロパティだけを読む。表にないプロパティの参照(SSMパラメータの `Description` など)からは関係を作らない。セキュリティグループの参照は次の規則で読む
- via は `ref`、確度はhigh。kindと向きは表の行ごとに次のとおり。端点の読み方、根拠の形(`<logicalId>: <CloudFormationの型>`)、両端ごとのまとめ方、スタック外の端点の警告はイベントソースと同じで、警告の主語は `Reference`
  - `trigger`(状態の変化を知らせる側 → 受け取る側): `AWS::CloudWatch::Alarm`・`CompositeAlarm` 自身 → `AlarmActions`・`OKActions`・`InsufficientDataActions`。`AWS::RDS::EventSubscription` 自身 → `SnsTopicArn`。`AWS::Chatbot::SlackChannelConfiguration`・`MicrosoftTeamsChannelConfiguration` の `SnsTopicArns` → 自身。`AWS::Config::RemediationConfiguration` の `ConfigRuleName` → 自身(ルールが非準拠を見つけると修復が動く)
  - `monitor`(監視する側 → 監視先): `AWS::CloudWatch::Alarm` 自身 → `Dimensions[].Value`・`Metrics[].MetricStat.Metric.Dimensions[].Value`(メトリクス数式のAlarmは、式が読む各メトリクスのリソース)。Dimensionsの値はリソースを指さないリテラル(API Gatewayの `ApiName` など)が多いため、要素を指さない値(リテラル、疑似パラメータ、要素にならないリソース、解決しないimport)からは関係も警告も作らない。Dimensionsを持たないAlarmは監視先の矢印を持たない。`AWS::CloudWatch::Dashboard` 自身 → `DashboardBody`(グラフのメトリクスのリソースと、Alarmのウィジェットが指すAlarm)。`DashboardBody` はJSONの文字列で、CDKはリソースを指す部分を `Fn::Join` の部品(`Ref`・`Fn::GetAtt`・`Fn::ImportValue`)にするので、JSONとしては読まずに部品ごとに参照を拾い、同じ要素への参照は1本にまとめる(同じDashboardの同じ監視先への関係は、メトリクスの数によらず1本)。リージョンなどの疑似パラメータとリテラルからは、Alarmの `Dimensions` と同じく関係も警告も作らない。別のスタックの要素は `Fn::ImportValue` を通じてAlarmの監視先と同じ規則で解決する(#107)
  - `uses`(使う側 → KMSキーやWeb ACL): リソース自身 → CloudTrailの `KMSKeyId`、DynamoDBの `SSESpecification.KMSMasterKeyId`、S3の `BucketEncryption` の `KMSMasterKeyID`、SQS・SNSの `KmsMasterKeyId`、RDSの `KmsKeyId`・`PerformanceInsightsKmsKeyId`(DBInstanceは `PerformanceInsightsKMSKeyId`)、Lambdaの `KmsKeyArn`、Secrets Manager・EFSの `KmsKeyId`、Kinesisの `StreamEncryption.KeyId`、ECRの `EncryptionConfiguration.KmsKey`、Step Functionsの `EncryptionConfiguration.KmsKeyId`、FSxの `KmsKeyId`、Athenaのワークグループの `WorkGroupConfiguration.ResultConfiguration.EncryptionConfiguration.KmsKey`、CloudFrontの `DistributionConfig.WebACLId`・`DistributionConfig.ViewerCertificate.AcmCertificateArn`(ACM証明書)、RDSの `MasterUserSecret.KmsKeyId`、`AWS::ApiGateway::Authorizer` の `ProviderARNs`(Cognitoユーザープール。AuthorizerはAPIの部品なので、使う側はAPI)、`AWS::AppSync::Api` の `EventConfig.AuthProviders[].CognitoConfig.UserPoolId`(AppSync EventsのAPIが認可に使うCognitoユーザープール)、`AWS::Kendra::Index` の `UserTokenConfigurations[].JwtTokenTypeConfiguration.URL`(トークンを検証するユーザープール。CDKは `Fn::GetAtt` の `ProviderURL` で書く)、RDSの `MasterUsername`・`MasterUserPassword`(CDKが `{{resolve:secretsmanager:...}}` で指すSecret。リテラルのユーザー名や要素を指さない値からは関係も警告も作らない)、`AWS::CodeDeploy::DeploymentGroup` の `LoadBalancerInfo` の `TargetGroupPairInfoList[].TargetGroups[].Name`・`TargetGroupInfoList[].Name`(切り替えるターゲットグループ)。`AWS::SSM::Parameter` 自身 → `Value`(パラメータが名前やARNを配る先。値は任意の文字列なので、リテラルや要素を指さない値からは関係も警告も作らない)。`AWS::WAFv2::WebACLAssociation` の `ResourceArn` → `WebACLArn`。FSxの部品は載っている先を使う側として、`StorageVirtualMachine` 自身 → `FileSystemId`、`Volume` 自身 → `OntapConfiguration.StorageVirtualMachineId`、`S3AccessPointAttachment` 自身 → `OntapConfiguration.VolumeId`・`OpenZFSConfiguration.VolumeId`(ONTAPではS3アクセスポイント → ボリューム → SVM → ファイルシステムの1本の鎖になる。OpenZFSはSVMを持たず、アクセスポイント → ボリュームまで)
  - `invoke`(呼ぶ側 → 呼ばれる側): `AWS::Bedrock::Agent` 自身 → `ActionGroups[].ActionGroupExecutor.Lambda`(アクショングループを実行するLambda)・`CustomOrchestration.Executor.Lambda`(独自のオーケストレーションを実行するLambda)・`PromptOverrideConfiguration.OverrideLambda`(モデルの出力を解析するLambda)。3つは別々に読み、スタック外のLambdaはほかがスタック内を指していても警告する。`ActionGroups` の中も同じで、一部のアクショングループだけがスタック外のLambdaを指すときは、スタック内への関係に加えて警告を1件出す(呼び出しの許可は `Lambda::Permission` の Principal がサービスの `bedrock.amazonaws.com` なので、IAMからは関係が出ない)
  - `read`(読む側 → 読み先): `AWS::Bedrock::DataSource` 自身 → `DataSourceConfiguration.S3Configuration.BucketArn`(Knowledge Baseのデータソースが取り込むS3バケット)
  - `hosts`(載せる側 → 載る側): `AWS::ECS::Service` の `Cluster` → 自身(サービスが動くクラスター)。所属先を指すプロパティだが、矢印は載せる側から向ける。LikeC4 のレイアウトは矢印の向きに段を積むので、ALB などから矢印を受けて下の段にいるサービスから向けると、クラスターだけが新しい段に押し出されて図が広がる。`Cluster` を書かないサービスはアカウントの `default` クラスターで動くので関係を作らず、リテラルのクラスター名はスタック外として警告する。サービスの construct がクラスターの construct の配下にあってクラスターの要素に畳まれるときは、同じ要素の中なので矢印を出さない。サービスに畳まれた `AWS::ApplicationAutoScaling::ScalableTarget` の `ResourceId` もクラスターを指すが、同じ先なので読まない
  - `depends`(製品 → ポートフォリオ): `AWS::ServiceCatalog::PortfolioProductAssociation` の `ProductId` → `PortfolioId`。関連付けは補助型なので、両端とも関連付けのプロパティから読む(CDK の `portfolio.addProduct` ではポートフォリオの construct の下にでき、ポートフォリオに畳まれる)。ポートフォリオが製品を含む関係だが、矢印は製品から向ける。製品は製品テンプレートの箱へも `deploy` を引くので、ポートフォリオ → 製品 → 箱と段を3つ積むより、製品の下にポートフォリオと箱を並べるほうが段が1つ浅い(BLEA の gov-base-ct via-service-catalog で、`index` の高さが 1622 → 1321px)
  - `route`(レコード → 向け先): `AWS::Route53::RecordSet` 自身 → `AliasTarget.DNSName`(CloudFront、ロードバランサ、API Gatewayのドメインなど。リテラルのDNS名はスタック外として警告する)
  - `deploy`(デプロイグループ → デプロイ先): `AWS::CodeDeploy::DeploymentGroup` 自身 → `ECSServices[].ServiceName`・`AutoScalingGroups`。パイプラインからデプロイグループを通るデプロイ先の関係(パイプラインのデプロイ先の推論)とは別に、デプロイグループ自身の関係として出す。`ECSServices[].ClusterName` と `LoadBalancerInfo.TargetGroupPairInfoList[].ProdTrafficRoute`・`TestTrafficRoute` の `ListenerArns` は読まない(下の「CodeDeploy の配置先は関係にしない」)
  - `write`(ログやメッセージを書く側 → 書き込み先): リソース自身 → CloudTrailの `S3BucketName`、CloudFrontの `DistributionConfig.Logging.Bucket`、`AWS::EC2::FlowLog` の `LogDestination`、S3の `LoggingConfiguration.DestinationBucketName`、ELBv2のロードバランサの `LoadBalancerAttributes` のうちキーが `.s3.bucket` で終わるものの `Value`、`AWS::Config::DeliveryChannel` の `S3BucketName`、Athenaのワークグループの `WorkGroupConfiguration.ResultConfiguration.OutputLocation`(クエリ結果の書き込み先)、SQSの `RedrivePolicy.deadLetterTargetArn`(受け取れなかったメッセージを移すデッドレターキュー)
- 環境変数の参照は `AWS::Synthetics::Canary` の `RunConfig.EnvironmentVariables` だけを読む(`ENV` の表)。Canaryのスクリプトは見に行く先を環境変数で受け取るため、スタックのリソースを指す変数ごとに Canary → 指す先を via `env`・確度medium・kind `uses` で作る。リテラルと疑似パラメータだけの変数は関係も警告も作らない。警告の主語は `Environment variable`。LambdaとECSのタスク定義の環境変数は、呼び出さない値(テーブル名をログに出すだけ、UserPoolのIDをトークンの検証に使うだけなど)も入るため読まない
  - 環境変数のほかに根拠がない関係は出ず、警告もしない。IAMの許可が `Resource: "*"` で、LambdaがIDを環境変数で受け取るBedrockのGuardrailやKnowledge Baseなどが当たる。Lambdaが実際に呼び出すなら、手書きファイルに関係を書いて補う(7章「手書きファイルとの境界」)
- KMSのエイリアスを名前で指す値(`alias/<名前>`、またはエイリアスのARN。リテラルと疑似パラメータだけでできた `Fn::Join`・`Fn::Sub` を含む)は、同じテンプレートに `AliasName` が一致する `AWS::KMS::Alias` があれば、そのAliasへの `Ref` とみなす。CDKは `kms.Alias` をキーとして渡すと、`Ref`・`Fn::GetAtt` を使わずにエイリアスのARNを文字列で書くため。読み替えはテンプレートを読むときに行うので、IAMのポリシーの `Resource` など、ほかの推論にも効く。Aliasは付属物として対象のKeyに畳まれるので、関係はKeyの要素を指す。別のテンプレートのAliasは名前では探さず、今までどおりスタック外として警告する
- 名前・ARNの文字列で指す参照: `Ref`・`Fn::GetAtt` ではなく、名前やARNの文字列で同じassemblyのリソースを指す値を、そのリソースの要素への参照として解決する(`src/core/names.ts`)。CDKは物理名を与えたリソースや、`crossRegionReferences` を使わないクロスリージョンのsupport stackのbucketを、文字列で書くため
  - 対象の型は、名前を持つプロパティとARNのリソース部分の形とともに表(`NAMED`)に載せたものだけ: `AWS::ECR::Repository` の `RepositoryName`(`repository/<名前>`)、`AWS::Glue::Database` の `DatabaseInput.Name`(`database/<名前>` と、その中のテーブル `table/<名前>/...`)、`AWS::S3::Bucket` の `BucketName`(`<名前>` と、その中のオブジェクト `<名前>/...`)、`AWS::SSM::Parameter` の `Name`(`parameter/<名前>`。名前が `/` で始まるときは先頭の `/` を1つ除く。`parameter//a` にはならない)。名前は組み込み関数を含まない文字列のものだけを数える(`${AWS::StackName}` などを含む名前は数えない)
  - 指す側の値は、リテラルと疑似パラメータ(`Ref` の `AWS::*`、それだけを使う `Fn::Join`・`Fn::Sub`)だけでできたもの。IAMのポリシーの `Resource` と参照の表(INV-20)の端点で、ARNだけを照合する。名前だけの文字列(`S3BucketName: "logs"` など)は照合しない。名前だけでは指す型が決まらず、同じ名前の別の型のリソース(同名のECRリポジトリなど)に誤った矢印を引くため。ほかの推論(イベントソース、統合設定、SGの規則など)と、付属物の畳み込みは照合しない
  - ARNはサービスが一致し、リソース部分が表の形に一致するものだけを照合する。名前は丸ごと一致させ、接頭辞やワイルドカードでは照合しない(`repository/app/*` も一致させない。ECRのpull through cacheのルールとリポジトリは、名前の参照ではなくECRの名前空間の規則で別に結ぶ(下のpull through cacheの項))
  - 場所の照合: ARNのリージョンとアカウントは、疑似パラメータなら指す側と同じスタック(ネストしたスタックを含む)か、両方のスタックのmanifestの `environment` が同じ値に決まっているときだけ、リテラルなら指される側のスタックの `environment` の値に等しいときだけ一致とする。どちらかが決まっていない(`unknown-account`・`unknown-region`)なら、同じスタックの疑似パラメータのほかは一致しない。S3のbucketは名前が全体で一意なので、ARNのリージョンとアカウントが空のものを場所によらず照合する。パーティションは、疑似パラメータなら同じスタックか両方のリージョンが同じパーティションに決まっているとき、リテラルなら指される側のリージョンのパーティション(`cn-` は `aws-cn`、`us-gov-` は `aws-us-gov`、`eusc-` は `aws-eusc`、`us-iso-` は `aws-iso`、`us-isob-` は `aws-iso-b`、`eu-isoe-` は `aws-iso-e`、`us-isof-` は `aws-iso-f`、ほかは `aws`)に等しいときだけ一致とする。Glueのデータベースは、`CatalogId` が `AWS::AccountId` か、スタックの決まったアカウントに等しいものだけを数える(別のアカウントのカタログに作るものは場所が決まらない)。パイプラインと同じ要素に入ったアーティファクトストアは、名前で指しても `Ref` と同じく関係の先にしない(INV-38)。Service Catalogの製品のテンプレートは、どこに配布されるかが決まらないため、同じテンプレートの中だけで照合する
  - 一致するリソースがassemblyの中でちょうど1つのときだけ解決する。0個(スタック外)か2つ以上なら今までどおり扱い、スタック外の警告を出す。CDK内部として隠したリソースと、要素にならないリソースは数えない
  - 解決した関係は、`Ref` による参照と区別するため、確度をmediumにし、根拠に `<logicalId>: <型> <名前のプロパティ> <名前>` を足す。同じ両端を `Ref` などでも指す根拠があれば確度はそのまま(high)で、名前の根拠も残す
- `Fn::ImportValue` の端点はほかの推論と同じ規則でスタックをまたぐ。AWS管理キー(`alias/aws/` で始まるエイリアスのリテラル、またはそのエイリアスのARN。`arn:${Partition}:kms:...:alias/aws/sns` を擬似パラメータで組んだ `Fn::Join` などを含む)はスタックに置けないため関係を作らず、警告は1件ずつ出さずに全体で1行 `References to AWS managed KMS keys (alias/aws/*) are not listed (<件数>); ...` にまとめ、`--verbose` で1件ずつ出す(イベントソース・統合設定・SG規則の端点でも同じ)。それ以外のリテラルはスタック外として警告し、警告には `DistributionConfig.WebACLId` のように点区切りのプロパティのパスを出す
- 補助リソース(`AWS::Logs::LogGroup` など)は表に載せない。単独のロググループは要素にならず、起点がないため。ただし `AWS::Logs::MetricFilter` の `LogGroupName` → MetricFilter 自身(`write`)だけは、要素に入らないロググループを、それを同じテンプレートで `CloudWatchLogsLogGroupArn` で指すCloudTrailのTrailの要素がちょうど1つならその要素とみなす(`src/core/infer-metrics.ts` の `LOG_WRITERS`)。ほかの表の行、IAM、イベントソースはこのみなしを使わない。NestedStackの `Parameters` で渡るロググループも、このみなしのうえでほかの参照と同じ規則で解決する。CloudTrail → ロググループ → メトリクスフィルタの流れを、ロググループの箱を足さずに1本の矢印で描くため。書く側が0か2つ以上のロググループや、リテラルの名前のロググループからは関係も警告も作らない
- メトリクスフィルタとAlarmは参照ではなくメトリクスの名前空間と名前でつながる。MetricFilter の `MetricTransformations[]` の `MetricNamespace`・`MetricName` が、同じスタック(NestedStackを含む)のAlarmの `Namespace`・`MetricName`(メトリクス数式なら `Metrics[].MetricStat.Metric` の同じ2つ)とどちらもリテラルで一致するとき、MetricFilter → Alarm を via `metric`・確度medium・kind `publish` で作る(MetricFilterがメトリクスを出し、Alarmがそれを見る向き)。根拠は両方の `<logicalId>: <CloudFormationの型>`。参照ではないため確度はmediumにし、名前を組み込み関数で作るものや、別のスタックのものは照合しない。`AWS/` で始まる名前空間はAWSが予約しているので、メトリクスフィルタのメトリクスとAWSのメトリクスが一致することはない
- ECRのpull through cacheのルール(`AWS::ECR::PullThroughCacheRule`)とリポジトリは、参照ではなくECRの名前空間でつながる。ECRはルールの `EcrRepositoryPrefix` が `<接頭辞>` なら、名前が `<接頭辞>/` で始まるリポジトリに上流のイメージを取り込む(接頭辞の末尾の `/` は書いても書かなくても同じ)。同じスタック(NestedStackを含む)の `AWS::ECR::Repository` の `RepositoryName` がそう始まるとき、ルール → リポジトリを via `cache`・確度medium・kind `write` で作る。根拠は両方の `<logicalId>: <CloudFormationの型> <名前のプロパティ> <値>`。名前の部分一致ではなくECRが決める規則なので、名前・ARNの参照の「丸ごと一致」の例外ではない。確度をlowにしないのは、既定の `relations.minConfidence`(medium)で外れて箱が孤立したままになるため
  - 接頭辞もリポジトリ名も、組み込み関数を含まないリテラルだけを照合する。`ROOT`(ほかのルールを持たない全リポジトリ)は名前空間ではないので、文字どおりの接頭辞として扱う。リポジトリ名は小文字なので `ROOT/` で始まる名前はなく、関係はできない。図のすべてのリポジトリに矢印を広げないため、これでよい
  - リポジトリの名前を名前空間に持つルールがちょうど1つのときだけ作る。`team` と `team/cache` のように入れ子のルールがどちらも当てはまる名前は、どちらのルールが取り込むかをECRの文書が決めていないので関係を作らない
  - 別のスタックのルールとリポジトリは照合しない。警告は出さない。ルールが取り込むときに作るリポジトリはテンプレートにないので描かない

**VPCへの配置は関係にしない**

- VPCへの配置を表す参照(SG・ALB・TargetGroup・VPCEndpointの `VpcId`、ALB・ASG・Instance・ECS Service・FSx・DBSubnetGroup・VPCEndpointのサブネット)は、参照の表(`REFS`)に載せず、関係も警告も作らない。配置は呼び出しでもデータの流れでもなく、この章の向き(呼び出す側 → 呼び出される側)に当たらないため。VPCの中の要素すべてからVPCへ矢印を引くと、図がその矢印で埋まるためでもある。付属物の畳み込みがNetworkAclとVPCEndpointの `VpcId` を読むのは、それらをVPCに畳むためで、関係は作らない
- そのためVPCの要素は、ほかの推論の関係(FlowLogの `LogDestination` のbucketへの `write` など)だけでつながり、それもなければ矢印のない箱になる(FlowLogの先が補助型のロググループの場合など)。これは正しい出力とする
- どの要素がどのVPC・サブネットにあるかは、関係ではなく、moduleのビューのVPCの枠とサブネットの層の枠で見せる(7章「VPCの枠」、INV-51)

**CodeDeploy の配置先は関係にしない**

- `AWS::CodeDeploy::DeploymentGroup` の `ECSServices[].ClusterName`(サービスのクラスター)と、Blue/Green の `ProdTrafficRoute`・`TestTrafficRoute` の `ListenerArns`(切り替えるリスナー)は、参照の表に載せず、関係も警告も作らない。デプロイグループはデプロイ先のサービスへ `deploy` を、切り替えるターゲットグループへ `uses` を引き、サービスはクラスターから `hosts` を、ロードバランサからの経路を受けるので、クラスターとロードバランサへの矢印は同じことを繰り返すだけで、デプロイグループから出る矢印が5本に増える(stage-variants の比較)

**セキュリティグループの規則からの推論(P1の実装)**

- ルールの相手が別のセキュリティグループ(SG)のときだけ読む。CIDR(`CidrIp`・`CidrIpv6`)とプレフィックスリストのルールからは関係を作らない
- 関係は通信を許された側の要素 → 許した側の要素を向き、kindは `connect`、viaは `security-group`、確度はmedium(SGは通信を許すだけで、実際に通信するかは示さない)
  - ingress(`AWS::EC2::SecurityGroupIngress`、SG自身の `SecurityGroupIngress[]`): `SourceSecurityGroupId` のSG → `GroupId` のSG(インラインならSG自身)
  - egress(`AWS::EC2::SecurityGroupEgress`、SG自身の `SecurityGroupEgress[]`): `GroupId` のSG(インラインならSG自身) → `DestinationSecurityGroupId` のSG
- SGの端点は、そのSGを吸収した要素。SGを使う要素が1つならSGはその要素に畳まれている(付属物の畳み込み)ので、矢印は使う要素どうしを結ぶ。複数の要素が使うSGや、どの要素も使わないSGは畳まれずに自分の要素として残り、矢印はそのSGの要素に付く。使う要素の1つを選んだり、全員に矢印を広げたりはしない。残った SG の要素には、使う要素からそれぞれ `uses` の矢印が付く(「付属物の畳み込み」)。ただし、construct ツリーの畳み込みですでに要素に入ったSG(Lambdaが自分で作ったSGなど)は、ほかの要素が使い回してもその要素を指す。EventBridgeルールやSchedulerのECSタスクのターゲットが使うSGは、実行するタスク定義の要素に畳まれるので、矢印はルールではなくタスク定義の要素に付く
- 同じテンプレートのSG以外のリソースを指す値(VPCの `DefaultSecurityGroup` など)は端点にせず、警告もしない。ネストしたスタックのパラメータと出力(`Fn::GetAtt` の `Outputs.<名前>`)、`Fn::ImportValue` は、ほかの推論と同じ規則で解決するが、値がSGを指すときだけ解決する。値がSG以外のリソース(他スタックのVPCの `DefaultSecurityGroup` など)を指すなら解決せず、スタック外の端点として警告する。自分自身を許すルール(両端が同じ要素)は関係にしない
- 端点の読み方、根拠の形(`<logicalId>: <CloudFormationの型>`)、両端ごとのまとめ方、`Fn::ImportValue` の解決、スタック外の端点の警告(リテラルの `sg-...` など)はイベントソースと同じで、警告の主語は `Security group rule`

**Service Catalog の製品とテンプレート(P1の実装)**

- 製品(`AWS::ServiceCatalog::CloudFormationProduct`)のバージョンが読むテンプレートを3章の規則で `ProductStack` の今のテンプレートとして描いたとき、製品の要素 → その `ProductStack` の製品テンプレートの箱を via `product`・確度high・kind `deploy` で作る。根拠は `<logicalId>: AWS::ServiceCatalog::CloudFormationProduct LoadTemplateFromURL <ファイル>`。同じテンプレートを読むバージョンが複数あっても1本にまとめる
- テンプレートを特定できないバージョン(3章の警告が出るもの)からは関係を作らない
- 中身の要素それぞれへ矢印を引かないのは、BLEA では製品の中身が17要素あり、矢印が17本増えて `index` の幅が 6106 → 6969px に広がるため。箱にすると幅は 4326px に縮む

**パイプラインのデプロイ先とアクションの推論(P1の実装)**

- `AWS::CodePipeline::Pipeline` の `Stages[].Actions[]` のうち、`ActionTypeId` の `Category` が `Deploy`、`Provider` が `CloudFormation` で、`Configuration.TemplatePath` が `<入力アーティファクト>::<ファイル>` の文字列のものを読む。`<ファイル>` が同じ cloud assembly のスタックのテンプレート(ルートからの相対パス、Stage なら `assembly-<Stage>/<テンプレート>`)と一致すれば、Pipeline の要素 → そのスタックの module を via `pipeline`・確度high・kind `deploy` で作る。根拠は `<logicalId>: AWS::CodePipeline::Pipeline TemplatePath <ファイル>`
- CDK Pipelines は Stage のスタックごとに、合成出力のテンプレートをこの形で指す CloudFormation アクションを作る。スタック名・ロール名・アカウント・リージョンの文字列は見ないので、別のアカウントやリージョンへのデプロイも同じ根拠でつながる
- 一致するスタックがないファイル(外部のテンプレート、合成出力でない入力)、文字列でない `TemplatePath`、`::` のないパス、パイプラインと同じ論理 module のスタック(パイプライン自身のスタック、Stage の外と中の同じ名前のスタック)のテンプレートからは関係も警告も作らない。LikeC4 は要素からそれを含む module への関係を親子の関係として受け付けないため。`CHANGE_SET_EXECUTE` は `TemplatePath` を持たないので読まない
- Stage ごとの同じスタックは1つの module なので、Stage ごとのアクションは1本の関係にまとまり、根拠が並ぶ
- 関係の先は module なので、`index` では Pipeline のスタック → デプロイ先のスタックの矢印になり、Pipeline のスタックのビューではデプロイ先の module が外側に並ぶ
- CloudFormation 以外のアクションは、`ActionTypeId` の `<Category>/<Provider>` ごとに「`Configuration` のどのキーが先を指すか」の表(`src/core/infer-deploy.ts` の `ACTION_TARGETS`)で読む(INV-37)。値が `Ref`・`Fn::GetAtt`・`Fn::ImportValue` で要素を指すときだけ、Pipeline の要素 → その要素を via `pipeline`・確度high で作る。根拠は `<logicalId>: AWS::CodePipeline::Pipeline <Provider> <キー>`

  | `<Category>/<Provider>`             | 先を指す値                                                                                     | kind     |
  | ----------------------------------- | ---------------------------------------------------------------------------------------------- | -------- |
  | `Deploy/ECS`                        | `ServiceName`                                                                                  | `deploy` |
  | `Deploy/S3`                         | `BucketName`                                                                                   | `deploy` |
  | `Deploy/CodeDeployToECS`            | `DeploymentGroupName` が指す `AWS::CodeDeploy::DeploymentGroup` の `ECSServices[].ServiceName` | `deploy` |
  | `Deploy/CodeDeploy`                 | `DeploymentGroupName` が指す `AWS::CodeDeploy::DeploymentGroup` の `AutoScalingGroups`         | `deploy` |
  | `Build/CodeBuild`、`Test/CodeBuild` | `ProjectName`                                                                                  | `uses`   |
  - CodeDeploy の2つは、デプロイグループを経由した先(ECS サービス、Auto Scaling グループ)を先にし、根拠に `<logicalId>: AWS::CodeDeploy::DeploymentGroup <パス>` を続ける。パイプラインとデプロイグループの間には IAM の `read` が別に出る。`ClusterName` はサービスの置き場所なので先にしない
  - 先にしないもの: 名前が文字列だけの値(既存のサービスやグループを名前で指す場合)、`Ec2TagFilters`・`OnPremisesInstanceTagFilters` のタグ(どのインスタンスかは配備時まで決まらない)、Lambda の CodeDeploy(デプロイグループが先を持たず、alias の `UpdatePolicy` が指す)、表にないプロバイダ(Elastic Beanstalk、Service Catalog、AppConfig、StackSets、Lambda の Invoke など)。どれも関係も警告も作らない
  - CodeBuild の `uses` は、CDK Pipelines のようにアクションのロールを Pipeline の要素が使わない(IAM から Pipeline → CodeBuild が出ない)場合に、パイプラインとビルドをつなぐ。同じ向きに IAM の関係があれば IAM を残す
  - 同じ向きの関係では、`deploy` はほかのどの推論にも勝つ(S3 のデプロイアクションのロールの書き込み権限の `write` より、`deploy` を残す)

- パイプラインのアーティファクトストア(`ArtifactStore`、クロスリージョンの `ArtifactStores[].ArtifactStore` の `Location` の bucket と `EncryptionKey.Id` のキー)が Pipeline と同じ要素に畳まれているとき、それへの IAM の権限は関係にも警告にもしない(INV-38)。CodeBuild などのアクションがアーティファクトを読み書きする権限が、パイプライン自身へ向かう逆向きの矢印(`CodeBuild -[readwrite]-> Pipeline`)に見えるため。パイプラインとアクションの関係は、上の `uses` と IAM の `uses` で Pipeline → アクションの向きに出る。別の要素のアーティファクトストア(別スタックのクロスリージョン用 bucket)への権限は今までどおり関係にする

**解決と整理の規則**

- ポリシーのResourceが `*` の場合は関係を作らず、警告を出す
- スタック間の参照は、リテラルの `Fn::ImportValue` の名前を、assemblyの全スタックの `Outputs.<キー>.Export.Name`(リテラルの文字列だけ)と照合して解決する。その名前のexportがassembly全体でちょうど1つあり、その `Value` の `Ref`・`Fn::GetAtt`・`Fn::Join`・`Fn::Sub` が出力元スタックのちょうど1つの要素を指すときだけ、importはその要素を指す(`AWS::Region` などの疑似パラメータは数えない)。IAMのResource、イベントソースと統合設定の端点は、どれもこの1つの規則で解決する(`src/core/cross-stack.ts`)
- Stageを含むassemblyでは、exportの名前はまず参照するテンプレートと同じStage(ネストしたassembly)の中で照合する。そのStageにその名前のexportがなければ、外側のStage(入れ子のStageの場合。外側のStageには、その中の入れ子のStageのスタックも含む)を内から順に、最後にassembly全体で照合する。StageごとにaccountかStack名が違えば同じexport名を使えるため
- Parameters・Outputs・exportが互いを循環して参照する壊れたassemblyは、原因を示して終了コード2で止める。値が変わらず何も解決しない循環も、参照のつながりから見つけて止める(INV-56)
- ネストしたスタックとの参照も同じ「ちょうど1つの要素を指すときだけ」の規則で解決する。ネストしたスタックの `Ref` のパラメータは、親の `AWS::CloudFormation::Stack` の `Parameters` にある同名の値を指し、親の `Fn::GetAtt: [<スタック>, "Outputs.<名前>"]` は、ネストしたスタックの `Outputs.<名前>.Value` を指す。兄弟のネストしたスタックの間の参照(片方のOutputsを親が読み、もう片方のParametersに渡す)は、変化がなくなるまで解決を繰り返してたどる
- 解決しないimportは関係を作らず、スタック外の参照と同じ警告を出す。どのスタックもexportしていない名前、同じ名前のexportが2つ以上(同じスタックの中でも)、`Value` が要素を指さない(リテラルや捨てた補助リソース)か2つ以上の要素を指す場合がこれに当たる。名前を組み込み関数(`Fn::Sub` など)で作るimportはexportと照合しない
- ポリシーの呼び出す側(ロールを使う要素)は、ポリシーと同じスタックのロールだけで決める。他スタックからimportしたロールに付けたポリシーは、使う要素がないと警告する。ネストしたスタックの `Parameters`・`Outputs` を通して同じスタック(親や兄弟のネストしたスタック)のロールを指すポリシーは、同じテンプレートのポリシーと同じく、そのロールを使う要素(なければロール自身の要素)を呼び出す側にする(NestedStackを普通のconstructにした図と同じにするため。INV-22)
- リージョンをまたぐ参照(`crossRegionReferences`)は、SSMパラメータを引かずにテンプレートだけで解決する。書く側の `Custom::CrossRegionExportWriter` の `WriterProps.exports` の各キー(`/cdk/exports/` で始まるSSMパラメータのパス)を export 名、その値を `Value` とみなし、読む側の `Fn::GetAtt: [<Reader>, <パス>]`(属性名が `/cdk/exports/` で始まるもの)をその名前の `Fn::ImportValue` とみなす。あとは上の import と同じ1つの規則で解決し、解決しないものは同じ警告を出す
- 別スタックの `Outputs` をカスタムリソースで読む参照は解決しない。自前の `Custom::*`(GenUの `Custom::GenUStackOutputs` など)や `AwsCustomResource` が `cloudformation:DescribeStacks` で値を取り、`Fn::GetAtt` で使う形が当たる。CDKの標準の仕組みではなく、どのスタックのどの出力かを書くプロパティと属性名がアプリごとに違うため。カスタムリソースは図から隠すので、これを指す参照は関係も警告も作らない。関係が要るなら手書きファイルに書いて補う(7章「手書きファイルとの境界」)。`Fn::ImportValue` か `crossRegionReferences` に替えれば解決する
- 同じ両端の関係は1本にまとめ、確度の高い根拠を優先する。向きは区別する。確度が同じなら、パイプラインのデプロイアクションと Service Catalog の製品のテンプレート、イベントソース、統合設定、IAM、プロパティの参照(共有された付属物の `uses` を含む)の順に優先する。パイプラインのビルドアクションの `uses` は、同じ向きにほかの関係がないときだけ残る。(EventBridgeルールがStep Functionsを起動する権限は、起動そのものを表すルールの関係に含める)。セキュリティグループの関係(medium)は、同じ向きにほかの関係がないときだけ残る(ALB → ECSサービスは統合設定の `route` になる)。残った関係と kind・via が同じ関係がほかのテンプレートやStageにあれば、その根拠を足す(SGのegressとingressの組が親とネストしたスタックに分かれる場合や、Stageごとのイベントソース)。IAM の関係は、確度や kind が違っても根拠を足し、kind を両方のアクションを合わせたもの(`read` と `write` なら `readwrite`)、確度を高い方にする。StageごとにIAMの許可が違っても、片方のStageだけが対象を名前で指していても、Stageなしの和集合と同じ図になる(INV-21)。根拠はどの関係でも重複なく辞書順に並べる。並びからリソースの置き場所(テンプレートやStage)が分からないようにするため
- 既定では確度medium以上だけを出力する。`depends` は出力しない
- SDK経由の実行時呼び出しのうちIAMにも環境変数にも現れないものは検出できない。ヒントで補う

## 7. 出力仕様

生成物は `generated/` に閉じ込め、再生成のたびに丸ごと上書きします。人が編集するファイルはその外に置き、生成物をIDで参照するだけにします。

```text
architecture/
  generated/          再生成で上書き。編集禁止
    model.c4          kindとtagの定義、論理モデルと関係、既定ビュー(P2でStageごとの配置も入れる)
  views.c4            手書き: チームのビュー
  context.c4          手書き: 外部システム、利用者、extend
```

生成物は `model.c4` の1ファイルにまとめ、kindごと・ブロックごとに分けない。LikeC4はワークスペースの `.c4` をまとめて読むので分けても図は変わらず、`check` が比べるのも1ファイルで済むため。既定ビューを出さないオプションも持たない。手書きのビューは既定ビューと並べて書けるが、既定ビューの名前(`index`・`alarms`・`encryption`)は使えない(後述)。

**出力イメージ**(`deployment` ブロックとデプロイビューはP2で入れる。今出力する `model.c4` の形と既定ビューは後述)

```text
// @generated by cdk-likec4. DO NOT EDIT.
specification {
  element module
  element function
  element database
  deploymentNode environment
  deploymentNode cfnStack
  relationship write
  tag generated
}

model {
  apiStack = module 'ApiStack' {
    #generated
    handler = function 'Handler' {
      #generated
      metadata {
        cdkPath 'ApiStack/Handler'
        cfnTypes 'AWS::Lambda::Function, AWS::IAM::Role'
      }
    }
    orders = database 'Orders' {
      #generated
    }
    handler -[write]-> orders
  }
}

deployment {
  prod = environment 'Prod' {
    apNortheast1 = region 'ap-northeast-1' {
      apiStack = cfnStack 'ApiStack' {
        instanceOf apiStack.handler
        instanceOf apiStack.orders
      }
    }
  }
}

views {
  deployment view prod {
    title 'Prod'
    include
      prod,
      prod.apNortheast1,
      prod.apNortheast1.apiStack,
      prod.apNortheast1.apiStack.*,
      prod.**
  }
}
```

**PoCで確定した `model.c4` の形**(LikeC4 1.61.1 の `likec4 validate` で確認)

- 1行目は `// @generated by cdk-likec4. DO NOT EDIT.`。`specification` には使ったkind(`module` 以外は色と形の `style` 付き)、relationship kind(ラベル・色・線種付き)、`tag generated` だけを書く
- スタックごとに `module` を1つ置き、葉要素をその直下に書く。`module` はスタックのconstruct pathの順に並べ、間に空行を置く。`module` のタイトルはスタックのconstruct pathの最後の部分。それがaccount IDを含み(CodePipelineのcross-region support stackの `cross-region-stack-<account>:<region>` など)、Stageの外のスタックで、manifestの `stackName` がaccount IDを含まなければ、マスクした名前の代わりにスタック名(`<パイプラインのスタック名>-support-us-east-1` など)をタイトルにする。IDはconstruct pathから作るので変わらない。要素のタイトルはスタック相対のconstruct pathの最後の部分、`description` はその親のパス(親がなければ書かない)。設定の `title`・`describe`(8章)があれば、そのmoduleと要素のタイトルと `description` をその文字列にし、moduleには `#generated` の次に `description` を書く。metadataは `cdkPath`(スタックを含むパス)と `cfnTypes`(吸収したリソースの種別を辞書順に `, ` で連結)
- 同じスタックの要素どうしの関係は `module` のブロックの中に短いIDで書き、metadataに `via`・`confidence`・`evidence` を持たせる。根拠が複数あれば `evidence` を1件1行で繰り返す(LikeC4は配列として読む)
- スタックをまたぐ関係は、すべての `module` の後ろ、`model` の直下に `<moduleのID>.<要素のID>` の点区切りで書く。metadataは同じスタックの関係と同じ
- スタックが1つなら、ビューは `view index of <module> { include * }` を1つだけ出す。最上位の `include *` はmoduleしか描かないため。2つ以上なら、moduleとmodule間の関係を描く `view index { include * }` と、moduleごとの `view <moduleのID> of <moduleのID> { include * }` を出す
- kind `internal` の要素(5章「CDKの内部を描く規則」)があれば、`internals` ビューに分ける。moduleのビュー(スタックが1つなら `index`)からは、`include *` を `include * where kind is not internal` にして外す。`include *` の後の `exclude` で外すと、LikeC4は外した要素との関係も使ってほかの要素を並べ、今までの図の配置が変わるため(`alarm`・`key` は今までどおり `exclude` で外す)。スタックが2つ以上なら、各moduleのビューと `index` に `exclude * -> * where source.kind is internal` と `exclude * -> * where target.kind is internal` も足す。スタックが1つなら `view internals of <module>`、2つ以上なら `view internals`。moduleごとに、moduleのタイトルの `group` の中に `include <module>.* where kind is internal`、`include <module>.* -> * where source.kind is internal`、`include * -> <module>.* where target.kind is internal` を書き、スタックごとの枠で囲む。スタックが2つ以上なら `exclude * where kind is module` も足す。LikeC4は、別のmoduleの要素も取るビューで要素を2つ以上取ったmoduleの箱を描き、それが同じタイトルの枠と重なるため。分けるビューの表で最初に置くので、`alarms` と `encryption` は `internal` を端点とする関係を `exclude * -> * where source.kind is internal` と `exclude * -> * where target.kind is internal` で外し、`alarms` のフィード元への `include` も `internal` からの関係では足さない。デプロイ時だけ動くものは主経路を読むときには要らないので、モデルに残したままビューを分ける。`internal` の要素がなければ `internals` ビューは出さない。スタックが2つ以上でmoduleのIDが `internals` になる場合も、生成時に終了コード2で止める
- kind `alarm` の要素があれば、moduleのビュー(スタックが1つなら `index`)からは `exclude <module>.* where kind is alarm` で外し、Alarmだけを集めた `alarms` ビューを出す。スタックが2つ以上でどこかのmoduleにAlarmがあれば、各moduleのビューと `index` に `exclude * -> * where source.kind is alarm` も足し、他のmoduleのAlarmから入る関係と、それだけでできたmodule間の矢印も既定ビューに出さない。スタックが1つなら `view alarms of <module>`、2つ以上なら全moduleのAlarmを `include` する `view alarms`。`alarms` ビューはmoduleごとに `include <module>.* -> * where source.kind is alarm` と `include * -> <module>.* where target.kind is alarm` も持ち、Alarmから出る関係の先(通知先のトピックや監視先、他のmoduleの要素を含む)と、Alarmに向かう関係の元(メトリクスを出すメトリクスフィルタ)も描く。さらに、Alarmに向かう関係の元のうちAlarmでもキーでもない要素(フィード元)へ向かう関係も描き、CloudTrail → メトリクスフィルタ → Alarm → トピックを1つのビューで通して読めるようにする。LikeC4の述語は2ホップを書けないので、フィード元ごと、その関係の元のmoduleごとに `include <元のmodule>.* -> <module>.<フィード元>` を1行ずつ、フィード元のID、元のmoduleのIDの辞書順に足す。`include * -> <フィード元>` と書くと、他のmoduleから入る関係の元が要素ではなくmoduleの箱になるため、元のmoduleで絞る。広げるのはAlarmに向かう関係の元の1段上流だけで、Alarmから出る先の上流・下流、フィード元の上流のさらに上流は描かない。既定ビュー・`index`・`encryption` は変えない(フィード元へ向かう関係はもともと既定ビューに出る)。フィード元のIDが `_` と数字で始まるとLikeC4がドットの後で解決できないため、生成時に終了コード2で止める。スタックが2つ以上なら、各moduleのビューと `index` に `exclude * -> * where target.kind is alarm` も足す。`alarms` は module の箱を各スタックの Alarm を囲む枠として描く(`encryption` と違い `exclude * where kind is module` を足さない)。Alarmは監視対象の数だけ増えて既定ビューを埋めるため、モデルには残したままビューを分ける。CloudWatchのDashboardもkind `alarm` にして同じ `alarms` ビューに置く。Dashboardはグラフに載せたリソースの数だけ `monitor` の矢印を持ち(BLEAのECSでは58個のメトリクスがおよそ20要素を指す)、既定ビューに置くと主経路が読めなくなる一方、矢印を出さないと孤立した箱になるため(#107)。Alarmがなければ `alarms` ビューは出さない。スタックが2つ以上でmoduleのIDが `index` か `alarms` になる場合は、ビュー名と重なるため生成時に終了コード2で止める
- kind `key`(KMSキー)の要素があれば、同じ形で `encryption` ビューに分ける。moduleのビューからは `exclude <module>.* where kind is key` で外し、スタックが2つ以上でどこかのmoduleにキーがあれば、各moduleのビューと `index` に `exclude * -> * where target.kind is key` と `exclude * -> * where source.kind is key` も足して、他のmoduleのキーとの関係と、それだけでできたmodule間の矢印も既定ビューに出さない。スタックが1つなら `view encryption of <module>`、2つ以上なら `view encryption`。moduleごとに `include <module>.* where kind is key`、`include * -> <module>.* where target.kind is key`、`include <module>.* -> * where source.kind is key` を持ち、キーへ向かう関係(他のmoduleから入るものを含む)とその使う側を描く。Alarmから出る関係とAlarmに向かう関係は、キーとのものも `alarms` だけに描くため、Alarmがあれば `exclude * -> * where source.kind is alarm` と `exclude * -> * where target.kind is alarm` を足す。スタックが2つ以上なら `exclude * where kind is module` も足す。LikeC4は、2つの `include` に当てはまるmodule間の関係(別スタックのキーどうしなど)があると、両端のmoduleの箱も描くため。キーが起点の関係は、キーの construct に畳まれたリソース(キーと同じ construct のキューなど)の参照からだけ生じ、まれだが、キーの箱を既定ビューから外すとどのビューにも出なくなるので `encryption` に描く。暗号鍵への依存は主経路を読むときに二次的な情報で、使う側の数だけ点線が増えて既定ビューを埋めるため、関係・根拠・確度はモデルに残したままビューを分ける。キーの箱は、キーへ向かう関係を外すと矢印のない孤立した箱になるので既定ビューに残さない。キーだけのスタックは、Alarmだけのスタックと同じく、moduleのビューが空になる。キーがなければ `encryption` ビューは出さない。スタックが2つ以上でmoduleのIDが `encryption` になる場合も、キーの有無によらず生成時に終了コード2で止める。手書きのビューに `index`・`internals`・`alarms`・`encryption` の名前は使えない(LikeC4がビュー名の重複として `check` で止める)
- moduleのビュー(スタックが1つなら `index`、2つ以上ならmoduleごとのビュー)では、そのビューに出す要素(kind `internal`・`alarm`・`key` を除く)を、スタック相対のconstruct pathの親でLikeC4の `group` にまとめる。BLEAなら `EcsApp`・`Datastore`・`Monitoring`・`Networking`、`Api` の中の `LambdaNodejs`・`LambdaPython` の枠になる。枠はビューにだけ書き、要素のID・`model` の中身・関係は変えない(要素を入れ子にすると点区切りのIDが変わるため。LikeC4 1.61では、`handler` を箱 `orders` に入れると、手書きの `extend api.handler` が `Could not resolve reference` になる。`customer -> api.handler` は、`handler` という名前がmoduleの中で1つだけなら解決し、2つ以上あると解決しない。moduleのビューの `include *` も箱だけを描き、中の葉を描かない)
  - constructの配下に出す要素が2つ以上あれば、そのconstructに枠を作る。1つだけなら枠を作らず、その要素は外側の枠に入る。箱1つの枠は、要素の `description` に出ている親のパスを繰り返すだけで場所を取るため
  - 枠の中身が外側の枠と同じになる場合(constructの配下に枠が1つだけで、ほかの要素がない)は外側を作らず、内側の枠のタイトルを `Api/LambdaNodejs` のように外側の名前からつなぐ。スタックの要素すべてを含む枠も同じ扱いで、スタックの枠に吸収する
  - 枠が1つでもあれば、スタック自身も `group '<スタック名>'` の枠にし、スタック直下の要素と、1つだけで枠にならない要素(BLEAのserverless-apiの `Datastore/Table` など)をその中に直接置く。LikeC4は要素の箱の中に `group` を描かないため、moduleの箱をビューから `exclude <module>` で外し、同じタイトルの枠で置き換える。スタック直下の要素を「その他」の枠に入れないのは、名前のない枠が意味を持たないため
  - 枠が1つもできないビュー(すべての要素がスタック直下にある、constructごとに1つずつ、すべてが1つのconstructの下に枠を分けずに並ぶなど)は今までどおり `include *` だけで、moduleの箱を描く
  - 出す要素のIDが1つでも `_` と数字で始まるビュー(construct ID `2ndBucket` の `_2ndBucket` など)も、枠(VPCの枠を含む)を書かず `include *` だけでmoduleの箱を描く。枠の `include` は `<module>.<ID>` の点区切りで書くが、LikeC4はドットの後の `_` と数字で始まるIDを解決できず、`model.c4` 全体がパースエラーになるため。そのような要素にはデプロイモデルの警告(constructの名前を変える案内)が出るので、枠のための警告は足さない
  - 枠の `include` は要素のIDの辞書順、枠はconstructの名前の辞書順に並べ、1要素1行で書く。`alarms`・`encryption`、スタックが2つ以上のときの `index` には枠を作らない(`internals` はmoduleごとの枠だけを作る)
- VPCの枠(INV-51): moduleのビューでは、VPCに置かれる要素をconstruct pathの枠の代わりにVPCの枠に入れ、その中をサブネットの層の枠(`Public subnets`・`Private subnets`・`Isolated subnets`)に分ける。VPCの要素はIGW・NAT・ルートテーブルなどを畳んだ箱で、中に置かれるリソースを表さないため、境界は枠で描く。枠はビューにだけ書き、要素のID・`model` の中身・関係・警告は変えない
  - 置き場所は、置き場所を表すプロパティ(`src/core/infer-placement.ts` の表 `SUBNETS`・`VPCS`)がテンプレートの参照で指すサブネットとVPCだけから決める。参照はほかの推論と同じ規則でスタックをまたいで解決する(`Ref`・`Fn::GetAtt`・`Fn::ImportValue`、NestedStackの `Parameters`・`Outputs`)。サブネットを指すのはALB・ASG・Instance・ECS Service・Lambdaの `VpcConfig`・DBSubnetGroup・FSx・EFSのMountTarget・VPCEndpoint・NatGatewayなど、VPCだけを指すのはSG・TargetGroup・VPCEndpointの `VpcId`。VPCEndpointの置き場所は、VPCに畳まれた(5章「付属物の畳み込み」)ものではVPCの要素の置き場所に、箱に残ったものではその箱の置き場所に数える。SSMパラメータの値や出力にサブネットのIDを渡すだけの参照は数えない。名前やタグからは決めない
  - サブネットのVPCは、サブネット自身の `VpcId` が指すVPC。`VpcId` がassemblyのVPCを指さないサブネットは、どのVPCにも置かない。サブネットの層は、同じテンプレートのルートテーブルの既定ルート(`0.0.0.0/0`・`::/0`)で決める。インターネットゲートウェイへのルートがあれば `Public subnets`、ほかの先(NAT・Transit Gatewayなど)へのルートだけなら `Private subnets`、既定ルートがなければ `Isolated subnets`
  - 要素の置き場所は、その要素に畳んだリソース(付属物のSGなど)すべての置き場所を、すべてのStageで合わせたもの。参照がすべて1つのVPCのサブネットかVPCを指すときだけ、そのVPCの枠に入る。2つ以上のVPCを指す要素と、置き場所のプロパティの値に、assemblyのサブネット・VPCに解決しない値(リテラルのサブネットID、解決しない `Fn::ImportValue` など)を1つでも持つ要素は、どのVPCの枠にも入らない。VPCの要素も、リテラルのサブネットIDを `SubnetIds` に持つVPCEndpointを畳めば自分の枠の外に出る(VPCのconstructの中に作ったVPCEndpointでも同じ)
  - 指すサブネットがすべて同じ層の要素は、その層の枠に入る。層の違うサブネットを指す要素、`VpcId` だけでVPCを指す要素、`AWS::EC2::VPC` を持つ要素(VPCの要素自身。NATを置く公開サブネットや、サブネットを指すVPCEndpointも畳んでいる)は、VPCの枠の直下に入る。`VpcId` は層を決めないので、サブネットも指す要素の層を変えない(ほかのスタックのVPCを指して箱に残ったVPCEndpointの `SubnetIds` と `VpcId`、ECS ServiceとそのSGなど)
  - 枠の入れ子はスタックの枠 → VPCの枠 → 層の枠(Public・Private・Isolatedの順) → construct pathの枠。VPCの外の要素は今までどおりconstruct pathの枠に入れ、VPCの枠はその後ろにタイトルの辞書順に並べる。VPCの枠があれば、スタックの枠はほかの枠が1つだけでも残す。層をまたぐconstructの枠(ecs-fargateの `Web` のLBとService)は層ごとに分かれる
  - VPCの枠のタイトルは、VPCの要素のスタック相対のconstruct path(`Vpc`、`Networking/Vpc`)。ほかのスタックのVPCなら論理モデルのconstruct path(`Network/Vpc`)。construct pathの枠と同じく、設定の `title` では変えない
  - デプロイモデル(`deploymentNode`)にVPCとサブネットを足す案はとらない。VPCを別のスタックから参照すると、`cfnStack` のノードとVPCのノードが木にならないため
- `ProductStack`(5章)ごとに、`module` の直下に kind `module` の製品テンプレートの箱を置き、配下の要素はその中に書く。箱のIDは `ProductStack` のスタック相対のconstruct pathから、中の要素のIDは `ProductStack` からの相対パスから作る(`baselineProduct = module 'BaselineProduct'` の中の `detectionAlarmTopic`。`<module>.<箱>.<要素>` で参照する)。箱のタイトルは `ProductStack` のconstruct ID、`description` は親のパス(あれば)、metadataは `cdkPath` だけ。中の要素のタイトルと `description` は箱がないときと同じ。要素と箱は module の中でIDの辞書順に並べる。module の中の関係は `<箱>.<要素>` で書く
  - 枠と違ってIDが変わるが、製品から中身への矢印を1本にするには、矢印の先になる要素が要るため。手書きファイルが中身を参照していれば、`check` がIDの変化を検出する
  - LikeC4 は要素の箱の中に `group` を描かないので、箱の中の要素は枠に分けない(construct path は `description` に残る)。moduleのビューは箱を1つの要素として枠に入れ、`include *` の後に `include <module>.<箱>.*` を足して中身を描く(kind `internal` を外す `where` も同じく付ける)。`alarms`・`encryption`・`internals` のビュー、moduleのビューの `exclude` は、`<module>.*` の行ごとに `<module>.<箱>.*` の行を続ける
- 要素のビュー(`index`、moduleのビュー、`alarms`・`encryption`・`internals`)の最後に `autoLayout TopBottom 90 50` を書く(行の間隔90px、箱の間隔50px。LikeC4の既定は120pxと110px)。CDKの図は矢印が2〜3段と浅く、箱が増えても行は増えずに横1行が伸びるため(#147)。デプロイビューは変えない
  - その前に、横に長い行を2行に分ける `rank` を書く(INV-52)。LikeC4がそのビューに描く葉の箱(中に箱を描かない箱)と、その間の矢印から、矢印のある箱を矢印をたどる最長の段数で行に分ける(循環する箱は同じ行)。最上行か、最上行より下の最下行が5箱以上なら、多い方(同数なら最上行)の行のIDの辞書順で後半を、最上行なら `rank sink`、最下行なら `rank source` で反対の端へ移す。IDは `<module>.<要素>` の形で1行1つ書く。生成時にレイアウトは計算しない
  - どの箱を描くかは、生成時にLikeC4の規則をなぞって決める。別のmoduleの要素はそのmoduleの箱として描き、そのmoduleはビューのmoduleの要素の関係でだけ入る(ビューのmoduleに要素が残らないときはスタック自身の関係でも入る)。`exclude` で外した要素の関係は描かず、`where` で外した要素(`internal`)の関係は、それを入れた箱への矢印として描く。fixtureの期待図とランダムなモデルで、LikeC4が計算したビューの箱と矢印に当てた結果と照合する
  - `_` と数字で始まる段を含むIDはLikeC4が `rank` の中で解決できないので、移す箱から外す。3行以上には分けない(LikeC4のDSLでは見えない辺を書けない)
  - LikeC4 1.61のレイアウトは、moduleの箱や枠(`group`)の中の箱には `rank` を効かせない。moduleのビューと `internals` では箱は移らない(`rank` があると配置は変わる)
- `module.child` のような点区切りの参照は、`_` と数字で始まるID(`_1abc`)を解決できない。手書きファイルからそのような要素を参照する場合はconstructの名前を変える。スタックをまたぐ関係の端点がそのようなIDになる場合は、生成時に原因と直し方を示して終了コード2で止める。製品テンプレートの箱のIDがそのようなIDになる場合(moduleのビューが箱の中身を `include <module>.<箱>.*` で描くため)と、同じmoduleの中の関係の端点が `<箱>.<要素>` の `<要素>` でそのようなIDになる場合も同じく止める
- 環境変数の値、account ID、時刻、絶対パスは出力しない。construct IDやARNに含まれる12桁の数字はaccount IDとみなしてマスクする。数字が12桁より長く続くときも、左から12桁ずつマスクする。account IDの隣には、数字で終わるconstruct ID(`Ec2`)、子のlogical IDの続き、数字で始まるCDKのlogical IDのハッシュが来て、どこまでがaccount IDか決まらないため

**IDと順序の規則**

- 葉要素のIDは、スタック相対のconstruct path全体をlowerCamelCaseに正規化したもの(`Artifacts/Bucket` → `artifactsBucket`)。moduleのIDはスタックのconstruct ID(construct pathの最後の部分)から作る
- 英数字と `_` 以外は単語の区切りとして除く。先頭の大文字の並びは小文字にする(`APIHandler` → `apiHandler`)。区切りを除いてつないだ結果にできた12桁の数字の並び(`Workload-1234-5678-9012` の `123456789012`)は、マスクしたaccount IDと同じくIDから除く
- 先頭が数字のID、またはLikeC4がIDとして受け付けないキーワード(`title`、`view`、`metadata`、`include` など。一覧は `src/core/naming.ts` の `RESERVED_IDS`)には `_` を付ける
- 正規化後にIDが衝突したらエラーにする。葉要素のIDはmoduleごとに、moduleのIDはスタックどうしで比べる。スタックが2つ以上のとき、moduleのIDが `index` になるスタックも概観ビューの名前と衝突するためエラーにする。連番は付けない(連番は追加順で変わり、IDが不安定になるため)。設定の `rename` で解決する
- 設定の `rename`(8章)は、construct pathで指したスタックと要素のIDを、この規則で作るIDの代わりに使う。変わるのはIDだけで、タイトル・`description`・`cdkPath`・関係は変わらない。要素はIDの辞書順に並ぶので、IDが変われば並びも変わる。rename後のIDも、衝突・ビュー名との重なり・`_` と数字で始まるIDの参照について上の規則で検査する(INV-46)
- 元のconstruct pathは metadata の `cdkPath` に残す
- 要素はIDの辞書順、関係は(from, to, kind)の順に並べる。スタックをまたぐ関係は点区切りの参照の(from, to, kind)の順。時刻や絶対パスは出力しない
- 生成した要素にはすべて `#generated` を付け、手書きビューからtagで絞れるようにする

**手書きファイルとの境界**

- 手書き側は [extend](https://likec4.dev/dsl/extend/) で、生成要素にtag、metadata、link、子要素を足せる
- LikeC4 1.61の `extend` はタイトルも説明文も上書きできない(`extend` の中の `description` はパースエラー)。そのため説明文は設定の `describe` かヒントAPIで与え、生成側に出力する。`describe` のない要素は、今までどおり `description` に親のconstruct pathを書く。`describe` のある要素だけ、その文字列で親のパスを置き換える。親のパスは `technology` などへ移さない。`cdkPath` とビューの枠(`group`)で読めるため。タイトルも同じ理由で設定の `title` で与える(INV-47)
- 外部システムと利用者は手書きで定義し、生成要素への関係も手書き側に書く
- 手書きビューが消えたIDを参照していたら、`check` が検出して失敗させる

**デプロイモデルの形(P2の実装、LikeC4 1.61.1 の `likec4 validate` で確認)**

- `model` の後ろ、`views` の前に `deployment` ブロックを置き、`specification` に `deploymentNode environment`、(リージョンのノードがあれば)`deploymentNode region`、`deploymentNode cfnStack` を element kind と relationship kind の間に足す。論理モデルと既存のビューは変えない。デプロイモデルを除いた出力は、manifest に `environment` がない assembly の出力とバイト単位で同じ(INV-43)
- Stage(manifest の入れ子の cloud assembly)ごとに `environment` を1つ置く。IDはStageのconstruct path(マスク後)を `toId` で正規化したもの(CDK Pipelines の `Dev-BLEAEcsAppPipeline/Dev` なら `devBLEAEcsAppPipelineDev`)、タイトルはその最後の部分、metadata の `cdkPath` はStageのconstruct path。Stageの外のスタック(Stageのないアプリのスタック、CDK Pipelines のパイプラインのスタック、CodePipeline の cross-region support stack)は、ID・タイトルとも `default` の `environment` に入れ、`cdkPath` は書かない。`default` を先に、残りをStageのconstruct path順に並べる
- `region` ノードは、manifest のスタックの `environment`(`aws://<account>/<region>`)がリージョンを書くときだけ作り、そのリージョンのスタックを入れる。IDはリージョン名を `toId` で正規化したもの(`apNortheast1`)、タイトルはリージョン名。`unknown-region`(環境に依存しないスタック)は推測で埋めず、スタックを `environment` の直下に置く。同じStageでリージョンが分かれるスタック(BLEAの `BLEAEcsFrontend` の `us-east-1` など)は別の `region` ノードに入る。リージョンのないスタックを先に、`region` ノードをリージョン名順に置く
- `cfnStack` のIDとタイトルは論理モデルの module と同じ。metadata に `cdkPath`(Stageを含むスタックのconstruct path)、`stackName`(manifest の `properties.stackName`、なければ artifact ID)、`unknown-account` でなければ `account`(マスクするので `************`)を書く。account をノードにしないのは、マスクした値ではアカウントを区別できず、マスクを外す設定もまだないため
- `cfnStack` の中には、そのStageのスタック(ネストしたスタック、ProductStack を含む)にある要素ごとに `instanceOf <module>.<要素>` をIDの辞書順に書く。Stageにない要素は置かない。LikeC4 は点区切りの参照で `_` と数字で始まるIDを解決できないので、そのような要素は置かずに警告する(論理モデルには残る)。製品テンプレートの箱の中の要素は `<箱>_<要素> = instanceOf <module>.<箱>.<要素>` と名前を付ける。LikeC4は名前のない instance を参照の最後の部分で名付けるので、スタックと箱に同じ最後のIDの要素があると衝突するため。その名前がスタックのほかの要素のIDと同じならエラーにする
- `environment` ごとに `deployment view <ID>` を出し、`title` はそのタイトル、`include` は `environment`・`region`・`cfnStack` のノードを `<ID>`、`<ID>.<region>`、`<ID>.<region>.<cfnStack>` の形で並べた後(1行1ノード、`deployment` ブロックと同じ順。`cfnStack` のノードのすぐ後にはその子 `<ID>.<region>.<cfnStack>.*` も書く)に `<ID>.**` を書く。LikeC4 1.61 は、子が1つだけのデプロイノードを、ビューが名前で含めないと枠として描かない(BLEA の ECS で、スタック1つのリージョンと、要素1つの support stack の枠が消えた)。また `<ID>.**` はビューの中で関係を持つ instance だけを描くので、`.*` がないと、どこからも参照されないテーブル・VPC などの instance が消える(fixture の databases と artifact-store では、デプロイビューに要素が1つも出なかった)。`environment` から要素までの枠がそろうと、どのStage・リージョン・スタックに何があるかを1枚で読める。関係は論理モデルから LikeC4 が引き継ぐ。Alarm・キーを置く `environment` のビューは、moduleのビューと同じく `exclude * where kind is alarm`・`exclude * where kind is key` で外す(`instanceOf` には残る)。CDKの内部(kind `internal`、INV-42)は `internals` 以外のビューに出さないので、デプロイモデルにも置かない(BLEA の ECS で Alarm 9個とその矢印が配置を読みにくくしたため)
- `environment` のIDが別のStageのID、Stageの外のスタックとStageで重なるか、論理モデルのビューの名前(`index`・`alarms`・`encryption`、スタックが2つ以上ならmoduleのID)と重なる場合と、リージョンのないスタックのIDが同じ `environment` の `region` ノードのIDと重なる場合は、生成時に終了コード2で止める。連番は付けない。moduleのIDが `_` と数字で始まるスタックは、点区切りで参照できないのでデプロイビューの `include` に名前を書かない(`<ID>.**` で描かれるが、関係のない instance は描かれない)
- crossRegionReferences は別のスタックを作らない(`Custom::CrossRegionExportWriter`・`Reader` は各スタックの中で隠す)ので、デプロイモデルでも特別に扱わない。CodePipeline の cross-region support stack は普通のスタックとして、manifest のリージョンの `region` ノードに置く

デプロイビューの書き方は [LikeC4のデプロイビュー](https://likec4.dev/dsl/deployment/views/) に従います。

## 8. インターフェース

利用者が触れるのはCLI、設定ファイル、CDK側ヒントAPIの3つです。ヒントAPIは任意で、導入しなくても図は生成できます。

**CLI**

| コマンド                  | 動作                                                       | 段階     |
| ------------------------- | ---------------------------------------------------------- | -------- |
| `cdk-likec4 gen`          | cloud assemblyを読み、`generated/model.c4` を書き出す      | P1(済み) |
| `cdk-likec4 check`        | 再生成し、コミット済みの生成物と差分があれば失敗する(CI用) | P1(済み) |
| `cdk-likec4 init`         | 設定ファイルと手書きファイルの雛形を作る                   | P2(済み) |
| `cdk-likec4 explain <id>` | 要素や関係がそうなった根拠を表示する                       | P2(済み) |
| `cdk-likec4 watch`        | `cdk.out` の変更を監視して再生成する                       | P3       |

**`explain` の引数と出力**

`cdk-likec4 explain <id>` と `cdk-likec4 explain <from> <to>`(`'<from> -> <to>'`、`'<from> -[<kind>]-> <to>'` の1引数も可)。`gen` と同じ生成を行い、判断の根拠をstdoutに出す。何も書き込まない。

- 1引数はまず全体を `<id>` として探し、何も指さないときだけ矢印で分ける。construct IDは `->` を含めるため。矢印が2つ以上あれば、両端がどちらも見つかる分け方を選ぶ。
- `<id>` は次の順で探す。module のID、`<module>.<要素>`、construct path(`cdkPath`。Stageの中ならStageから始まるpathも)、1つのmoduleにしかない要素のID、リソースのconstruct path(Stageから始まるpathでも、Stageを除いたpathでもよい。その下のリソースすべて)、logicalId(一致するリソースすべて。ネストしたスタックやStageで同じlogicalIdがあれば複数)。要素のIDが2つ以上のmoduleにあるとき、moduleのIDがほかのmoduleの要素のIDと同じときはエラーにする
- 関係: `model.c4` の関係と同じ kind・via・confidence・evidence を同じ順で出す。evidenceの先頭のlogicalIdが両端のmoduleのテンプレートにあれば、その型・construct path・テンプレートを添える(両端の要素に入ったリソースがあればそれだけを、なければmoduleの中で一致したものすべて)。同じ向きの関係は `model.c4` と同じく1本だけで、優先順で負けた推論は出さない。設定の `relations.minConfidence` より確度が低く `model.c4` に描かない関係も同じ行で出し、最後に `  not drawn: confidence <確度> is below relations.minConfidence <最小>` を足す(終了コード0)
- 要素: `cdkPath`、設定の `title`・`describe` があればその `title:`・`description:` の行、kind を決めた型、アイコン、要素に入ったリソース(logicalId・型・construct path・テンプレート。付属物として畳まれたものは畳まれる前の要素)、出入りする関係(kind・via・confidence。`model.c4` に描くものだけ)
- module: `cdkPath`、設定の `title`・`describe` があればその行、要素のID(`model.c4` と同じく rename の後のIDの辞書順)
- リソース: 次のどれか1つ。要素に入った(fold で入った要素と、付属物として畳まれたならその前の要素)、CDKが足すハンドラとして隠した(5章「CDK内部リソースを隠す規則」のどの規則か。construct、ネストしたスタック、使うのが隠したリソースだけ、読み込まれないレイヤー、隠したロールにだけ付くポリシー)、要素のない補助型、NestedStack の `AWS::CloudFormation::Stack`。kind `internal` の要素(INV-42)に入ったリソースは、隠した理由があればそれと、入った要素を出す
- IDは設定の `rename` の後のもの。renameした要素とmoduleは既定のIDでは見つからず、既定のID(`<module>.<要素>` でも要素のIDだけでも)を渡すと、近い候補の代わりに `"<既定のID>" is no id in model.c4: the config renames it to <新しいID>.` を出して終了コード2で止まる
- 一致するものがなければ、IDの末尾(`.` か `/` の後)も比べた編集距離で近い候補を最大5件添えて終了コード2で止まる
- 出力は決定的で、account IDをマスクする(マスクした `************` のpathでも探せる。account IDだけが違うpathのmoduleか要素が2つ以上あれば、そのマスクしたpathは一致したIDをすべて挙げたエラーで終了コード2にする。`rename` のキーと同じ扱い)。出すのはIRと生成の途中結果が持つ情報だけで、プロパティの参照からの関係のevidenceはリソースの `<logicalId>: <型>` なので、どのプロパティかは出さない
- 警告は出さない(`gen --verbose` で見る)

**`init` の動作**

`cdk-likec4 init [--out <dir>]`。作業ディレクトリに `cdk-likec4.config.ts` を、`--out` の親ディレクトリ(`check` がLikeC4のワークスペースとして読むところ。既定は `architecture/`)に `context.c4` と `views.c4` をこの順に書く。親ディレクトリがなければ作る。

- 雛形の文字列は固定で、時刻・パス・アプリの名前を含まない。cloud assemblyは読まない
- 例はすべてコメントで書く。何も指さない `rename`・`title` のキーは設定のエラーになり、要素のkindやビューの名前は、すでにある手書きファイルかスタックのIDと重なりうるため。雛形を足しても `gen` の出力と `check` の結果は変わらない
- 既存のファイルは上書きしない。あるファイルは `Kept <ファイル>, which already exists` と出して残し、ないファイルだけを書いて(`Wrote <ファイル>`)終了コード0にする。終了コード2で止める案は、`views.c4` だけを先に手で書いたアプリが残りの雛形を得られず、途中で失敗した後の再実行もできないのでとらない
- 書けないとき(`--out` の親がファイルであるなど)は、原因と直し方を示して終了コード2
- `--assembly`・`--root`・`--config`・`--verbose` とは同時に使えない(終了コード2)
- 雛形の設定ファイルは `cdk-likec4` から `defineConfig` をimportするので、読むには `cdk-likec4` がアプリの依存に入っている必要がある

共通オプションは `--assembly <dir>`(既定 `cdk.out`)、`--out <dir>`(既定 `architecture/generated`)、`--config <file>`(既定は作業ディレクトリの `cdk-likec4.config.ts` があればそれ)、`--verbose`(まとめの行が数えた警告を1件ずつ出す。`gen` と `check`)、`--root <dir>`(短い形 `-r`。`explain` ではassemblyが1つのときだけ。`--assembly`・`--config` とは同時に使えない)。終了コードは 0 = 成功、1 = 差分あり、2 = 入力または設定のエラー。synthを実行するオプションとIRを書き出すオプションは持たない(2章、4章)。

**`--root` の探索と実行**

`gen --root <dir>` と `check --root <dir>` は、`<dir>` の下のcloud assemblyをすべて見つけ、1つずつ「アプリのフォルダを作業ディレクトリにして `--assembly` で渡した単体実行」と同じ処理をする(INV-57)。

- 探索: `<dir>` の下を再帰的にたどる。cloud assemblyを見つけたらその中には入らない(Stageの `assembly-<Stage>` とassetを数えない)。`node_modules`、`.` で始まるディレクトリ、シンボリックリンクの下にも入らない。`cdk.json` の隣に `manifest.json` を持つディレクトリへのシンボリックリンクがあれば警告する
- cloud assemblyの判定: `manifest.json` がJSONで、文字列の `version` と、型が `aws:cloudformation:stack` か `cdk:tree` のartifactを持つこと。ほかの `manifest.json`(PWAのものなど)は飛ばす。JSONとして読めない `manifest.json` は、親に `cdk.json` があるか、隣に `tree.json` か `*.template.json` があれば壊れたassemblyとみなし、すべて挙げて終了コード2で止まる
- 読めないディレクトリか `manifest.json` があれば、図が黙って欠けないように終了コード2で止まる
- アプリのフォルダ: assemblyより上で最も近い、`cdk.json` のあるフォルダ。`<dir>` より上は見ない。なければassembly自身。`--out` と `cdk-likec4.config.ts` はここから解決する。設定のキーはアプリごとのconstruct pathなので、`--config` で1つの設定を共有することはできない
- 順序と表示: assemblyの `<dir>` からの相対パスのバイト順に回し、stdoutとstderrの各行の先頭に `<アプリのフォルダの相対パス>: ` を付ける(account IDはマスクする)。`<dir>` 自身がアプリのフォルダなら付けない
- 終了コード: 途中のアプリが失敗しても最後まで回し、アプリごとの終了コードの最大値を返す
- 1つも見つからないときと、2つ以上のassemblyが同じ `model.c4` に書くとき(1つのアプリに `cdk.out` と `cdk.out.prod` があるなど)は、何も書かずに終了コード2で止まる
- `explain <id> --root <dir>`: 探索とアプリのフォルダの決め方は同じ。assemblyがちょうど1つなら、アプリのフォルダを作業ディレクトリにして `--assembly` で渡した `explain` と同じ行を、先頭にアプリのフォルダを付けずに出す(探索の警告だけは加わる)。2つ以上なら、見つけたassemblyとアプリのフォルダを並べて終了コード2で止まる。1つもなければ `gen --root` と同じエラーにする

**設定ファイル** `cdk-likec4.config.ts`

`rename`・`title`・`describe`・`relations.minConfidence` を実装した(P2)。

```ts
import { defineConfig } from "cdk-likec4";

export default defineConfig({
  rename: { ApiStack: "api", "ApiStack/Handler": "api.orderHandler" },
  title: { "api.orderHandler": "注文ハンドラ" },
  describe: { "api.orderHandler": "注文を受け付ける", api: "注文 API" },
  relations: { minConfidence: "medium" },
});
```

- 読み込み: `gen`・`check`・`explain` は、作業ディレクトリに `cdk-likec4.config.ts` があれば読む。`--config <file>` で別のファイルを指定できる(作業ディレクトリからの相対パス)。指定したファイルがなければ終了コード2。ファイルがなければ既定値を使い、出力は設定ファイルがないときと同じ。設定項目のない設定(`{}`)も同じ(INV-49)
- 実行: Node.js 24 がファイルの型を取り除き、ES module として実行する。package.json の `type` が `commonjs` でも、`type` がなくても同じ。設定ファイルを複数の `.ts` に分けてもよい。設定ファイル自身と、作業ディレクトリの下にある `node_modules` の外の `.ts` も、`type` によらず ES module として読む。設定ファイルか作業ディレクトリがシンボリックリンクなら、リンク先のパスで判断する。そのため、設定ファイルとそこから import する `.ts` では次の書き方を使えない(読み込み中の例外として設定のエラーになる): 型を取り除くだけでは動かない構文(`enum`、値を持つ `namespace`、constructor の引数プロパティ、`export =`、`import x = require()`)、拡張子のない相対 import とディレクトリの import と `.js` の相対 import(`.ts` まで書く)、型だけのものを `type` なしで import すること、import 属性(`with { type: "json" }`)のない JSON の import、CommonJS の構文(`require()`、`module.exports`)、読み込み時に評価される `__dirname`・`__filename`。CommonJS の構文を見分けて CommonJS として読むことはしない(公開されている CDK アプリ1,000件の調査で、CommonJS の構文だけが原因で設定から import できないのは1.5%で、多くは上のほかの書き方に当たるため)。`.js`・`.cts`・`.mts` と `node_modules` のファイルは package.json の `type` と拡張子に従う。`defineConfig` は値をそのまま返す関数で、型を付けるためだけにある。default export だけを読み、値は文字列と plain object に限る(関数、配列、クラスのインスタンスは設定のエラー)
- 任意のコードの実行: 設定ファイルは利用者のコードとして、利用者の権限で実行する。`cdk synth` が CDK アプリを実行するのと同じで、サンドボックスには入れない。実行するのは作業ディレクトリの `cdk-likec4.config.ts` か `--config` で指定したファイルだけで、生成器に渡るのは default export のデータだけなので、出力は cloud assembly とそのデータだけで決まる(9章の決定性)。信頼できない PR に CI で `check` を実行すると、その PR の設定ファイルも実行される。その PR の CDK アプリを `cdk synth` するのと同じ扱いになる
- `rename`: キーはスタックか要素のconstruct path(`model.c4` の `cdkPath`。account IDは生のままでもマスクしてもよい)。値は、スタックならmoduleのID、要素なら `<module>.<id>` か `<id>`。点の前は、renameした後のその要素のmoduleのIDと同じでなければならない。製品テンプレートの箱も要素と同じくconstruct pathで指し、箱の中の要素の `<id>` は箱の中のIDになる。IDは英字か、`_` の並びの後の英字で始まり(LikeC4は `_` だけのIDを読まず、`_` と数字で始まるIDを点の後で解決しないので、別のmoduleからの関係と `instanceOf` が参照できない)、英数字と `_` だけからなり、LikeC4のキーワード(`RESERVED_IDS`。`TopBottom` などの大文字で始まるものを含む)でないもの。変わるのはIDだけ(7章「IDと順序の規則」、INV-46)
- `title`: キーはrenameした後のLikeC4のID(`<module>` か `<module>.<要素>`。製品テンプレートの箱とその中の要素は `<module>.<箱>` と `<module>.<箱>.<要素>`)。moduleと要素のタイトル(既定はconstruct pathの最後の部分)をその文字列にする。moduleのタイトルは、ビューでmoduleの代わりに描く枠(`group`)のタイトルにもなる。LikeC4の `extend` はタイトルを変えられないため設定で与える
- `describe`: キーは `title` と同じ。要素の `description`(既定は親のconstruct path)をその文字列にし、moduleには `description` を足す(INV-47)
- `title`・`describe` の文字列はaccount IDをマスクし、制御文字(U+0000〜U+001F、U+007F〜U+009F)を空白にする。そのあと空白しか残らない文字列はLikeC4が表示せずIDに戻すため、設定のエラーにする
- `relations.minConfidence`: `"low"`・`"medium"`・`"high"` のどれか。既定は `"medium"`。向きごとに1本に決めた後の関係のうち、確度がこれより低いものを `model.c4` に描かない。今の推論規則は `low` を出さないので、既定では何も外れない。外した関係は `explain <from> <to>` で見られる(INV-48)
- エラー(終了コード2、メッセージは指定したとおりのファイル名を示す): 読み込み中の例外、default export がない、知らないキー(近いキーを添える)、まだ読まないキー、文字列の対応でない値、`relations` の知らないキー、確度でない値、IDにならない値、空白しか残らない `title`・`describe`。キーが何も指さないとき(`rename` のキーがどのスタックと要素の `cdkPath` でもない、`title`・`describe` のキーがrenameした後のどのIDでもない)は、そうしたキーをすべて辞書順に、近い候補を最大5件ずつ添えて1つのエラーにする。renameした後のIDが衝突したら、7章の衝突のエラーになる
- まだ読まないキー(設定のエラーになる): `assembly`・`out`(CLIの `--assembly`・`--out` を使う)、`stages`、`fold`、`kinds`、`maskAccountId`。`type()`・`fqn()` もまだない。予定の形は次のとおり

```ts
import { defineConfig, type, fqn } from "cdk-likec4";

export default defineConfig({
  assembly: "cdk.out",
  out: "architecture/generated",
  stages: { include: ["Dev", "Prod"] },
  fold: {
    hide: [type("AWS::IAM::*"), type("AWS::Logs::*"), type("Custom::*")],
    collapse: [fqn("aws-cdk-lib.aws_ecs_patterns.*")],
  },
  kinds: { "AWS::OpenSearchService::Domain": "database" },
  maskAccountId: true,
});
```

**CDK側ヒントAPI** `@cdk-likec4/hints`

```ts
import { Diagram } from "@cdk-likec4/hints";

Diagram.of(queue).kind("queue").title("注文キュー").tag("critical");
Diagram.of(auditBucket).hide();
Diagram.relate(handler, Diagram.external("stripe"), "calls");
```

- ヒントはconstructのmetadataとして記録する。テンプレートには影響せず、デプロイ結果は変わらない
- Loaderは `manifest.json` のmetadataからヒントを読む
- `Diagram.external('stripe')` は、手書き側で定義した外部システム `stripe` への参照を表す
- 優先順位は ヒント > 設定ファイル > 既定規則

## 9. 非機能要件

最優先は決定性です。生成物をGitでレビューする前提が、これに依存します。

| 項目         | 要件                                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 決定性       | 同じcloud assemblyと設定から、バイト単位で同じ出力を得る。時刻、乱数、絶対パス、OS依存の改行を含めない                                                                    |
| 性能         | 1,000リソースのassemblyを5秒以内に生成する(synthを除く。目標値。`npm run perf` で確かめる)                                                                                |
| 実行環境     | Node.js 24(開発・利用とも。`engines` は `>=24.11.0 <25`)。OSはLinux・macOS・Windows。CIは `engines` の下限と3つのOSでテストする。メッセージのパスの区切りはどのOSでも `/` |
| CDK互換      | aws-cdk-lib v2。cloud assemblyのスキーマバージョンを検査する                                                                                                              |
| LikeC4互換   | 対応は `likec4` の `^1.61.1`(peerDependency)。CIはlockの1.62.0、週次の `compat.yml` はnpmの最新版で互換テストを回す                                                       |
| セキュリティ | account IDは既定でマスクする。環境変数の値とシークレットは出力しない。生成時にネットワークへアクセスしない                                                                |
| エラー       | 入力の不備は原因と直し方を示して停止する。推論できない箇所は警告にとどめ、生成は続ける                                                                                    |

**テスト方針**

- ゴールデンテスト: サンプルCDKアプリの `cdk.out` から期待どおりの `.c4` が出ることを確かめる
- 生成物をLikeC4の検証にかけ、構文エラーと参照切れがないことを確かめる
- 推論規則は、1規則ずつ最小のテンプレートで単体テストする
- 同じ入力を2回生成して差分がないことを、CIで毎回確かめる

## 10. ロードマップ

v1.0まで準備 + 5フェーズ、合計約21週を見込みます。期間は1〜2人が兼業で進める前提の目安で、開始日が未定のため日付は置いていません。

各フェーズは完了条件を満たしてから次へ進みます。版番号はフェーズに結びつけず、mainに入った変更を0.xの版でnpmに出します。0.1.0・0.2.0・0.2.1・0.2.2・0.2.3・0.2.4はどれもP1の途中の版で、P2の内容は入っていません。フェーズと結びつけるのは、P4の完了で出すv1.0だけです。

**準備(約1週)**

- steering（AGENTS.md・CLAUDE.md）・README・不変条件の文書を本仕様に揃える。Node 24 固定、単一パッケージで開始する
- 完了条件: AGENTS.md・CLAUDE.md・README・`docs/invariants.md` が本仕様と矛盾しない

**P0 PoC(約2週)**

- 単一Stage・単一スタックの `cdk.out` から `model.c4` を出力する
- 畳み込みは既定規則の1と3、関係推論はIAMポリシーだけに絞る
- 3章・5章・7章の「PoCで確定」とした項目を実物で確かめる
- 完了条件: サンプル3種(API + Lambda + DynamoDB、ECS Fargate、イベント駆動)がLikeC4で描画できる

**P1 MVP(約4週、進行中)**

- `gen` と `check`、決定的な出力、ゴールデンテスト(済み)
- 畳み込みの既定規則すべて(済み。規則2・4は実装せずに外した。理由は5章「畳み込みの既定規則」)
- IAM、イベントソース、統合設定、プロパティの参照(表)、セキュリティグループの規則、Canaryの環境変数からの推論。`crossRegionReferences` を含むスタック間参照の解決(済み)
- CDKが足す内部のハンドラ(LogRetention、S3通知、`AwsCustomResource`、`BucketDeployment`、`CustomResourceProvider`)を図から隠し、`custom_resources.Provider` は1つの要素に畳む(5章「CDK内部リソースを隠す規則」「PoCで確定した畳み込みの挙動」)。CustomResource自体は型名の有無によらず隠す(5章「畳み込みの既定規則」の規則3)(済み)
- 隠したハンドラと、どの要素にも吸収されないカスタムリソースを kind `internal` の要素として、`ServiceToken` の関係とともに確認用の `internals` ビューにだけ描く。ほかのビューは変えない(5章「CDKの内部を描く規則」、7章)(済み)
- npm公開とREADME(済み)
- moduleのビューで、要素をconstruct path(BLEAの `EcsApp`・`Datastore`、`Api/LambdaNodejs` など、深さによらない)ごとにLikeC4の `group` の枠にまとめる(7章の出力規則)。枠はビューにだけ書き、要素のIDは変えない(済み)
- kindを決めたCloudFormationの種別からLikeC4同梱のAWSアイコン(`aws:` で始まるもの)を割り当てて出力する(5章「アイコンの既定対応」)。`diagram:export` はGraphviz経由のSVGでアイコンを描かないため、`diagram:png` でLikeC4のUIを描画して確かめる(済み)
- 計画になかったがP1で入ったもの(済み): Stageごとのスタックを論理モデルに1つにまとめることとNestedStack(5章「論理要素の同一性」)、付属物と親IDの参照で畳む部品(5章)、`alarms`・`encryption` ビュー(7章)、CodePipelineのデプロイ先とアクションの推論とService CatalogのProductStack(3章・6章)、警告のまとめと `--verbose`(6章)
- 完了条件: 実案件1件で、生成物を手で直さずに使える図になる
- 判定(2026-12-15、満たした): BLEA `d74b0ca` の `guest-serverless-api-sample` を main `260d0f3` の `gen` に通し、出力を手で直さずに `check`(LikeC4の検証を含む)が終了コード0で通った。補助型でないリソースはすべて箱になり、孤立した箱と誤った矢印はなく、警告はライブラリが足すIAM文の件数をまとめた1行だけだった。BLEAのほかの8エントリも `gen`・`check` は通るが、孤立した箱や箱の数の課題が残る(#106・#107・#108・#145)。P1の項目で最後に残っていた #95 は、規則2・4を外すと決めた

**P2(約4週)**

- 複数Stageとデプロイモデル(`instanceOf`)。Stage・リージョン・スタックのデプロイノードとStageごとのデプロイビュー(7章「デプロイモデルの形」、完了)
- 設定ファイルと `init`、`explain`。`explain` は完了(8章「`explain` の引数と出力」)。`init` も完了(8章「`init` の動作」)。設定ファイルは `rename`・`title`・`describe`・`relations.minConfidence` と `--config` が済み(8章「設定ファイル」)。残りは `assembly`・`out`・`stages`・`fold`・`kinds`・`maskAccountId`
- 完了条件: DevとProdの2 Stageを持つアプリで、デプロイビューの配置が正しい

**P3(約4週)**

- `watch`、ヒントAPI(TypeScript)。`rename` はP2の設定ファイルで済み
- GitHub Action: PRに図の差分を表示する
- 完了条件: PRで図の差分が自動でコメントされる

**P4 v1.0(約6週)**

- 設定形式と `model.c4` の形(要素のIDの規則を含む)の凍結
- ヒントAPIの多言語対応(jsii)、ドキュメントサイト、LikeC4互換表
- 完了条件: 破壊的変更なしで2リリース続く

## 11. リスクと未決事項

最大のリスクは関係推論の誤りです。間違った矢印が1本あるだけで、図全体が信用されなくなります。

| リスク                                     | 対策                                                                                                                         |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| 関係推論の誤り                             | 確度と根拠を全エッジに持たせる。既定は確度medium以上のみ出力(設定の `relations.minConfidence`)。`explain` で根拠を確認できる |
| construct pathの変更で手書きビューが壊れる | `check` で参照切れを検出する。`rename` で旧IDを維持できる                                                                    |
| cloud assemblyの形式変更                   | Loaderを薄い層に隔離する。スキーマバージョンを検査する。toolkit-libの読み込みAPIの利用を検討する                             |
| LikeC4 DSLの破壊的変更                     | 対応バージョンの範囲を固定する。週次の互換テストで早期に検知する                                                             |
| synthがCIで遅い・失敗する                  | synthを実行せず、既存の `cdk.out` だけを読む                                                                                 |
| 大規模アプリで図が読めない                 | 既定ビューはStack単位に分け、construct pathの枠でまとめる(7章)                                                               |

**未決事項**

- [ ] プロジェクト名とnpmスコープ(リポ名は `cdk-likec4`)
- [ ] ライセンス(MITかApache-2.0か。リポは現在 MIT)
- [x] Stackを論理モデルのグループにも使うか、平坦化するか。使う。スタックごとに `module` を1つ置く(7章の `model.c4` の形)
- [x] `extend` で説明文を上書きできるか。できない。LikeC4 1.61では `extend` の中の `description` がパースエラーになる(7章「手書きファイルとの境界」)
- [x] DSLテキストを直接出力するか、LikeC4のBuilder APIを経由するか。テキストを直接出力する(`src/core/emit.ts`。`likec4` は `check` の検証にだけ使う)
- [x] LikeC4同梱のAWSアイコンとkindの対応表。CloudFormationの種別からアイコンを決める表 `ICON_RULES` にした(5章「アイコンの既定対応」)
- [x] `DescribeTable`、`GetQueueUrl`、`GetQueueAttributes` のようなメタデータ取得のアクションもreadに数えるか。数えない(6章のIAMアクションの分類)
- [ ] ECSのサービス(子ID `Service`)を主リソースとして扱う慣例を足すか
- [x] Mermaidなど他形式のEmitterをどのフェーズで入れるか。入れない。cdk-likec4自身は他形式のEmitterを持たず、LikeC4のCLIで変換する(READMEの「他の形式に変換する」)

## 参考

- [LikeC4: Deployment Model](https://likec4.dev/dsl/deployment/model/)
- [LikeC4: Deployment Views](https://likec4.dev/dsl/deployment/views/)
- [LikeC4: Extend](https://likec4.dev/dsl/extend/)
- [@aws-cdk/toolkit-lib: tree.d.ts](https://cdn.jsdelivr.net/npm/@aws-cdk/toolkit-lib@1.26.2/lib/api/tree.d.ts)
