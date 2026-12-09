import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import sgClient from "@sendgrid/client";
import sgMail from "@sendgrid/mail";
import { startProxy, startSmtp } from "./helpers.ts";

let smtp: Awaited<ReturnType<typeof startSmtp>>;
let proxy: Awaited<ReturnType<typeof startProxy>>;

beforeAll(async () => {
  smtp = await startSmtp(["blocked@example.com"]);
  proxy = await startProxy(smtp.port);
  // The official client, pointed at the proxy. setApiKey resets baseUrl, so it goes first.
  sgClient.setApiKey("SG.any-key-works");
  sgClient.setDefaultRequest("baseUrl", proxy.endpoint);
  sgMail.setClient(sgClient);
});
afterAll(async () => {
  await proxy.close();
  await smtp.close();
});
beforeEach(() => {
  smtp.received.length = 0;
});

/** POSTs a raw Mail Send body, the way an app calling the API with fetch (no SDK) does. */
const post = (body: unknown, auth: string | null = "Bearer SG.whatever") =>
  fetch(`${proxy.endpoint}/v3/mail/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });

const errorOf = async (res: Response) =>
  ((await res.json()) as { errors: { message: string; field: string | null }[] }).errors[0]!;

describe("SendGrid Mail Send through @sendgrid/mail", () => {
  it("relays a message and answers 202 with an X-Message-Id", async () => {
    const [response] = await sgMail.send({
      from: { email: "status@example.com", name: "Example Status" },
      to: ["a@example.com", { email: "b@example.com", name: "Bee" }],
      cc: "c@example.com",
      bcc: "hidden@example.com",
      replyTo: "support@example.com",
      subject: "Scheduled maintenance",
      text: "Plain body",
      html: "<p>HTML body</p>",
      categories: ["status"],
      customArgs: { incident: "inc-42" },
      headers: { "X-Status-Incident": "inc-42" },
      attachments: [{ content: Buffer.from("a,b\n1,2\n").toString("base64"), filename: "report.csv", type: "text/csv" }]
    });

    expect(response.statusCode).toBe(202);
    const messageId = response.headers["x-message-id"] as string;
    expect(messageId).toMatch(/^[A-Za-z0-9_-]{22}$/);

    expect(smtp.received).toHaveLength(1);
    const msg = smtp.received[0]!;
    expect(msg.from).toBe("status@example.com");
    expect(msg.to.sort()).toEqual(["a@example.com", "b@example.com", "c@example.com", "hidden@example.com"]);
    expect(msg.raw).not.toMatch(/^Bcc:/im);

    const mail = msg.mail;
    expect(mail.from?.value[0]).toMatchObject({ name: "Example Status", address: "status@example.com" });
    expect(mail.replyTo?.text).toBe("support@example.com");
    expect(mail.subject).toBe("Scheduled maintenance");
    expect(mail.text?.trim()).toBe("Plain body");
    expect(mail.html).toContain("<p>HTML body</p>");
    expect(mail.messageId).toBe(`<${messageId}.0@mailpit-proxy.local>`);
    expect(mail.headers.get("x-status-incident")).toBe("inc-42");
    expect(mail.headers.get("x-sendgrid-categories")).toBe("status");
    expect(mail.headers.get("x-sendgrid-custom-args")).toBe("incident=inc-42");
    expect(mail.attachments[0]!.filename).toBe("report.csv");
    expect(mail.attachments[0]!.content.toString()).toBe("a,b\n1,2\n");
  });

  it("sends one message per personalization, with its own subject and substitutions", async () => {
    await sgMail.send({
      from: "status@example.com",
      subject: "Default subject",
      // The client wraps keys as {{key}}, as SendGrid expects.
      text: "Hello {{name}}",
      personalizations: [
        { to: "one@example.com", substitutions: { name: "One" } },
        { to: "two@example.com", subject: "Second subject", substitutions: { name: "Two" } }
      ]
    });

    expect(smtp.received).toHaveLength(2);
    const [one, two] = smtp.received;
    expect(one!.to).toEqual(["one@example.com"]);
    expect(one!.mail.subject).toBe("Default subject");
    expect(one!.mail.text?.trim()).toBe("Hello One");
    expect(two!.to).toEqual(["two@example.com"]);
    expect(two!.mail.subject).toBe("Second subject");
    expect(two!.mail.text?.trim()).toBe("Hello Two");
  });

  it("checks but sends nothing in sandbox mode", async () => {
    const [response] = await sgMail.send({
      from: "status@example.com",
      to: "a@example.com",
      subject: "Sandbox",
      text: "x",
      mailSettings: { sandboxMode: { enable: true } }
    });
    expect(response.statusCode).toBe(200);
    expect(smtp.received).toHaveLength(0);
  });

  it("surfaces validation errors the way SendGrid does", async () => {
    const err = (await sgMail
      .send({ from: "status@example.com", to: "a@example.com", text: "x" } as never)
      .catch((e: unknown) => e)) as {
      code: number;
      response: { body: { errors: { field: string; message: string }[] } };
    };
    expect(err.code).toBe(400);
    expect(err.response.body.errors[0]).toMatchObject({ field: "subject" });
  });
});

describe("SendGrid Mail Send with a raw request", () => {
  // A typical body sent with fetch, without the SDK.
  const fetchBody = {
    personalizations: [{ to: [{ email: "subscriber@example.com" }] }],
    from: { email: "status@example.com", name: "Example Status" },
    reply_to: { email: "support@example.com" },
    subject: "Incident resolved",
    content: [
      { type: "text/plain", value: "All systems normal." },
      { type: "text/html", value: "<p>All systems normal.</p>" }
    ],
    tracking_settings: { click_tracking: { enable: false, enable_text: false } }
  };

  it("relays a plain fetch payload with an empty 202", async () => {
    const res = await post(fetchBody);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(res.headers.get("x-message-id")).toBeTruthy();
    const mail = smtp.received[0]!.mail;
    expect(mail.subject).toBe("Incident resolved");
    expect(mail.text?.trim()).toBe("All systems normal.");
    expect(mail.html).toContain("<p>All systems normal.</p>");
    expect(mail.replyTo?.text).toBe("support@example.com");
  });

  it("requires an Authorization header, but accepts any key", async () => {
    const res = await post(fetchBody, null);
    expect(res.status).toBe(401);
    expect(await errorOf(res)).toMatchObject({ message: "authorization required" });
    expect((await post(fetchBody, "Bearer anything")).status).toBe(202);
  });

  it.each([
    ["no personalizations", { ...fetchBody, personalizations: [] }, "personalizations"],
    ["no from", { ...fetchBody, from: undefined }, "from"],
    [
      "a bad address",
      { ...fetchBody, personalizations: [{ to: [{ email: "nope" }] }] },
      "personalizations.0.to.0.email"
    ],
    ["no content", { ...fetchBody, content: [] }, "content"],
    ["html before text", { ...fetchBody, content: [...fetchBody.content].reverse() }, "content.0.type"],
    ["a template", { ...fetchBody, template_id: "d-123" }, "template_id"],
    [
      "a duplicate recipient",
      { ...fetchBody, personalizations: [{ to: [{ email: "x@example.com" }], cc: [{ email: "X@example.com" }] }] },
      "personalizations.0"
    ]
  ])("rejects %s with a 400 naming the field", async (_name, body, field) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toMatchObject({ field });
    expect(smtp.received).toHaveLength(0);
  });

  it("rejects malformed JSON", async () => {
    const res = await post("{nope");
    expect(res.status).toBe(400);
  });

  it("reports an SMTP refusal as a 502", async () => {
    const res = await post({ ...fetchBody, personalizations: [{ to: [{ email: "blocked@example.com" }] }] });
    expect(res.status).toBe(502);
    expect((await errorOf(res)).message).toMatch(/550/);
  });

  it("answers other v3 endpoints with a SendGrid-style 404", async () => {
    const res = await fetch(`${proxy.endpoint}/v3/templates`);
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toMatchObject({ field: null });
  });
});
