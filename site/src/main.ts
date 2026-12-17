import { createRealtimeClient } from "@beesolve/realtime-client";
import type { RealtimeClient } from "@beesolve/realtime-client";
import { pahoTransport } from "@beesolve/realtime-client/paho";

import { ping, realtimeScope } from "../../shared/channels.ts";

interface Received {
  readonly source: string;
  readonly where: string;
  readonly id: string;
  readonly latencyMs: number;
  readonly bytes: number;
  readonly text: string;
}

interface AppSyncConnection {
  readonly socket: WebSocket;
  readonly subscriptions: Record<string, { ok: boolean; error?: string }>;
}

interface Config {
  readonly appsyncHttpDns: string;
  readonly appsyncRealtimeDns: string;
}

const received: Array<Received> = [];
let iotClient: RealtimeClient | undefined;
let appsync: AppSyncConnection | undefined;
let apigw: WebSocket | undefined;
let rawMqtt: Awaited<ReturnType<ReturnType<typeof pahoTransport>>> | undefined;
let config: Config | undefined;
let appsyncToken = "cookie-auth";
/** The user each connection was authenticated as. The cookie can change later in another tab. */
const connectedAs: Record<string, string> = {};

const spike = {
  received,
  login,
  me,
  connectIot,
  connectAppsync,
  connectApiGateway,
  listGroups,
  setMembership,
  appsyncSubscribeGroups,
  appsyncSubscribe,
  appsyncFetchPublish,
  rawMqttSubscribe,
  publish,
  disconnect,
  iotStatus: () => iotStatusValue,
};
Object.assign(globalThis, { spike });

let iotStatusValue = "idle";

async function login(user: string): Promise<string> {
  const response = await fetch(`/api/login?user=${encodeURIComponent(user)}`);
  log(`login ${user}: ${response.status}`);
  return me();
}

async function me(): Promise<string> {
  const response = await fetch("/api/me");
  const userId = response.ok ? ((await response.json()) as { userId: string }).userId : "nobody";
  document.querySelector("#me")!.textContent = userId;
  return userId;
}

async function connectIot(): Promise<void> {
  connectedAs.iot = await me();
  showConnections();
  iotClient?.disconnect();
  iotClient = createRealtimeClient({ scope: realtimeScope, qos: 1 });
  iotClient.onStatus((status) => {
    iotStatusValue = status;
    log(`iot status: ${status}`);
  });
  iotClient.subscribe(
    ping,
    (payload) =>
      record({
        source: "iot-client",
        where: "ping",
        id: payload.id,
        sentAt: payload.sentAt,
        text: payload.text,
        bytes: JSON.stringify(payload).length,
      }),
    { onInvalid: (error) => log(`iot invalid: ${error.message}`) },
  );
}

