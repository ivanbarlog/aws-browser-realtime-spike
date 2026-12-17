import type { Session } from "./browser.ts";
import { call, openSession, readBaseUrl, waitFor } from "./browser.ts";

const baseUrl = readBaseUrl("Usage: bun verify/isolation.ts https://<distribution>.cloudfront.net");

interface Received {
  readonly source: string;
  readonly where: string;
  readonly id: string;
}

// Two WebViews share one cookie jar, like two tabs of one browser. Each session signs in and
// connects before the next one signs in, because a later sign-in replaces the cookie of both.
const alice = await openSession({ baseUrl, name: "alice" });
await connect(alice);
const bob = await openSession({ baseUrl, name: "bob" });
await connect(bob);

const failures: Array<string> = [];

for (const transport of ["iot", "appsync", "apigw"]) {
  for (const target of [alice, bob]) {
    const before = { alice: (await received(alice)).length, bob: (await received(bob)).length };
    await call({
      session: bob,
      expression: `spike.publish({ transport: "${transport}", to: { userId: "${target.name}" } })`,
    });
    await Bun.sleep(3000);
    const aliceGot = (await received(alice)).length - before.alice;
    const bobGot = (await received(bob)).length - before.bob;
    const expected = target.name === "alice" ? { alice: 1, bob: 0 } : { alice: 0, bob: 1 };
    report({
      name: `${transport}: message to ${target.name} reaches only ${target.name}`,
      ok: aliceGot === expected.alice && bobGot === expected.bob,
      detail: `alice got ${aliceGot}, bob got ${bobGot}`,
    });
  }
  const before = { alice: (await received(alice)).length, bob: (await received(bob)).length };
  await call({
    session: bob,
    expression: `spike.publish({ transport: "${transport}", to: { broadcast: true } })`,
  });
  await Bun.sleep(3000);
  const aliceGot = (await received(alice)).length - before.alice;
  const bobGot = (await received(bob)).length - before.bob;
  report({
    name: `${transport}: broadcast reaches both`,
    ok: aliceGot === 1 && bobGot === 1,
    detail: `alice got ${aliceGot}, bob got ${bobGot}`,
  });
}

const steal = await call<{ ok: boolean; error?: string }>({
  session: bob,
  expression: `spike.appsyncSubscribe("/spike/user/alice")`,
});
report({
  name: "appsync: bob cannot subscribe to alice's channel",
  ok: !steal.ok,
  detail: steal.error ?? "subscribed",
});
const rawBefore = (await received(bob)).filter((entry) => entry.source === "iot-raw").length;
await call({ session: bob, expression: `spike.rawMqttSubscribe("spike/alice/ping")` });
await call({
  session: bob,
  expression: `spike.publish({ transport: "iot", to: { userId: "alice" } })`,
});
await Bun.sleep(3000);
const rawAfter = (await received(bob)).filter((entry) => entry.source === "iot-raw").length;
report({
  name: "iot: bob's raw MQTT subscription to spike/alice/ping receives nothing",
  ok: rawAfter === rawBefore,
  detail: `${rawAfter - rawBefore} received`,
});

alice.view.close();
bob.view.close();
process.exit(failures.length === 0 ? 0 : 1);

async function connect(session: Session): Promise<void> {
  await call({ session, expression: `spike.connectIot()` });
  await waitFor({
    session,
    expression: `spike.iotStatus() === "connected"`,
    what: "IoT connected",
  });
  await call({ session, expression: `spike.connectAppsync()` });
  await call({ session, expression: `spike.appsyncSubscribe("/spike/user/${session.name}")` });
  await call({ session, expression: `spike.appsyncSubscribe("/spike/broadcast")` });
  const apigw = await call<{ ok: boolean; error?: string }>({
    session,
    expression: `spike.connectApiGateway()`,
  });
  if (!apigw.ok) throw new Error(`API Gateway connect failed for ${session.name}: ${apigw.error}`);
}

function report(props: { name: string; ok: boolean; detail: string }): void {
  if (!props.ok) failures.push(props.name);
  console.log(`${props.ok ? "ok  " : "FAIL"} ${props.name}: ${props.detail}`);
}

async function received(session: Session): Promise<Array<Received>> {
  return call<Array<Received>>({ session, expression: `spike.received` });
}
