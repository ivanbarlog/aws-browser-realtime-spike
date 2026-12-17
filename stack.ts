import { resolve } from "node:path";

import { Nodejs26Function, StaticWebsite } from "@beesolve/cdk-constructs";
import { Realtime } from "@beesolve/realtime-server/cdk";
import type { App, StackProps } from "aws-cdk-lib";
import { CfnOutput, Duration, Names, RemovalPolicy, Stack } from "aws-cdk-lib";
import { WebSocketApi, WebSocketStage } from "aws-cdk-lib/aws-apigatewayv2";
import { WebSocketLambdaAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { WebSocketLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  AppSyncAuthorizationType,
  ChannelNamespace,
  Code,
  EventApi,
} from "aws-cdk-lib/aws-appsync";
import {
  AllowedMethods,
  CachePolicy,
  OriginRequestCookieBehavior,
  OriginRequestHeaderBehavior,
  OriginRequestPolicy,
  OriginRequestQueryStringBehavior,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { FunctionUrlOrigin, HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { FunctionUrlAuthType } from "aws-cdk-lib/aws-lambda";
import { Source } from "aws-cdk-lib/aws-s3-deployment";

import { realtimeScope, sessionCookieName } from "./shared/channels.ts";

const connectionsByUserIndexName = "byUser";

/**
 * A spike that puts the same browser realtime use case on two AWS services and compares them:
 * - `@beesolve/realtime-*` on AWS IoT Core, with the IoT endpoint behind CloudFront at `/mqtt`
 * - AWS AppSync Events, with its HTTP and WebSocket endpoints behind the same CloudFront
 *   distribution at `/event` and `/event/realtime`
 *
 * - Amazon API Gateway WebSocket API, with a `$connect` authorizer, a connection table and a
 *   `PostToConnection` fan-out, behind the same distribution at `/ws`
 *
 * All of them try to authenticate the WebSocket handshake from the same HttpOnly `__Host-spike` cookie. The page
 * under `site/` runs both side by side and `verify.ts` drives it in a real browser.
 */
export class RealtimeSpikeStack extends Stack {
  constructor(scope: App, id: string, props: StackProps) {
    super(scope, id, props);

    const sessionSecret = Names.uniqueId(this);

    const site = new StaticWebsite(this, "Site", {
      source: Source.asset(resolve(__dirname, "./site/dist")),
      mode: { type: "multiPageApplication", customErrorPage: false },
      domain: undefined,
      refererId: "aws-browser-realtime-spike",
      deploymentLambdaMemoryLimit: 3008,
      contentSecurityPolicy: {
        connectSrc: [
          "'self'",
          "wss://*.cloudfront.net",
          `wss://*.appsync-realtime-api.${this.region}.amazonaws.com`,
        ],
        requireTrustedTypesFor: [],
      },
    });

    const memberships = new Table(this, "Memberships", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const membershipsEnvironment = { MEMBERSHIPS_TABLE_NAME: memberships.tableName };

    const iotAuthorizer = new Nodejs26Function(this, "IotAuthorizer", {
      entry: `${__dirname}/iot/authorizer.ts`,
      handler: "authorizer.handler",
      memorySize: 256,
      timeout: Duration.seconds(5),
      environment: { SESSION_SECRET: sessionSecret, ...membershipsEnvironment },
    });
    memberships.grantReadData(iotAuthorizer);

    const realtime = new Realtime(this, "Realtime", {
      scope: realtimeScope,
      authorizer: { handler: iotAuthorizer, cookies: [sessionCookieName] },
      refreshAfter: Duration.minutes(5),
    });
    realtime.addToDistribution(site.distribution);

    const appsyncAuthorizer = new Nodejs26Function(this, "AppSyncAuthorizer", {
      entry: `${__dirname}/appsync/authorizer.ts`,
      handler: "authorizer.handler",
      memorySize: 256,
      timeout: Duration.seconds(5),
      environment: { SESSION_SECRET: sessionSecret, ...membershipsEnvironment },
    });
    memberships.grantReadData(appsyncAuthorizer);

    const { LAMBDA: AWS_LAMBDA, IAM } = AppSyncAuthorizationType;
    const eventApi = new EventApi(this, "EventApi", {
      apiName: `${id}Events`,
      authorizationConfig: {
        authProviders: [
          {
            authorizationType: AWS_LAMBDA,
            lambdaAuthorizerConfig: {
              handler: appsyncAuthorizer,
              resultsCacheTtl: Duration.seconds(0),
            },
          },
          { authorizationType: IAM },
        ],
        connectionAuthModeTypes: [AWS_LAMBDA],
        defaultSubscribeAuthModeTypes: [AWS_LAMBDA],
        defaultPublishAuthModeTypes: [IAM],
      },
    });

    const spikeNamespace = new ChannelNamespace(this, "SpikeNamespace", {
      api: eventApi,
      channelNamespaceName: "spike",
      code: Code.fromAsset(resolve(__dirname, "./appsync/handlers.js")),
    });
    eventApi.addChannelNamespace("BrowserNamespace", {
      channelNamespaceName: "browser",
      authorizationConfig: {
        publishAuthModeTypes: [AWS_LAMBDA],
        subscribeAuthModeTypes: [AWS_LAMBDA],
      },
    });

    const connections = new Table(this, "Connections", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "ttl",
      removalPolicy: RemovalPolicy.DESTROY,
    });
    connections.addGlobalSecondaryIndex({
      indexName: connectionsByUserIndexName,
      partitionKey: { name: "userId", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
    });

    const apigwAuthorizer = new Nodejs26Function(this, "ApiGatewayAuthorizer", {
      entry: `${__dirname}/apigw/authorizer.ts`,
      handler: "authorizer.handler",
      memorySize: 256,
      timeout: Duration.seconds(5),
      environment: { SESSION_SECRET: sessionSecret },
    });
    const apigwConnections = new Nodejs26Function(this, "ApiGatewayConnections", {
      entry: `${__dirname}/apigw/connections.ts`,
      handler: "connections.handler",
      memorySize: 256,
      timeout: Duration.seconds(5),
      environment: { CONNECTIONS_TABLE_NAME: connections.tableName, ...membershipsEnvironment },
    });
    connections.grantReadWriteData(apigwConnections);
    memberships.grantReadData(apigwConnections);

    const webSocketApi = new WebSocketApi(this, "WebSocketApi", {
      connectRouteOptions: {
        integration: new WebSocketLambdaIntegration("Connect", apigwConnections),
        authorizer: new WebSocketLambdaAuthorizer("CookieAuthorizer", apigwAuthorizer, {
          identitySource: ["route.request.header.Cookie"],
        }),
      },
      disconnectRouteOptions: {
        integration: new WebSocketLambdaIntegration("Disconnect", apigwConnections),
      },
    });
    // The stage name is the CloudFront path, so `/ws` reaches the stage without a rewrite.
    const webSocketStage = new WebSocketStage(this, "WebSocketStage", {
      webSocketApi,
      stageName: "ws",
      autoDeploy: true,
    });

    const api = new Nodejs26Function(this, "Api", {
      entry: `${__dirname}/api/handler.ts`,
      handler: "handler.handler",
      memorySize: 512,
      timeout: Duration.seconds(15),
      environment: {
        SESSION_SECRET: sessionSecret,
        APPSYNC_HTTP_DNS: eventApi.httpDns,
        APPSYNC_REALTIME_DNS: eventApi.realtimeDns,
        CONNECTIONS_TABLE_NAME: connections.tableName,
        ...membershipsEnvironment,
        CONNECTIONS_BY_USER_INDEX: connectionsByUserIndexName,
        APIGW_CALLBACK_URL: webSocketStage.callbackUrl,
      },
    });
    connections.grantReadWriteData(api);
    memberships.grantReadWriteData(api);
    webSocketApi.grantManageConnections(api);
    realtime.grantPublish(api);
    spikeNamespace.grantPublish(api);
    const apiUrl = api.addFunctionUrl({ authType: FunctionUrlAuthType.NONE });

    site.distribution.addBehavior("/api/*", new FunctionUrlOrigin(apiUrl), {
      allowedMethods: AllowedMethods.ALLOW_ALL,
      cachePolicy: CachePolicy.CACHING_DISABLED,
      originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
    });

    const webSocketRequestPolicy = new OriginRequestPolicy(this, "WebSocketRequestPolicy", {
      cookieBehavior: OriginRequestCookieBehavior.allowList(sessionCookieName),
      headerBehavior: OriginRequestHeaderBehavior.allowList(
        "Sec-WebSocket-Key",
        "Sec-WebSocket-Version",
        "Sec-WebSocket-Protocol",
        "Sec-WebSocket-Extensions",
      ),
      queryStringBehavior: OriginRequestQueryStringBehavior.none(),
    });
    const webSocketBehavior = {
      allowedMethods: AllowedMethods.ALLOW_ALL,
      cachePolicy: CachePolicy.CACHING_DISABLED,
      originRequestPolicy: webSocketRequestPolicy,
      viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
    };
    site.distribution.addBehavior(
      "/event/realtime",
      new HttpOrigin(eventApi.realtimeDns, { readTimeout: Duration.seconds(60) }),
      webSocketBehavior,
    );
    site.distribution.addBehavior("/event", new HttpOrigin(eventApi.httpDns), {
      ...webSocketBehavior,
      // The publish request carries the token in `Authorization`, which only this policy forwards.
      originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    });

    site.distribution.addBehavior(
      "/ws",
      new HttpOrigin(`${webSocketApi.apiId}.execute-api.${this.region}.amazonaws.com`, {
        readTimeout: Duration.seconds(60),
      }),
      webSocketBehavior,
    );

    new CfnOutput(this, "Url", { value: `https://${site.distribution.distributionDomainName}` });
    new CfnOutput(this, "AppSyncHttpDns", { value: eventApi.httpDns });
    new CfnOutput(this, "AppSyncRealtimeDns", { value: eventApi.realtimeDns });
  }
}
