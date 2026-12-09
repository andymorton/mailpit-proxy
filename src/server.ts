// The HTTP side: answers SES v2 SendEmail and SendGrid v3 Mail Send calls, and relays each message over SMTP.
// Credentials are never checked: any SES signature or SendGrid API key is accepted.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { Transporter } from "nodemailer";
import * as ses from "./ses.ts";
import * as sendgrid from "./sendgrid.ts";

export interface ProxyOptions {
  transport: Pick<Transporter, "sendMail">;
  /** Shown in errors when the SMTP server cannot be reached, e.g. "localhost:1025". */
  smtpLabel?: string;
  maxBodyBytes?: number;
  /** Domain used in the Message-ID header of relayed mail. */
  messageIdDomain?: string;
  log?: (line: string) => void;
}

export const SES_PATH = "/v2/email/outbound-emails";
export const SENDGRID_PATH = "/v3/mail/send";
export const DEFAULT_MESSAGE_ID_DOMAIN = "mailpit-proxy.local";

class BodyTooLarge extends Error {}

export function createProxyServer(options: ProxyOptions): Server {
  return createServer((req, res) => {
    route(req, res, options).catch(err => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, 500, { message: `Internal error: ${err}` });
    });
  });
}

async function route(req: IncomingMessage, res: ServerResponse, options: ProxyOptions): Promise<void> {
  const path = (req.url ?? "/").split("?")[0];
  if (req.method === "GET" && path === "/health") return sendJson(res, 200, { status: "ok" });
  if (req.method === "POST" && path === SENDGRID_PATH) return handleSendGrid(req, res, options);
  if (req.method === "POST" && path === SES_PATH) return handleSes(req, res, options);
  if (path?.startsWith("/v3/")) {
    return sendJson(res, 404, new sendgrid.SendGridError(404, `This proxy only supports POST ${SENDGRID_PATH}.`).body);
  }
  sendSesError(
    res,
    new ses.SesError(
      404,
      "UnknownOperationException",
      `This proxy only supports POST ${SES_PATH} and POST ${SENDGRID_PATH}.`
    )
  );
}

// ---- SES v2 SendEmail ----

async function handleSes(req: IncomingMessage, res: ServerResponse, options: ProxyOptions): Promise<void> {
  try {
    const request = parseJson(await readBody(req, options), () => {
      throw new ses.SesError(400, "SerializationException", "The request body is not valid JSON.");
    });
    const messageId = ses.newMessageId();
    const mail = ses.toMailOptions(request, messageId, options.messageIdDomain ?? DEFAULT_MESSAGE_ID_DOMAIN);
    try {
      const info = await options.transport.sendMail(mail);
      options.log?.(`ses ${messageId}: ${info.envelope.from} -> ${info.envelope.to.join(", ")}`);
    } catch (err) {
      const smtp = smtpFailure(err, options);
      // SES reports a refused message as MessageRejected; anything else is a retryable 503.
      throw smtp.rejected
        ? new ses.SesError(400, "MessageRejected", smtp.message)
        : new ses.SesError(503, "ServiceUnavailable", smtp.message);
    }
    sendJson(res, 200, { MessageId: messageId }, { "x-amzn-RequestId": randomUUID() });
  } catch (err) {
    if (err instanceof BodyTooLarge) return sendSesError(res, new ses.SesError(400, "MessageRejected", err.message));
    if (err instanceof ses.SesError) return sendSesError(res, err);
    throw err;
  }
}

function sendSesError(res: ServerResponse, err: ses.SesError): void {
  // The AWS SDK reads the error type from this header, and falls back to __type in the body.
  sendJson(
    res,
    err.status,
    { __type: err.type, message: err.message },
    { "x-amzn-ErrorType": err.type, "x-amzn-RequestId": randomUUID() }
  );
}

// ---- SendGrid v3 Mail Send ----

async function handleSendGrid(req: IncomingMessage, res: ServerResponse, options: ProxyOptions): Promise<void> {
  try {
    // SendGrid refuses a request with no API key; any key is fine here.
    if (!/^Bearer \S+/.test(req.headers.authorization ?? "")) {
      throw new sendgrid.SendGridError(401, "authorization required");
    }
    const request = parseJson(await readBody(req, options), () => {
      throw new sendgrid.SendGridError(400, "Bad Request: the request body is not valid JSON.");
    });
    const messageId = sendgrid.newMessageId();
    const plan = sendgrid.toMailOptions(request, messageId, options.messageIdDomain ?? DEFAULT_MESSAGE_ID_DOMAIN);

    if (plan.sandbox) {
      options.log?.(`sendgrid ${messageId}: sandbox mode, ${plan.messages.length} message(s) checked and not sent`);
      res.writeHead(200, { "X-Message-Id": messageId, "Content-Length": 0 });
      return void res.end();
    }

    for (const mail of plan.messages) {
      try {
        const info = await options.transport.sendMail(mail);
        options.log?.(`sendgrid ${messageId}: ${info.envelope.from} -> ${info.envelope.to.join(", ")}`);
      } catch (err) {
        // SendGrid would accept and bounce later; a test proxy says so straight away instead.
        throw new sendgrid.SendGridError(502, smtpFailure(err, options).message);
      }
    }
    res.writeHead(202, { "X-Message-Id": messageId, "Content-Length": 0 });
    res.end();
  } catch (err) {
    if (err instanceof BodyTooLarge) return sendJson(res, 413, new sendgrid.SendGridError(413, err.message).body);
    if (err instanceof sendgrid.SendGridError) return sendJson(res, err.status, err.body);
    throw err;
  }
}

// ---- shared ----

function smtpFailure(err: unknown, options: ProxyOptions): { rejected: boolean; message: string } {
  const e = err as { responseCode?: number; response?: string; message?: string };
  if (typeof e.responseCode === "number" && e.responseCode >= 500) {
    return { rejected: true, message: `SMTP server rejected the message: ${e.response ?? e.message}` };
  }
  return {
    rejected: false,
    message: `Could not relay the message to ${options.smtpLabel ?? "the SMTP server"}: ${e.message ?? err}`
  };
}

function parseJson(body: Buffer, onError: () => never): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return onError();
  }
}

function readBody(req: IncomingMessage, options: ProxyOptions): Promise<Buffer> {
  const limit = options.maxBodyBytes ?? 50 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.removeAllListeners("data");
        req.resume();
        reject(new BodyTooLarge(`The request is larger than ${limit} bytes.`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(json) });
  res.end(json);
}
