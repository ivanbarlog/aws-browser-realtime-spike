import { createHmac, timingSafeEqual } from "node:crypto";

import { isTopicSafeId } from "@beesolve/realtime-core";

import { sessionCookieName } from "./channels.ts";

/**
 * A signed session cookie value: `<userId>.<expiresAtSeconds>.<hmac>`. The spike uses it instead of
 * `@beesolve/auth-service` so that both realtime transports can be compared on cookie handling only.
 */
export function signSession(props: {
  readonly userId: string;
  readonly secret: string;
  readonly ttlSeconds: number;
}): string {
  if (!isTopicSafeId(props.userId)) throw new Error(`Invalid user id "${props.userId}"`);
  const payload = `${props.userId}.${Math.floor(Date.now() / 1000) + props.ttlSeconds}`;
  return `${payload}.${hmac({ payload, secret: props.secret })}`;
}

/** Returns the user id of a valid, unexpired session cookie value and null otherwise. */
export function verifySession(props: {
  readonly value: string | undefined;
  readonly secret: string;
}): string | null {
  if (props.value == null) return null;
  const [userId, expiresAt, signature] = props.value.split(".");
  if (userId == null || expiresAt == null || signature == null) return null;
  if (!isTopicSafeId(userId)) return null;
  const expected = hmac({ payload: `${userId}.${expiresAt}`, secret: props.secret });
  if (!safeEqual({ left: signature, right: expected })) return null;
  if (Number(expiresAt) < Math.floor(Date.now() / 1000)) return null;
  return userId;
}

/** Reads one cookie from a `cookie` request header. */
export function readCookie(props: {
  readonly header: string | null | undefined;
  readonly name?: string;
}): string | undefined {
  const name = props.name ?? sessionCookieName;
  const part = props.header
    ?.split(";")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(`${name}=`));
  return part?.slice(name.length + 1);
}

function hmac(props: { readonly payload: string; readonly secret: string }): string {
  return createHmac("sha256", props.secret).update(props.payload).digest("hex");
}

function safeEqual(props: { readonly left: string; readonly right: string }): boolean {
  const left = Buffer.from(props.left);
  const right = Buffer.from(props.right);
  return left.length === right.length && timingSafeEqual(left, right);
}
