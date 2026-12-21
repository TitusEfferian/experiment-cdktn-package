import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_SERVICE_NAME,
  MAX_USER_DATA_BYTES,
  UserDataScriptOptions,
  assertUserDataSize,
  buildUserDataScript,
  escapeTerraformTemplate,
  renderTemplate,
} from "../src";
import { assertPort, toLf } from "../src/user-data";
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

const minimal: UserDataScriptOptions = {
  repoUrl: NODE_REPO_URL,
  appPort: 8080,
  execStart: "/usr/local/bin/api",
};

const unitOf = (script: string): string => {
  const match = script.match(
    /^cat > \/etc\/systemd\/system\/[^\n]+\.service <<'UNIT'\n([\s\S]*?\n)UNIT\n/m,
  );
  assert.ok(match, "no systemd unit found in script");
  return match[1];
};

const inOrder = (script: string, fragments: string[]): void => {
  let position = -1;
  for (const fragment of fragments) {
    const next = script.indexOf(fragment, position + 1);
    assert.ok(next > position, `missing or out of order: ${fragment}`);
    position = next;
  }
};

describe("toLf", () => {
  it("converts CRLF and lone CR to LF", () => {
    assert.equal(toLf("a\r\nb\rc\nd\r\n\r\n"), "a\nb\nc\nd\n\n");
  });

  it("leaves LF-only and empty text unchanged", () => {
    assert.equal(toLf("a\nb\n"), "a\nb\n");
    assert.equal(toLf(""), "");
  });
});

