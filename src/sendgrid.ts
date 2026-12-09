// Turns a SendGrid v3 Mail Send request body into nodemailer messages, one per personalization, as SendGrid would.

import { randomBytes } from "node:crypto";
import type Mail from "nodemailer/lib/mailer/index.js";

/** A SendGrid-style error: an HTTP status and the { errors: [...] } body SendGrid returns. */
export class SendGridError extends Error {
  readonly status: number;
  readonly field: string | null;

  constructor(status: number, message: string, field: string | null = null) {
    super(message);
    this.status = status;
    this.field = field;
  }

  get body() {
    return { errors: [{ message: this.message, field: this.field, help: null }] };
  }
}

const invalid = (message: string, field: string | null = null) => new SendGridError(400, message, field);

interface EmailObject {
  email?: string;
  name?: string;
}

interface Personalization {
  to?: EmailObject[];
  cc?: EmailObject[];
  bcc?: EmailObject[];
  from?: EmailObject;
  subject?: string;
  headers?: Record<string, string>;
  substitutions?: Record<string, string>;
  custom_args?: Record<string, string>;
  dynamic_template_data?: unknown;
}

/** The parts of the v3 Mail Send body this proxy reads. */
export interface MailSendRequest {
  personalizations?: Personalization[];
  from?: EmailObject;
  reply_to?: EmailObject;
  reply_to_list?: EmailObject[];
  subject?: string;
  content?: { type?: string; value?: string }[];
  attachments?: { content?: string; type?: string; filename?: string; disposition?: string; content_id?: string }[];
  template_id?: string;
  headers?: Record<string, string>;
  categories?: string[];
  custom_args?: Record<string, string>;
  mail_settings?: { sandbox_mode?: { enable?: boolean } };
}

export interface MailSendPlan {
  /** True when mail_settings.sandbox_mode is on: SendGrid validates the request and sends nothing. */
  sandbox: boolean;
  messages: Mail.Options[];
}

/** A message id shaped like SendGrid's X-Message-Id: 22 URL-safe base64 characters. */
export function newMessageId(): string {
  return randomBytes(16).toString("base64url").slice(0, 22);
}

