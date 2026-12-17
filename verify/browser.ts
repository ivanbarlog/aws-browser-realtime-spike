export interface Session {
  readonly name: string;
  readonly view: InstanceType<typeof Bun.WebView>;
}

/** Reads the distribution URL from the first argument or from `REALTIME_SPIKE_URL`. */
export function readBaseUrl(usage: string): string {
  const baseUrl = (process.argv[2] ?? process.env.REALTIME_SPIKE_URL ?? "").replace(/\/+$/, "");
  if (baseUrl === "") {
    console.error(usage);
    process.exit(1);
  }
  return baseUrl;
}

/** Opens the page in Chrome and signs in. Views share one cookie jar, like tabs of one browser. */
export async function openSession(props: {
  readonly baseUrl: string;
  readonly name: string;
}): Promise<Session> {
  const view = new Bun.WebView({ backend: "chrome", width: 800, height: 700 });
  await view.navigate(props.baseUrl);
  const session = { name: props.name, view };
  await waitFor({
    session,
    expression: `typeof window.spike === "object"`,
    what: "the spike page",
  });
  await call({ session, expression: `spike.login("${props.name}")` });
  const me = await call<string>({ session, expression: `spike.me()` });
  if (me !== props.name) throw new Error(`Expected ${props.name}, the session says ${me}`);
  return session;
}

/** Runs an async expression in the page (`window.spike` is defined by `site/src/main.ts`). */
export async function call<TResult = unknown>(props: {
  readonly session: Session;
  readonly expression: string;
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

export async function waitFor(props: {
  readonly session: Session;
  readonly expression: string;
  readonly what: string;
  readonly timeoutMs?: number;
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
