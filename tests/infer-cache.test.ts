import { describe, expect, it } from "vite-plus/test";
import { generate } from "../src/core/index.js";
import type { Json } from "../src/core/ir.js";
import { assembly, multiStackAssembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";
import { relations } from "./relations.js";

const rule = (path: string, prefix: Json): TestResource => ({
  type: "AWS::ECR::PullThroughCacheRule",
  path,
  properties: { EcrRepositoryPrefix: prefix, UpstreamRegistryUrl: "public.ecr.aws" },
});
const repository = (path: string, name: Json): TestResource => ({
  type: "AWS::ECR::Repository",
  path,
  properties: { RepositoryName: name },
});

describe("pull through cache inference", () => {
  it("writes from a rule to each repository in its namespace", () => {
    const { model, warnings } = generate(
      assembly({
        Rule: rule("Rule", "app-cache"),
        Public: {
          type: "AWS::ECR::PublicRepository",
          path: "Public/Resource",
          properties: { RepositoryName: "app-cache/public" },
        },
        Httpd: repository("Httpd/Resource", "app-cache/docker/library/httpd"),
        Nginx: repository("Nginx/Resource", "app-cache/nginx"),
        Other: repository("Other/Resource", "app-cache-2/nginx"),
        Bare: repository("Bare/Resource", "app-cache"),
      }),
    );
    expect(relations(model)).toEqual([
      {
        from: "rule",
        to: "httpd",
        kind: "write",
        via: "cache",
        confidence: "medium",
        evidence: [
          "Httpd: AWS::ECR::Repository RepositoryName app-cache/docker/library/httpd",
          "Rule: AWS::ECR::PullThroughCacheRule EcrRepositoryPrefix app-cache",
        ],
      },
      {
        from: "rule",
        to: "nginx",
        kind: "write",
        via: "cache",
        confidence: "medium",
        evidence: [
          "Nginx: AWS::ECR::Repository RepositoryName app-cache/nginx",
          "Rule: AWS::ECR::PullThroughCacheRule EcrRepositoryPrefix app-cache",
        ],
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it("reads a trailing slash and a multi-level prefix as ECR does", () => {
    const { model } = generate(
      assembly({
        Cache: rule("Cache", "team/cache/"),
        Repo: repository("Repo/Resource", "team/cache/app"),
      }),
    );
    expect(relations(model).map(({ from, to, evidence }) => [from, to, evidence])).toEqual([
      [
        "cache",
        "repo",
        [
          "Cache: AWS::ECR::PullThroughCacheRule EcrRepositoryPrefix team/cache/",
          "Repo: AWS::ECR::Repository RepositoryName team/cache/app",
        ],
      ],
    ]);
  });

  it("leaves ROOT, intrinsic prefixes and intrinsic names unlinked", () => {
    const { model } = generate(
      assembly({
        Root: rule("Root", "ROOT"),
        Joined: rule("Joined", { "Fn::Join": ["", ["sub", "st"]] }),
        Literal: repository("Literal/Resource", "nginx"),
        Stacked: repository("Stacked/Resource", {
          "Fn::Join": ["", ["subst/", { Ref: "AWS::StackName" }]],
        }),
      }),
    );
    expect(relations(model)).toEqual([]);
  });

  it("links a repository only when exactly one rule's namespace holds it", () => {
    const { model } = generate(
      assembly({
        Outer: rule("Outer", "team"),
        Inner: rule("Inner", "team/cache"),
        Deep: repository("Deep/Resource", "team/cache/app"),
        Shallow: repository("Shallow/Resource", "team/app"),
      }),
    );
    expect(relations(model).map(({ from, to }) => [from, to])).toEqual([["outer", "shallow"]]);
  });

  it("matches only within one stack", () => {
    const { model } = generate(
      multiStackAssembly({
        A: { resources: { Rule: rule("Rule", "app") } },
        B: { resources: { Repo: repository("Repo/Resource", "app/nginx") } },
      }),
    );
    expect(relations(model)).toEqual([]);
  });
});
