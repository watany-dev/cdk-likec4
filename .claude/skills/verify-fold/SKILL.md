---
name: verify-fold
description: 生成器の fold（src/core/fold.ts）やその入力（registry.ts の補助型判定、extract.ts、assembly.ts、ir.ts の Model）、畳み込み規則を変えたとき、5ノードまでの全 construct ツリーを実際の extract/fold に通して INV-7/INV-10/INV-26 を検査し、反例を読み、検証をコードに同期する。
---

# fold の有界全探索（INV-7 / INV-10 / INV-26）

## 何を守るか

- 性質: stack の下の construct ツリーとリソース配置がどうであっても、補助型でないリソースはちょうど1つの要素に吸収され、
  要素は入れ子にならず、補助型だけの部分木は要素を作らず、補助型でない主リソース（子 ID `Resource`/`Default`）を持つ construct は
  自身か祖先の1つの要素にまとめられる（規則1）。fqn が `custom_resources.Provider` の construct も、配下に補助型でないリソースがあれば
  同じく自身か祖先の1つの要素にまとめられる（INV-26）。
- 害: これが崩れると、図からリソースが消える、同じリソースが2つの箱に出る、1つの L2 construct や Provider が複数の箱に割れる、
  IAM ロールだけの箱が出る、といった誤った図が PR に載り、IAM 由来の矢印も吸収先を失う。

契約（`tests/fold-contract.ts` の `foldViolations`）は、kind を除く fold の出力（要素のパス・`cfnTypes`・`absorbedBy`）を一意に決める。
要素の集合は「規則1の construct、補助型でないリソースを配下に持つ Provider、補助型でないリソースのパス」のうち、同じ集合の中に祖先を持たない最も外側のものだけになる。

## このスキルを使うとき

次のどれかを変える差分なら `npm run verify:fold` を回す。`npm run check` にも入っている。

- `src/core/fold.ts`（`fold`、`PRIMARY_CHILD_IDS`）
- `src/core/registry.ts` の `AUXILIARY_TYPES`・`matches`・`isAuxiliary`・`UNSPLIT_CONSTRUCT_FQNS`
- `src/core/extract.ts`（`extract`、`findNode`）、`src/core/assembly.ts`（`stackLayout`、`parseTree`、`parseTemplate`）、`src/core/ir.ts` の `Model`/`Node`
- `docs/spec.md` の「畳み込みの既定規則」「PoCで確定した畳み込みの挙動」
- 検査そのもの: `tests/fold-contract.ts`、`tests/helpers.ts` の `assembly`、`scripts/verify-fold.ts`

`emit.ts`・`infer-iam.ts` は fold の出力を使うだけなので対象外。ただしこの性質に依存している。

## 実行

```sh
npm run verify:fold         # 777,105 通り × 2（Provider なし / あり）、1コアで約40秒
npm run verify:fold -- 6    # 6ノードまで 15,683,985 通り × 2、約20分
```

Node 24（`package.json` の `engines`）と、ルートの devDependencies に固定した `tsx` だけを使う。AWS もネットワークも使わない。

## 結果の読み方

成功は終了コード 0 で、次の2種類の行が出る。

```
INV-7, INV-10 and INV-26 hold for all 777105 placements of up to 5 construct-tree nodes (...) in 39.7s.
Negative control caught as INV-10: Default is not a primary child id. Counterexample: AWS::SQS::Queue at Fn2/Default.
```

2行目以降は negative control。`scripts/verify-fold.ts` の `MUTANTS` が `src/core/fold.ts` の文字列を1か所ずつ壊した一時コピーを作り、
同じ探索で反例が出ることを毎回確かめる。全変種が捕まらないと成功にならない。

失敗の種類と対処:

| 出力                                                         | 意味                                                                                                     | 対処                                                                           |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `fold breaks the contract after N placements.`               | 実際の fold が契約に反する入力が見つかった。ノード数が最小の反例をリソース・要素・absorbedBy・違反で出す | 下の「本物のバグかモデルの誤りか」で判定する                                   |
| `Negative control "..." no longer matches src/core/fold.ts.` | fold.ts のその変種の `find` 文字列が変わった。バグではない                                               | 同じ規則を新しいコードで壊す `find`/`replace` に書き直し、捕まることを確かめる |
| `Negative control "..." was not caught as INV-n.`            | 検査が弱くなった。契約が緩んだか、列挙の上限・子 ID・型でその壊れ方を表せない                            | 契約か列挙を直す。変種を消して通さない                                         |
| `Enumerated X folds, expected 2 × Y.`                        | 列挙（`forests`/`trees`）と独立に数えた組み合わせ数（`placementCount`）が食い違う                        | スクリプトの列挙を直す                                                         |
| `Pick one auxiliary and one non-auxiliary type ...`          | `registry.ts` の変更で `TYPES` の分類が変わった                                                          | 補助型1つと補助型でない型1つを `TYPES` に選び直す                              |
| `InputError` の stack trace                                  | テスト用 assembly が不正。検査側の誤り                                                                   | `tests/helpers.ts` か列挙を直す                                                |

### 本物のバグかモデルの誤りか

1. 反例のリソース行（`R0  AWS::SQS::Queue  Fn2/Default`）を `tests/fold.test.ts` の `folded({ R0: { type: "AWS::SQS::Queue", path: "Fn2/Default" } })` のように書き、
   `npx vp test run tests/fold.test.ts` で再現する。
