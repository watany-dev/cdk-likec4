import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, CfnOutput, Stack } from "aws-cdk-lib";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { Peer, Port, SecurityGroup, Vpc } from "aws-cdk-lib/aws-ec2";
import type { IVpc } from "aws-cdk-lib/aws-ec2";
import { Code, Function, Runtime } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Bucket } from "aws-cdk-lib/aws-s3";
import { Topic } from "aws-cdk-lib/aws-sns";
import { SqsSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";

const RUNS = Number(process.argv[2] ?? 5);
if (!Number.isInteger(RUNS) || RUNS < 1)
  throw new Error("Usage: npm run perf [-- <runs, 1 or more, default 5>]");
const MIN_RESOURCES = 1_000;
const TARGET_MS = 5_000;
/**
 * How many times larger in one dimension each scaled app is than its base. 3 keeps a stack under
 * CloudFormation's 500 resources.
 */
const SCALE = 3;
/**
 * Most that scaling one dimension by SCALE may multiply gen's time beyond the shared stack only.
 * Linear work measured 2.1 to 2.9 and quadratic work gives about 9, so this fails once the
 * quadratic part is about a quarter of the base's time beyond the shared stack only.
 */
const MAX_GROWTH = 4;
/**
 * Exports that each stack has beyond those CDK makes for its references. Half of CloudFormation's
 * 200 outputs per stack.
 */
const EXPORTS_PER_STACK = 100;

interface Size {
  readonly name: string;
  readonly stacks: number;
  readonly servicesPerStack: number;
}
/** Only the shared stack: gen's time that does not grow with the app, such as Node's start. */
const SHARED_ONLY: Size = { name: "shared stack only", stacks: 0, servicesPerStack: 0 };
const BASE: Size = { name: "base", stacks: 8, servicesPerStack: 12 };
/** Stacks with little but exports, so work per pair of stack and export is not lost in the rest. */
const SMALL_STACKS: Size = { name: "small stacks", stacks: 40, servicesPerStack: 1 };
/** Each scales one dimension of its base, so a quadratic regression in any shows. */
const SCALED: readonly { readonly base: Size; readonly scaled: Size }[] = [
  {
    base: BASE,
    scaled: { ...BASE, name: `${SCALE}x stacks`, stacks: BASE.stacks * SCALE },
  },
  {
    base: BASE,
    scaled: {
      ...BASE,
      name: `${SCALE}x services per stack`,
      servicesPerStack: BASE.servicesPerStack * SCALE,
    },
  },
  {
    base: SMALL_STACKS,
    scaled: {
      ...SMALL_STACKS,
      name: `${SCALE}x small stacks`,
      stacks: SMALL_STACKS.stacks * SCALE,
    },
  },
];

function synthScaleApp(outdir: string, { stacks, servicesPerStack }: Size): void {
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: {
      "@aws-cdk/core:checkSecretUsage": true,
      "aws:cdk:enable-path-metadata": true,
      "aws:cdk:enable-asset-metadata": true,
    },
  });
  const code = Code.fromInline("exports.handler = async () => {};");
  const shared = new Stack(app, "Shared");
  const vpc = new Vpc(shared, "Vpc", { maxAzs: 2, natGateways: 0 }) as unknown as IVpc;
  const bucket = new Bucket(shared, "Data");
  const topic = new Topic(shared, "Events");
  for (let s = 0; s < stacks; s++) {
    const stack = new Stack(app, `Svc${s}`);
    const tables: Table[] = [];
    let previousSg: SecurityGroup | undefined;
    for (let m = 0; m < servicesPerStack; m++) {
      const service = new Construct(stack, `S${m}`);
      const table = new Table(service, "Table", {
        partitionKey: { name: "id", type: AttributeType.STRING },
        billingMode: BillingMode.PAY_PER_REQUEST,
      });
      const queue = new Queue(service, "Queue");
      topic.addSubscription(new SqsSubscription(queue));
      const sg = new SecurityGroup(service, "Sg", { vpc, allowAllOutbound: false });
      previousSg?.connections.allowTo(sg, Port.tcp(443));
      sg.addIngressRule(Peer.ipv4("10.0.0.0/8"), Port.tcp(80));
      previousSg = sg;
      const fn = new Function(service, "Fn", {
        runtime: Runtime.NODEJS_22_X,
        handler: "index.handler",
        code,
        vpc,
        securityGroups: [sg],
        environment: { TABLE: table.tableName, QUEUE: queue.queueUrl, BUCKET: bucket.bucketName },
      });
      fn.addEventSource(new SqsEventSource(queue));
      table.grantReadWriteData(fn);
      bucket.grantRead(fn);
      topic.grantPublish(fn);
      tables.push(table);
    }
    for (let e = 0; e < EXPORTS_PER_STACK; e++)
      new CfnOutput(stack, `Export${e}`, {
        value: tables[e % tables.length]!.tableArn,
        exportName: `Svc${s}:${e}`,
      });
  }
  app.synth();
}

/** Synthesizes the app at `size`, runs gen RUNS times on it, and returns the median wall time. */
function measure(size: Size): { median: number; resources: number } {
  const assembly = mkdtempSync(join(tmpdir(), "cdk-likec4-perf-assembly-"));
  const out = mkdtempSync(join(tmpdir(), "cdk-likec4-perf-out-"));
  try {
    synthScaleApp(assembly, size);
    const templates = readdirSync(assembly).filter((file) => file.endsWith(".template.json"));
    const resources = templates.reduce(
      (sum, file) =>
        sum +
        Object.keys(
          (JSON.parse(readFileSync(join(assembly, file), "utf8")) as { Resources: object })
            .Resources,
        ).length,
      0,
    );
    const times: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      const start = performance.now();
      const result = spawnSync(
        process.execPath,
        ["lib/bin/cdk-likec4.js", "gen", "--assembly", assembly, "--out", out],
        { encoding: "utf8" },
      );
      times.push(performance.now() - start);
      if (result.status !== 0)
        throw new Error(`gen exited with ${result.status ?? result.signal}:\n${result.stderr}`);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)]!;
    console.log(
      `${size.name}: ${templates.length} stacks, ${resources} resources, gen median ${median.toFixed(0)} ms (min ${times[0]!.toFixed(0)}, max ${times.at(-1)!.toFixed(0)}, ${RUNS} runs), model.c4 ${statSync(join(out, "model.c4")).size} bytes`,
    );
    return { median, resources };
  } finally {
    rmSync(assembly, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
}

const base = measure(BASE);
if (base.resources < MIN_RESOURCES)
  throw new Error(
    `The synthetic app has ${base.resources} resources; raise BASE to reach ${MIN_RESOURCES}.`,
  );
if (base.median > TARGET_MS) {
  console.error(
    `gen median ${base.median.toFixed(0)} ms exceeds the ${TARGET_MS} ms target (docs/spec.md, 性能)`,
  );
  process.exitCode = 1;
}
const fixed = measure(SHARED_ONLY).median;
const medians = new Map([[BASE, base.median]]);
for (const { base: from, scaled } of SCALED) {
  const before = medians.get(from) ?? measure(from).median;
  medians.set(from, before);
  const growth = (measure(scaled).median - fixed) / (before - fixed);
  console.log(`${scaled.name}: gen time, less the shared stack only, grew ${growth.toFixed(2)}x`);
  if (growth > MAX_GROWTH) {
    console.error(
      `${scaled.name}: gen time grew more than ${MAX_GROWTH}x; part of gen grows faster than linearly with the app.`,
    );
    process.exitCode = 1;
  }
}
