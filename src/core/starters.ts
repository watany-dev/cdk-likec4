/**
 * The files that `cdk-likec4 init` writes. Every example is a comment, as no id is sure to be in the
 * app's model.c4: the files change nothing, and check passes, until their author edits them.
 * Uncommented, the examples of the three files fit together.
 */
export const CONFIG_STARTER = `// Settings that gen, check and explain read. The import needs \`npm i -D cdk-likec4\` in this app.
import { defineConfig } from "cdk-likec4";

export default defineConfig({
  // rename: { "OrdersApi/Orders": "orderTable" },
  // title: { "ordersApi.orderTable": "Orders table" },
  // describe: { "ordersApi.orderTable": "One item per order" },
  // relations: { minConfidence: "medium" },
});
`;

export const VIEWS_STARTER = `// Hand-written views. gen never changes this file.
// Reference generated elements by their ids in model.c4, whose view names are taken.
// Example, with the elements of context.c4:

// views {
//   view placingAnOrder {
//     title 'Placing an order'
//     include customer, ordersApi.api, ordersApi.handler, payments
//   }
// }
`;

export const CONTEXT_STARTER = `// Hand-written users and external systems, and their relations. gen never changes this file.
// Reference generated elements by their ids in model.c4; extend adds tags, metadata and links to them.
// Example:

// specification {
//   element person {
//     style {
//       shape person
//     }
//   }
//   element system
// }
//
// model {
//   customer = person 'Customer'
//   payments = system 'Payment provider'
//
//   customer -> ordersApi.api 'places orders'
//   ordersApi.handler -> payments 'charges'
//
//   extend ordersApi.handler {
//     link https://example.com/runbook 'Runbook'
//   }
// }
`;
