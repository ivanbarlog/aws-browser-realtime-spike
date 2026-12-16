import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { toDynamoClient } from "@beesolve/dynamo-helpers";
import type { APIGatewayProxyResultV2, APIGatewayProxyWebsocketEventV2 } from "aws-lambda";

const tableName = process.env.CONNECTIONS_TABLE_NAME ?? "";
const dynamo = toDynamoClient();

interface ConnectEvent extends APIGatewayProxyWebsocketEventV2 {
  readonly requestContext: APIGatewayProxyWebsocketEventV2["requestContext"] & {
    readonly authorizer?: { readonly userId?: string };
  };
}

/**
 * `$connect` and `$disconnect`. API Gateway knows nothing about users or groups, so the app keeps
 * its own connection table: one item per connection in the `connection` partition (for broadcast)
 * and a `byUser` index (for per-user messages).
 */
export async function handler(event: ConnectEvent): Promise<APIGatewayProxyResultV2> {
  const { connectionId, routeKey } = event.requestContext;
  if (routeKey === "$connect") {
    const userId = event.requestContext.authorizer?.userId;
    if (userId == null) return { statusCode: 401 };
    await dynamo.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          pk: "connection",
          sk: connectionId,
          userId,
          ttl: Math.floor(Date.now() / 1000) + 3 * 3600,
        },
      }),
    );
    return { statusCode: 200 };
  }
  if (routeKey === "$disconnect") {
    await dynamo.send(
      new DeleteCommand({ TableName: tableName, Key: { pk: "connection", sk: connectionId } }),
    );
  }
  return { statusCode: 200 };
}
