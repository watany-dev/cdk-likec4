import { Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import {
  CachePolicy,
  Distribution,
  Function as EdgeFunction,
  FunctionCode,
  FunctionEventType,
  HeadersFrameOption,
  KeyGroup,
  KeyValueStore,
  OriginRequestPolicy,
  PublicKey,
  ResponseHeadersPolicy,
  S3OriginAccessControl,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { Bucket } from "aws-cdk-lib/aws-s3";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import { CfnIPSet, CfnRegexPatternSet, CfnRuleGroup, CfnWebACL } from "aws-cdk-lib/aws-wafv2";

const visibilityConfig = (metricName: string) => ({
  cloudWatchMetricsEnabled: true,
  sampledRequestsEnabled: true,
  metricName,
});

/** A throwaway RSA public key; its private key was never kept. */
const encodedKey = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvmH7UyeUsFaA463Vl2D8
lT7fH1vZaN8h68NYt5WrdHqvnqvAia3m3CMj9p2ndi+U8/Ip5IKrgPYhgqcu0f8d
wddPblxqKn5lZ0FtzVzwI+Mc1vEoH2cjGdWnPM2qT5I+osloSWAPx30aEmt+dWXM
lDjz2IKUxGosOzeXJnWifyX2TC7o27tgFNoUNu20wS4W4NmtqB4Tcg0F8EAykw8A
O7o/XDArERM7s5+LrXBwLSnijwxE7ctpzyDq4gSwzaY/e94H7tESSh3vEH0geeCt
9KXSJI1s0ZeXaSWXpGo8EfDBCvlUZu90NL26VZIDX+k7zP6Z+/WJnTQtrpaiyFjP
QQIDAQAB
-----END PUBLIC KEY-----
`;

/**
 * Two distributions behind one web ACL each, with their settings beside them. The site's own
 * settings fold into it; the headers policy and the IP set that both sides share stay.
 */
export function defineApp(app: App): void {
  const stack = new Stack(app, "Edge");
  const scope = "CLOUDFRONT";
  // aws-cdk-lib's Bucket class is not assignable to IBucket under exactOptionalPropertyTypes.
  const bucket = (id: string) => new Bucket(stack, id) as unknown as IBucket;

  const office = new CfnIPSet(stack, "OfficeIps", {
    scope,
    ipAddressVersion: "IPV4",
    addresses: ["192.0.2.0/24"],
  });
  const bots = new CfnRegexPatternSet(stack, "BotAgents", {
    scope,
    regularExpressionList: ["(?i)badbot"],
  });
  const blockBots = new CfnRuleGroup(stack, "BlockBots", {
    scope,
    capacity: 25,
    visibilityConfig: visibilityConfig("BlockBots"),
    rules: [
      {
        name: "BadUserAgent",
        priority: 0,
        action: { block: {} },
        visibilityConfig: visibilityConfig("BadUserAgent"),
        statement: {
          regexPatternSetReferenceStatement: {
            arn: bots.attrArn,
            fieldToMatch: { singleHeader: { Name: "user-agent" } },
            textTransformations: [{ priority: 0, type: "NONE" }],
          },
        },
      },
    ],
  });
  const outsideOffice = {
    name: "OutsideOffice",
    priority: 0,
    action: { block: {} },
    visibilityConfig: visibilityConfig("OutsideOffice"),
    statement: {
      notStatement: { statement: { ipSetReferenceStatement: { arn: office.attrArn } } },
    },
  };
  const siteAcl = new CfnWebACL(stack, "SiteAcl", {
    scope,
    defaultAction: { allow: {} },
    visibilityConfig: visibilityConfig("SiteAcl"),
    rules: [
      outsideOffice,
      {
        name: "Bots",
        priority: 1,
        overrideAction: { none: {} },
        visibilityConfig: visibilityConfig("Bots"),
        statement: { ruleGroupReferenceStatement: { arn: blockBots.attrArn } },
      },
    ],
  });
  const adminAcl = new CfnWebACL(stack, "AdminAcl", {
    scope,
    defaultAction: { allow: {} },
    visibilityConfig: visibilityConfig("AdminAcl"),
    rules: [outsideOffice],
  });

  const securityHeaders = new ResponseHeadersPolicy(stack, "SecurityHeaders", {
    securityHeadersBehavior: {
      frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
    },
  });
  const spaRouting = new EdgeFunction(stack, "SpaRouting", {
    code: FunctionCode.fromInline("function handler(event) { return event.request; }"),
    keyValueStore: new KeyValueStore(stack, "Routes"),
  });
  new Distribution(stack, "Site", {
    webAclId: siteAcl.attrArn,
    defaultBehavior: {
      origin: S3BucketOrigin.withOriginAccessControl(bucket("SiteBucket"), {
        originAccessControl: new S3OriginAccessControl(stack, "SiteAccess"),
      }),
      cachePolicy: new CachePolicy(stack, "SiteCache"),
      originRequestPolicy: new OriginRequestPolicy(stack, "SiteOriginRequest"),
      responseHeadersPolicy: securityHeaders,
      functionAssociations: [{ function: spaRouting, eventType: FunctionEventType.VIEWER_REQUEST }],
      trustedKeyGroups: [
        new KeyGroup(stack, "Signers", {
          items: [new PublicKey(stack, "SignerKey", { encodedKey })],
        }),
      ],
    },
  });
  new Distribution(stack, "Admin", {
    webAclId: adminAcl.attrArn,
    defaultBehavior: {
      origin: S3BucketOrigin.withOriginAccessControl(bucket("AdminBucket")),
      responseHeadersPolicy: securityHeaders,
    },
  });
}
