import { Duration, Stack } from "aws-cdk-lib";
import type { App } from "aws-cdk-lib";
import { Trail } from "aws-cdk-lib/aws-cloudtrail";
import { Alarm, ComparisonOperator } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Rule } from "aws-cdk-lib/aws-events";
import { SnsTopic } from "aws-cdk-lib/aws-events-targets";
import { CfnDetector } from "aws-cdk-lib/aws-guardduty";
import { FilterPattern, LogGroup, MetricFilter, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Topic } from "aws-cdk-lib/aws-sns";

/**
 * A trail that writes to a log group, metric filters on it, alarms on their metrics, a GuardDuty
 * detector whose findings a rule sends, and the topic they all notify.
 */
export function defineApp(app: App): void {
  const stack = new Stack(app, "AuditDetection");
  const logGroup = new LogGroup(stack, "TrailLogs", { retention: RetentionDays.THREE_MONTHS });
  new Trail(stack, "Trail", { cloudWatchLogGroup: logGroup, sendToCloudWatchLogs: true });
  const alerts = new Topic(stack, "Alerts");
  const watches = {
    RootUserActivity: '{$.userIdentity.type="Root"}',
    NewAccessKeyCreated: '{$.eventName="CreateAccessKey"}',
  };
  for (const [name, pattern] of Object.entries(watches)) {
    const filter = new MetricFilter(stack, `${name}Filter`, {
      logGroup,
      filterPattern: FilterPattern.literal(pattern),
      metricNamespace: "CloudTrailMetrics",
      metricName: `${name}Count`,
      metricValue: "1",
    });
    new Alarm(stack, `${name}Alarm`, {
      metric: filter.metric({ period: Duration.minutes(5), statistic: "Sum" }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    }).addAlarmAction(new SnsAction(alerts));
  }
  new CfnDetector(stack, "Detector", { enable: true });
  new Rule(stack, "FindingsRule", {
    eventPattern: { source: ["aws.guardduty"], detailType: ["GuardDuty Finding"] },
    targets: [new SnsTopic(alerts)],
  });
}
