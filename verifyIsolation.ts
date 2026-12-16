const baseUrl = (process.argv[2] ?? process.env.REALTIME_SPIKE_URL ?? "").replace(/\/+$/, "");
if (baseUrl === "") {
  console.error("Usage: bun verifyIsolation.ts https://<distribution>.cloudfront.net");
  process.exit(1);
}

interface Received {
  readonly source: string;
  readonly where: string;
  readonly id: string;
}

interface Session {
  readonly name: string;
  readonly view: InstanceType<typeof Bun.WebView>;
}

// Two WebViews share one cookie jar, like two tabs of one browser. Each session signs in and
// connects before the next one signs in, because a later sign-in replaces the cookie of both.
const alice = await openSession("alice");
await connect(alice);
const bob = await openSession("bob");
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

function report(props: { name: string; ok: boolean; detail: string }): void {
  if (!props.ok) failures.push(props.name);
  console.log(`${props.ok ? "ok  " : "FAIL"} ${props.name}: ${props.detail}`);
}

async function received(session: Session): Promise<Array<Received>> {
  return call<Array<Received>>({ session, expression: `spike.received` });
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
