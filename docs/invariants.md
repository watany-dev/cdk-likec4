# Invariants

`INV-<n>` は再利用・付け直しをしない。変更時は同じ PR で仕様・図・PBT を更新する。
`npm run trace` は各 ID が `tests/*.pbt.test.ts` のテスト名に存在することを検査する。
これは意味の証明ではない。PBT のアサーションとモデル検査は別途実行する。

INV-2〜5 は、ゴールデンテスト用サンプル 1 号 `fixtures/artifact-store/`（S3 + SSM）とその生成済み期待図 `expected/model.c4` の性質。INV-1 は廃止した。
INV-6〜10 は生成器（`src/`）の性質で、4 つの fixture と fast-check が生成する最小の assembly で検査する。
INV-11 と INV-12 は CLI（`src/cli/`）の `check` の性質で、4 つの fixture の期待図に fast-check で編集を加えたり、期待図の要素を参照する手書きビューを置いたりして検査する。
INV-7 と INV-10 は、小さい construct ツリーの全通りでも `npm run verify:fold` で検査する。
[仕様](spec.md) を参照。

| ID     | 守る条件                                                                                                                                                                                                                                                                                                                                                                                                                        | 検証                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| INV-1  | 廃止。手書きの期待図とリソースの照合は、生成した期待図とのゴールデンテストに置き換えた。番号は再利用しない。                                                                                                                                                                                                                                                                                                                    | なし                                          |
| INV-2  | 全リソースに入力どおりの Project / Stage タグが付く。                                                                                                                                                                                                                                                                                                                                                                           | stack.pbt.test.ts                             |
| INV-3  | S3 は public access 全遮断・AES256・versioning 有効・削除/置換時 Retain。                                                                                                                                                                                                                                                                                                                                                       | stack.pbt.test.ts                             |
| INV-4  | project は英小文字で始まる1–20文字の英小文字/数字/ハイフン。stage は dev/test/prod。SSM 名は `/<project>-<stage>/bucket-name`。不正 project は拒否し、切り詰め・暗黙正規化しない。                                                                                                                                                                                                                                              | naming.pbt.test.ts、stack.pbt.test.ts         |
| INV-5  | SSM の値は S3 の Ref。P0 の生成図は IAM 由来の関係だけを出すため、生成した期待図には bucket と catalog の要素があり、両者の間に矢印はない。形式モデルの全到達状態で catalogReady ⇒ bucketReady。                                                                                                                                                                                                                                | stack.pbt.test.ts、formal/src/deployment.ts   |
| INV-6  | 生成器は決定的。同じ cloud assembly から毎回同じバイト列を出し、JSON のキー順・リソース順を入れ替えても出力は変わらない。出力に CR、12桁の数字（account ID）、assembly・一時ディレクトリ・作業ディレクトリの絶対パスを含めない。                                                                                                                                                                                                | generator.pbt.test.ts、golden.test.ts         |
| INV-7  | 補助型でないリソースは、ちょうど1つの葉要素に吸収される。吸収先はリソースのパスの祖先か自身で、要素同士は入れ子にならない。補助型のリソースは祖先の要素に吸収されるか、要素がなければ捨てられる。                                                                                                                                                                                                                               | generator.pbt.test.ts、scripts/verify-fold.ts |
| INV-8  | 正規化後の ID は `[A-Za-z0-9_]` だけで、数字始まりと LikeC4 の予約語を含まない。異なる construct path が同じ ID になったら InputError で止め、連番を付けない。                                                                                                                                                                                                                                                                  | generator.pbt.test.ts                         |
| INV-9  | 出力する関係はすべて via・confidence・evidence（policy の logicalId とアクション）を持ち、ロールを使う側（principal）の要素 → 対象リソースの要素を向く。自分自身への関係と Resource `*` からの関係は出さない。                                                                                                                                                                                                                  | generator.pbt.test.ts                         |
| INV-10 | 補助型でない主リソース（子 ID が `Resource` または `Default`）を持つ construct は分割されず、配下のリソースごと自身か祖先の1つの要素に吸収される。要素になるのは、そうした construct か、補助型でないリソースのパスだけ。                                                                                                                                                                                                       | generator.pbt.test.ts、scripts/verify-fold.ts |
| INV-11 | `check` は `gen` と同じ生成結果をコミット済みの `model.c4` とバイト単位で比べる。`gen` 直後は終了コード0、`model.c4` が1バイトでも違えば（欠落を含む）1、入力エラーは2。`check` は何も書き込まない。                                                                                                                                                                                                                            | cli.pbt.test.ts、cli.test.ts                  |
| INV-12 | `check` は `model.c4` が一致したあと、`--out` の親ディレクトリを LikeC4 のワークスペースとして読む。手書きファイルが生成要素にない ID を参照するなど LikeC4 のエラーが1件でもあれば終了コード1で、各エラーを `<ファイル>:<1始まりの行>: <メッセージ>` の形で（ファイル, 行, メッセージ）順・重複なしで stderr に出す。生成要素だけを参照していれば0。ファイルは `--out` の指定から作るパスで、LikeC4 が返す絶対パスを出さない。 | cli.pbt.test.ts、cli.test.ts                  |

## 範囲と再現

PBT は有効な project/stage を生成して毎回 synth する（既定100回）。
INV-12 は1件ごとに LikeC4 でワークスペースを2回読むため、`FC_RUNS` の1/10（切り上げ）回だけ回す。参照の形は `view` の `include` 1か所だけで、`extend` などほかの形は cli.test.ts の例で見る。何をエラーとするかは LikeC4 の判定に従い、本ツールは検査しない。
`FC_RUNS=1000 FC_SEED=42 npm run test:pbt` で回数・seed を指定できる。
失敗時 fast-check が出す seed/path を保存し、`fc.assert` の path に指定して縮小例を再実行する。

`npm run verify:fold`（`scripts/verify-fold.ts`）は fold の有界全探索。stack の下に最大5ノードの construct ツリーを、
子 ID `Resource`・`Default`・`Fn`・`Fn2` と各ノードの中身（リソースなし / 補助型 `AWS::IAM::Role` / 補助型でない `AWS::SQS::Queue`、葉は必ずリソース）の
全組み合わせ 777,105 通りで列挙し、テスト用 assembly から実際の `extract` と `fold` を通して INV-7 と INV-10 を検査する。
fold は要素と吸収先を決めるとき型を `isAuxiliary` でしか区別しないため、型は2種で足りる。`Fn2` は `Fn` と文字列が前方一致するので、`/` 区切りを無視したパス比較も反例になる。
列挙数は独立に数えた組み合わせ数と照合し、続けて `src/core/fold.ts` を1か所ずつ壊した変種（スクリプトの `MUTANTS`）がすべて反例を出すこと（negative control）を確かめる。
上限内の全入力で成り立つことを示すだけで、任意サイズの証明ではない。6ノード以上は PBT の標本だけが見る（`npm run verify:fold -- 6` で6ノードまでの 15,683,985 通りを全探索できるが、約10分かかる）。
kind の決定と `Resource`/`Default` の優先順、補助型の分類（`registry.ts` の表）そのもの、ID 正規化は対象外で、unit test と INV-8 が見る。
手順・反例の読み方・カバレッジ記録は `.claude/skills/verify-fold/SKILL.md`。

形式モデルは CloudFormation の Ref 依存の順序抽象。S3 の Retain は物理削除を抑止するため、
モデルの deleteBucket は「管理対象グラフからの削除」であって実バケット削除ではない。
AWS API の成功、IAM、障害、ロールバック、データの安全性までは証明しない。
