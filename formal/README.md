# 独立した tla-ts サブプロジェクト

ルートとは別の `package.json` / `package-lock.json` / strict tsconfig を持つ。
Java や AWS アカウントは不要。Node 24.11+ が必要。

```sh
cd formal
npm ci
npm run typecheck
npm run check
npm test
```

`src/deployment.ts` を tla-ts 0.0.24（コマンド名は `tla`）が TLA+/cfg に変換し、有限状態を全探索する。
公開された状態変更関数は action、boolean 関数は invariant。
`Deployment.tla` / `Deployment.cfg` は生成物（gitignore）。手編集しない。

## 仕様・検査範囲

S3 バケットと、その名前を参照する SSM catalog の作成/管理対象からの削除順序。
`bucketReady` / `catalogReady` の2つの boolean、4アクション。
初期状態は両方 false。SSM 作成は S3 が存在するときだけ許可し、
S3 の管理対象からの削除は SSM が存在しないときだけ許可する。

- `ReferenceTargetExists`（INV-5）: `catalogReady` なら `bucketReady`。
- 到達可能状態: `(false,false)`, `(true,false)`, `(true,true)` の3状態。
- `npm test` は型検査とモデル検査の後、作成 guard を壊した一時コピーを検査する。
  `ReferenceTargetExists is violated` で失敗したときだけ negative control を成功とする。
- 全状態に有効な action があるため deadlock 検査は無効化しない。
- liveness/fairness は主張しない。無限の作成/削除を許容する安全性モデル。

CDK の synth PBT が実際の CloudFormation Ref と図の向きを検査し、
この抽象モデルに接続する。ただしプログラムと仕様の refinement 証明ではない。
S3 の Retain により実物は残る。`deleteBucket` は物理削除のモデルではない。
AWS 障害・IAM・並行デプロイ・データ保存・任意サイズの依存グラフは対象外。

## 生成器の繰り返し処理のモデル

`specs/*.tla` は、生成器の中で繰り返しや再帰で答えを決める処理を手で書き写したモデル。生成物ではないので手で編集する。
`npm run specs`（`scripts/specs.ts`、`npm test` に含む）が cfg を一時フォルダに作り、表のとおりの結果になるかを確かめる。4コアで約30秒。

| モデル       | 写したコード                                                                                        | 規模                                                                                                                                                                                                            | 成り立つこと                                                                                                                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Attach.tla` | `src/core/attach.ts` の `settle` と `agreedOwners`                                                  | (1) Stage 1つ、付属物3つと要素1つで、使う側と持ち主になれる要素の全通り。(2) Stage 1つ、どれも持ち主になれる付属物4つ。(3) Stage 2つ、付属物2つと要素2つ。(4) Stage 2つ、付属物3つと要素1つで、輪にならないもの | どの規模でも、必ず止まり、付属物はそれ自身が畳まれない要素に畳まれ（INV-19）、持ち主は全 Stage で一致する（INV-50）。(4)では、全 Stage で持ち主が揃う付属物は必ず畳まれ、決まらないとみなして残すものはない |
| `Links.tla`  | `src/core/cross-stack.ts` の `followPassed`（`resolveStacks` と、`attach.ts` の付属物の判定が使う） | 親とネスト2つ、Parameters と Outputs が1つずつ。循環のない参照の全通り。import は含まない                                                                                                                       | 必ず止まる。どの順でたどっても、値が全体でちょうど1つのリソースを指すときだけ、それに解決する                                                                                                               |

`broken` を持つ行は negative control で、規則を1か所壊すと反例が出ることを確かめる。
コードを変えてもモデルは自動では変わらないので、写した処理を変えるときは一緒に直す。この規模より大きい入力、CDK の内部の要素（INV-42）と付属物のパスの衝突、リソースの型・プロパティの読み方は対象外。

## 生成器の fold は別の検査

生成器の fold（INV-7、INV-10、INV-26）は状態を持たない純粋関数なので、このサブプロジェクトの手書きモデルではなく、
実際の `src/core/fold.ts` に小さい construct ツリーを全通り入れる `npm run verify:fold`（ルートの `scripts/verify-fold.ts`）で検査する。
範囲と上限は [docs/invariants.md](../docs/invariants.md) の「範囲と再現」、手順は `.claude/skills/verify-fold/SKILL.md`。
