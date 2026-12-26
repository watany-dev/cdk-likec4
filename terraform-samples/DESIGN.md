# Terraform 対応の設計書

状態: **不採用**（2026-12-27）。試作で止め、main には入れない。このブランチに設計書とサンプル実装だけを残す。

## 採用しない理由

このプロダクトは cdk-likec4 で、CDK を唯一の正として図を作る道具だから。[仕様書](../docs/spec.md)の非ゴール「Terraform など他の IaC への対応」は変えない。

試作で分かった次の2点は、作らないと決めた理由ではなく、もし再検討するときの判断材料として残す。

- CDK の cloud assembly は参照と IAM のアクションをそのまま持つが、Terraform の plan の JSON は一部を落とす（「精度の限界」）。補うには `.tf` を読む式の評価器が要り、CDK 側とは別の大きな部品になる。
- リソースの型と属性の対応表を、AWS provider の更新に合わせて保守し続けることになる。

## サンプル実装でできること

`cdk-likec4 gen --plan plan.json` と `check --plan plan.json`。使い方は [README](README.md)。

| 段     | ファイル                                                        | 役割                                                                                     |
| ------ | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 読む   | `src/cli/load.ts` の `loadPlan`                                 | `terraform show -json` の出力を読む                                                      |
| 解く   | `src/core/terraform-plan.ts`                                    | module の変数・出力をたどり、式の `references` を参照先のブロックに解く                  |
| 規則   | `src/core/terraform-rules.ts`                                   | 描く型と CloudFormation 型の対応、持ち主に畳む型、隠す型、矢印の規則、VPC への配置の属性 |
| 推論   | `src/core/terraform.ts`                                         | 要素と関係を作り、既存の `emit` に渡す                                                   |
| 共通化 | `src/core/emit.ts` の `MetadataLabels`、`src/core/relations.ts` | メタデータのキー名を渡せるようにし、関係を向きごとに1本にする処理を切り出した            |

設計上の選択:

- **入力は plan の JSON**。count・for_each・変数が解決済みで、消えるリソースを含まない。cdk-likec4 自身は AWS の認証を使わず、plan の作成は `cdk synth` と同じく利用者が行う。
- **1つの resource ブロックが1つの箱**。`count`・`for_each` のインスタンスは分けない。
- **根の module が LikeC4 の module `terraform`、`module` 呼び出しが枠**になる。
- **kind・アイコン・出力は CDK と共用**し、Terraform の型を CloudFormation の型に読み替えて決める。
- **IAM** は `aws_iam_policy_document` の文からアクションと対象を読む。値が分かっているポリシーは、計画された ARN と照合する。
- **確度**: 参照が1つに決まれば high。`each.value` やオブジェクトの一部を通るとき、アクションが分からないときは medium。

## 確かめたこと

- `orders`（48リソース、module 4つ）を Terraform 1.17.3 と AWS provider 6系で plan し、図と `likec4 validate` を確認した。plan を作り直しても出力は同じだった。
- テストは既存分を含めて通り、`src/` 全体のカバレッジは95%の閾値を満たす。

確かめていないこと: apply 後の plan、公開 module、実際の環境の構成、mutation テスト、PBT、Windows。
`orders` はこの試作のために書いた構成なので、精度の証拠としては弱い。

## 精度の限界

plan の JSON の `configuration` は、式を値か参照の一覧（`references`）としてだけ持つ。

| 書き方                           | JSON に残るもの                                                               | 試作の動き                   |
| -------------------------------- | ----------------------------------------------------------------------------- | ---------------------------- |
| `locals` を通る参照              | `local.x` という名前だけ。中身はない                                          | 矢印を出さず、警告する       |
| 適用前の `jsonencode` のポリシー | 参照先の一覧だけ。アクションも、どの文がどれを指すかもない                    | `uses`（medium）で描き、警告 |
| `dynamic` ブロックの中の式       | [含まれない](https://developer.hashicorp.com/terraform/internals/json-format) | 気づけず、警告も出ない       |
| `for_each` のインスタンスの対応  | `each.value` という名前と、`for_each` の式全体の参照                          | 全組み合わせを medium で描く |

最後の行は**誤った矢印**になり得る。たとえばキュー2つと関数2つを、両方を値に持つ `for_each` の event source mapping で1対1に結ぶと、正しくは2本のところ12本（キュー同士や逆向きも含む全組み合わせ）が警告なしで出る。
Deny の文は矢印にしないが、アクションが分からない `jsonencode` では Deny だけが指す対象にも矢印が出る。

plan の JSON には、変数やリソースの値が秘密のものも含めて平文で入る。試作は値を出力しないが、警告にはポリシーの ARN が出ることがある（account ID はマスクする）。

## 再検討するなら

試作を広げるのではなく、作りを変えるのがよい。以下は**案で、実装も検証もしていない**。

1. **plan を CloudFormation の形に直し、既存の生成器に通す。** Terraform のブロックを、CloudFormation の型とプロパティ名、`Ref`・`Fn::GetAtt` を持つテンプレートに変換し、仮想の cloud assembly として `generate` に渡す。
   IAM、イベント、統合、付属物の畳み込み、VPC の public/private、`explain`、環境ごとのデプロイ図を CDK と同じコードで処理でき、試作の `terraform.ts` にある別立ての推論は要らなくなる。
   新しく要るのは属性名の対応表で、多くは `snake_case` から `PascalCase` への機械的な変換で済む見込み。
2. **`.tf` を補助の入力にする。** `locals`・`jsonencode`・`dynamic` を、HCL の構文解析と式の評価で補う。実行時の依存を持たない方針なので自作になる。`.tf` が無い、または読めない module では、今の plan だけの読み方に落とす。
3. **インスタンスごとに評価する。** テンプレートのリソースはインスタンス単位、箱はブロック単位にすれば、上の誤った矢印は起きない。
4. **環境は plan を複数渡して表す。** dev と prod の plan を CDK の Stage と同じに扱う。

検証は、式の評価を本物の `terraform console` と突き合わせる差分テストと、`verify:fold` と同じ形の有界全探索（変数・出力・`for_each` の小さい組み合わせの全通り）が向く。

製品にするなら、cdk-likec4 に足すより、`src/core` の出力部分を共有する別パッケージのほうが名前と範囲に合う。
