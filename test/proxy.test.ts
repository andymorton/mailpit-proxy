import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BadRequestException,
  MessageRejected,
  SendEmailCommand,
  type SendEmailCommandInput
} from "@aws-sdk/client-sesv2";
import { startProxy, startSmtp } from "./helpers.ts";

let smtp: Awaited<ReturnType<typeof startSmtp>>;
let proxy: Awaited<ReturnType<typeof startProxy>>;

beforeAll(async () => {
  smtp = await startSmtp(["blocked@example.com"]);
  proxy = await startProxy(smtp.port);
});
afterAll(async () => {
  await proxy.close();
  await smtp.close();
});
beforeEach(() => {
  smtp.received.length = 0;
});

const simple = (overrides: Partial<SendEmailCommandInput> = {}): SendEmailCommandInput => ({
  FromEmailAddress: "Example Status <status@example.com>",
  Destination: { ToAddresses: ["a@example.com"] },
  Content: {
    Simple: {
      Subject: { Data: "Scheduled maintenance", Charset: "UTF-8" },
      Body: { Text: { Data: "Plain body" }, Html: { Data: "<p>HTML body</p>" } }
    }
  },
  ...overrides
});

describe("SendEmail with Simple content", () => {
  it("relays subject, text, html, sender and recipients, and returns an SES-shaped MessageId", async () => {
    const result = await proxy.client.send(
      new SendEmailCommand(
        simple({
          Destination: {
            ToAddresses: ["a@example.com", "Bee <b@example.com>"],
            CcAddresses: ["c@example.com"],
            BccAddresses: ["hidden@example.com"]
          },
          ReplyToAddresses: ["support@example.com"]
        })
      )
    );

    expect(result.MessageId).toMatch(/^0100[0-9a-f]{12}-[0-9a-f-]{36}-000000$/);
    expect(result.$metadata.httpStatusCode).toBe(200);

    expect(smtp.received).toHaveLength(1);
    const [msg] = smtp.received;
    expect(msg!.from).toBe("status@example.com");
    expect(msg!.to.sort()).toEqual(["a@example.com", "b@example.com", "c@example.com", "hidden@example.com"]);
    const mail = msg!.mail;
    expect(mail.subject).toBe("Scheduled maintenance");
    expect(mail.text?.trim()).toBe("Plain body");
    expect(mail.html).toContain("<p>HTML body</p>");
    expect(mail.from?.value[0]).toMatchObject({ name: "Example Status", address: "status@example.com" });
    expect(mail.replyTo?.text).toBe("support@example.com");
    expect(msg!.raw).not.toMatch(/^Bcc:/im);
    expect(mail.messageId).toBe(`<${result.MessageId}@mailpit-proxy.local>`);
  });

  it("sends text-only mail and keeps non-ASCII subjects", async () => {
    await proxy.client.send(
      new SendEmailCommand(
        simple({ Content: { Simple: { Subject: { Data: "Ünïcode ✓" }, Body: { Text: { Data: "Only text" } } } } })
      )
    );
    const mail = smtp.received[0]!.mail;
    expect(mail.subject).toBe("Ünïcode ✓");
    expect(mail.text?.trim()).toBe("Only text");
    expect(mail.html).toBe(false);
  });

  it("adds custom headers, configuration set and tags", async () => {
    await proxy.client.send(
      new SendEmailCommand(
        simple({
          ConfigurationSetName: "status-emails",
          EmailTags: [{ Name: "kind", Value: "incident" }],
          Content: {
            Simple: {
              Subject: { Data: "Headers" },
              Body: { Text: { Data: "x" } },
              Headers: [{ Name: "X-Status-Incident", Value: "inc-42" }]
            }
          }
        })
      )
    );
    const headers = smtp.received[0]!.mail.headers;
    expect(headers.get("x-status-incident")).toBe("inc-42");
    expect(headers.get("x-ses-configuration-set")).toBe("status-emails");
    expect(headers.get("x-ses-message-tags")).toBe("kind=incident");
  });

  it("relays attachments", async () => {
    await proxy.client.send(
      new SendEmailCommand(
        simple({
          Content: {
            Simple: {
              Subject: { Data: "Attached" },
              Body: { Text: { Data: "See attached" } },
              Attachments: [{ FileName: "report.csv", ContentType: "text/csv", RawContent: Buffer.from("a,b\n1,2\n") }]
            }
          }
        })
      )
    );
    const [att] = smtp.received[0]!.mail.attachments;
    expect(att!.filename).toBe("report.csv");
    expect(att!.contentType).toBe("text/csv");
    expect(att!.content.toString()).toBe("a,b\n1,2\n");
  });
});

