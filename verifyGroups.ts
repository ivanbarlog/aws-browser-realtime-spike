const baseUrl = (process.argv[2] ?? process.env.REALTIME_SPIKE_URL ?? "").replace(/\/+$/, "");
if (baseUrl === "") {
  console.error("Usage: bun verifyGroups.ts https://<distribution>.cloudfront.net");
  process.exit(1);
}

interface Received {
  readonly source: string;
  readonly text: string;
}

interface Session {
  readonly name: string;
  readonly view: InstanceType<typeof Bun.WebView>;
}

const transports = [
  { name: "iot", source: "iot-client" },
  { name: "appsync", source: "appsync" },
  { name: "apigw", source: "apigw" },
] as const;

const failures: Array<string> = [];

// Alice is in group-1 and group-2, bob is in group-2 and group-3. Both views share one cookie jar,
// so each user signs in and connects before the next one signs in.
const alice = await openSession("alice");
await setMembership({ session: alice, userId: "alice", groupId: "group-1", member: true });
await setMembership({ session: alice, userId: "alice", groupId: "group-2", member: true });
await setMembership({ session: alice, userId: "bob", groupId: "group-2", member: true });
await setMembership({ session: alice, userId: "bob", groupId: "group-3", member: true });
await setMembership({ session: alice, userId: "bob", groupId: "group-1", member: false });
await connect(alice);
const bob = await openSession("bob");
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

async function openSession(name: string): Promise<Session> {
  const view = new Bun.WebView({ backend: "chrome", width: 800, height: 700 });
  await view.navigate(baseUrl);
  const session = { name, view };
  await waitFor({
    session,
    expression: `typeof window.spike === "object"`,
    what: "the spike page",
  });
  await call({ session, expression: `spike.login("${name}")` });
  const me = await call<string>({ session, expression: `spike.me()` });
  if (me !== name) throw new Error(`Expected ${name}, the session says ${me}`);
  return session;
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

async function call<TResult = unknown>(props: {
  session: Session;
  expression: string;
}): Promise<TResult> {
  const key = `r${Math.random().toString(36).slice(2)}`;
  await props.session.view.evaluate(`(() => {
    window.__results = window.__results ?? {};
    (async () => {
      try { window.__results.${key} = { ok: true, value: await (${props.expression}) }; }
      catch (error) { window.__results.${key} = { ok: false, error: String(error) }; }
    })();
    return true;
  })()`);
  const result = (await waitFor({
    session: props.session,
    expression: `window.__results.${key} ?? false`,
    what: props.expression,
    timeoutMs: 60_000,
  })) as { ok: boolean; value?: TResult; error?: string };
  if (!result.ok) throw new Error(`${props.expression} failed: ${result.error}`);
  return result.value as TResult;
}

async function waitFor(props: {
  session: Session;
  expression: string;
  what: string;
  timeoutMs?: number;
}): Promise<unknown> {
  const deadline = Date.now() + (props.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    try {
      const value = await props.session.view.evaluate<unknown>(props.expression);
      if (value !== false && value != null) return value;
    } catch {
      // the page is navigating
    }
    await Bun.sleep(300);
  }
  throw new Error(`Timed out waiting for ${props.what}`);
}
