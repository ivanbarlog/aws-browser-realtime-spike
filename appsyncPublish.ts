import { Sha256 } from "@aws-crypto/sha256-js";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";

/**
 * Publishes events to an AppSync Events channel over HTTP, signed with the Lambda role credentials.
 * AppSync Events has no SDK client for publishing, so the request is signed with SigV4.
 */
export async function publishToAppSync(props: {
  readonly httpDns: string;
  readonly region: string;
  readonly channel: string;
  readonly events: ReadonlyArray<unknown>;
}): Promise<{ status: number; body: string }> {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = process.env;
  if (AWS_ACCESS_KEY_ID == null || AWS_SECRET_ACCESS_KEY == null) {
    throw new Error("Missing AWS credentials in the Lambda environment");
  }
  const signer = new SignatureV4({
    service: "appsync",
    region: props.region,
    sha256: Sha256,
    credentials: {
      accessKeyId: AWS_ACCESS_KEY_ID,
      secretAccessKey: AWS_SECRET_ACCESS_KEY,
      sessionToken: AWS_SESSION_TOKEN,
    },
  });
  const body = JSON.stringify({
    channel: props.channel,
    events: props.events.map((event) => JSON.stringify(event)),
  });
  const signed = await signer.sign(
    new HttpRequest({
      method: "POST",
      protocol: "https:",
      hostname: props.httpDns,
      path: "/event",
      headers: { "content-type": "application/json", host: props.httpDns },
      body,
    }),
  );
  const response = await fetch(`https://${props.httpDns}/event`, {
    method: "POST",
    headers: signed.headers,
    body,
  });
  return { status: response.status, body: await response.text() };
}
