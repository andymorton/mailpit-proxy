// Turns an SES v2 SendEmail request body into a message nodemailer can send, the way SES would read it.

import { randomUUID } from "node:crypto";
import addressparser from "nodemailer/lib/addressparser/index.js";
import type Mail from "nodemailer/lib/mailer/index.js";

/** An error SES would return, with the HTTP status and error type the AWS SDK maps to its exception classes. */
export class SesError extends Error {
  readonly status: number;
  readonly type: string;

  constructor(status: number, type: string, message: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

export const badRequest = (message: string) => new SesError(400, "BadRequestException", message);

/** The parts of the SES v2 SendEmail request this proxy reads. Blobs arrive base64-encoded in JSON. */
export interface SendEmailRequest {
  FromEmailAddress?: string;
  Destination?: { ToAddresses?: string[]; CcAddresses?: string[]; BccAddresses?: string[] };
  ReplyToAddresses?: string[];
  Content?: {
    Simple?: {
      Subject?: { Data?: string; Charset?: string };
      Body?: { Text?: { Data?: string; Charset?: string }; Html?: { Data?: string; Charset?: string } };
      Headers?: { Name?: string; Value?: string }[];
      Attachments?: SesAttachment[];
    };
    Raw?: { Data?: string };
    Template?: unknown;
  };
  EmailTags?: { Name?: string; Value?: string }[];
  ConfigurationSetName?: string;
}

interface SesAttachment {
  RawContent?: string;
  FileName?: string;
  ContentType?: string;
  ContentDisposition?: "ATTACHMENT" | "INLINE";
  ContentId?: string;
  ContentDescription?: string;
  ContentTransferEncoding?: "BASE64" | "QUOTED_PRINTABLE" | "SEVEN_BIT";
}

/** A message id shaped like the ones SES returns: 0100 + hex timestamp, a UUID, and a 000000 suffix. */
export function newMessageId(now = Date.now()): string {
  return `0100${now.toString(16).padStart(12, "0")}-${randomUUID()}-000000`;
}

/** Builds the nodemailer message for a request, or throws a SesError saying what SES would reject. */
export function toMailOptions(request: unknown, messageId: string, domain: string): Mail.Options {
  if (!isObject(request)) throw new SesError(400, "SerializationException", "The request body must be a JSON object.");
  const req = request as SendEmailRequest;
  const content = req.Content;
  if (!isObject(content)) throw badRequest("Content is required.");

  const kinds = (["Simple", "Raw", "Template"] as const).filter(k => content[k] !== undefined);
  if (kinds.length !== 1) throw badRequest("Content must contain exactly one of Simple, Raw or Template.");

  const headers = sesHeaders(req);
  const id = `<${messageId}@${domain}>`;

  if (content.Template !== undefined) {
    throw badRequest("Template content is not supported by this proxy. Send Simple or Raw content.");
  }

  if (content.Raw !== undefined) {
    const raw = base64(content.Raw.Data, "Content.Raw.Data");
    const parsed = rawEnvelope(raw);
    const from = req.FromEmailAddress ? address(req.FromEmailAddress, "FromEmailAddress") : parsed.from;
    if (!from) throw badRequest("Missing From address: set FromEmailAddress or a From header in the raw message.");
    const to = req.Destination ? destination(req.Destination) : parsed.to;
    if (to.length === 0) throw badRequest("Missing final '@domain'");
    return { envelope: { from, to }, raw, messageId: id };
  }

  const simple = content.Simple!;
  if (!req.FromEmailAddress) throw badRequest("Missing required field FromEmailAddress.");
  listOf(req.FromEmailAddress, "FromEmailAddress");
  const dest = req.Destination ?? {};
  if (destination(dest).length === 0) throw badRequest("Missing final '@domain'");

  const subject = simple.Subject?.Data;
  if (subject === undefined) throw badRequest("Missing required field Subject.");
  const text = simple.Body?.Text?.Data;
  const html = simple.Body?.Html?.Data;
  if (text === undefined && html === undefined)
    throw badRequest("Missing required field Body: set Text, Html or both.");

  for (const h of simple.Headers ?? []) {
    if (!h.Name || h.Value === undefined) throw badRequest("Each header needs a Name and a Value.");
    headers[h.Name] = h.Value;
  }

  return {
    from: req.FromEmailAddress,
    to: checked(dest.ToAddresses, "ToAddresses"),
    cc: checked(dest.CcAddresses, "CcAddresses"),
    bcc: checked(dest.BccAddresses, "BccAddresses"),
    replyTo: checked(req.ReplyToAddresses, "ReplyToAddresses"),
    subject,
    text,
    html,
    headers,
    attachments: (simple.Attachments ?? []).map(attachment),
    messageId: id
  };
}

/** All envelope recipients of a Destination, after checking each address parses. */
function destination(dest: NonNullable<SendEmailRequest["Destination"]>): string[] {
  return [
    ...listOf(dest.ToAddresses, "ToAddresses"),
    ...listOf(dest.CcAddresses, "CcAddresses"),
    ...listOf(dest.BccAddresses, "BccAddresses")
  ];
}

function checked(list: string[] | string | undefined, field: string): string[] | undefined {
  if (list === undefined) return undefined;
  listOf(list, field);
  return Array.isArray(list) ? list : [list];
}

/** Parses each entry (which may be "Name <a@b>") and returns the bare addresses. */
function listOf(list: string[] | string | undefined, field: string): string[] {
  if (list === undefined) return [];
  const entries = Array.isArray(list) ? list : [list];
  return entries.map(entry => address(entry, field));
}

function address(entry: unknown, field: string): string {
  if (typeof entry !== "string") throw badRequest(`${field} must contain strings.`);
  const parsed = addressparser(entry, { flatten: true });
  const only = parsed.length === 1 ? parsed[0] : undefined;
  const value = only?.address ?? "";
  if (!/^[^@\s]+@[^@\s]+$/.test(value)) throw badRequest(`Illegal address: ${entry}`);
  return value;
}

/** The headers SES reads for configuration sets and tags, so they show up in the delivered message. */
function sesHeaders(req: SendEmailRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  if (req.ConfigurationSetName) headers["X-SES-CONFIGURATION-SET"] = req.ConfigurationSetName;
  if (req.EmailTags?.length) {
    headers["X-SES-MESSAGE-TAGS"] = req.EmailTags.map(t => `${t.Name ?? ""}=${t.Value ?? ""}`).join(", ");
  }
  return headers;
}

function attachment(a: SesAttachment, index: number): Mail.Attachment {
  if (!a.FileName) throw badRequest(`Attachments[${index}].FileName is required.`);
  const encoding = { BASE64: "base64", QUOTED_PRINTABLE: "quoted-printable", SEVEN_BIT: "7bit" } as const;
  return {
    filename: a.FileName,
    content: base64(a.RawContent, `Attachments[${index}].RawContent`),
    contentType: a.ContentType,
    contentDisposition: a.ContentDisposition === "INLINE" ? "inline" : "attachment",
    cid: a.ContentId,
    // Base64 unless asked otherwise, so the bytes arrive exactly as sent.
    contentTransferEncoding: encoding[a.ContentTransferEncoding ?? "BASE64"],
    headers: a.ContentDescription ? { "Content-Description": a.ContentDescription } : undefined
  };
}

function base64(value: unknown, field: string): Buffer {
  if (typeof value !== "string" || value === "") throw badRequest(`${field} is required.`);
  return Buffer.from(value, "base64");
}

/** Reads From, To, Cc and Bcc from a raw message's headers, for when the request gives no Destination. */
function rawEnvelope(raw: Buffer): { from?: string; to: string[] } {
  const text = raw.toString("utf8");
  const end = text.search(/\r?\n\r?\n/);
  const head = (end === -1 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
  const values = (name: string) =>
    head
      .split(/\r?\n/)
      .filter(line => line.toLowerCase().startsWith(`${name}:`))
      .map(line => line.slice(name.length + 1).trim());
  const addresses = (name: string) =>
    values(name).flatMap(v =>
      addressparser(v, { flatten: true })
        .map(a => a.address)
        .filter(Boolean)
    );
  return { from: addresses("from")[0], to: [...addresses("to"), ...addresses("cc"), ...addresses("bcc")] };
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
