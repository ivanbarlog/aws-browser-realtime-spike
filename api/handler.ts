import { createRealtimePublisher } from "@beesolve/realtime-server/publish";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";

import { mirrorMembership } from "../apigw/membership.ts";
import { publishToApiGateway } from "../apigw/publish.ts";
import { publishToAppSync } from "../appsync/publish.ts";
import { ping, sessionCookieName } from "../shared/channels.ts";
import { listGroupsForUser, setMembership } from "../shared/groups.ts";
import { readCookie, signSession, verifySession } from "../shared/session.ts";

const secret = process.env.SESSION_SECRET ?? "";
const appsyncHttpDns = process.env.APPSYNC_HTTP_DNS ?? "";
const appsyncRealtimeDns = process.env.APPSYNC_REALTIME_DNS ?? "";
const region = process.env.AWS_REGION ?? "";
const publisher = createRealtimePublisher();

interface PublishRequest {
  readonly transport: "iot" | "appsync" | "apigw";
  readonly to:
    | { readonly userId: string }
    | { readonly group: string }
    | { readonly broadcast: true };
  /** The text of the message, so a test can tell which target a message was published to. */
  readonly text?: string;
  /** Padding that grows the JSON body to roughly this size. */
  readonly bytes?: number;
  /** AppSync only: a sub-channel of the broadcast channel, to test wildcard subscriptions. */
  readonly subChannel?: string;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const path = event.rawPath;
  const method = event.requestContext.http.method;
  if (path === "/api/config") {
    return json({ body: { scope: "spike", appsyncHttpDns, appsyncRealtimeDns, region } });
  }
  if (path === "/api/login" && method === "GET") return login(event);
  const userId = verifySession({
    value: readCookie({ header: event.cookies?.join("; ") }),
    secret,
  });
  if (userId == null) return json({ status: 401, body: { error: "no valid session cookie" } });
  if (path === "/api/me") return json({ body: { userId } });
  if (path === "/api/token") {
    return json({ body: { token: signSession({ userId, secret, ttlSeconds: 300 }) } });
  }
  if (path === "/api/publish" && method === "POST") return publish(event);
  if (path === "/api/groups" && method === "GET") {
    return json({ body: { groups: await listGroupsForUser(userId) } });
  }
  if (path === "/api/groups" && method === "POST") return changeMembership(event);
  return json({ status: 404, body: { error: "not found" } });
}

function login(event: APIGatewayProxyEventV2): APIGatewayProxyResultV2 {
  const userId = event.queryStringParameters?.user;
  if (userId == null) return json({ status: 400, body: { error: "missing user" } });
  const value = signSession({ userId, secret, ttlSeconds: 3600 });
  return json({
    body: { userId },
    cookies: [
      `${sessionCookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600`,
    ],
  });
}

interface MembershipRequest {
  readonly userId: string;
  readonly groupId: string;
  readonly member: boolean;
}

/** Spike only: any signed-in user can change the membership of any user. */
async function changeMembership(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const request: MembershipRequest = JSON.parse(readBody(event));
  await setMembership(request);
  const mirrored = await mirrorMembership(request);
  return json({ body: { ...request, mirroredConnections: mirrored.connections } });
}

function readBody(event: APIGatewayProxyEventV2): string {
  return event.isBase64Encoded === true
    ? Buffer.from(event.body ?? "", "base64").toString("utf8")
    : (event.body ?? "{}");
}

async function publish(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const request: PublishRequest = JSON.parse(readBody(event));
  const message = {
    id: crypto.randomUUID(),
    sentAt: Date.now(),
    text: request.text ?? "hello",
    pad: "x".repeat(Math.max(0, (request.bytes ?? 0) - 80)),
  };
  const startedAt = Date.now();
  if (request.transport === "iot") {
    await publisher.publish({ channel: ping, to: request.to, payload: message });
    return json({ body: { transport: "iot", ms: Date.now() - startedAt, id: message.id } });
  }
  if (request.transport === "apigw") {
    const result = await publishToApiGateway({ to: request.to, message });
    return json({
      body: { transport: "apigw", ms: Date.now() - startedAt, id: message.id, ...result },
    });
  }
  const channel = toAppSyncChannel(request);
  const result = await publishToAppSync({
    httpDns: appsyncHttpDns,
    region,
    channel,
    events: [message],
  });
  return json({
    body: { transport: "appsync", ms: Date.now() - startedAt, id: message.id, ...result },
  });
}

function json(props: {
  readonly status?: number;
  readonly body: unknown;
  readonly cookies?: Array<string>;
}): APIGatewayProxyResultV2 {
  return {
    statusCode: props.status ?? 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    cookies: props.cookies,
    body: JSON.stringify(props.body),
  };
}

function toAppSyncChannel(request: PublishRequest): string {
  if ("broadcast" in request.to) {
    return `/spike/broadcast${request.subChannel == null ? "" : `/${request.subChannel}`}`;
  }
  if ("group" in request.to) return `/spike/group/${request.to.group}`;
  return `/spike/user/${request.to.userId}`;
}