2. その入力で正しい図を `docs/spec.md` の規則1・3と「PoCで確定した畳み込みの挙動」から決める。
3. 仕様どおりでないのが fold なら本物のバグ。失敗テストを残し、`src/core/fold.ts` を直す。契約・変種・上限は変えない。
4. 仕様が変わった（意図した変更）なら、仕様・`docs/invariants.md` の INV 本文・`tests/fold-contract.ts`・`MUTANTS`・下の記録を同じ変更で直す。
   条件を変えるなら INV 番号を再利用・付け直しせず、新しい番号を足して `npm run trace` を通す。

規則2（コンテナ要素）や規則4（`maxDepth`）を入れると「要素は入れ子にならない」は意図して崩れる。そのときは契約を書き換え、新しい変種で失敗することを先に見る。
fold を直さない作業（レビューや別機能）で反例が出たら、性質やモデルを緩めて通さず、反例をそのまま報告する。

## 範囲と上限

- 列挙: stack `S` の下に最大5ノード（stack 自身は数えない）の construct ツリー。子 ID は `Resource`・`Default`・`Fn`・`Fn2`（兄弟で重複しない）。
  各ノードはリソースなし（子を持つときだけ）・`AWS::IAM::Role`（補助型）・`AWS::SQS::Queue`（補助型でない）のどれか。空の stack を含め 777,105 通り。
  各配置を2回 fold する。1回目はすべて普通の construct、2回目は ID が `Fn2` の construct をすべて fqn `aws-cdk-lib.custom_resources.Provider` にする。
  fold は fqn を `UNSPLIT_CONSTRUCT_FQNS` との一致でしか見ないので、Provider の有無は1つの ID に付けるだけで足り、入れ子の Provider（`Fn2/Fn2`）も列挙に入る。
- 型が2種で足りる理由: fold は要素・吸収先を決めるとき型を `isAuxiliary` でしか見ない。`kindOf` は kind だけに効き、`cfnTypes` は型を集めて並べるだけ。
- 子 ID が4種で足りる理由: fold は子 ID を `PRIMARY_CHILD_IDS` との一致とパスの連結でしか見ない。`Fn2` は `Fn` と文字列が前方一致するので、`/` を無視したパス比較の誤りも反例になる。
- 実際のコードを通す: 各配置を `tests/helpers.ts` の `assembly` で manifest・tree.json・template にし、`stackLayout`・`parseTree`・`parseTemplate`・`extract`・`fold` をそのまま呼ぶ。手書きのモデルではない。
- 上限内の全入力で成り立つことだけを示す。任意サイズの証明ではない。6ノード以上は `tests/generator.pbt.test.ts` の INV-7/INV-10/INV-26（同じ契約、Provider は最大3つ、最大12リソース・深さ4・10種の型）の標本だけが見る。

対象外（別の検査が見る、または誰も見ない）:

- kind の決定と、kind に効く `Resource` 優先: `tests/fold.test.ts`
- `AUXILIARY_TYPES` の表そのものの正しさ（契約も `isAuxiliary` を使う）: `tests/fold.test.ts`
- ID 正規化と衝突: INV-8。関係の付け替え: INV-9
- `extract` の `InputError`（パス metadata なし、パス重複、tree にないパス）、複数 stack・Stage、要素の並び順（INV-6 とゴールデンが見る）
- stack 直下の `Resource`/`Default` 子: stack は要素にならず、そのリソースは単独の要素になる。契約もそれを前提にしている

## カバレッジ記録と同期コミット

同期コミット: `08ef27a`（このコミットのコードを検査が正しく表していることを確認した）。

| ファイル               | 関数・定数                                                                                             | 扱い                         | blob（08ef27a）                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------- | ------------------------------------------ |
| `src/core/fold.ts`     | `fold`（`primaryOf`・`outermost`・`isOwner`・`standalone`・吸収・要素の組み立て）、`PRIMARY_CHILD_IDS` | 検査対象（`kind` 以外）      | `f09e5f195425ba702c48db1469a66eb56f8a766a` |
| `src/core/registry.ts` | `isAuxiliary`、`matches`、`AUXILIARY_TYPES`                                                            | 前提として呼ぶ（表は対象外） | `5aa76493cefd45acebe4c6c83678a29cd2fabcdf` |
| `src/core/extract.ts`  | `extract`、`findNode`、`descendants`                                                                   | 正しい入力の経路だけ通す     | `82582fd81583cee1675af8d5f17fe658702b131d` |
| `src/core/assembly.ts` | `stackLayout`、`parseTree`、`parseTemplate`                                                            | 正しい入力の経路だけ通す     | `5f8b4268722da842676364b570e1f1ca91cd5732` |
| `src/core/ir.ts`       | `Model`、`Node`、`constructPath`                                                                       | 型と変換                     | `bd5edaaa27bceb09de74089f2ef21e63b889728c` |

対象が同期コミットから変わったかは、次で確かめる。`08ef27a` が手元にない（squash merge 後など）ときは、2行目の出力を上の blob と比べる。

```sh
git diff --stat 08ef27a -- src/core/fold.ts src/core/registry.ts src/core/extract.ts src/core/assembly.ts src/core/ir.ts
git hash-object src/core/fold.ts src/core/registry.ts src/core/extract.ts src/core/assembly.ts src/core/ir.ts
```

差分があれば、上の「範囲と上限」の理由（型は `isAuxiliary` だけ、子 ID は一致と連結だけ）がまだ成り立つか、契約が仕様と合っているか、
`MUTANTS` がまだ各規則を壊しているかを読んで確かめる。確かめた後にだけ、同期コミットと blob をそのコミットのものに進める。
`npm run verify:fold` が通っただけでは進めない。
