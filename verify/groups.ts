import type { Session } from "./browser.ts";
import { call, openSession, readBaseUrl, waitFor } from "./browser.ts";

const baseUrl = readBaseUrl("Usage: bun verify/groups.ts https://<distribution>.cloudfront.net");

interface Received {
  readonly source: string;
  readonly text: string;
}

const transports = [
  { name: "iot", source: "iot-client" },
  { name: "appsync", source: "appsync" },
  { name: "apigw", source: "apigw" },
] as const;

const failures: Array<string> = [];

// Alice is in group-1 and group-2, bob is in group-2 and group-3. Both views share one cookie jar,
// so each user signs in and connects before the next one signs in.
const alice = await openSession({ baseUrl, name: "alice" });
await setMembership({ session: alice, userId: "alice", groupId: "group-1", member: true });
await setMembership({ session: alice, userId: "alice", groupId: "group-2", member: true });
await setMembership({ session: alice, userId: "bob", groupId: "group-2", member: true });
await setMembership({ session: alice, userId: "bob", groupId: "group-3", member: true });
await setMembership({ session: alice, userId: "bob", groupId: "group-1", member: false });
await connect(alice);
const bob = await openSession({ baseUrl, name: "bob" });
await connect(bob);

section("members of a group receive it, others do not");
for (const transport of transports) {
  for (const group of ["group-1", "group-2", "group-3"]) {
    const expected = {
      alice: group === "group-1" || group === "group-2" ? 1 : 0,
      bob: group === "group-2" || group === "group-3" ? 1 : 0,
    };
    const got = await publishToGroup({ transport, group });
    report({
      name: `${transport.name}: ${group} reaches ${describe(expected)}`,
      ok: got.alice === expected.alice && got.bob === expected.bob,
      detail: `alice ${got.alice}, bob ${got.bob}`,
    });
  }
}

section("bob is removed from group-2, nobody reconnects");
await setMembership({ session: bob, userId: "bob", groupId: "group-2", member: false });
const staleByTransport: Record<string, number> = {};
for (const transport of transports) {
  const got = await publishToGroup({ transport, group: "group-2" });
  staleByTransport[transport.name] = got.bob;
  report({
    name: `${transport.name}: alice still receives group-2`,
    ok: got.alice === 1,
    detail: `alice ${got.alice}`,
  });
  console.log(`info ${transport.name}: bob still receives group-2 before reconnecting: ${got.bob}`);
}

section("bob is added to group-1, nobody reconnects");
await setMembership({ session: bob, userId: "bob", groupId: "group-1", member: true });
for (const transport of transports) {
  const got = await publishToGroup({ transport, group: "group-1" });
  console.log(`info ${transport.name}: bob receives group-1 before reconnecting: ${got.bob}`);
}
const lateSubscribe = await call<{ ok: boolean; error?: string }>({
  session: bob,
  expression: `spike.appsyncSubscribe("/spike/group/group-1")`,
});
console.log(`info appsync: bob subscribes to group-1 without reconnecting: ${lateSubscribe.ok}`);
const stolen = await call<{ ok: boolean; error?: string }>({
  session: bob,
  expression: `spike.appsyncSubscribe("/spike/group/group-2")`,
});
report({
  name: "appsync: bob cannot subscribe to group-2 any more",
  ok: !stolen.ok,
  detail: stolen.error ?? "subscribed",
});

section("bob reconnects");
await call({ session: bob, expression: `spike.disconnect()` });
await connect(bob);
for (const transport of transports) {
  for (const group of ["group-1", "group-2", "group-3"]) {
    const expected = { alice: group === "group-3" ? 0 : 1, bob: group === "group-2" ? 0 : 1 };
    const got = await publishToGroup({ transport, group });
    report({
      name: `${transport.name}: ${group} reaches ${describe(expected)}`,
      ok: got.alice === expected.alice && got.bob === expected.bob,
      detail: `alice ${got.alice}, bob ${got.bob}`,
    });
  }
}

alice.view.close();
bob.view.close();
process.exit(failures.length === 0 ? 0 : 1);

async function publishToGroup(props: {
  transport: (typeof transports)[number];
  group: string;
}): Promise<{ alice: number; bob: number }> {
  const text = `${props.group}-${Math.random().toString(36).slice(2, 8)}`;
  await call({
    session: bob,
    expression: `spike.publish({ transport: "${props.transport.name}", to: { group: "${props.group}" }, text: "${text}" })`,
  });
  await Bun.sleep(3000);
  return {
    alice: await countText({ session: alice, source: props.transport.source, text }),
    bob: await countText({ session: bob, source: props.transport.source, text }),
  };
}

async function countText(props: {
  session: Session;
  source: string;
  text: string;
}): Promise<number> {
  const received = await call<Array<Received>>({
    session: props.session,
    expression: `spike.received`,
  });
  return received.filter((entry) => entry.source === props.source && entry.text === props.text)
    .length;
}

async function setMembership(props: {
  session: Session;
  userId: string;
  groupId: string;
  member: boolean;
}): Promise<void> {
  await call({
    session: props.session,
    expression: `spike.setMembership({ userId: "${props.userId}", groupId: "${props.groupId}", member: ${props.member} })`,
  });
}

async function connect(session: Session): Promise<void> {
  await call({ session, expression: `spike.connectIot()` });
  await waitFor({
    session,
    expression: `spike.iotStatus() === "connected"`,
    what: "IoT connected",
  });
  await call({ session, expression: `spike.connectAppsync()` });
  await call({ session, expression: `spike.appsyncSubscribeGroups()` });
  const apigw = await call<{ ok: boolean; error?: string }>({
    session,
    expression: `spike.connectApiGateway()`,
  });
  if (!apigw.ok) throw new Error(`API Gateway connect failed for ${session.name}: ${apigw.error}`);
}

function describe(expected: { alice: number; bob: number }): string {
  const names = [expected.alice > 0 ? "alice" : undefined, expected.bob > 0 ? "bob" : undefined];
  const receivers = names.filter((name) => name != null);
  return receivers.length === 0 ? "nobody" : receivers.join(" and ");
}

function section(title: string): void {
  console.log(`\n${title}`);
}

function report(props: { name: string; ok: boolean; detail: string }): void {
  if (!props.ok) failures.push(props.name);
  console.log(`${props.ok ? "ok  " : "FAIL"} ${props.name}: ${props.detail}`);
}
