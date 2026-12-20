import {
  MAX_USER_DATA_BYTES,
  assertUserDataSize,
  buildUserDataScript,
  escapeTerraformTemplate,
  renderTemplate,
} from "../src";
import {
  APP_PORT,
  GO_REPO_URL,
  GO_SHA256,
  GO_UNIT,
  GO_VERSION,
  NODE_REPO_URL,
  NODE_UNIT,
  SMOKE_CHECK,
  goUserData,
  nodeUserData,
} from "./fixtures";

const unitOf = (script: string): string => {
  const match = script.match(
    /^cat > \/etc\/systemd\/system\/[^\n]+\.service <<'UNIT'\n([\s\S]*?\n)UNIT\n/m,
  );
  if (!match) {
    throw new Error("no systemd unit found in script");
  }
  return match[1];
};

const inOrder = (script: string, fragments: string[]): void => {
  let position = -1;
  for (const fragment of fragments) {
    const next = script.indexOf(fragment, position + 1);
    expect({ fragment, found: next > position }).toEqual({
      fragment,
      found: true,
    });
    position = next;
  }
};

describe("escapeTerraformTemplate", () => {
  it("escapes interpolation and directive sequences", () => {
    expect(escapeTerraformTemplate('a "${B}" %{ if c } $D $$ %')).toBe(
      'a "$${B}" %%{ if c } $D $$ %',
    );
  });

  it("round-trips a built script", () => {
    const script = buildUserDataScript(nodeUserData);
    const escaped = escapeTerraformTemplate(script);

    expect(escaped).toContain("$${APP_DIR}");
    expect(escaped).not.toMatch(/(^|[^$])\$\{/);
    expect(escaped.replace(/\$\$\{/g, "${")).toBe(script);
  });
});

describe("renderTemplate", () => {
  it("forces LF endings and fills in the placeholders", () => {
    const text = renderTemplate(
      'A="__APP_PORT__"\r\nB="__REPO_URL__"\r\nC="__APP_PORT__"\r\n',
      { APP_PORT: 3000, REPO_URL: "https://example.com/x.git" },
    );

    expect(text).toBe('A="3000"\nB="https://example.com/x.git"\nC="3000"\n');
  });

  it("inserts values literally, including dollar sequences", () => {
    expect(renderTemplate("x=__VALUE__", { VALUE: "$& $$ $1 ${HOME}" })).toBe(
      "x=$& $$ $1 ${HOME}",
    );
  });

  it("rejects a placeholder without a value", () => {
    expect(() => renderTemplate("v=__GO_VERSION__", { APP_PORT: 1 })).toThrow(
      "No value given for placeholder __GO_VERSION__",
    );
  });

  it("rejects an invalid placeholder key", () => {
    expect(() => renderTemplate("x", { "go-version": "1" })).toThrow(
      /Invalid placeholder key/,
    );
  });
});

describe("buildUserDataScript", () => {
  it.each([
    ["Node", nodeUserData],
    ["Go", goUserData],
  ])("renders the %s script with LF endings and no leftover placeholders", (_, options) => {
    const script = buildUserDataScript({
      ...options,
      setup: options.setup?.replace(/\n/g, "\r\n"),
    });

    expect(script.startsWith("#!/bin/bash\nset -euxo pipefail\n")).toBe(true);
    expect(script.endsWith("exit 1\n")).toBe(true);
    expect(script).not.toContain("\r");
    expect(script).not.toMatch(/__[A-Z0-9_]+__/);
    expect(script).toContain(`APP_PORT="${APP_PORT}"`);
    expect(script).toContain('APP_DIR="/opt/app"');
    expect(script.endsWith(SMOKE_CHECK)).toBe(true);
    expect(script).toBe(buildUserDataScript(options));
  });

  it("reproduces the Node consumer's script", () => {
    const script = buildUserDataScript(nodeUserData);

    expect(unitOf(script)).toBe(NODE_UNIT);
    inOrder(script, [
      `REPO_URL="${NODE_REPO_URL}"`,
      "dnf install -y git\n",
      'git clone "${REPO_URL}" "${APP_DIR}"\n',
      'chown -R ec2-user:ec2-user "${APP_DIR}"\n',
      "dnf install -y nodejs24\n",
      "cat > /etc/systemd/system/hello-world.service <<'UNIT'\n",
      "systemctl daemon-reload\n",
      "systemctl enable --now hello-world\n",
      "for attempt in $(seq 1 30); do\n",
    ]);
  });

  it("reproduces the Go consumer's script", () => {
    const script = buildUserDataScript(goUserData);

    expect(unitOf(script)).toBe(GO_UNIT);
    expect(script).not.toMatch(/dnf install[^\n]*golang/);
    inOrder(script, [
      `REPO_URL="${GO_REPO_URL}"`,
      "dnf install -y git\n",
      'git clone "${REPO_URL}" "${APP_DIR}"\n',
      `GO_VERSION="${GO_VERSION}"\n`,
      `GO_SHA256="${GO_SHA256}"\n`,
      "export HOME=/root\n",
      "export GOTOOLCHAIN=local\n",
      "export CGO_ENABLED=0\n",
      'export PATH="/usr/local/go/bin:${PATH}"\n',
      "dnf install -y tar gzip\n",
      'curl -fsSLo /tmp/go.tgz "https://go.dev/dl/go${GO_VERSION}.linux-arm64.tar.gz"\n',
      'echo "${GO_SHA256}  /tmp/go.tgz" | sha256sum -c -\n',
      "rm -rf /usr/local/go && tar -C /usr/local -xzf /tmp/go.tgz\n",
      'cd "${APP_DIR}"\n',
      'go build -trimpath -buildvcs=false -ldflags "-s -w" -o /usr/local/bin/hello-world .\n',
      "cat > /etc/systemd/system/hello-world.service <<'UNIT'\n",
      "systemctl enable --now hello-world\n",
    ]);
  });

  it("uses the service name for the unit, the description and the smoke check", () => {
    const script = buildUserDataScript({
      repoUrl: NODE_REPO_URL,
      appPort: 8080,
      execStart: "/usr/local/bin/api",
      serviceName: "api",
    });

    expect(script).toContain("cat > /etc/systemd/system/api.service <<'UNIT'\n");
    expect(unitOf(script)).toContain("Description=api\n");
    expect(unitOf(script)).toContain("Environment=PORT=8080\n");
    expect(unitOf(script)).not.toContain("WorkingDirectory");
    expect(script).toContain("systemctl enable --now api\n");
    expect(script).toContain('echo "api is up (attempt ${attempt})"');
    expect(script).toContain("journalctl -u api --no-pager -n 50 || true\n");
    expect(script).not.toContain("hello-world");
  });

  it("writes unit values verbatim and quotes environment values with spaces", () => {
    const unit = unitOf(
      buildUserDataScript({
        ...nodeUserData,
        execStart: "/usr/bin/env FOO=${BAR} $HOME/app",
        environment: { GREETING: 'hello "world"', EMPTY: "" },
      }),
    );

    expect(unit).toContain("ExecStart=/usr/bin/env FOO=${BAR} $HOME/app\n");
    expect(unit).toContain('Environment="GREETING=hello \\"world\\""\n');
    expect(unit).toContain("Environment=EMPTY=\n");
  });

  it.each([
    ["a port out of range", { appPort: 70000 }, /Invalid appPort/],
    ["a fractional port", { appPort: 80.5 }, /Invalid appPort/],
    ["a repo URL that breaks out of its quotes", { repoUrl: 'x"; rm -rf /' }, /Invalid repoUrl/],
    ["an empty repo URL", { repoUrl: "" }, /Invalid repoUrl/],
    ["a multi-line ExecStart", { execStart: "a\nb" }, /Invalid execStart/],
    ["an empty ExecStart", { execStart: " " }, /Invalid execStart/],
    ["a multi-line description", { description: "a\nUNIT" }, /Invalid description/],
    ["a multi-line working directory", { workingDirectory: "/a\n/b" }, /Invalid workingDirectory/],
    ["a service name with a slash", { serviceName: "a/b" }, /Invalid serviceName/],
    ["a bad environment name", { environment: { "A-B": "1" } }, /Invalid environment variable name/],
    ["a multi-line environment value", { environment: { A: "1\n2" } }, /Invalid environment.A/],
    ["PORT in the extra environment", { environment: { PORT: "1" } }, /PORT is set from appPort/],
  ])("rejects %s", (_, override, message) => {
    expect(() => buildUserDataScript({ ...nodeUserData, ...override })).toThrow(
      message,
    );
  });

  it("rejects a script over the EC2 user-data limit", () => {
    expect(() =>
      buildUserDataScript({
        ...nodeUserData,
        setup: `# ${"x".repeat(MAX_USER_DATA_BYTES)}`,
      }),
    ).toThrow(/EC2 accepts at most 16384 bytes/);
  });
});

describe("assertUserDataSize", () => {
  it("counts bytes, not characters", () => {
    expect(() => assertUserDataSize("x".repeat(MAX_USER_DATA_BYTES))).not.toThrow();
    expect(() => assertUserDataSize("x".repeat(MAX_USER_DATA_BYTES + 1))).toThrow(
      /16385 bytes/,
    );
    expect(() => assertUserDataSize("é".repeat(MAX_USER_DATA_BYTES / 2 + 1))).toThrow(
      /16386 bytes/,
    );
  });
});
