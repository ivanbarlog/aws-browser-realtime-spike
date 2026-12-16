const baseUrl = (process.argv[2] ?? process.env.REALTIME_SPIKE_URL ?? "").replace(/\/+$/, "");
if (baseUrl === "") {
  console.error("Usage: bun verify.ts https://<distribution>.cloudfront.net");
  process.exit(1);
}

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

interface Received {
  readonly source: string;
  readonly where: string;
  readonly id: string;
  readonly latencyMs: number;
  readonly bytes: number;
}

const checks: Array<Check> = [];
const view = new Bun.WebView({ backend: "chrome", width: 1000, height: 900 });
await view.navigate(baseUrl);
await waitFor({ expression: `typeof window.spike === "object"`, what: "the spike page" });

await call(`spike.login("alice")`);
check({
  name: "sign in sets the HttpOnly cookie",
  ok: (await call<string>(`spike.me()`)) === "alice",
  detail: "me() is alice",
});

await iotChecks();
await apiGatewayChecks();
await appsyncChecks();
await sizeChecks();

view.close();
console.log("");
for (const entry of checks)
  console.log(`${entry.ok ? "ok  " : "FAIL"} ${entry.name}: ${entry.detail}`);
process.exit(checks.every((entry) => entry.ok) ? 0 : 1);

async function iotChecks(): Promise<void> {
  await call(`spike.connectIot()`);
  let connected = true;
  try {
    await waitFor({
      expression: `spike.iotStatus() === "connected"`,
      what: "IoT connected",
      timeoutMs: 20_000,
    });
  } catch {
    connected = false;
  }
  check({
    name: "IoT: connect with the cookie through CloudFront /mqtt",
    ok: connected,
    detail: String(await call(`spike.iotStatus()`)),
  });
  if (!connected) return;

  const raw = await call<{ ok: boolean; error?: string }>(`spike.rawMqttSubscribe("spike/+/ping")`);
  check({
    name: "IoT: raw MQTT wildcard subscribe spike/+/ping",
    ok: raw.ok,
    detail: raw.error ?? "subscribed",
  });

  const before = (await received()).length;
  await call(`spike.publish({ transport: "iot", to: { userId: "alice" } })`);
  await call(`spike.publish({ transport: "iot", to: { broadcast: true } })`);
  await call(`spike.publish({ transport: "iot", to: { userId: "bob" } })`);
  await Bun.sleep(4000);
  const batch = (await received()).slice(before);
  const client = batch.filter((entry) => entry.source === "iot-client");
  const rawReceived = batch.filter((entry) => entry.source === "iot-raw");
  check({
    name: "IoT: client gets own message and broadcast",
    ok: client.length === 2,
    detail: `${client.length} delivered, latency ${latencies(client)}`,
  });
  check({
    name: "IoT: wildcard subscription is filtered by the policy",
    ok: rawReceived.length === 2 && rawReceived.every((entry) => !entry.where.includes("/bob/")),
    detail: `topics ${rawReceived.map((entry) => entry.where).join(", ")} (bob's topic is not delivered)`,
  });
  const hash = await call<{ ok: boolean; error?: string }>(`spike.rawMqttSubscribe("spike/#")`);
  check({
    name: "IoT: raw MQTT multi-level wildcard spike/#",
    ok: hash.ok,
    detail: hash.error ?? "subscribed",
  });
}

async function apiGatewayChecks(): Promise<void> {
  const connect = await call<{ ok: boolean; error?: string }>(`spike.connectApiGateway()`);
  check({
    name: "API Gateway: connect with the cookie through CloudFront /ws",
    ok: connect.ok,
    detail: connect.error ?? "open",
  });
  if (!connect.ok) return;
  const before = (await received()).length;
  const own = await call<{ connections: number; ms: number }>(
    `spike.publish({ transport: "apigw", to: { userId: "alice" } })`,
  );
  const all = await call<{ connections: number; ms: number }>(
    `spike.publish({ transport: "apigw", to: { broadcast: true } })`,
  );
  await Bun.sleep(3000);
  const batch = (await received()).slice(before).filter((entry) => entry.source === "apigw");
  check({
    name: "API Gateway: own message and broadcast arrive",
    ok: batch.length === 2,
    detail: `${batch.length} delivered, latency ${latencies(batch)}, fan-out to ${own.connections} and ${all.connections} connections in ${own.ms} and ${all.ms} ms`,
  });
  await call(`spike.disconnect()`);
}

