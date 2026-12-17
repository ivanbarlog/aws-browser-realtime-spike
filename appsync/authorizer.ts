import { listGroupsForUser } from "../shared/groups.ts";
import { readCookie, verifySession } from "../shared/session.ts";

const secret = process.env.SESSION_SECRET ?? "";

interface AppSyncAuthorizerEvent {
  readonly authorizationToken?: string;
  readonly requestContext?: { readonly operation?: string; readonly channel?: string | null };
  readonly requestHeaders?: Record<string, string>;
}

interface AppSyncAuthorizerResult {
  readonly isAuthorized: boolean;
  readonly handlerContext?: Record<string, string>;
  readonly ttlOverride?: number;
}

/**
 * The spike logs the event shape. It shows that the `requestHeaders` of every operation are a fixed
 * list without `cookie`, so the user is identified from the short-lived token in `authorizationToken`.
 */
export async function handler(event: AppSyncAuthorizerEvent): Promise<AppSyncAuthorizerResult> {
  const operation = event.requestContext?.operation ?? "unknown";
  const cookie = findHeader({ headers: event.requestHeaders, name: "cookie" });
  const userId =
    verifySession({ value: readCookie({ header: cookie }), secret }) ??
    verifySession({ value: event.authorizationToken, secret });
  console.log(
    JSON.stringify({
      msg: "appsync-authorizer",
      operation,
      channel: event.requestContext?.channel,
      headerNames: Object.keys(event.requestHeaders ?? {}),
      hasCookie: cookie != null,
      userId,
    }),
  );
  if (userId == null)
    return {
      isAuthorized: operation !== "EVENT_CONNECT" && operation !== "EVENT_PUBLISH",
      ttlOverride: 0,
    };
  // handlerContext supports string values only, so the groups travel as a comma separated list.
  const groups = (await listGroupsForUser(userId)).join(",");
  return { isAuthorized: true, handlerContext: { userId, groups }, ttlOverride: 0 };
}

function findHeader(props: {
  readonly headers: Record<string, string> | undefined;
  readonly name: string;
}): string | undefined {
  const key = Object.keys(props.headers ?? {}).find((name) => name.toLowerCase() === props.name);
  return key == null ? undefined : props.headers?.[key];
}
