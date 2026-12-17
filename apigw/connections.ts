import { BatchWriteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { toDynamoClient } from "@beesolve/dynamo-helpers";
import type { APIGatewayProxyResultV2, APIGatewayProxyWebsocketEventV2 } from "aws-lambda";

import { listGroupsForUser } from "../shared/groups.ts";

const tableName = process.env.CONNECTIONS_TABLE_NAME ?? "";
const dynamo = toDynamoClient();

interface ConnectEvent extends APIGatewayProxyWebsocketEventV2 {
  readonly requestContext: APIGatewayProxyWebsocketEventV2["requestContext"] & {
    readonly authorizer?: { readonly userId?: string };
  };
}

/**
 * `$connect` and `$disconnect`. API Gateway knows nothing about users or groups, so the app keeps
 * its own tables: one item per connection (for broadcast, per user through the `byUser` index) and
 * one item per connection and group (`group#<id>` partitions), so a group message is one query.
 * The group items are a copy of the memberships, `membership.ts` keeps them in sync.
 */
export async function handler(event: ConnectEvent): Promise<APIGatewayProxyResultV2> {
  const { connectionId, routeKey } = event.requestContext;
  if (routeKey === "$connect") {
    const userId = event.requestContext.authorizer?.userId;
    if (userId == null) return { statusCode: 401 };
    const groups = await listGroupsForUser(userId);
    const ttl = Math.floor(Date.now() / 1000) + 3 * 3600;
    await dynamo.send(
      new PutCommand({
        TableName: tableName,
        Item: { pk: "connection", sk: connectionId, userId, groups, ttl },
      }),
    );
    await writeAll({
      requests: groups.map((groupId) => ({
        PutRequest: { Item: { pk: `group#${groupId}`, sk: connectionId, memberId: userId, ttl } },
      })),
    });
    return { statusCode: 200 };
  }
  if (routeKey === "$disconnect") {
    const { Item } = await dynamo.send(
      new GetCommand({ TableName: tableName, Key: { pk: "connection", sk: connectionId } }),
    );
    const groups: Array<string> = Item?.groups ?? [];
    await writeAll({
      requests: [
        { DeleteRequest: { Key: { pk: "connection", sk: connectionId } } },
        ...groups.map((groupId) => ({
          DeleteRequest: { Key: { pk: `group#${groupId}`, sk: connectionId } },
        })),
      ],
    });
  }
  return { statusCode: 200 };
}

async function writeAll(props: {
  readonly requests: ReadonlyArray<Record<string, unknown>>;
}): Promise<void> {
  for (let start = 0; start < props.requests.length; start += 25) {
    await dynamo.send(
      new BatchWriteCommand({
        RequestItems: { [tableName]: props.requests.slice(start, start + 25) },
      }),
    );
  }
}
