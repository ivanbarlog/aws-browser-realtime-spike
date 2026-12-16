# aws-browser-realtime-spike

A spike that runs the same browser realtime use case on three AWS services and compares them:

| Transport                        | How it is wired here                                                                                                                                            |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS IoT Core                     | [`@beesolve/realtime-*`](https://github.com/BeeSolve/packages), the IoT endpoint behind CloudFront at `/mqtt`, an IoT custom authorizer and MQTT over WebSocket |
| AWS AppSync Events               | an Event API behind the same CloudFront distribution at `/event` and `/event/realtime`, a Lambda authorizer and an `onSubscribe` handler                        |
| Amazon API Gateway WebSocket API | a `$connect` Lambda authorizer, a DynamoDB connection table and a `PostToConnection` fan-out, at `/ws`                                                          |

All three try to authenticate the browser with the same HttpOnly `__Host-spike` session cookie. A tiny `/api/login?user=alice` endpoint sets it. There is no real user management.

Everything is one CDK stack (`RealtimeSpike`) and one static page that can connect to each transport and publish through the backend.

## Deploy

The app deploys into the account and Region of the active AWS profile.

```bash
bun install
AWS_PROFILE=<profile> AWS_REGION=eu-central-1 bun run deploy
AWS_PROFILE=<profile> bun run verify https://<distribution>.cloudfront.net
AWS_PROFILE=<profile> bun run verify:isolation https://<distribution>.cloudfront.net
AWS_PROFILE=<profile> AWS_REGION=eu-central-1 bun run destroy
```

The distribution URL is in the `Url` output and in `outputs.json`. The verify scripts drive the deployed page in Chrome through `Bun.WebView` and print one line per check.

The stack has a public Function URL that can publish to all three transports. Destroy it when you are done.

## What it checks

- **IoT Core:** the cookie authenticates the handshake through CloudFront. MQTT `+` and `#` subscriptions work, and the IoT policy filters what a wildcard subscription receives.
- **AppSync Events:** the cookie does not reach the Lambda authorizer, because the handshake and the HTTP publish carry only a fixed list of headers. The page uses a short-lived token from `/api/token` instead. Per-user channels are enforced in `onSubscribe`, a trailing `*` wildcard works, and a browser `fetch` POST to `/event` can publish.
- **API Gateway WebSocket:** the cookie reaches the `$connect` authorizer. A message to a user or a broadcast is a query on the connection table plus one `PostToConnection` per connection.
- **Isolation:** `verify:isolation` signs in alice and bob in two views that share one cookie jar, like two tabs, and checks that a message to one user reaches only that user on all three transports.
- **Payload sizes** from 50 KB to 1 MB on all three.

## Trying it by hand

Tabs of one browser share the cookie, so the last sign-in wins for every tab. Sign in as alice and connect in the first tab before you sign in as bob in the second, or open bob in a private window. The page shows which user each connection was authenticated as.

## Layout

```
app.ts, stack.ts         CDK app and stack
channels.ts, session.ts  shared channel definition and the signed session cookie
iotAuthorizer.ts         IoT Core custom authorizer
appsyncAuthorizer.ts     AppSync Events Lambda authorizer
appsyncHandlers.js       AppSync Events onPublish and onSubscribe handlers
appsyncPublish.ts        SigV4-signed HTTP publish to AppSync Events
apigw/                   API Gateway WebSocket authorizer, connection table and fan-out
api/handler.ts           /api/login, /api/me, /api/token, /api/config, /api/publish
site/                    the test page
verify.ts                capability checks
verifyIsolation.ts       per-user isolation checks
```
