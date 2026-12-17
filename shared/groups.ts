import { DeleteCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { queryAll, toDynamoClient } from "@beesolve/dynamo-helpers";

const tableName = process.env.MEMBERSHIPS_TABLE_NAME ?? "";
const dynamo = toDynamoClient();

/** Groups of a user. The same table is the source of truth for all three transports. */
export async function listGroupsForUser(userId: string): Promise<Array<string>> {
  const items = await queryAll({
    dynamo,
    input: {
      TableName: tableName,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `user#${userId}` },
    },
  });
  return items.map((item) => String(item.groupId));
}

export async function setMembership(props: {
  readonly userId: string;
  readonly groupId: string;
  readonly member: boolean;
}): Promise<void> {
  const key = { pk: `user#${props.userId}`, sk: `group#${props.groupId}` };
  if (props.member) {
    await dynamo.send(
      new PutCommand({ TableName: tableName, Item: { ...key, groupId: props.groupId } }),
    );
    return;
  }
  await dynamo.send(new DeleteCommand({ TableName: tableName, Key: key }));
}