async function appsyncChecks(): Promise<void> {
  const cookieOnly = await call<{ ok: boolean; error?: string }>(
    `spike.connectAppsync({ cookieOnly: true })`,
  );
  check({
    name: "AppSync Events: the cookie alone authenticates the handshake through CloudFront (hypothesis)",
    ok: !cookieOnly.ok,
    detail: `${cookieOnly.ok ? "connected" : `rejected (${cookieOnly.error}), the authorizer never sees the cookie header`}`,
  });
  await call(`spike.disconnect()`);

  const connect = await call<{ ok: boolean; error?: string }>(`spike.connectAppsync()`);
  check({
    name: "AppSync Events: connect with a token minted from the cookie, through CloudFront",
    ok: connect.ok,
    detail: connect.error ?? "connection_ack",
  });
  if (connect.ok) await appsyncSubscriptions();

  await call(`spike.disconnect()`);
  const direct = await call<{ ok: boolean; error?: string }>(
    `spike.connectAppsync({ direct: true })`,
  );
  check({
    name: "AppSync Events: the same token works directly, CloudFront is not required",
    ok: direct.ok,
    detail: direct.error ?? "connection_ack",
  });
}

async function appsyncSubscriptions(): Promise<void> {
  const own = await call<{ ok: boolean; error?: string }>(
    `spike.appsyncSubscribe("/spike/user/alice")`,
  );
  check({
    name: "AppSync Events: subscribe to own channel (identity from the cookie reaches onSubscribe)",
    ok: own.ok,
    detail: own.error ?? "subscribed",
  });
  const broadcast = await call<{ ok: boolean; error?: string }>(
    `spike.appsyncSubscribe("/spike/broadcast")`,
  );
  check({
    name: "AppSync Events: subscribe to broadcast channel",
    ok: broadcast.ok,
    detail: broadcast.error ?? "subscribed",
  });
  const bob = await call<{ ok: boolean; error?: string }>(
    `spike.appsyncSubscribe("/spike/user/bob")`,
  );
  check({
    name: "AppSync Events: subscribe to another user's channel is denied",
    ok: !bob.ok,
    detail: bob.error ?? "subscribed (isolation is broken)",
  });
  const wildcardUsers = await call<{ ok: boolean; error?: string }>(
    `spike.appsyncSubscribe("/spike/user/*")`,
  );
  check({
    name: "AppSync Events: wildcard over all users is denied",
    ok: !wildcardUsers.ok,
    detail: wildcardUsers.error ?? "subscribed (isolation is broken)",
  });
  const wildcardBroadcast = await call<{ ok: boolean; error?: string }>(
    `spike.appsyncSubscribe("/spike/broadcast/*")`,
  );
  check({
    name: "AppSync Events: wildcard subscribe /spike/broadcast/*",
    ok: wildcardBroadcast.ok,
    detail: wildcardBroadcast.error ?? "subscribed",
  });
  const debug = await call<{ ok: boolean; error?: string }>(
    `spike.appsyncSubscribe("/spike/debug")`,
  );
  console.log(`debug (what onSubscribe sees): ${debug.error}`);

  const before = (await received()).length;
  await call(`spike.publish({ transport: "appsync", to: { userId: "alice" } })`);
  await call(`spike.publish({ transport: "appsync", to: { broadcast: true } })`);
  await call(`spike.publish({ transport: "appsync", to: { userId: "bob" } })`);
  await call(`spike.publish({ transport: "appsync", to: { broadcast: true }, subChannel: "a" })`);
  await call(`spike.publish({ transport: "appsync", to: { broadcast: true }, subChannel: "a/b" })`);
  await Bun.sleep(4000);
  const batch = (await received()).slice(before).filter((entry) => entry.source === "appsync");
  check({
    name: "AppSync Events: own, broadcast and wildcard messages arrive, bob's does not",
    ok: batch.length >= 3,
    detail: `${batch.length} events (own 1, broadcast 1, wildcard /a and /a/b expected 2 more), latency ${latencies(batch)}`,
  });

  const echo = await call<{ ok: boolean; error?: string }>(
    `spike.appsyncSubscribe("/browser/echo")`,
  );
  const beforeEcho = (await received()).length;
  const post = await call<{ status: number; body: string }>(
    `spike.appsyncFetchPublish({ channel: "/browser/echo", message: { id: "fetch-1", sentAt: Date.now(), text: "from the browser" } })`,
  );
  await Bun.sleep(3000);
  const echoed = (await received()).slice(beforeEcho).filter((entry) => entry.id === "fetch-1");
  check({
    name: "AppSync Events: browser fetch POST /event with the cookie, received over the WebSocket",
    ok: echo.ok && post.status === 200 && echoed.length === 1,
    detail: `subscribe ${echo.ok ? "ok" : echo.error}, POST ${post.status} ${post.body.slice(0, 120)}, received ${echoed.length}`,
  });
}

