import { describe, expect, it } from "vite-plus/test";
import { arnReferences, matchFormats, splitArn } from "../src/core/arn-formats.js";
import type { Json } from "../src/core/ir.js";
import { att, ref } from "./drawn.js";

const sub = (text: string): Json => ({ "Fn::Sub": text });

describe("matchFormats", () => {
  it("fills the first variable with as little as fits, and the last with the rest", () => {
    expect(matchFormats("kinesis", "stream/a/consumer/b/consumer/c")).toContainEqual({
      variables: ["a", "b/consumer/c"],
      startsWithName: false,
    });
  });

  it("tells a format that starts with the resource's own name", () => {
    expect(matchFormats("s3", "bucket/key")).toContainEqual({
      variables: ["bucket", "key"],
      startsWithName: true,
    });
    expect(matchFormats("sqs", "queue")).toEqual([{ variables: ["queue"], startsWithName: true }]);
  });

  it("matches nothing in an unknown service, or in a format of another shape", () => {
    expect(matchFormats("no-such-service", "queue")).toEqual([]);
    expect(matchFormats("dynamodb", "nothing")).toEqual([]);
  });
});

describe("splitArn", () => {
  it("keeps the colons and line breaks of the resource part", () => {
    expect(splitArn("arn:aws:logs:r:1:log-group:a:*\nb")).toEqual({
      partition: "aws",
      service: "logs",
      region: "r",
      account: "1",
      resource: "log-group:a:*\nb",
    });
    expect(splitArn("not:an:arn")).toBeUndefined();
  });
});

describe("arnReferences", () => {
  it.each<[string, Json, string[], string[]]>([
    [
      "a leading reference, before qualifiers",
      { "Fn::Join": ["", ["", att("Bucket"), "/", ref("Fn"), "/*"]] },
      ["Bucket"],
      ["Fn"],
    ],
    ["every reference of text that is no ARN", sub("x-${A}-${B}"), ["A", "B"], []],
    [
      "every variable of a format that starts with literal text",
      sub("arn:aws:kinesis:r:1:stream/${Stream}/consumer/${Consumer}"),
      ["Stream", "Consumer"],
      [],
    ],
    [
      "only the first variable of a format that starts with the name",
      sub("arn:aws:s3:::${Bucket}/${Key}"),
      ["Bucket"],
      ["Key"],
    ],
    [
      "a variable before its wildcards",
      sub("arn:aws:sqs:${Region}:1:${Queue}-*"),
      ["Queue"],
      ["Region"],
    ],
    [
      "no reference that fills only the start of a variable",
      sub("arn:aws:logs:r:1:log-group:${Fn}-logs-${Topic}:*"),
      [],
      ["Fn", "Topic"],
    ],
    [
      "the whole resource part when no format matches",
      sub("arn:aws:no-such-service:${Region}:1:${A}/${B}"),
      ["A", "B"],
      ["Region"],
    ],
  ])("names %s", (_, value, targets, qualifiers) => {
    expect(arnReferences(value)).toEqual({ targets, qualifiers });
  });
});
