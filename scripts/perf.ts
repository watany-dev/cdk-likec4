import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Stack } from "aws-cdk-lib";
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
const STACKS = 8;
const SERVICES_PER_STACK = 12;
const MIN_RESOURCES = 1_000;
const TARGET_MS = 5_000;

function synthScaleApp(outdir: string): void {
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
  for (let s = 0; s < STACKS; s++) {
    const stack = new Stack(app, `Svc${s}`);
    let previousSg: SecurityGroup | undefined;
    for (let m = 0; m < SERVICES_PER_STACK; m++) {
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
    }
  }
  app.synth();
}

const assembly = mkdtempSync(join(tmpdir(), "cdk-likec4-perf-assembly-"));
const out = mkdtempSync(join(tmpdir(), "cdk-likec4-perf-out-"));
try {
  synthScaleApp(assembly);
  const templates = readdirSync(assembly).filter((file) => file.endsWith(".template.json"));
  const resources = templates.reduce(
    (sum, file) =>
      sum +
      Object.keys(
        (JSON.parse(readFileSync(join(assembly, file), "utf8")) as { Resources: object }).Resources,
      ).length,
    0,
  );
  console.log(`assembly: ${templates.length} stacks, ${resources} resources`);
  if (resources < MIN_RESOURCES)
    throw new Error(
      `The synthetic app has ${resources} resources; raise STACKS or SERVICES_PER_STACK to reach ${MIN_RESOURCES}.`,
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
    `gen: median ${median.toFixed(0)} ms (min ${times[0]!.toFixed(0)}, max ${times.at(-1)!.toFixed(0)}, ${RUNS} runs), model.c4 ${statSync(join(out, "model.c4")).size} bytes`,
  );
  if (median > TARGET_MS) {
    console.error(
      `gen median ${median.toFixed(0)} ms exceeds the ${TARGET_MS} ms target (docs/spec.md, 性能)`,
    );
    process.exitCode = 1;
  }
} finally {
  rmSync(assembly, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
}
