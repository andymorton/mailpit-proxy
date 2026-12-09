# mailpit-proxy

A small local server that speaks two email-sending HTTP APIs and relays every message to an SMTP server, by
default [Mailpit](https://mailpit.axllent.org/) on `localhost:1025`:

- **SendGrid v3 Mail Send**: `POST /v3/mail/send`
- **Amazon SES v2 SendEmail**: `POST /v2/email/outbound-emails`

Point your app's SendGrid or SES client at the proxy, and the real provider code path runs end to end while the mail
lands in Mailpit instead of anyone's inbox.

It is a testing tool. It does not check SES signatures or SendGrid API keys: any credentials work. Don't expose it
to the internet.

## Run it

Needs Node 22.18 or later (it runs the TypeScript sources directly).

```bash
npm install
npm start
```

Or run it next to Mailpit with Docker:

```bash
docker compose up --build
```

Mailpit's inbox is then at http://localhost:8025 and the proxy at http://localhost:8091.

### Settings

Everything comes from environment variables; nothing is read from files.

| Variable         | Default     | Meaning                                                           |
| ---------------- | ----------- | ----------------------------------------------------------------- |
| `PORT`           | `8091`      | HTTP port the proxy listens on.                                   |
| `HOST`           | `127.0.0.1` | Address to listen on. The Docker image sets `0.0.0.0`.            |
| `SMTP_HOST`      | `localhost` | SMTP server to relay to.                                          |
| `SMTP_PORT`      | `1025`      | SMTP port (Mailpit's default).                                    |
| `SMTP_SECURE`    | `false`     | `true` for TLS from the start (port 465 style).                   |
| `SMTP_USER`      | (none)      | SMTP username, if the server needs one. Set with `SMTP_PASSWORD`. |
| `SMTP_PASSWORD`  | (none)      | SMTP password.                                                    |
| `MAX_BODY_BYTES` | `52428800`  | Largest request accepted (50 MiB).                                |

`GET /health` answers `{"status":"ok"}`.

## Point a SendGrid client at it

The proxy accepts any API key, but SendGrid clients send one, so give them a dummy key.

**Your own HTTP client**: if your app calls `https://api.sendgrid.com/v3/mail/send` itself, make the base URL a
setting and set it to `http://localhost:8091` for local runs, with any API key.

**@sendgrid/mail** (Node):

```ts
import client from "@sendgrid/client";
import sgMail from "@sendgrid/mail";

client.setApiKey("SG.test"); // setApiKey resets the base URL, so set it first
client.setDefaultRequest("baseUrl", "http://localhost:8091");
sgMail.setClient(client);

await sgMail.send({ from: "status@example.com", to: "you@example.com", subject: "Hi", text: "Hello" });
```

**curl**:

```bash
curl -i http://localhost:8091/v3/mail/send -H "Authorization: Bearer SG.test" -H "Content-Type: application/json" -d '{"personalizations":[{"to":[{"email":"you@example.com"}]}],"from":{"email":"status@example.com"},"subject":"Hi","content":[{"type":"text/plain","value":"Hello"}]}'
```

### What the SendGrid side does

- Answers `202 Accepted` with an empty body and an `X-Message-Id` header, as SendGrid does.
- Sends one message per personalization, each with its own `to`, `cc`, `bcc`, `subject`, `headers` and `from`.
- Handles `from`, `reply_to` / `reply_to_list`, `content` (text/plain, text/html, and other types as
  alternatives), `attachments`, `headers`, and legacy `substitutions`.
- `categories` and `custom_args` arrive as `X-SendGrid-Categories` and `X-SendGrid-Custom-Args` headers, so you can
  see them in Mailpit.
- `mail_settings.sandbox_mode.enable` answers `200` and sends nothing, as SendGrid does.
- Errors use SendGrid's shape, `{"errors":[{"message","field","help"}]}`: `401` without an `Authorization: Bearer`
  header, `400` for invalid requests (missing `from`, `subject`, `content` or personalizations, bad or duplicate
  addresses, text/html before text/plain), `413` for oversized requests.
- Ignored: `tracking_settings`, `send_at`, `batch_id`, `asm`, `ip_pool_name`.
- Not supported: `template_id` (dynamic or legacy templates) is refused with a `400`.

## Point an SES client at it

Give the AWS SDK the proxy as its `endpoint`. Credentials must be present but can be anything.

```ts
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

const ses = new SESv2Client({
  region: "eu-west-2",
  endpoint: "http://localhost:8091",
  credentials: { accessKeyId: "test", secretAccessKey: "test" }
});

const { MessageId } = await ses.send(
  new SendEmailCommand({
    FromEmailAddress: "Example Status <status@example.com>",
    Destination: { ToAddresses: ["you@example.com"] },
    ReplyToAddresses: ["support@example.com"],
    Content: {
      Simple: { Subject: { Data: "Hi" }, Body: { Text: { Data: "Hello" }, Html: { Data: "<p>Hello</p>" } } }
    }
  })
);
```

Other SDKs work the same way (for example `--endpoint-url http://localhost:8091` with the AWS CLI's `sesv2`
commands).

### What the SES side does

- Answers `200` with `{"MessageId": "..."}`, an id shaped like SES's.
- Handles `Content.Simple` (subject, text, html, `Headers`, `Attachments`) and `Content.Raw` (the envelope comes from
  `FromEmailAddress` and `Destination` if given, otherwise from the message's From, To, Cc and Bcc headers), plus
  `FromEmailAddress`, `Destination` (to, cc, bcc) and `ReplyToAddresses`.
- `ConfigurationSetName` and `EmailTags` arrive as `X-SES-CONFIGURATION-SET` and `X-SES-MESSAGE-TAGS` headers.
- Errors use the SES REST-JSON shape (an `x-amzn-ErrorType` header and `{"__type","message"}`), so the SDK throws its
  own exception classes: `BadRequestException` for invalid requests, `MessageRejected` when the SMTP server refuses
  the message, `ServiceUnavailable` (503) when it can't be reached, `UnknownOperationException` for any other
  operation.
- Not supported: `Content.Template`.

## Behaviour that differs from the real services

- Credentials, sender verification and sending limits are not checked.
- The message is relayed before the response is sent, so an SMTP failure comes back on the same request: SES gets
  `MessageRejected` or a 503, and SendGrid a `502` with a SendGrid-style error body. The real services accept the
  message and bounce it later.
- Each relayed message gets a `Message-ID` header built from the returned id (`<id@mailpit-proxy.local>` for SES,
  `<id.N@mailpit-proxy.local>` for SendGrid personalization N), so you can find it in Mailpit.

## Tests

```bash
npm test
```

The tests send through the real `@aws-sdk/client-sesv2` and `@sendgrid/mail` clients pointed at the proxy, and check
what an in-process SMTP server receives. To also check delivery into a real Mailpit:

```bash
docker compose up -d mailpit
```

```bash
MAILPIT_URL=http://localhost:8025 npm test
```

`npm run typecheck` runs the TypeScript compiler; `npm run format` runs Prettier.
