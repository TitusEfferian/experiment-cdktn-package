/** EC2 rejects user data larger than 16 KB (measured before base64 encoding). */
export const MAX_USER_DATA_BYTES = 16384;

/** Directory the repository is cloned into; also available to scripts as `${APP_DIR}`. */
export const APP_DIR = "/opt/app";

export const DEFAULT_SERVICE_NAME = "hello-world";

/**
 * Escapes Terraform template sequences so the text reaches the instance
 * unchanged: `${` becomes `$${` and `%{` becomes `%%{`.
 */
export function escapeTerraformTemplate(text: string): string {
  return text.replace(/\$\{/g, () => "$${").replace(/%\{/g, () => "%%{");
}

/** Throws when the script exceeds the EC2 user-data limit. */
export function assertUserDataSize(script: string): void {
  const bytes = Buffer.byteLength(script, "utf8");
  if (bytes > MAX_USER_DATA_BYTES) {
    throw new Error(
      `User data is ${bytes} bytes; EC2 accepts at most ${MAX_USER_DATA_BYTES} bytes (16 KB). ` +
        "Shorten the script or download the larger parts at boot.",
    );
  }
}

/**
 * Forces LF line endings and replaces every `__KEY__` placeholder with the
 * matching entry of `values`. Throws if an upper-case `__PLACEHOLDER__` is
 * left without a value.
 */
export function renderTemplate(
  template: string,
  values: Record<string, string | number> = {},
): string {
  let text = toLf(template);
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Z0-9_]+$/.test(key)) {
      throw new Error(
        `Invalid placeholder key "${key}": use upper-case letters, digits and underscores only.`,
      );
    }
    const replacement = toLf(String(value));
    text = text.replaceAll(`__${key}__`, () => replacement);
  }
  const leftover = text.match(/__[A-Z0-9]+(?:_[A-Z0-9]+)*__/);
  if (leftover) {
    throw new Error(`No value given for placeholder ${leftover[0]}.`);
  }
  return text;
}

export interface UserDataScriptOptions {
  /** Public git repository cloned into `/opt/app` on first boot. */
  readonly repoUrl: string;
  /** Port the app listens on; exported to the service as `PORT` and used by the smoke check. */
  readonly appPort: number;
  /** `ExecStart=` of the systemd unit, written verbatim. */
  readonly execStart: string;
  /**
   * Shell snippet inlined after the clone (install a runtime, build, ...).
   * It runs as root in the main shell with `APP_PORT`, `REPO_URL` and
   * `APP_DIR` set, so `export` and `cd` carry on to the rest of the script.
   */
  readonly setup?: string;
  /** `WorkingDirectory=` of the unit. Omitted when not set. */
  readonly workingDirectory?: string;
  /** Extra `Environment=` entries, written before `PORT`. */
  readonly environment?: Record<string, string>;
  /** `Description=` of the unit. Defaults to the service name. */
  readonly description?: string;
  /** systemd service name. Defaults to `hello-world`. */
  readonly serviceName?: string;
}

/**
 * Builds the first-boot script shared by the consumers: clone the repository,
 * run the runtime-specific `setup`, install and start a systemd service, then
 * smoke-check the app over HTTP. The result uses LF line endings only.
 */
export function buildUserDataScript(options: UserDataScriptOptions): string {
  const serviceName = options.serviceName ?? DEFAULT_SERVICE_NAME;
  const description = options.description ?? serviceName;

  if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/.test(serviceName)) {
    throw new Error(
      `Invalid serviceName "${serviceName}": use letters, digits and _ . @ - only.`,
    );
  }
  assertPort(options.appPort);
  if (!/^[^\s"'`$\\]+$/.test(options.repoUrl)) {
    throw new Error(
      `Invalid repoUrl "${options.repoUrl}": it must be non-empty without whitespace, quotes, backticks, $ or backslashes.`,
    );
  }
  assertUnitValue("execStart", options.execStart);
  assertUnitValue("description", description);
  if (options.workingDirectory !== undefined) {
    assertUnitValue("workingDirectory", options.workingDirectory);
  }

  const environment = Object.entries(options.environment ?? {}).map(
    ([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name "${key}".`);
      }
      if (key === "PORT") {
        throw new Error("PORT is set from appPort; remove it from environment.");
      }
      assertUnitValue(`environment.${key}`, value, true);
      return environmentLine(key, value);
    },
  );

  const setup = toLf(options.setup ?? "").replace(/^\n+|\s+$/g, "");

  const lines = [
    "#!/bin/bash",
    "set -euxo pipefail",
    "",
    `APP_PORT="${options.appPort}"`,
    `REPO_URL="${options.repoUrl}"`,
    `APP_DIR="${APP_DIR}"`,
    "",
    "dnf install -y git",
    "",
    'git clone "${REPO_URL}" "${APP_DIR}"',
    'chown -R ec2-user:ec2-user "${APP_DIR}"',
    "",
    ...(setup ? [setup, ""] : []),
    `cat > /etc/systemd/system/${serviceName}.service <<'UNIT'`,
    "[Unit]",
    `Description=${description}`,
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "User=ec2-user",
    ...(options.workingDirectory !== undefined
      ? [`WorkingDirectory=${options.workingDirectory}`]
      : []),
    `ExecStart=${options.execStart}`,
    ...environment,
    `Environment=PORT=${options.appPort}`,
    "Restart=always",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "UNIT",
    "",
    "systemctl daemon-reload",
    `systemctl enable --now ${serviceName}`,
    "",
    "for attempt in $(seq 1 30); do",
    '  if curl -fsS "http://localhost:${APP_PORT}/"; then',
    "    echo",
    `    echo "${serviceName} is up (attempt \${attempt})"`,
    "    exit 0",
    "  fi",
    "  sleep 2",
    "done",
    "",
    `echo "${serviceName} did not answer on port \${APP_PORT}" >&2`,
    `systemctl status ${serviceName} --no-pager || true`,
    `journalctl -u ${serviceName} --no-pager -n 50 || true`,
    "exit 1",
    "",
  ];

  const script = lines.join("\n");
  assertUserDataSize(script);
  return script;
}

/** @internal */
export function toLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** @internal */
export function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid appPort ${port}: expected an integer from 1 to 65535.`);
  }
}

function assertUnitValue(field: string, value: string, allowEmpty = false): void {
  if (/[\r\n]/.test(value) || (!allowEmpty && value.trim() === "")) {
    throw new Error(
      `Invalid ${field}: it must be a single${allowEmpty ? "" : " non-empty"} line.`,
    );
  }
}

function environmentLine(key: string, value: string): string {
  if (!/[\s"'\\]/.test(value)) {
    return `Environment=${key}=${value}`;
  }
  const escaped = value.replace(/\\/g, () => "\\\\").replace(/"/g, () => '\\"');
  return `Environment="${key}=${escaped}"`;
}
