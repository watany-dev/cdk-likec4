import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly, multiStackAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";
import { relations } from "./relations.js";

const arn = (id: string): Json => ({ "Fn::GetAtt": [id, "Arn"] });
const logGroup = (path: string): TestResource => ({ type: "AWS::Logs::LogGroup", path });
const trail = (path: string, logs: Json): TestResource => ({
  type: "AWS::CloudTrail::Trail",
  path,
  properties: { CloudWatchLogsLogGroupArn: logs },
});
const filter = (path: string, logs: Json, namespace: Json, name: string): TestResource => ({
  type: "AWS::Logs::MetricFilter",
  path,
  properties: {
    LogGroupName: logs,
    MetricTransformations: [{ MetricNamespace: namespace, MetricName: name, MetricValue: "1" }],
  },
});
const alarm = (path: string, metric: Record<string, Json>): TestResource => ({
  type: "AWS::CloudWatch::Alarm",
  path,
  properties: metric,
});

describe("metric filter inference", () => {
  it("starts a metric filter at the one trail that writes its log group", () => {
    const { model, warnings } = generate(
      assembly({
        Logs: logGroup("Logs/Resource"),
        Shared: logGroup("Shared/Resource"),
        Trail: trail("Trail/Resource", arn("Logs")),
        A: trail("A/Resource", arn("Shared")),
        B: trail("B/Resource", arn("Shared")),
        Root: filter("Root/Resource", { Ref: "Logs" }, "Trail", "Root"),
        Both: filter("Both/Resource", { Ref: "Shared" }, "Trail", "Both"),
        Named: filter("Named/Resource", "/aws/lambda/fn", "Trail", "Named"),
      }),
    );
    expect(relations(model)).toEqual([
      {
        from: "trail",
        to: "root",
        kind: "write",
        via: "ref",
        confidence: "high",
        evidence: ["Root: AWS::Logs::MetricFilter"],
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it("leaves a log group that an element holds to that element", () => {
    const { model } = generate(
      assembly({
        Fn: { type: "AWS::Lambda::Function", path: "Fn/Resource" },
        FnLogs: logGroup("Fn/Logs/Resource"),
        Trail: trail("Trail/Resource", arn("FnLogs")),
        Errors: filter("Errors/Resource", { Ref: "FnLogs" }, "App", "Errors"),
      }),
    );
    expect(relations(model).map(({ from, to, kind }) => [from, to, kind])).toEqual([
      ["fn", "errors", "write"],
    ]);
  });

  it("matches metrics only within one stack", () => {
    const { model } = generate(
      multiStackAssembly({
        A: { resources: { Filter: filter("Filter/Resource", "/trail", "Trail", "Root") } },
        B: {
          resources: { Alarm: alarm("Alarm/Resource", { Namespace: "Trail", MetricName: "Root" }) },
        },
      }),
    );
    expect(relations(model)).toEqual([]);
  });

  it("credits a log group to its writer only for metric filters, and never through a pseudo parameter", () => {
    const external: Json = {
      "Fn::Join": [
        ":",
        ["arn", { Ref: "AWS::Partition" }, "logs", { Ref: "AWS::Region" }, "log-group:x"],
      ],
    };
    const { model } = generate(
      assembly({
        Logs: logGroup("Logs/Resource"),
        Trail: trail("Trail/Resource", external),
        Other: trail("Other/Resource", arn("Logs")),
        Flow: {
          type: "AWS::EC2::FlowLog",
          path: "Flow/Resource",
          properties: { LogDestination: arn("Logs") },
        },
        Stop: {
          type: "AWS::CloudWatch::Alarm",
          path: "Stop/Resource",
          properties: { AlarmActions: [{ "Fn::Join": [":", ["arn", { Ref: "AWS::Partition" }]] }] },
        },
      }),
    );
    expect(relations(model)).toEqual([]);
  });

  it("points a metric filter at each alarm on a literal metric it puts, with medium confidence via metric", () => {
    const { model, warnings } = generate(
      assembly({
        Filter: {
          type: "AWS::Logs::MetricFilter",
          path: "Filter/Resource",
          properties: {
            LogGroupName: "/trail",
            MetricTransformations: [
              { MetricNamespace: "Trail", MetricName: "Root", MetricValue: "1" },
              { MetricNamespace: "Trail", MetricName: "Keys", MetricValue: "1" },
            ],
          },
        },
        Root: alarm("Root/Resource", { Namespace: "Trail", MetricName: "Root" }),
        Keys: alarm("Keys/Resource", {
          Metrics: [
            { Id: "m", MetricStat: { Metric: { Namespace: "Trail", MetricName: "Keys" } } },
          ],
        }),
        Other: alarm("Other/Resource", { Namespace: "Other", MetricName: "Root" }),
        Joined: alarm("Joined/Resource", {
          Namespace: { "Fn::Join": ["", ["Tr", "ail"]] },
          MetricName: "Joined",
        }),
        JoinedFilter: filter(
          "JoinedFilter/Resource",
          "/trail",
          { "Fn::Join": ["", ["Tr", "ail"]] },
          "Joined",
        ),
        Detector: {
          type: "AWS::CloudWatch::AnomalyDetector",
          path: "Detector/Resource",
          properties: { Namespace: "Trail", MetricName: "Root", Stat: "Sum" },
        },
      }),
    );
    const metric = (to: string, id: string) => ({
      from: "filter",
      to,
      kind: "publish",
      via: "metric",
      confidence: "medium",
      evidence: ["Filter: AWS::Logs::MetricFilter", `${id}: AWS::CloudWatch::Alarm`],
    });
    expect(relations(model)).toEqual([metric("keys", "Keys"), metric("root", "Root")]);
    expect(warnings).toEqual([]);
  });

  it("matches no metric whose name is computed or whose entry is not an object", () => {
    const joined: Json = { "Fn::Join": ["", ["Ro", "ot"]] };
    const { model, warnings } = generate(
      assembly({
        Filter: {
          type: "AWS::Logs::MetricFilter",
          path: "Filter/Resource",
          properties: {
            LogGroupName: "/trail",
            MetricTransformations: [
              null,
              "Trail/Root",
              { MetricNamespace: "Trail", MetricName: joined, MetricValue: "1" },
            ],
          },
        },
        Computed: alarm("Computed/Resource", { Namespace: "Trail", MetricName: joined }),
        Odd: alarm("Odd/Resource", { Metrics: [{ Id: "m", MetricStat: { Metric: null } }] }),
      }),
    );
    expect(relations(model)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("matches the namespace and the name each on its own, though both may hold a slash", () => {
    const { model, warnings } = generate(
      assembly({
        Filter: filter("Filter/Resource", "/trail", "App", "Errors/Count"),
        Split: alarm("Split/Resource", { Namespace: "App/Errors", MetricName: "Count" }),
        Same: alarm("Same/Resource", { Namespace: "App", MetricName: "Errors/Count" }),
      }),
    );
    expect(relations(model).map(({ from, to }) => `${from}->${to}`)).toEqual(["filter->same"]);
    expect(warnings).toEqual([]);
  });

  it("draws the same relations when the filter, the alarm or both sit in nested stacks", () => {
    const parent = {
      Logs: logGroup("Logs/Resource"),
      Trail: trail("Trail/Resource", arn("Logs")),
    };
    const filterIn = (logs: Json) => filter("Filter/Resource", logs, "Trail", "Root");
    const alarmed = alarm("Alarm/Resource", { Namespace: "Trail", MetricName: "Root" });
    const flat = generate(
      assembly({ ...parent, Filter: filterIn({ Ref: "Logs" }), Alarm: alarmed }),
    );
    const nested = generate(
      multiStackAssembly({
        S: {
          resources: parent,
          nested: {
            Detect: {
              resources: { Filter: filterIn({ Ref: "LogsParam" }) },
              parameters: { LogsParam: { Ref: "Logs" } },
            },
            Notify: { resources: { Alarm: alarmed } },
          },
        },
      }),
    );
    const flatRelations = relations(flat.model);
    expect(flatRelations.map(({ from, to, kind }) => [from, to, kind])).toEqual([
      ["filter", "alarm", "publish"],
      ["trail", "filter", "write"],
    ]);
    expect(relations(nested.model).map(({ from, to, kind }) => [from, to, kind])).toEqual([
      ["detectFilter", "notifyAlarm", "publish"],
      ["trail", "detectFilter", "write"],
    ]);
    expect(nested.warnings).toEqual(flat.warnings);
  });

  it("credits the parent's log group to a trail in a nested stack, and counts its writers across templates", () => {
    const parent = {
      Logs: logGroup("Logs/Resource"),
      Filter: filter("Filter/Resource", { Ref: "Logs" }, "Trail", "Root"),
    };
    const audit = (resources: Record<string, TestResource>) =>
      multiStackAssembly({
        S: {
          resources,
          nested: {
            Audit: {
              parameters: { LogsArn: arn("Logs") },
              resources: { Trail: trail("Trail/Resource", { Ref: "LogsArn" }) },
            },
          },
        },
      });
    const flat = generate(
      assembly({ ...parent, Trail: trail("Audit/Trail/Resource", arn("Logs")) }),
    );
    const nested = generate(audit(parent));
    expect(relations(flat.model).map(({ from, to, kind }) => [from, to, kind])).toEqual([
      ["auditTrail", "filter", "write"],
    ]);
    expect(relations(nested.model)).toEqual(relations(flat.model));
    expect(nested.warnings).toEqual(flat.warnings);
    const shared = generate(audit({ ...parent, Other: trail("Other/Resource", arn("Logs")) }));
    expect(relations(shared.model)).toEqual([]);
  });
});
