import {
  ApiGatewayManagementApiClient,
  GoneException,
  PostToConnectionCommand,
} from "@aws-sdk/client-apigatewaymanagementapi";
import type { QueryCommandInput } from "@aws-sdk/lib-dynamodb";
import { DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { queryAll, toDynamoClient } from "@beesolve/dynamo-helpers";

const tableName = process.env.CONNECTIONS_TABLE_NAME ?? "";
const byUserIndexName = process.env.CONNECTIONS_BY_USER_INDEX ?? "";
const callbackUrl = process.env.APIGW_CALLBACK_URL ?? "";
const dynamo = toDynamoClient();
const management = new ApiGatewayManagementApiClient({ endpoint: callbackUrl });

/**
 * The fan-out API Gateway leaves to you: read the connections of the target from the table, call
 * `PostToConnection` once per connection and clean up connections that are gone.
 */
export async function publishToApiGateway(props: {
  readonly to:
    | { readonly userId: string }
    | { readonly group: string }
    | { readonly broadcast: true };
  readonly message: unknown;
}): Promise<{ connections: number; sent: number; gone: number; failed: Array<string> }> {
  const items = await queryAll({
    dynamo,
    input: toQuery(props.to),
  });
  const data = Buffer.from(JSON.stringify(props.message));
  const results = await Promise.allSettled(
    items.map(async (item) => {
      const connectionId = String(item.sk);
      const partition = String(item.pk);
      try {
        await management.send(
          new PostToConnectionCommand({ ConnectionId: connectionId, Data: data }),
        );
        return "sent" as const;
      } catch (error) {
        if (!(error instanceof GoneException)) throw error;
        await dynamo.send(
          new DeleteCommand({ TableName: tableName, Key: { pk: partition, sk: connectionId } }),
        );
        return "gone" as const;
      }
    }),
  );
  return {
    connections: items.length,
    sent: results.filter((result) => result.status === "fulfilled" && result.value === "sent")
      .length,
    gone: results.filter((result) => result.status === "fulfilled" && result.value === "gone")
      .length,
    failed: results.flatMap((result) =>
      result.status === "rejected" ? [String(result.reason)] : [],
    ),
  };
}

function toQuery(
  to: { userId: string } | { group: string } | { broadcast: true },
): QueryCommandInput {
  if ("broadcast" in to) {
    return {
      TableName: tableName,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": "connection" },
    };
  }
  if ("group" in to) {
    return {
      TableName: tableName,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `group#${to.group}` },
    };
  }
  return {
    TableName: tableName,
    IndexName: byUserIndexName,
    KeyConditionExpression: "userId = :userId",
    ExpressionAttributeValues: { ":userId": to.userId },
  };
}