/** Checks a request and builds one message per personalization, or throws a SendGridError. */
export function toMailOptions(request: unknown, messageId: string, domain: string): MailSendPlan {
  if (!isObject(request)) throw invalid("Bad Request: the request body must be a JSON object.");
  const req = request as MailSendRequest;

  if (req.template_id) {
    throw invalid("Dynamic and legacy templates are not supported by this proxy. Send content instead.", "template_id");
  }

  const personalizations = req.personalizations;
  if (!Array.isArray(personalizations) || personalizations.length === 0) {
    throw invalid(
      "The personalizations field is required and must have at least one personalization.",
      "personalizations"
    );
  }
  if (personalizations.length > 1000) {
    throw invalid("The personalizations field must have 1000 or fewer personalizations.", "personalizations");
  }

  if (!isObject(req.from)) {
    throw invalid(
      "The from object must be provided for every email send. It is an object that requires the email parameter, but may also contain a name parameter.",
      "from"
    );
  }
  const from = mailbox(req.from, "from");

  const replyTo = req.reply_to
    ? [mailbox(req.reply_to, "reply_to")]
    : req.reply_to_list?.map((r, i) => mailbox(r, `reply_to_list.${i}`));

  const content = req.content ?? [];
  if (content.length === 0) {
    throw invalid(
      "Unless a valid template_id is provided, the content parameter is required. There must be at least one defined content block. We typically suggest both text/plain and text/html blocks are included, but only one block is required.",
      "content"
    );
  }
  content.forEach((c, i) => {
    if (typeof c.type !== "string" || c.type === "")
      throw invalid("The content type cannot be empty.", `content.${i}.type`);
    if (typeof c.value !== "string" || c.value === "") {
      throw invalid("The content value must be a string at least one character in length.", `content.${i}.value`);
    }
  });
  if (content.length > 1 && content[0]!.type !== "text/plain" && content.some(c => c.type === "text/plain")) {
    throw invalid("If present, text/plain content must be first, followed by any other content.", "content.0.type");
  }

  const attachments = (req.attachments ?? []).map((a, i): Mail.Attachment => {
    if (!a.content) throw invalid("The attachment content is required.", `attachments.${i}.content`);
    if (!a.filename) throw invalid("The attachment filename is required.", `attachments.${i}.filename`);
    return {
      filename: a.filename,
      content: Buffer.from(a.content, "base64"),
      contentType: a.type,
      contentDisposition: a.disposition === "inline" ? "inline" : "attachment",
      cid: a.content_id
    };
  });

  const messages = personalizations.map((p, index) => {
    const field = `personalizations.${index}`;
    const to = list(p.to, `${field}.to`);
    if (to.length === 0)
      throw invalid(
        "The to array is required for all personalization objects, and must have at least one email object with a valid email address.",
        `${field}.to`
      );
    const cc = list(p.cc, `${field}.cc`);
    const bcc = list(p.bcc, `${field}.bcc`);

    const seen = new Set<string>();
    for (const r of [...to, ...cc, ...bcc]) {
      const key = r.address.toLowerCase();
      if (seen.has(key)) {
        throw invalid(
          "Each email address in the personalization block should be unique between to, cc, and bcc. We found the first duplicate instance of [" +
            r.address +
            "] in the personalizations." +
            index +
            " field.",
          field
        );
      }
      seen.add(key);
    }

    const subject = p.subject ?? req.subject;
    if (typeof subject !== "string" || subject === "") {
      throw invalid(
        "The subject is required. You can get around this requirement if you use a template with a subject defined or if every personalization has a subject defined.",
        "subject"
      );
    }

    const sub = substitute(p.substitutions);
    const text = content.find(c => c.type === "text/plain")?.value;
    const html = content.find(c => c.type === "text/html")?.value;
    const others = content.filter(c => c.type !== "text/plain" && c.type !== "text/html");

    const headers: Record<string, string> = { ...req.headers, ...p.headers };
    if (req.categories?.length) headers["X-SendGrid-Categories"] = req.categories.join(", ");
    const customArgs = { ...req.custom_args, ...p.custom_args };
    const args = Object.entries(customArgs).map(([k, v]) => `${k}=${v}`);
    if (args.length) headers["X-SendGrid-Custom-Args"] = args.join(", ");

    const mail: Mail.Options = {
      from: p.from ? mailbox(p.from, `${field}.from`) : from,
      to,
      cc: cc.length ? cc : undefined,
      bcc: bcc.length ? bcc : undefined,
      replyTo,
      subject: sub(subject),
      text: text === undefined ? undefined : sub(text),
      html: html === undefined ? undefined : sub(html),
      alternatives: others.map(c => ({ contentType: c.type, content: sub(c.value!) })),
      headers,
      attachments,
      messageId: `<${messageId}.${index}@${domain}>`
    };
    return mail;
  });

  return { sandbox: req.mail_settings?.sandbox_mode?.enable === true, messages };
}

/** Legacy substitutions: each key is replaced by its value in the subject and content. */
function substitute(substitutions: Record<string, string> | undefined): (s: string) => string {
  const entries = Object.entries(substitutions ?? {});
  return s => entries.reduce((out, [key, value]) => out.split(key).join(String(value)), s);
}

function list(entries: EmailObject[] | undefined, field: string): Address[] {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw invalid("Must be an array of email objects.", field);
  return entries.map((e, i) => mailbox(e, `${field}.${i}`));
}

type Address = { address: string; name: string };

function mailbox(e: unknown, field: string): Address {
  if (!isObject(e)) throw invalid("Must be an email object with an email field.", field);
  const { email, name } = e as EmailObject;
  if (typeof email !== "string" || !/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(email.trim())) {
    throw invalid("Does not contain a valid address.", `${field}.email`);
  }
  return { address: email.trim(), name: typeof name === "string" ? name : "" };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