async function rawMqttSubscribe(filter: string): Promise<{ ok: boolean; error?: string }> {
  try {
    if (rawMqtt == null) {
      rawMqtt = await pahoTransport()();
      rawMqtt.onMessage(({ topic, payload }) => {
        const parsed = safeParse(payload);
        record({
          source: "iot-raw",
          where: topic,
          id: parsed?.id ?? "?",
          sentAt: parsed?.sentAt,
          text: parsed?.text ?? "",
          bytes: payload.length,
        });
      });
      await rawMqtt.connect({
        url: `wss://${location.host}/mqtt`,
        clientId: `raw-${crypto.randomUUID()}`,
        keepAliveSeconds: 60,
      });
    }
    await rawMqtt.subscribe({ filter, qos: 0 });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

async function connectAppsync(
  props: { direct?: boolean; cookieOnly?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  const settings = await loadConfig();
  const host = props.direct === true ? settings.appsyncRealtimeDns : location.host;
  appsyncToken = props.cookieOnly === true ? "cookie-auth" : await fetchToken();
  connectedAs.appsync = await me();
  showConnections();
  const authorization = { host: settings.appsyncHttpDns, Authorization: appsyncToken };
  const socket = new WebSocket(`wss://${host}/event/realtime`, [
    "aws-appsync-event-ws",
    `header-${base64Url(JSON.stringify(authorization))}`,
  ]);
  const connection: AppSyncConnection = { socket, subscriptions: {} };
  appsync = connection;
  return new Promise((resolve) => {
    socket.onopen = () => socket.send(JSON.stringify({ type: "connection_init" }));
    socket.onerror = () => resolve({ ok: false, error: "websocket error" });
    socket.onclose = (event) => {
      log(`appsync closed: ${event.code}`);
      resolve({ ok: false, error: `closed ${event.code}` });
    };
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as AppSyncMessage;
      if (message.type === "connection_ack") resolve({ ok: true });
      else if (message.type === "subscribe_success" && message.id != null) {
        connection.subscriptions[message.id] = { ok: true };
      } else if (message.type === "subscribe_error" && message.id != null) {
        connection.subscriptions[message.id] = { ok: false, error: JSON.stringify(message.errors) };
      } else if (message.type === "data" && message.event != null) {
        const parsed = safeParse(message.event);
        record({
          source: "appsync",
          where: message.id ?? "?",
          id: parsed?.id ?? "?",
          sentAt: parsed?.sentAt,
          text: parsed?.text ?? "",
          bytes: message.event.length,
        });
      }
    };
  });
}

/**
 * API Gateway WebSocket: a plain browser WebSocket. The cookie goes with the handshake and the
 * `$connect` authorizer reads it. There are no subscriptions, the server decides whom to send to.
 */
async function connectApiGateway(): Promise<{ ok: boolean; error?: string }> {
  connectedAs.apigw = await me();
  showConnections();
  apigw?.close();
  const socket = new WebSocket(`wss://${location.host}/ws`);
  apigw = socket;
  return new Promise((resolve) => {
    socket.onopen = () => {
      log("apigw connected");
      resolve({ ok: true });
    };
    socket.onerror = () => resolve({ ok: false, error: "websocket error" });
    socket.onclose = (event) => {
      log(`apigw closed: ${event.code}`);
      resolve({ ok: false, error: `closed ${event.code}` });
    };
    socket.onmessage = (event) => {
      const parsed = safeParse(String(event.data));
      record({
        source: "apigw",
        where: "connection",
        id: parsed?.id ?? "?",
        sentAt: parsed?.sentAt,
        text: parsed?.text ?? "",
        bytes: String(event.data).length,
      });
    };
  });
}

async function appsyncSubscribe(channel: string): Promise<{ ok: boolean; error?: string }> {
  const connection = appsync;
  if (connection == null) return { ok: false, error: "not connected" };
  const settings = await loadConfig();
  const id = crypto.randomUUID();
  connection.socket.send(
    JSON.stringify({
      type: "subscribe",
      id,
      channel,
      authorization: { host: settings.appsyncHttpDns, Authorization: appsyncToken },
    }),
  );
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = connection.subscriptions[id];
    if (result != null) {
      log(`appsync subscribe ${channel}: ${result.ok ? "ok" : result.error}`);
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { ok: false, error: "timeout" };
}

async function appsyncFetchPublish(props: {
  channel: string;
  message: unknown;
}): Promise<{ status: number; body: string }> {
  const response = await fetch("/event", {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: appsyncToken },
    body: JSON.stringify({ channel: props.channel, events: [JSON.stringify(props.message)] }),
  });
  return { status: response.status, body: await response.text() };
}

async function listGroups(): Promise<Array<string>> {
  const response = await fetch("/api/groups");
  return ((await response.json()) as { groups: Array<string> }).groups;
}

/** Spike only: the backend lets any signed-in user change any membership. */
async function setMembership(props: {
  userId: string;
  groupId: string;
  member: boolean;
}): Promise<unknown> {
  const response = await fetch("/api/groups", { method: "POST", body: JSON.stringify(props) });
  return response.json();
}

/** AppSync Events has no wildcard over "my groups", so the client subscribes once per group. */
async function appsyncSubscribeGroups(): Promise<Array<{ groupId: string; ok: boolean }>> {
  const results: Array<{ groupId: string; ok: boolean }> = [];
  for (const groupId of await listGroups()) {
    const result = await appsyncSubscribe(`/spike/group/${groupId}`);
    results.push({ groupId, ok: result.ok });
  }
  return results;
}

async function fetchToken(): Promise<string> {
  const response = await fetch("/api/token");
  return ((await response.json()) as { token: string }).token;
}

async function publish(body: unknown): Promise<unknown> {
  const response = await fetch("/api/publish", { method: "POST", body: JSON.stringify(body) });
  return response.json();
}

function disconnect(): void {
  iotClient?.disconnect();
  appsync?.socket.close();
  appsync = undefined;
  rawMqtt?.disconnect();
  apigw?.close();
  apigw = undefined;
  rawMqtt = undefined;
}

interface AppSyncMessage {
  readonly type: string;
  readonly id?: string;
  readonly event?: string;
  readonly errors?: unknown;
}

function record(props: {
  source: string;
  where: string;
  id: string;
  sentAt?: number;
  text: string;
  bytes: number;
}): void {
  const latencyMs = props.sentAt == null ? -1 : Date.now() - props.sentAt;
  received.push({
    source: props.source,
    where: props.where,
    id: props.id,
    latencyMs,
    bytes: props.bytes,
    text: props.text,
  });
  log(`${props.source} ${props.where} id=${props.id} latency=${latencyMs}ms`);
}

async function loadConfig(): Promise<Config> {
  config ??= (await (await fetch("/api/config")).json()) as Config;
  return config;
}

function safeParse(value: string): { id?: string; sentAt?: number; text?: string } | undefined {
  try {
    return JSON.parse(value) as { id?: string; sentAt?: number; text?: string };
  } catch {
    return undefined;
  }
}

function base64Url(value: string): string {
  return btoa(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function showConnections(): void {
  const element = document.querySelector("#connections");
  if (element == null) return;
  element.textContent = Object.entries(connectedAs)
    .map(([transport, userId]) => `${transport} as ${userId}`)
    .join(", ");
}

function log(line: string): void {
  const element = document.querySelector("#log");
  if (element != null) element.textContent += `${new Date().toISOString()} ${line}\n`;
}

document.querySelector("#login")?.addEventListener("click", () => {
  const input = document.querySelector<HTMLInputElement>("#user");
  void login(input?.value ?? "alice");
});
document.querySelector("#connect-iot")?.addEventListener("click", () => {
  void connectIot();
});
document.querySelector("#connect-appsync")?.addEventListener("click", () => {
  void (async () => {
    const result = await connectAppsync();
    log(`appsync connect: ${JSON.stringify(result)}`);
    const userId = await me();
    await appsyncSubscribe(`/spike/user/${userId}`);
    await appsyncSubscribe("/spike/broadcast");
    await appsyncSubscribeGroups();
  })();
});
document.querySelector("#connect-apigw")?.addEventListener("click", () => {
  void (async () => {
    log(`apigw connect: ${JSON.stringify(await connectApiGateway())}`);
  })();
});
document.querySelector("#disconnect")?.addEventListener("click", disconnect);
document.querySelectorAll<HTMLButtonElement>("[data-publish]").forEach((button) => {
  button.addEventListener("click", () => {
    void (async () => {
      const [transport = "", target] = (button.dataset.publish ?? "").split("-");
      // "to me" targets the user this tab's connection was authenticated as, not the current cookie.
      const userId = connectedAs[transport] ?? (await me());
      log(
        JSON.stringify(
          await publish({ transport, to: target === "all" ? { broadcast: true } : { userId } }),
        ),
      );
    })();
  });
});
void me();
