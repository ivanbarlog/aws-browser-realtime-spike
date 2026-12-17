import type { APIGatewayAuthorizerResult, APIGatewayRequestAuthorizerEvent } from "aws-lambda";

import { readCookie, verifySession } from "../shared/session.ts";

const secret = process.env.SESSION_SECRET ?? "";

/** `$connect` authorizer. API Gateway passes the handshake headers, so the HttpOnly cookie works. */
export async function handler(
  event: APIGatewayRequestAuthorizerEvent,
): Promise<APIGatewayAuthorizerResult> {
  const cookie = event.headers?.Cookie ?? event.headers?.cookie;
  const userId = verifySession({ value: readCookie({ header: cookie }), secret });
  console.log(JSON.stringify({ msg: "apigw-authorizer", hasCookie: cookie != null, userId }));
  return {
    principalId: userId ?? "anonymous",
    policyDocument: {
      Version: "2012-10-17",
      Statement: [
        {
          Action: "execute-api:Invoke",
          Effect: userId == null ? "Deny" : "Allow",
          Resource: event.methodArn,
        },
      ],
    },
    context: userId == null ? undefined : { userId },
  };
}
