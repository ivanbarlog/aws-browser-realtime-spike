import { BatchWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { queryAll, toDynamoClient } from "@beesolve/dynamo-helpers";

import { listGroupsForUser } from "../shared/groups.ts";

const tableName = process.env.CONNECTIONS_TABLE_NAME ?? "";
const byUserIndexName = process.env.CONNECTIONS_BY_USER_INDEX ?? "";
const dynamo = toDynamoClient();

/**
 * A membership change has to be mirrored into the connection data of every live connection of the
 * user. IoT Core and AppSync Events read the memberships when the connection is authorized, API
 * Gateway has nothing that does it for you. Call it after the membership itself was stored.
 */
export async function mirrorMembership(props: {
  readonly userId: string;
  readonly groupId: string;
  readonly member: boolean;
}): Promise<{ connections: number }> {
  const connections = await queryAll({
    dynamo,
    input: {
      TableName: tableName,
      IndexName: byUserIndexName,
      KeyConditionExpression: "userId = :userId",
      ExpressionAttributeValues: { ":userId": props.userId },
    },
  });
  const connectionIds = connections.map((item) => String(item.sk));
  const groups = await listGroupsForUser(props.userId);
  const ttl = Math.floor(Date.now() / 1000) + 3 * 3600;
  for (let start = 0; start < connectionIds.length; start += 25) {
    await dynamo.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: connectionIds.slice(start, start + 25).map((connectionId) =>
            props.member
              ? {
                  PutRequest: {
                    Item: {
                      pk: `group#${props.groupId}`,
                      sk: connectionId,
                      memberId: props.userId,
                      ttl,
                    },
                  },
                }
              : { DeleteRequest: { Key: { pk: `group#${props.groupId}`, sk: connectionId } } },
          ),
        },
      }),
    );
  }
  await Promise.all(
    connectionIds.map((connectionId) =>
      dynamo.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: "connection", sk: connectionId },
          UpdateExpression: "SET groups = :groups",
          ExpressionAttributeValues: { ":groups": groups },
        }),
      ),
    ),
  );
  return { connections: connectionIds.length };
}
