#!/usr/bin/env node
// Starts the proxy with settings from environment variables.

import { createTransport } from "nodemailer";
import { loadConfig } from "./config.ts";
import { createProxyServer, SENDGRID_PATH, SES_PATH } from "./server.ts";

const config = loadConfig();
const { smtp } = config;

const transport = createTransport({
  host: smtp.host,
  port: smtp.port,
  secure: smtp.secure,
  auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
  // Local test servers such as Mailpit offer no TLS, or a self-signed certificate.
  tls: { rejectUnauthorized: false }
});

const smtpLabel = `${smtp.host}:${smtp.port}`;
const server = createProxyServer({
  transport,
  smtpLabel,
  maxBodyBytes: config.maxBodyBytes,
  log: line => console.log(line)
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  const base = `http://${config.host}:${port}`;
  console.log(`SendGrid: POST ${base}${SENDGRID_PATH}`);
  console.log(`SES v2:   POST ${base}${SES_PATH}`);
  console.log(`relaying to smtp://${smtpLabel}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close();
    transport.close();
    process.exit(0);
  });
}
