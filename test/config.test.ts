import { describe, expect, it } from "vitest";
import { DEFAULT_PORT, loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("defaults to Mailpit on localhost:1025", () => {
    expect(loadConfig({})).toEqual({
      host: "127.0.0.1",
      port: DEFAULT_PORT,
      maxBodyBytes: 50 * 1024 * 1024,
      smtp: { host: "localhost", port: 1025, secure: false, user: undefined, password: undefined }
    });
  });

  it("reads every setting from the environment", () => {
    const config = loadConfig({
      HOST: "0.0.0.0",
      PORT: "9000",
      SMTP_HOST: "mailpit",
      SMTP_PORT: "2525",
      SMTP_SECURE: "true",
      SMTP_USER: "u",
      SMTP_PASSWORD: "p"
    });
    expect(config).toMatchObject({ host: "0.0.0.0", port: 9000 });
    expect(config.smtp).toEqual({ host: "mailpit", port: 2525, secure: true, user: "u", password: "p" });
  });

  it("rejects bad values", () => {
    expect(() => loadConfig({ PORT: "abc" })).toThrow(/PORT/);
    expect(() => loadConfig({ SMTP_SECURE: "maybe" })).toThrow(/SMTP_SECURE/);
    expect(() => loadConfig({ SMTP_USER: "u" })).toThrow(/SMTP_PASSWORD/);
  });
});
