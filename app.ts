import { App } from "aws-cdk-lib";

import { RealtimeSpikeStack } from "./stack.ts";

// The spike deploys into the account and Region of the active AWS profile.
const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION;
const stackName = process.env.REALTIME_SPIKE_STACK_NAME ?? "RealtimeSpike";

if (account == null || region == null) {
  throw new Error("Run through the cdk CLI with an AWS profile, it sets CDK_DEFAULT_ACCOUNT");
}

new RealtimeSpikeStack(new App(), stackName, { env: { account, region } });
