import { APP_DIR, UserDataScriptOptions, renderTemplate } from "../src";

export const APP_PORT = 3000;

export const NODE_NAME = "hello-world";

export const NODE_REPO_URL =
  "https://github.com/TitusEfferian/experiment-cdktn.git";

export const nodeUserData: UserDataScriptOptions = {
  repoUrl: NODE_REPO_URL,
  appPort: APP_PORT,
  description: "Hello World Node.js API",
  setup: "dnf install -y nodejs24",
  workingDirectory: APP_DIR,
  execStart: "/usr/bin/node-24 server.js",
  environment: { NODE_ENV: "production" },
};

export const GO_NAME = "hello-world-go";

export const GO_REPO_URL =
  "https://github.com/TitusEfferian/experiment-cdktn-go.git";

export const GO_VERSION = "1.27.5";

export const GO_SHA256 =
  "6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb";

const GO_SETUP_TEMPLATE = `GO_VERSION="__GO_VERSION__"
GO_SHA256="__GO_SHA256__"

export HOME=/root
export GOPATH=/root/go
export GOMODCACHE=/root/go/pkg/mod
export GOCACHE=/root/.cache/go-build
export GOTOOLCHAIN=local
export CGO_ENABLED=0
export PATH="/usr/local/go/bin:\${PATH}"

dnf install -y tar gzip

curl -fsSLo /tmp/go.tgz "https://go.dev/dl/go\${GO_VERSION}.linux-arm64.tar.gz"
echo "\${GO_SHA256}  /tmp/go.tgz" | sha256sum -c -
rm -rf /usr/local/go && tar -C /usr/local -xzf /tmp/go.tgz
rm -f /tmp/go.tgz
go version

cd "\${APP_DIR}"
go build -trimpath -buildvcs=false -ldflags "-s -w" -o /usr/local/bin/hello-world .
`;

export const goUserData: UserDataScriptOptions = {
  repoUrl: GO_REPO_URL,
  appPort: APP_PORT,
  description: "Hello World Go API",
  setup: renderTemplate(GO_SETUP_TEMPLATE, { GO_VERSION, GO_SHA256 }),
  execStart: "/usr/local/bin/hello-world",
};

export const NODE_UNIT = `[Unit]
Description=Hello World Node.js API
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=ec2-user
WorkingDirectory=/opt/app
ExecStart=/usr/bin/node-24 server.js
Environment=NODE_ENV=production
Environment=PORT=3000
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
`;

export const GO_UNIT = `[Unit]
Description=Hello World Go API
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=ec2-user
ExecStart=/usr/local/bin/hello-world
Environment=PORT=3000
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
`;

export const SMOKE_CHECK = `systemctl daemon-reload
systemctl enable --now hello-world

for attempt in $(seq 1 30); do
  if curl -fsS "http://localhost:\${APP_PORT}/"; then
    echo
    echo "hello-world is up (attempt \${attempt})"
    exit 0
  fi
  sleep 2
done

echo "hello-world did not answer on port \${APP_PORT}" >&2
systemctl status hello-world --no-pager || true
journalctl -u hello-world --no-pager -n 50 || true
exit 1
`;
