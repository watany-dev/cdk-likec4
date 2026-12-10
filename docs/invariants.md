# Invariants

`INV-<n>` は再利用・付け直しをしない。変更時は同じ PR で仕様・図・PBT を更新する。
`npm run trace` は各 ID が `tests/*.pbt.test.ts` のテスト名に存在することを検査する。
これは意味の証明ではない。PBT のアサーションとモデル検査は別途実行する。

INV-2〜5 は、ゴールデンテスト用サンプル 1 号 `fixtures/artifact-store/`（S3 + SSM）とその生成済み期待図 `expected/model.c4` の性質。INV-1 は廃止した。
INV-6〜9 は生成器（`src/`）の性質で、4 つの fixture と fast-check が生成する最小の assembly で検査する。
[仕様](spec.md) を参照。

| ID    | 守る条件                                                                                                                                                                                                                         | 検証                                        |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| INV-1 | 廃止。手書きの期待図とリソースの照合は、生成した期待図とのゴールデンテストに置き換えた。番号は再利用しない。                                                                                                                     | なし                                        |
| INV-2 | 全リソースに入力どおりの Project / Stage タグが付く。                                                                                                                                                                            | stack.pbt.test.ts                           |
| INV-3 | S3 は public access 全遮断・AES256・versioning 有効・削除/置換時 Retain。                                                                                                                                                        | stack.pbt.test.ts                           |
| INV-4 | project は英小文字で始まる1–20文字の英小文字/数字/ハイフン。stage は dev/test/prod。SSM 名は `/<project>-<stage>/bucket-name`。不正 project は拒否し、切り詰め・暗黙正規化しない。                                               | naming.pbt.test.ts、stack.pbt.test.ts       |
| INV-5 | SSM の値は S3 の Ref。P0 の生成図は IAM 由来の関係だけを出すため、生成した期待図には bucket と catalog の要素があり、両者の間に矢印はない。形式モデルの全到達状態で catalogReady ⇒ bucketReady。                                 | stack.pbt.test.ts、formal/src/deployment.ts |
| INV-6 | 生成器は決定的。同じ cloud assembly から毎回同じバイト列を出し、JSON のキー順・リソース順を入れ替えても出力は変わらない。出力に CR、12桁の数字（account ID）、assembly・一時ディレクトリ・作業ディレクトリの絶対パスを含めない。 | generator.pbt.test.ts、golden.test.ts       |
| INV-7 | 補助型でないリソースは、ちょうど1つの葉要素に吸収される。吸収先はリソースのパスの祖先か自身で、要素同士は入れ子にならない。補助型のリソースは祖先の要素に吸収されるか、要素がなければ捨てられる。                                | generator.pbt.test.ts                       |
| INV-8 | 正規化後の ID は `[A-Za-z0-9_]` だけで、数字始まりと LikeC4 の予約語を含まない。異なる construct path が同じ ID になったら InputError で止め、連番を付けない。                                                                   | generator.pbt.test.ts                       |
| INV-9 | 出力する関係はすべて via・confidence・evidence（policy の logicalId とアクション）を持ち、ロールを使う側（principal）の要素 → 対象リソースの要素を向く。自分自身への関係と Resource `*` からの関係は出さない。                   | generator.pbt.test.ts                       |

## 範囲と再現

PBT は有効な project/stage を生成して毎回 synth する（既定100回）。
`FC_RUNS=1000 FC_SEED=42 npm run test:pbt` で回数・seed を指定できる。
失敗時 fast-check が出す seed/path を保存し、`fc.assert` の path に指定して縮小例を再実行する。

形式モデルは CloudFormation の Ref 依存の順序抽象。S3 の Retain は物理削除を抑止するため、
モデルの deleteBucket は「管理対象グラフからの削除」であって実バケット削除ではない。
AWS API の成功、IAM、障害、ロールバック、データの安全性までは証明しない。
