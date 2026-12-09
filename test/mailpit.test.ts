// End-to-end against a real Mailpit. Runs only when MAILPIT_URL is set, e.g.
//   docker compose up -d mailpit && MAILPIT_URL=http://localhost:8025 npm test
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { startProxy } from "./helpers.ts";

const mailpitUrl = process.env.MAILPIT_URL;
const smtpHost = process.env.MAILPIT_SMTP_HOST ?? "127.0.0.1";
const smtpPort = Number(process.env.MAILPIT_SMTP_PORT ?? 1025);

describe.skipIf(!mailpitUrl)("Mailpit", () => {
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  beforeAll(async () => {
    proxy = await startProxy(smtpPort, smtpHost);
  });
  afterAll(() => proxy?.close());

  it("delivers a SendEmail call to Mailpit", async () => {
    const subject = `ses via proxy ${Date.now()}`;
    const { MessageId } = await proxy.client.send(
      new SendEmailCommand({
        FromEmailAddress: "status@example.com",
        Destination: { ToAddresses: ["mailpit-test@example.com"] },
        Content: { Simple: { Subject: { Data: subject }, Body: { Html: { Data: "<p>hello</p>" } } } }
      })
    );

    const res = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`);
    const found = (await res.json()) as { messages: { MessageID: string; Subject: string }[] };
    expect(found.messages).toHaveLength(1);
    expect(found.messages[0]!.MessageID).toBe(`${MessageId}@mailpit-proxy.local`);
  });

  it("delivers a SendGrid Mail Send call to Mailpit", async () => {
    const subject = `sendgrid via proxy ${Date.now()}`;
    const res = await fetch(`${proxy.endpoint}/v3/mail/send`, {
      method: "POST",
      headers: { Authorization: "Bearer SG.test", "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: "mailpit-test@example.com" }] }],
        from: { email: "status@example.com" },
        subject,
        content: [{ type: "text/plain", value: "hello" }]
      })
    });
    expect(res.status).toBe(202);
    const messageId = res.headers.get("x-message-id");

    const search = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`);
    const found = (await search.json()) as { messages: { MessageID: string }[] };
    expect(found.messages).toHaveLength(1);
    expect(found.messages[0]!.MessageID).toBe(`${messageId}.0@mailpit-proxy.local`);
  });
});
