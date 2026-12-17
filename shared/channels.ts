import { defineChannel } from "@beesolve/realtime-core";
import * as v from "valibot";

export const realtimeScope = "spike";

export const sessionCookieName = "__Host-spike";

export const ping = defineChannel({
  name: "ping",
  schema: v.object({
    id: v.string(),
    sentAt: v.number(),
    text: v.string(),
    pad: v.optional(v.string()),
  }),
});
