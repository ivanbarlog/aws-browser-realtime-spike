// AppSync Events handlers run on the APPSYNC_JS runtime, which takes plain JavaScript. This is the
// only JavaScript file of the spike, everything else is TypeScript. CDK uploads it as it is.
import { util } from "@aws-appsync/utils";

export function onPublish(ctx) {
  return ctx.events;
}

/**
 * The spike reports what a subscribe handler can see. Subscribing to `/spike/debug` fails on
 * purpose with a message that lists the identity and the request headers of the subscription.
 */
export function onSubscribe(ctx) {
  const path = ctx.info.channel.path;
  const userId = ctx.identity != null ? ctx.identity.handlerContext?.userId : undefined;
  if (path === "/spike/debug") {
    util.error(
      JSON.stringify({
        userId: userId ?? null,
        headerNames: Object.keys(ctx.request.headers),
        hasCookie: ctx.request.headers.cookie != null,
      }),
    );
  }
  if (path === "/spike/broadcast" || path.startsWith("/spike/broadcast/")) return;
  if (userId != null && path === `/spike/user/${userId}`) return;
  const groups = ctx.identity?.handlerContext?.groups;
  if (groups != null && path.startsWith("/spike/group/")) {
    const groupId = path.slice("/spike/group/".length);
    if (groups.split(",").includes(groupId)) return;
  }
  util.unauthorized();
}
