import { createRealtimeAuthorizerHandler } from "@beesolve/realtime-server/authorizer";

import { listGroupsForUser } from "./groups.ts";
import { readCookie, verifySession } from "./session.ts";

const secret = process.env.SESSION_SECRET ?? "";

export const handler = createRealtimeAuthorizerHandler(async ({ headers }) => {
  const userId = verifySession({ value: readCookie({ header: headers.get("cookie") }), secret });
  if (userId == null) return { type: "deny", reason: "no valid session cookie" };
  return { type: "allow", userId, groups: await listGroupsForUser(userId) };
});
