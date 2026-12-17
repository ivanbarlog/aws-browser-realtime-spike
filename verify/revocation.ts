import type { Session } from "./browser.ts";
import {
  call as browserCall,
  openSession,
  readBaseUrl,
  waitFor as browserWaitFor,
} from "./browser.ts";

const baseUrl = readBaseUrl(
  "Usage: bun verify/revocation.ts https://<distribution>.cloudfront.net [minutes]",
);
const maxMinutes = Number(process.argv[3] ?? 12);

interface Received {
  readonly source: string;
  readonly text: string;
}

const transports = [
  { name: "iot", source: "iot-client" },
  { name: "appsync", source: "appsync" },
  { name: "apigw", source: "apigw" },
] as const;

const session: Session = await openSession({ baseUrl, name: "bob" });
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
session.view.close();

function seconds(milliseconds: number): number {
  return Math.round(milliseconds / 1000);
}

function call<TResult = unknown>(expression: string): Promise<TResult> {
  return browserCall<TResult>({ session, expression });
}

function waitFor(props: {
  readonly expression: string;
  readonly what: string;
  readonly timeoutMs?: number;
}): Promise<unknown> {
  return browserWaitFor({ session, ...props });
}
