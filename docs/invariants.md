# Invariants

`INV-<n>` は再利用・付け直しをしない。変更時は同じ PR で仕様・図・PBT を更新する。
`npm run trace` は各 ID が `tests/*.pbt.test.ts` のテスト名に存在することを検査する。
これは意味の証明ではない。PBT のアサーションとモデル検査は別途実行する。

INV-2〜5 はゴールデンテスト用サンプル 1 号（`fixtures/artifact-store/`、S3 + SSM）の性質。
INV-6 以降は生成器（`src/`）の性質。[仕様](spec.md) を参照。

| ID    | 守る条件                                                                                                                                                                           | 検証                                             |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| INV-1 | 廃止。INV-7 に置き換え。                                                                                                                                                           | -                                                |
| INV-2 | 全リソースに入力どおりの Project / Stage タグが付く。                                                                                                                              | stack.pbt.test.ts                                |
| INV-3 | S3 は public access 全遮断・AES256・versioning 有効・削除/置換時 Retain。                                                                                                          | stack.pbt.test.ts                                |
| INV-4 | project は英小文字で始まる1–20文字の英小文字/数字/ハイフン。stage は dev/test/prod。SSM 名は `/<project>-<stage>/bucket-name`。不正 project は拒否し、切り詰め・暗黙正規化しない。 | naming.pbt.test.ts、stack.pbt.test.ts            |
| INV-5 | SSM の値は S3 の Ref。形式モデルの全到達状態で catalogReady ⇒ bucketReady。                                                                                                        | stack.pbt.test.ts、formal/src/deployment.ts      |
| INV-6 | 生成物は入力だけで決まる。tree.json の children と template の Resources のキー順を変えても `model.c4` はバイト単位で同じ。改行は `\n`、時刻・絶対パスを含まない。                 | generator.pbt.test.ts、cli.test.ts（ゴールデン） |
| INV-7 | 補助型以外の全リソースはちょうど 1 つの要素の cfnTypes に吸収される。補助型（spec 5章 規則3）は高々 1 つ。要素 ID は一意。                                                         | generator.pbt.test.ts                            |
| INV-8 | lowerCamelCase 正規化後に兄弟の ID が衝突したら生成を止める。連番で回避しない。                                                                                                    | generator.pbt.test.ts                            |

## 範囲と再現

サンプルの PBT は有効な project/stage を生成して毎回 synth する（既定100回）。
生成器の PBT は construct 木とリソース型を生成し、synth を介さず Extractor 以降を回す。
`FC_RUNS=1000 FC_SEED=42 npm run test:pbt` で回数・seed を指定できる。
失敗時 fast-check が出す seed/path を保存し、`fc.assert` の path に指定して縮小例を再実行する。

形式モデルは CloudFormation の Ref 依存の順序抽象。S3 の Retain は物理削除を抑止するため、
モデルの deleteBucket は「管理対象グラフからの削除」であって実バケット削除ではない。
AWS API の成功、IAM、障害、ロールバック、データの安全性までは証明しない。
