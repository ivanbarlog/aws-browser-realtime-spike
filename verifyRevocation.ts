const baseUrl = (process.argv[2] ?? process.env.REALTIME_SPIKE_URL ?? "").replace(/\/+$/, "");
const maxMinutes = Number(process.argv[3] ?? 12);
if (baseUrl === "") {
  console.error("Usage: bun verifyRevocation.ts https://<distribution>.cloudfront.net [minutes]");
  process.exit(1);
}

interface Received {
  readonly source: string;
  readonly text: string;
}

const transports = [
  { name: "iot", source: "iot-client" },
  { name: "appsync", source: "appsync" },
  { name: "apigw", source: "apigw" },
] as const;

const view = new Bun.WebView({ backend: "chrome", width: 800, height: 700 });
await view.navigate(baseUrl);
await waitFor({ expression: `typeof window.spike === "object"`, what: "the spike page" });
await call(`spike.login("bob")`);
await call(`spike.setMembership({ userId: "bob", groupId: "group-2", member: true })`);

// Bob connects once and never reconnects. Then he is removed from group-2 and a message to the
// group is published every 30 seconds. The test shows how long each transport keeps delivering.
await call(`spike.connectIot()`);
await waitFor({ expression: `spike.iotStatus() === "connected"`, what: "IoT connected" });
await call(`spike.connectAppsync()`);
await call(`spike.appsyncSubscribeGroups()`);
await call(`spike.connectApiGateway()`);
const connectedAt = Date.now();

await call(`spike.setMembership({ userId: "bob", groupId: "group-2", member: false })`);
const removedAt = Date.now();
console.log(`bob removed from group-2 ${seconds(removedAt - connectedAt)}s after connecting`);

const stoppedAt: Record<string, number | undefined> = {};
let round = 0;
while (Date.now() - removedAt < maxMinutes * 60_000) {
  round++;
  const text = `revocation-${round}`;
  await call(
    `Promise.all([${transports.map((transport) => `spike.publish({ transport: "${transport.name}", to: { group: "group-2" }, text: "${text}" })`).join(", ")}])`,
  );
  await Bun.sleep(4000);
  const received = await call<Array<Received>>(`spike.received`);
  const line = transports.map((transport) => {
    const got = received.some((entry) => entry.source === transport.source && entry.text === text);
    if (!got && stoppedAt[transport.name] == null) stoppedAt[transport.name] = Date.now();
    return `${transport.name}=${got ? "delivered" : "stopped"}`;
  });
  console.log(
    `+${seconds(Date.now() - removedAt)}s since removal (${seconds(Date.now() - connectedAt)}s since connect): ${line.join(" ")}`,
  );
  if (transports.every((transport) => stoppedAt[transport.name] != null)) break;
  await Bun.sleep(26_000);
}

console.log("");
for (const transport of transports) {
  const at = stoppedAt[transport.name];
  console.log(
    at == null
      ? `${transport.name}: still delivered after ${maxMinutes} minutes`
      : `${transport.name}: stopped delivering ${seconds(at - removedAt)}s after the removal`,
  );
}
view.close();

function seconds(milliseconds: number): number {
  return Math.round(milliseconds / 1000);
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