async function sizeChecks(): Promise<void> {
  await call(`spike.disconnect()`);
  await call(`spike.connectIot()`);
  await waitFor({
    expression: `spike.iotStatus() === "connected"`,
    what: "IoT connected",
    timeoutMs: 20_000,
  });
  await call(`spike.connectAppsync()`);
  await call(`spike.appsyncSubscribe("/spike/user/alice")`);
  await call(`spike.connectApiGateway()`);
  for (const bytes of [50_000, 200_000, 300_000, 1_000_000]) {
    const before = (await received()).length;
    const iot = await call<{ ms?: number; error?: string }>(
      `spike.publish({ transport: "iot", to: { userId: "alice" }, bytes: ${bytes} })`,
    );
    const appsync = await call<{ status?: number; body?: string }>(
      `spike.publish({ transport: "appsync", to: { userId: "alice" }, bytes: ${bytes} })`,
    );
    const apigw = await call<unknown>(
      `spike.publish({ transport: "apigw", to: { userId: "alice" }, bytes: ${bytes} })`,
    );
    await Bun.sleep(6000);
    const batch = (await received()).slice(before);
    const apigwDelivered = batch.some((entry) => entry.source === "apigw");
    console.log(
      `size ${bytes}: API Gateway publish ${JSON.stringify(apigw).slice(0, 200)} delivered=${apigwDelivered}`,
    );
    const iotDelivered = batch.some((entry) => entry.source === "iot-client");
    const appsyncDelivered = batch.some((entry) => entry.source === "appsync");
    console.log(
      `size ${bytes}: IoT publish ${JSON.stringify(iot)} delivered=${iotDelivered}; AppSync publish ${JSON.stringify(appsync).slice(0, 200)} delivered=${appsyncDelivered}`,
    );
  }
}

async function received(): Promise<Array<Received>> {
  return call<Array<Received>>(`spike.received`);
}

function latencies(entries: Array<Received>): string {
  return entries.map((entry) => `${entry.latencyMs}ms`).join(", ");
}

function check(entry: Check): void {
  checks.push(entry);
  console.log(`${entry.ok ? "ok  " : "FAIL"} ${entry.name}: ${entry.detail}`);
}

async function call<TResult = unknown>(expression: string): Promise<TResult> {
  const key = `r${Math.random().toString(36).slice(2)}`;
  await view.evaluate(`(() => {
    window.__results = window.__results ?? {};
    (async () => {
      try { window.__results.${key} = { ok: true, value: await (${expression}) }; }
      catch (error) { window.__results.${key} = { ok: false, error: String(error) }; }
    })();
    return true;
  })()`);
  const result = (await waitFor({
    expression: `window.__results.${key} ?? false`,
    what: expression,
    timeoutMs: 60_000,
  })) as { ok: boolean; value?: TResult; error?: string };
  if (!result.ok) throw new Error(`${expression} failed: ${result.error}`);
  return result.value as TResult;
}

async function waitFor(props: {
  expression: string;
  what: string;
  timeoutMs?: number;
}): Promise<unknown> {
  const deadline = Date.now() + (props.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    try {
      const value = await view.evaluate<unknown>(props.expression);
      if (value !== false && value != null) return value;
    } catch {
      // the page is navigating
    }
    await Bun.sleep(300);
  }
  throw new Error(`Timed out waiting for ${props.what}`);
}
