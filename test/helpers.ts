import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { simpleParser, type ParsedMail } from "mailparser";
import { createTransport } from "nodemailer";
import { SMTPServer } from "smtp-server";
import { createProxyServer } from "../src/server.ts";

export interface Received {
  from: string;
  to: string[];
  raw: string;
  mail: ParsedMail;
}

/** An in-process SMTP server that keeps every message it accepts. Recipients in `reject` get a 550. */
export async function startSmtp(reject: string[] = []) {
  const received: Received[] = [];
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ["STARTTLS"],
    onRcptTo(address, _session, callback) {
      if (reject.includes(address.address)) {
        return callback(Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 }));
      }
      callback();
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const envelope = session.envelope;
        received.push({
          from: envelope.mailFrom ? envelope.mailFrom.address : "",
          to: envelope.rcptTo.map(r => r.address),
          raw,
          mail: await simpleParser(raw)
        });
        callback();
      });
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.server.address() as AddressInfo).port;
  return { port, received, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

/** Starts the proxy against an SMTP port and returns an SESv2Client pointed at it with throwaway credentials. */
export async function startProxy(smtpPort: number, host = "127.0.0.1") {
  const transport = createTransport({ host, port: smtpPort, secure: false, ignoreTLS: true });
  const server: Server = createProxyServer({ transport, smtpLabel: `${host}:${smtpPort}` });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new SESv2Client({
    region: "eu-west-2",
    endpoint,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    maxAttempts: 1
  });
  return {
    endpoint,
    client,
    close: async () => {
      client.destroy();
      transport.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
}
