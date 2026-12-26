# Terraform 対応の試作

`--plan` は `terraform show -json` の出力から図を作る試作の入力です。Terraform 対応は不採用で、製品には入れません。理由と設計は [DESIGN.md](DESIGN.md) にあります。

```sh
cd terraform-samples/orders
terraform init
terraform plan -out=plan.bin
terraform show -json plan.bin | jq -c 'del(.timestamp)' > plan.json
cd ../..
npm run cli -- gen --plan terraform-samples/orders/plan.json --out terraform-samples/orders/expected
```

`orders` は provider の検証を飛ばしているので、AWS の認証なしで plan できます（provider の取得にはネットワークが要ります）。
plan の JSON には変数やリソースの値がそのまま入ります。実際の環境のものはコミットしないでください。

plan の JSON から読めないもの:

- `locals` を通る参照。矢印を出さず、警告します。
- 適用前の `jsonencode` のポリシーのアクション。`uses`（確度 medium）で描き、警告します。
- `dynamic` ブロックの中の参照。JSON に現れないので、警告も出ません。