describe("SendEmail with Raw content", () => {
  const raw = [
    "From: Raw Sender <raw@example.com>",
    "To: r1@example.com",
    "Cc: r2@example.com",
    "Subject: Raw message",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Raw body",
    ""
  ].join("\r\n");

  it("takes the envelope from the message headers when Destination is absent", async () => {
    const result = await proxy.client.send(new SendEmailCommand({ Content: { Raw: { Data: Buffer.from(raw) } } }));
    expect(result.MessageId).toBeTruthy();
    const msg = smtp.received[0]!;
    expect(msg.from).toBe("raw@example.com");
    expect(msg.to).toEqual(["r1@example.com", "r2@example.com"]);
    expect(msg.mail.subject).toBe("Raw message");
    expect(msg.mail.text?.trim()).toBe("Raw body");
  });

  it("uses FromEmailAddress and Destination for the envelope when given", async () => {
    await proxy.client.send(
      new SendEmailCommand({
        FromEmailAddress: "bounce@example.com",
        Destination: { ToAddresses: ["only@example.com"] },
        Content: { Raw: { Data: Buffer.from(raw) } }
      })
    );
    const msg = smtp.received[0]!;
    expect(msg.from).toBe("bounce@example.com");
    expect(msg.to).toEqual(["only@example.com"]);
  });
});

describe("SES-style errors", () => {
  const fails = async (input: SendEmailCommandInput) => {
    const err = await proxy.client.send(new SendEmailCommand(input)).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(smtp.received).toHaveLength(0);
    return err as Error & { $metadata: { httpStatusCode?: number } };
  };

  it("rejects a missing sender as BadRequestException", async () => {
    const err = await fails(simple({ FromEmailAddress: undefined }));
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toMatch(/FromEmailAddress/);
    expect(err.$metadata.httpStatusCode).toBe(400);
  });

  it("rejects no recipients and malformed addresses", async () => {
    expect(await fails(simple({ Destination: { ToAddresses: [] } }))).toBeInstanceOf(BadRequestException);
    const err = await fails(simple({ Destination: { ToAddresses: ["not-an-address"] } }));
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toMatch(/Illegal address/);
  });

  it("rejects a body with neither text nor html", async () => {
    const err = await fails(simple({ Content: { Simple: { Subject: { Data: "s" }, Body: {} } } }));
    expect(err).toBeInstanceOf(BadRequestException);
  });

  it("rejects Template content as unsupported", async () => {
    const err = await fails(simple({ Content: { Template: { TemplateName: "welcome", TemplateData: "{}" } } }));
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toMatch(/not supported/);
  });

  it("reports an SMTP refusal as MessageRejected", async () => {
    const err = await fails(simple({ Destination: { ToAddresses: ["blocked@example.com"] } }));
    expect(err).toBeInstanceOf(MessageRejected);
    expect(err.message).toMatch(/550/);
  });

  it("reports an unreachable SMTP server as a 503", async () => {
    const closed = await startSmtp();
    await closed.close();
    const broken = await startProxy(closed.port);
    try {
      const err = (await broken.client.send(new SendEmailCommand(simple())).catch((e: unknown) => e)) as Error & {
        name: string;
        $metadata: { httpStatusCode?: number };
      };
      expect(err.name).toBe("ServiceUnavailable");
      expect(err.$metadata.httpStatusCode).toBe(503);
      expect(err.message).toMatch(/Could not relay/);
    } finally {
      await broken.close();
    }
  });

  it("answers other operations with UnknownOperationException", async () => {
    const res = await fetch(`${proxy.endpoint}/v2/email/identities`);
    expect(res.status).toBe(404);
    expect(res.headers.get("x-amzn-errortype")).toBe("UnknownOperationException");
    expect(await res.json()).toMatchObject({ __type: "UnknownOperationException" });
  });

  it("answers malformed JSON with SerializationException", async () => {
    const res = await fetch(`${proxy.endpoint}/v2/email/outbound-emails`, { method: "POST", body: "{nope" });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-amzn-errortype")).toBe("SerializationException");
  });
});

describe("health", () => {
  it("answers GET /health", async () => {
    const res = await fetch(`${proxy.endpoint}/health`);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});
