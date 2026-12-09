// Settings come only from environment variables. Nothing is read from files, so no secret ends up on disk.

export interface ProxyConfig {
  /** Address the HTTP server listens on. */
  host: string;
  port: number;
  smtp: SmtpConfig;
  /** Largest request body accepted, in bytes. */
  maxBodyBytes: number;
}

export interface SmtpConfig {
  host: string;
  port: number;
  /** Use TLS from the start (port 465 style). STARTTLS is still used when the server offers it. */
  secure: boolean;
  user?: string;
  password?: string;
}

export const DEFAULT_PORT = 8091;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const user = env.SMTP_USER || undefined;
  const password = env.SMTP_PASSWORD || undefined;
  if ((user === undefined) !== (password === undefined)) {
    throw new Error("Set both SMTP_USER and SMTP_PASSWORD, or neither.");
  }
  return {
    host: env.HOST || "127.0.0.1",
    port: int(env, "PORT", DEFAULT_PORT),
    maxBodyBytes: int(env, "MAX_BODY_BYTES", 50 * 1024 * 1024),
    smtp: {
      host: env.SMTP_HOST || "localhost",
      port: int(env, "SMTP_PORT", 1025),
      secure: bool(env, "SMTP_SECURE", false),
      user,
      password
    }
  };
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number, got "${raw}".`);
  return value;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (["1", "true", "yes"].includes(raw)) return true;
  if (["0", "false", "no"].includes(raw)) return false;
  throw new Error(`${name} must be true or false, got "${env[name]}".`);
}
