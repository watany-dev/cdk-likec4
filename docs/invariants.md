# Invariants

`INV-<n>` は再利用・付け直しをしない。変更時は同じ PR で仕様・図・PBT を更新する。
`npm run trace` は各 ID が `tests/*.pbt.test.ts` のテスト名に存在することを検査する。
これは意味の証明ではない。PBT のアサーションとモデル検査は別途実行する。

INV-2〜5 は、ゴールデンテスト用サンプル 1 号 `fixtures/artifact-store/`（S3 + SSM）とその生成済み期待図 `expected/model.c4` の性質。INV-1 は廃止した。
生成器の不変条件（決定性、関係の向きと根拠、ID 正規化の衝突検出など）は、実装とテストを足す PR で
次の番号から追加する。[仕様](spec.md) を参照。

| ID    | 守る条件                                                                                                                                                                                         | 検証                                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| INV-1 | 廃止。手書きの期待図とリソースの照合は、生成した期待図とのゴールデンテストに置き換えた。番号は再利用しない。                                                                                     | なし                                        |
| INV-2 | 全リソースに入力どおりの Project / Stage タグが付く。                                                                                                                                            | stack.pbt.test.ts                           |
| INV-3 | S3 は public access 全遮断・AES256・versioning 有効・削除/置換時 Retain。                                                                                                                        | stack.pbt.test.ts                           |
| INV-4 | project は英小文字で始まる1–20文字の英小文字/数字/ハイフン。stage は dev/test/prod。SSM 名は `/<project>-<stage>/bucket-name`。不正 project は拒否し、切り詰め・暗黙正規化しない。               | naming.pbt.test.ts、stack.pbt.test.ts       |
| INV-5 | SSM の値は S3 の Ref。P0 の生成図は IAM 由来の関係だけを出すため、生成した期待図には bucket と catalog の要素があり、両者の間に矢印はない。形式モデルの全到達状態で catalogReady ⇒ bucketReady。 | stack.pbt.test.ts、formal/src/deployment.ts |

## 範囲と再現

PBT は有効な project/stage を生成して毎回 synth する（既定100回）。
`FC_RUNS=1000 FC_SEED=42 npm run test:pbt` で回数・seed を指定できる。
失敗時 fast-check が出す seed/path を保存し、`fc.assert` の path に指定して縮小例を再実行する。

形式モデルは CloudFormation の Ref 依存の順序抽象。S3 の Retain は物理削除を抑止するため、
モデルの deleteBucket は「管理対象グラフからの削除」であって実バケット削除ではない。
AWS API の成功、IAM、障害、ロールバック、データの安全性までは証明しない。
