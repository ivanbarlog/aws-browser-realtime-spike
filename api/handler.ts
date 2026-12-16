import { createRealtimePublisher } from "@beesolve/realtime-server/publish";
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";

import { publishToApiGateway } from "../apigw/publish.ts";
import { publishToAppSync } from "../appsyncPublish.ts";
import { ping, sessionCookieName } from "../channels.ts";
import { readCookie, signSession, verifySession } from "../session.ts";

const secret = process.env.SESSION_SECRET ?? "";
const appsyncHttpDns = process.env.APPSYNC_HTTP_DNS ?? "";
const appsyncRealtimeDns = process.env.APPSYNC_REALTIME_DNS ?? "";
const region = process.env.AWS_REGION ?? "";
const publisher = createRealtimePublisher();

interface PublishRequest {
  readonly transport: "iot" | "appsync" | "apigw";
  readonly to: { readonly userId: string } | { readonly broadcast: true };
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

async function publish(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const body =
    event.isBase64Encoded === true
      ? Buffer.from(event.body ?? "", "base64").toString("utf8")
      : (event.body ?? "{}");
  const request: PublishRequest = JSON.parse(body);
  const message = {
    id: crypto.randomUUID(),
    sentAt: Date.now(),
    text: "hello",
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
  const channel =
    "broadcast" in request.to
      ? `/spike/broadcast${request.subChannel == null ? "" : `/${request.subChannel}`}`
      : `/spike/user/${request.to.userId}`;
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