describe("escapeTerraformTemplate", () => {
  it("escapes interpolation and directive sequences", () => {
    assert.equal(
      escapeTerraformTemplate('a "${B}" %{ if c } $D $$ %'),
      'a "$${B}" %%{ if c } $D $$ %',
    );
  });

  it("escapes every occurrence", () => {
    assert.equal(escapeTerraformTemplate("${A}${B}%{x}%{y}"), "$${A}$${B}%%{x}%%{y}");
  });

  it("leaves text without template sequences unchanged", () => {
    assert.equal(escapeTerraformTemplate("plain $ % { } text"), "plain $ % { } text");
    assert.equal(escapeTerraformTemplate(""), "");
  });

  it("round-trips a built script", () => {
    const script = buildUserDataScript(nodeUserData);
    const escaped = escapeTerraformTemplate(script);

    assert.ok(escaped.includes("$${APP_DIR}"));
    assert.doesNotMatch(escaped, /(^|[^$])\$\{/);
    assert.equal(escaped.replace(/\$\$\{/g, "${"), script);
  });
});

describe("assertUserDataSize", () => {
  it("accepts a script at the limit", () => {
    assert.doesNotThrow(() => assertUserDataSize(""));
    assert.doesNotThrow(() => assertUserDataSize("x".repeat(MAX_USER_DATA_BYTES)));
  });

  it("rejects a script one byte over the limit", () => {
    assert.throws(
      () => assertUserDataSize("x".repeat(MAX_USER_DATA_BYTES + 1)),
      /User data is 16385 bytes; EC2 accepts at most 16384 bytes \(16 KB\)/,
    );
  });

  it("counts bytes, not characters", () => {
    assert.doesNotThrow(() => assertUserDataSize("é".repeat(MAX_USER_DATA_BYTES / 2)));
    assert.throws(
      () => assertUserDataSize("é".repeat(MAX_USER_DATA_BYTES / 2 + 1)),
      /16386 bytes/,
    );
  });
});

describe("assertPort", () => {
  for (const port of [1, 80, 65535]) {
    it(`accepts ${port}`, () => {
      assert.doesNotThrow(() => assertPort(port));
    });
  }

  for (const port of [0, -1, 65536, 80.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`rejects ${port}`, () => {
      assert.throws(
        () => assertPort(port),
        new Error(`Invalid appPort ${port}: expected an integer from 1 to 65535.`),
      );
    });
  }
});

describe("renderTemplate", () => {
  it("returns the template when no values are given", () => {
    assert.equal(renderTemplate("echo hello\n"), "echo hello\n");
  });

  it("forces LF endings and fills in the placeholders", () => {
    const text = renderTemplate(
      'A="__APP_PORT__"\r\nB="__REPO_URL__"\r\nC="__APP_PORT__"\r\n',
      { APP_PORT: 3000, REPO_URL: "https://example.com/x.git" },
    );

    assert.equal(text, 'A="3000"\nB="https://example.com/x.git"\nC="3000"\n');
  });

  it("forces LF endings in the template without values", () => {
    assert.equal(renderTemplate("a\r\nb\rc"), "a\nb\nc");
  });

  it("forces LF endings in the values", () => {
    assert.equal(renderTemplate("__BODY__", { BODY: "a\r\nb\rc" }), "a\nb\nc");
  });

  it("inserts values literally, including dollar sequences", () => {
    assert.equal(
      renderTemplate("x=__VALUE__", { VALUE: "$& $$ $1 ${HOME}" }),
      "x=$& $$ $1 ${HOME}",
    );
  });

  it("accepts keys with digits and underscores", () => {
    assert.equal(renderTemplate("__GO_1__ ___X__", { GO_1: "a", _X: "b" }), "a b");
  });

  it("ignores values without a matching placeholder", () => {
    assert.equal(renderTemplate("plain", { UNUSED: "x" }), "plain");
  });

  it("leaves lower-case double-underscore names alone", () => {
    assert.equal(renderTemplate("__init__ __Mixed__"), "__init__ __Mixed__");
  });

  it("rejects a placeholder without a value", () => {
    assert.throws(
      () => renderTemplate("v=__GO_VERSION__", { APP_PORT: 1 }),
      new Error("No value given for placeholder __GO_VERSION__."),
    );
    assert.throws(
      () => renderTemplate("v=__GO_VERSION__"),
      /No value given for placeholder __GO_VERSION__/,
    );
  });

  for (const key of ["go-version", "lower", "", "A B"]) {
    it(`rejects the placeholder key ${JSON.stringify(key)}`, () => {
      assert.throws(
        () => renderTemplate("x", { [key]: "1" }),
        new Error(
          `Invalid placeholder key "${key}": use upper-case letters, digits and underscores only.`,
        ),
      );
    });
  }
});

describe("buildUserDataScript", () => {
  for (const [label, options] of [
    ["Node", nodeUserData],
    ["Go", goUserData],
  ] as const) {
    it(`renders the ${label} script with LF endings and no leftover placeholders`, () => {
      const script = buildUserDataScript({
        ...options,
        setup: options.setup?.replace(/\n/g, "\r\n"),
      });

      assert.ok(script.startsWith("#!/bin/bash\nset -euxo pipefail\n"));
      assert.ok(script.endsWith(SMOKE_CHECK));
      assert.ok(!script.includes("\r"));
      assert.doesNotMatch(script, /__[A-Z0-9_]+__/);
      assert.ok(script.includes(`APP_PORT="${APP_PORT}"`));
      assert.ok(script.includes('APP_DIR="/opt/app"'));
      assert.equal(script, buildUserDataScript(options));
    });
  }

  it("reproduces the Node consumer's script", () => {
    const script = buildUserDataScript(nodeUserData);

    assert.equal(unitOf(script), NODE_UNIT);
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

    assert.equal(unitOf(script), GO_UNIT);
    inOrder(script, [
      `REPO_URL="${GO_REPO_URL}"`,
      "dnf install -y git\n",
      'git clone "${REPO_URL}" "${APP_DIR}"\n',
      `GO_VERSION="${GO_VERSION}"\n`,
      `GO_SHA256="${GO_SHA256}"\n`,
      "export HOME=/root\n",
      'export PATH="/usr/local/go/bin:${PATH}"\n',
      'curl -fsSLo /tmp/go.tgz "https://go.dev/dl/go${GO_VERSION}.linux-arm64.tar.gz"\n',
      'cd "${APP_DIR}"\n',
      'go build -trimpath -buildvcs=false -ldflags "-s -w" -o /usr/local/bin/hello-world .\n',
      "cat > /etc/systemd/system/hello-world.service <<'UNIT'\n",
      "systemctl enable --now hello-world\n",
    ]);
  });

  it("defaults the service name and uses it as the description", () => {
    const script = buildUserDataScript(minimal);

    assert.equal(DEFAULT_SERVICE_NAME, "hello-world");
    assert.ok(script.includes("cat > /etc/systemd/system/hello-world.service <<'UNIT'\n"));
    assert.ok(unitOf(script).includes("Description=hello-world\n"));
    assert.ok(script.endsWith(SMOKE_CHECK));
  });

  it("uses the service name for the unit, the description and the smoke check", () => {
    const script = buildUserDataScript({ ...minimal, serviceName: "api" });

    assert.ok(script.includes("cat > /etc/systemd/system/api.service <<'UNIT'\n"));
    assert.ok(unitOf(script).includes("Description=api\n"));
    assert.ok(unitOf(script).includes("Environment=PORT=8080\n"));
    assert.ok(script.includes("systemctl enable --now api\n"));
    assert.ok(script.includes('echo "api is up (attempt ${attempt})"'));
    assert.ok(script.includes('echo "api did not answer on port ${APP_PORT}" >&2\n'));
    assert.ok(script.includes("systemctl status api --no-pager || true\n"));
    assert.ok(script.includes("journalctl -u api --no-pager -n 50 || true\n"));
    assert.ok(!script.includes("hello-world"));
  });

  it("keeps an explicit description separate from the service name", () => {
    const unit = unitOf(
      buildUserDataScript({ ...minimal, serviceName: "api", description: "My API" }),
    );

    assert.ok(unit.includes("Description=My API\n"));
  });

  it("accepts every allowed service name character", () => {
    const script = buildUserDataScript({ ...minimal, serviceName: "a_B.9@x-1" });

    assert.ok(script.includes("systemctl enable --now a_B.9@x-1\n"));
  });

  it("omits WorkingDirectory when it is not set", () => {
    assert.ok(!unitOf(buildUserDataScript(minimal)).includes("WorkingDirectory"));
  });

  it("writes WorkingDirectory before ExecStart when it is set", () => {
    const unit = unitOf(buildUserDataScript({ ...minimal, workingDirectory: "/srv/app" }));

    assert.ok(unit.includes("User=ec2-user\nWorkingDirectory=/srv/app\nExecStart="));
  });

  it("writes only PORT when there is no extra environment", () => {
    for (const environment of [undefined, {}]) {
      const unit = unitOf(buildUserDataScript({ ...minimal, environment }));

      assert.deepEqual(unit.match(/^Environment=.*$/gm), ["Environment=PORT=8080"]);
    }
  });

  it("writes the extra environment before PORT, in order", () => {
    const unit = unitOf(
      buildUserDataScript({
        ...minimal,
        environment: { B_2: "two", _A: "one", EMPTY: "" },
      }),
    );

    assert.ok(
      unit.includes(
        "ExecStart=/usr/local/bin/api\n" +
          "Environment=B_2=two\n" +
          "Environment=_A=one\n" +
          "Environment=EMPTY=\n" +
          "Environment=PORT=8080\n",
      ),
    );
  });

  it("quotes environment values with whitespace, quotes or backslashes", () => {
    const unit = unitOf(
      buildUserDataScript({
        ...minimal,
        environment: {
          SPACE: "hello world",
          TAB: "a\tb",
          DOUBLE: 'say "hi"',
          SINGLE: "it's",
          BACKSLASH: "C:\\dir",
          MIXED: 'a\\"b c',
          PLAIN: "$HOME/${X}=1;2",
        },
      }),
    );

    assert.ok(unit.includes('Environment="SPACE=hello world"\n'));
    assert.ok(unit.includes('Environment="TAB=a\tb"\n'));
    assert.ok(unit.includes('Environment="DOUBLE=say \\"hi\\""\n'));
    assert.ok(unit.includes('Environment="SINGLE=it\'s"\n'));
    assert.ok(unit.includes('Environment="BACKSLASH=C:\\\\dir"\n'));
    assert.ok(unit.includes('Environment="MIXED=a\\\\\\"b c"\n'));
    assert.ok(unit.includes("Environment=PLAIN=$HOME/${X}=1;2\n"));
  });

  it("writes ExecStart verbatim", () => {
    const unit = unitOf(
      buildUserDataScript({ ...minimal, execStart: "/usr/bin/env FOO=${BAR} $HOME/app" }),
    );

    assert.ok(unit.includes("ExecStart=/usr/bin/env FOO=${BAR} $HOME/app\n"));
  });

  it("omits the setup block when setup is absent, empty or blank", () => {
    const expected = buildUserDataScript(minimal);

    assert.ok(expected.includes('chown -R ec2-user:ec2-user "${APP_DIR}"\n\ncat > /etc/systemd'));
    for (const setup of ["", "\n\n", "  \t \n", "\r\n\r\n"]) {
      assert.equal(buildUserDataScript({ ...minimal, setup }), expected);
    }
  });

  it("trims blank lines around setup and keeps its indentation", () => {
    const script = buildUserDataScript({
      ...minimal,
      setup: "\r\n\n  if true; then\r\n    echo hi\n  fi  \n\n\t\n",
    });

    assert.ok(
      script.includes(
        'chown -R ec2-user:ec2-user "${APP_DIR}"\n\n' +
          "  if true; then\n    echo hi\n  fi\n\n" +
          "cat > /etc/systemd",
      ),
    );
  });

  it("writes the port and repository into the script header", () => {
    const script = buildUserDataScript({ ...minimal, appPort: 65535 });

    assert.ok(
      script.startsWith(
        "#!/bin/bash\nset -euxo pipefail\n\n" +
          `APP_PORT="65535"\nREPO_URL="${NODE_REPO_URL}"\nAPP_DIR="/opt/app"\n\n` +
          "dnf install -y git\n",
      ),
    );
    assert.ok(script.includes("Environment=PORT=65535\n"));
  });

  const rejections: [string, Partial<UserDataScriptOptions>, RegExp][] = [
    ["a port out of range", { appPort: 70000 }, /Invalid appPort 70000/],
    ["a zero port", { appPort: 0 }, /Invalid appPort 0/],
    ["a fractional port", { appPort: 80.5 }, /Invalid appPort 80\.5/],
    ["a repo URL that breaks out of its quotes", { repoUrl: 'x"; rm -rf /' }, /Invalid repoUrl/],
    ["an empty repo URL", { repoUrl: "" }, /Invalid repoUrl ""/],
    ["a repo URL with a space", { repoUrl: "https://a b" }, /Invalid repoUrl/],
    ["a repo URL with a single quote", { repoUrl: "https://a'b" }, /Invalid repoUrl/],
    ["a repo URL with a backtick", { repoUrl: "https://a`b`" }, /Invalid repoUrl/],
    ["a repo URL with a dollar sign", { repoUrl: "https://a/$(id)" }, /Invalid repoUrl/],
    ["a repo URL with a backslash", { repoUrl: "https://a\\b" }, /Invalid repoUrl/],
    ["a multi-line ExecStart", { execStart: "a\nb" }, /Invalid execStart: it must be a single non-empty line\./],
    ["an ExecStart with a carriage return", { execStart: "a\rb" }, /Invalid execStart/],
    ["an empty ExecStart", { execStart: "" }, /Invalid execStart/],
    ["a blank ExecStart", { execStart: " " }, /Invalid execStart/],
    ["a multi-line description", { description: "a\nUNIT" }, /Invalid description/],
    ["an empty description", { description: "" }, /Invalid description/],
    ["a multi-line working directory", { workingDirectory: "/a\n/b" }, /Invalid workingDirectory/],
    ["an empty working directory", { workingDirectory: "" }, /Invalid workingDirectory/],
    ["a service name with a slash", { serviceName: "a/b" }, /Invalid serviceName "a\/b"/],
    ["a service name starting with a dash", { serviceName: "-a" }, /Invalid serviceName/],
    ["an empty service name", { serviceName: "" }, /Invalid serviceName ""/],
    ["a service name with a space", { serviceName: "a b" }, /Invalid serviceName/],
    ["a bad environment name", { environment: { "A-B": "1" } }, /Invalid environment variable name "A-B"\./],
    ["an environment name starting with a digit", { environment: { "1A": "1" } }, /Invalid environment variable name/],
    ["an empty environment name", { environment: { "": "1" } }, /Invalid environment variable name/],
    ["a multi-line environment value", { environment: { A: "1\n2" } }, /Invalid environment\.A: it must be a single line\./],
    ["PORT in the extra environment", { environment: { PORT: "1" } }, /PORT is set from appPort; remove it from environment\./],
  ];

  for (const [label, override, message] of rejections) {
    it(`rejects ${label}`, () => {
      assert.throws(() => buildUserDataScript({ ...nodeUserData, ...override }), message);
    });
  }

  it("rejects a script over the EC2 user-data limit", () => {
    assert.throws(
      () =>
        buildUserDataScript({
          ...nodeUserData,
          setup: `# ${"x".repeat(MAX_USER_DATA_BYTES)}`,
        }),
      /EC2 accepts at most 16384 bytes/,
    );
  });
});
