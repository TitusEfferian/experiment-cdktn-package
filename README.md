# @titusefferian/experiment-cdktn-package

A shared [CDK Terrain](https://cdktn.io) (CDKTN) construct for TypeScript projects. It holds the
infrastructure code that was duplicated between
[experiment-cdktn](https://github.com/TitusEfferian/experiment-cdktn) (Node.js app) and
[experiment-cdktn-go](https://github.com/TitusEfferian/experiment-cdktn-go) (Go app), so that each
project only supplies its own parameters.

Experiment only: the host lives in a public subnet and nothing here is hardened. The package
can be published to the GitHub Packages npm registry by a manually triggered workflow, see
[Publishing](#publishing); until a version has been published, see
[Installing without the registry](#installing-without-the-registry).

## What it provides

| Export                    | What it is                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Ec2AppHost`              | A `Construct` (not a stack): availability-zone lookup, VPC module, EC2 instance module, four outputs |
| `buildUserDataScript`     | Builds the whole first-boot script from parameters                                                    |
| `renderTemplate`          | Forces LF line endings and fills in `__KEY__` placeholders                                           |
| `escapeTerraformTemplate` | Escapes `${` and `%{` so Terraform passes text through unchanged                                     |
| `assertUserDataSize`      | Throws when a script exceeds the 16 KB EC2 user-data limit                                           |

What `Ec2AppHost` creates, identical to what both projects had:

| Piece        | How                                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| Network      | `terraform-aws-modules/vpc/aws` 6.9.0: VPC `10.0.0.0/16`, first AZ, one public subnet `10.0.1.0/24`, no NAT |
| Instance     | `terraform-aws-modules/ec2-instance/aws` 6.4.1: `t4g.micro`, Amazon Linux 2023 arm64, public IP            |
| Firewall     | Security group created by the instance module: one TCP rule on the app port, all egress                    |
| Debug access | IAM instance profile with `AmazonSSMManagedInstanceCore` (no SSH, no key pair)                             |
| Provisioning | The `userData` you pass in; changing it replaces the instance                                              |
| Outputs      | `instance_id`, `public_ip`, `public_dns`, `url`                                                            |

The construct does **not** create an AWS provider or a backend. Those, and the region fallback
(`AWS_REGION`, then `AWS_DEFAULT_REGION`, then `ap-northeast-1`), stay in the consumer's stack.

The bindings for the two Terraform modules are generated here (`src/gen`, committed) and shipped
compiled, so consumers no longer need `terraformModules` in `cdktf.json`, a `.gen` folder or
`cdktn get`. The AWS provider bindings come from the prebuilt `@cdktn/provider-aws`.

## API

```ts
import {
  Ec2AppHost,
  buildUserDataScript,
  renderTemplate,
  escapeTerraformTemplate,
  assertUserDataSize,
} from "@titusefferian/experiment-cdktn-package";
```

### `new Ec2AppHost(scope: Construct, id: string, props: Ec2AppHostProps)`

| Prop                  | Type                        | Default                                                                  | Notes                                                                                   |
| --------------------- | --------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `name`                | `string`                    | required                                                                 | Names the VPC, instance, security group and IAM role. See the name rule below            |
| `appPort`             | `number`                    | required                                                                 | Security group rule and `url`. Integer from 1 to 65535                                   |
| `userData`            | `string`                    | required                                                                 | Rendered, unescaped script. The construct forces LF and applies `escapeTerraformTemplate` |
| `cpuCredits`          | `"standard" \| "unlimited"` | `"standard"`                                                             |                                                                                         |
| `instanceType`        | `string`                    | `"t4g.micro"`                                                            | Keep it arm64 unless `amiSsmParameter` changes too                                       |
| `amiSsmParameter`     | `string`                    | `/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64`   |                                                                                         |
| `ingressCidrs`        | `string[]`                  | `["0.0.0.0/0"]`                                                          | One rule per CIDR, keyed `api`, `api_2`, `api_3`, ... IPv6 CIDRs use `cidr_ipv6`          |
| `ingressDescription`  | `string`                    | `"Hello World API from anywhere"`                                        |                                                                                         |
| `ignoreAmiChanges`    | `boolean`                   | unset (module default `false`)                                           | See below                                                                               |
| `rootVolumeEncrypted` | `boolean`                   | unset                                                                    | Sets `root_block_device = { encrypted = ... }`; unset keeps the account default          |
| `createOutputs`       | `boolean`                   | `true`                                                                   | Turn off when one stack holds more than one host (output names would collide)            |

Readonly properties: `instanceId`, `publicIp`, `publicDns`, `url` (strings holding Terraform
references), plus `vpc` and `instance`, the two underlying module objects, as an escape hatch.

The package also exports the defaults as constants: `DEFAULT_INSTANCE_TYPE`,
`DEFAULT_AMI_SSM_PARAMETER`, `DEFAULT_INGRESS_CIDRS`, `DEFAULT_INGRESS_DESCRIPTION`,
`MAX_NAME_LENGTH`, `MAX_USER_DATA_BYTES`, `APP_DIR`, `DEFAULT_SERVICE_NAME`.

**Name rule.** The instance module uses `name` as an IAM role name prefix and appends a
26-character suffix; IAM allows 64 characters. The construct therefore rejects names longer than 38
characters or containing anything outside `[A-Za-z0-9+=,.@_-]` at construction time, instead of
failing halfway through an apply.

**`ignoreAmiChanges`.** The AMI id is read from a public SSM parameter that AWS moves to each new
Amazon Linux 2023 release. With the default (`false`), the next apply after a release replaces the
instance. Set `true` to keep the instance on the AMI it was created with. The module implements the
flag with two different resources, so toggling it on an existing deployment also replaces the
instance once.

**Outputs.** The four outputs keep the exact names and descriptions both projects had; their
logical ids are overridden so the names do not get a construct-path suffix.

### `buildUserDataScript(options: UserDataScriptOptions): string`

Builds the script both projects shared. In order: shebang and `set -euxo pipefail`; the `APP_PORT`,
`REPO_URL` and `APP_DIR` (`/opt/app`) variables; `dnf install -y git`; clone into `/opt/app` and
`chown` to `ec2-user`; your `setup` snippet; the systemd unit (network-online ordering,
`User=ec2-user`, `Environment=PORT`, `Restart=always`, `RestartSec=2`); `daemon-reload` and
`enable --now`; then 30 attempts, 2 seconds apart, to `curl` the app, dumping the service status
and journal if it never answers.

| Option             | Type                     | Default          | Notes                                                                             |
| ------------------ | ------------------------ | ---------------- | --------------------------------------------------------------------------------- |
| `repoUrl`          | `string`                 | required         | No whitespace, quotes, backticks, `$` or backslashes                               |
| `appPort`          | `number`                 | required         |                                                                                   |
| `execStart`        | `string`                 | required         | Written verbatim as `ExecStart=`                                                   |
| `setup`            | `string`                 | none             | Shell inlined after the clone; runs as root in the main shell                      |
| `workingDirectory` | `string`                 | omitted          | `WorkingDirectory=`                                                                |
| `environment`      | `Record<string, string>` | none             | Extra `Environment=` lines before `PORT`; values with spaces or quotes are quoted |
| `description`      | `string`                 | the service name | `Description=`                                                                     |
| `serviceName`      | `string`                 | `"hello-world"`  | Unit file name, `systemctl` target and smoke-check messages                        |

The `setup` snippet is inlined, not run in a subshell: `export` and `cd` carry on to the rest of
the script (the Go build relies on that), and `exit` would end the whole script.

The unit is written with a quoted heredoc, so `execStart`, `workingDirectory`, `description` and
environment values reach the unit file exactly as given; bash does not expand `$` in them. The
port and `/opt/app` are therefore written as literal values rather than `${APP_PORT}` and
`${APP_DIR}`. Use the exported `APP_DIR` constant for `workingDirectory`. Unit values must be a
single line.

The result has LF line endings only (CRLF in `setup` is converted) and the function throws if the
script is larger than 16 KB, the EC2 limit for user data.

### `renderTemplate(template: string, values?: Record<string, string | number>): string`

Converts CRLF to LF and replaces every `__KEY__` with `values.KEY`. Values are inserted literally.
Keys are upper-case letters, digits and underscores. It throws if an upper-case `__PLACEHOLDER__`
is left without a value, so a forgotten value fails at synth time instead of on the instance.
Useful when a consumer keeps its setup snippet in a `.sh` file, which may be checked out with CRLF
on Windows.

### `escapeTerraformTemplate(text: string): string`

`${` becomes `$${` and `%{` becomes `%%{`. `Ec2AppHost` already applies it to `userData`; call it
yourself only for other module inputs. `Fn.rawString` is not a substitute: for a top-level module
input it also backslash-escapes newlines and quotes, and Terraform's JSON syntax keeps those
backslashes literally. The implementation uses replacer functions because in a replacement string
`$$` would collapse to `$`.

## Differences from the two original stacks

Deliberate behaviour changes:

1. **The instance module depends on the whole VPC module** (`depends_on`). Before, the instance
   depended only on the subnet id, so it could boot before the internet gateway route existed while
   user data immediately runs `dnf` and `git clone`. Side effect of a module-level `depends_on`:
   whenever the VPC module has a pending change, Terraform reads the instance module's data sources
   (including the AMI parameter) during apply, which can plan a replacement of the instance.
2. **The availability-zone lookup filters on `opt-in-status = opt-in-not-required`**, so the first
   name can never be a Local Zone or Wavelength Zone in an account that has opted in to one.

Consequences of the extraction itself:

- **Terraform addresses change.** `module.vpc` and `module.instance` become
  `module.<id>_vpc_<hash>` and `module.<id>_instance_<hash>` because they now live inside a
  construct. Nothing is deployed from either project, so there is no migration; an existing
  deployment would be destroyed and recreated.
- **Script order.** Git is installed and the repository cloned before the runtime-specific part.
  For Node that splits `dnf install -y git nodejs24` into two `dnf` calls. For Go the clone now
  happens before the toolchain is downloaded and before the `export` lines, and the clone is also
  `chown`ed to `ec2-user` (the Go script did not do that; the build still runs as root and uses
  `-buildvcs=false`, so git's ownership check is not involved).
- **Unit file.** Content is byte-for-byte the same as before for both projects; only the way it is
  produced changed (literal values in a quoted heredoc instead of bash expansion).

## Consumer migration: before and after

In both projects:

- `package.json`: add this package to `dependencies` (see [Publishing](#publishing) and the
  section after it); the `get` script is no longer needed.
- `cdktf.json`: set `"terraformModules": []`.
- Delete `.gen/` and the `.gen` imports; delete `user-data.sh` (Node) or reduce it to the setup
  snippet (Go).
- Tests: module keys now carry a hash, so find modules by `source` instead of `module.vpc` /
  `module.instance`.

### Node.js project (`experiment-cdktn`)

Before: `hello-world-stack.ts` declared the AZ data source, both modules, the security group
rule, the IAM profile and four outputs (about 130 lines), next to a 57-line `user-data.sh`.

After:

```ts
import { Construct } from "constructs";
import { TerraformStack } from "cdktn";
import { AwsProvider } from "@cdktn/provider-aws/lib/provider";
import {
  APP_DIR,
  Ec2AppHost,
  buildUserDataScript,
} from "@titusefferian/experiment-cdktn-package";

export const APP_PORT = 3000;
export const REPO_URL = "https://github.com/TitusEfferian/experiment-cdktn.git";
export const DEFAULT_REGION = "ap-northeast-1";

export function renderUserData(): string {
  return buildUserDataScript({
    repoUrl: REPO_URL,
    appPort: APP_PORT,
    description: "Hello World Node.js API",
    setup: "dnf install -y nodejs24",
    workingDirectory: APP_DIR,
    execStart: "/usr/bin/node-24 server.js",
    environment: { NODE_ENV: "production" },
  });
}

export class HelloWorldStack extends TerraformStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);

    new AwsProvider(this, "aws", {
      region:
        process.env.AWS_REGION ??
        process.env.AWS_DEFAULT_REGION ??
        DEFAULT_REGION,
    });

    new Ec2AppHost(this, "host", {
      name: "hello-world",
      appPort: APP_PORT,
      userData: renderUserData(),
    });
  }
}
```

### Go project (`experiment-cdktn-go`)

Before: the same stack with `NAME = "hello-world-go"`, `cpuCredits: "unlimited"` and a
`user-data.sh` with two extra placeholders.

After, with `user-data.sh` replaced by a `setup.sh` that holds only the Go-specific middle:

```sh
GO_VERSION="__GO_VERSION__"
GO_SHA256="__GO_SHA256__"

export HOME=/root
export GOPATH=/root/go
export GOMODCACHE=/root/go/pkg/mod
export GOCACHE=/root/.cache/go-build
export GOTOOLCHAIN=local
export CGO_ENABLED=0
export PATH="/usr/local/go/bin:${PATH}"

dnf install -y tar gzip

curl -fsSLo /tmp/go.tgz "https://go.dev/dl/go${GO_VERSION}.linux-arm64.tar.gz"
echo "${GO_SHA256}  /tmp/go.tgz" | sha256sum -c -
rm -rf /usr/local/go && tar -C /usr/local -xzf /tmp/go.tgz
rm -f /tmp/go.tgz
go version

cd "${APP_DIR}"
go build -trimpath -buildvcs=false -ldflags "-s -w" -o /usr/local/bin/hello-world .
```

```ts
import * as fs from "fs";
import * as path from "path";
import { Construct } from "constructs";
import { TerraformStack } from "cdktn";
import { AwsProvider } from "@cdktn/provider-aws/lib/provider";
import {
  Ec2AppHost,
  buildUserDataScript,
  renderTemplate,
} from "@titusefferian/experiment-cdktn-package";

export const APP_PORT = 3000;
export const REPO_URL = "https://github.com/TitusEfferian/experiment-cdktn-go.git";
export const GO_VERSION = "1.27.5";
export const GO_SHA256 = "6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb";
export const DEFAULT_REGION = "ap-northeast-1";

export function renderUserData(): string {
  return buildUserDataScript({
    repoUrl: REPO_URL,
    appPort: APP_PORT,
    description: "Hello World Go API",
    setup: renderTemplate(
      fs.readFileSync(path.join(__dirname, "setup.sh"), "utf8"),
      { GO_VERSION, GO_SHA256 },
    ),
    execStart: "/usr/local/bin/hello-world",
  });
}

export class HelloWorldStack extends TerraformStack {
  constructor(scope: Construct, id: string) {
    super(scope, id);

    new AwsProvider(this, "aws", {
      region:
        process.env.AWS_REGION ??
        process.env.AWS_DEFAULT_REGION ??
        DEFAULT_REGION,
    });

    new Ec2AppHost(this, "host", {
      name: "hello-world-go",
      appPort: APP_PORT,
      userData: renderUserData(),
      cpuCredits: "unlimited",
    });
  }
}
```

These two configurations are examples of how the Node and Go consumers can describe their hosts.

## Publishing

`.github/workflows/publish.yml` publishes the package to the GitHub Packages npm registry
(`https://npm.pkg.github.com`). It only runs when started by hand, and no version is published
until someone does that.

To run it: Actions tab → **publish** → **Run workflow** → type the version → **Run workflow**. Or:

```sh
gh workflow run publish.yml -f version=0.1.0
```

- **Version format.** `MAJOR.MINOR.PATCH` with an optional `-prerelease` part, for example `0.1.0`
  or `1.0.0-beta.1`. No leading `v`, no leading zeros, no build metadata (`+...`). Anything else
  fails the run before anything is installed.
- **Branch.** It must run from `main`; a run started from another branch or a tag fails.
- **Dist-tags.** A stable version is published as `latest`, a prerelease (a version containing
  `-`) as `next`, so `npm install` without a tag never picks a prerelease.
- **A version can never be reused.** Once published, the same version number cannot be published
  again, even after the version is deleted. Publish a new number instead.
- **`package.json` on `main` is not changed.** The typed version is applied only inside the run.
  After a successful publish the workflow creates the git tag and GitHub release `v<version>` at
  the published commit; that tag is the record of which commit a version came from.
- **Visibility.** A newly published package starts private. To make it public: package settings →
  Danger Zone → Change visibility. That cannot be undone; a public package cannot be made private
  again.

What a consumer needs, once a version is published:

1. A committed `.npmrc` next to the consumer's `package.json`:

   ```ini
   @titusefferian:registry=https://npm.pkg.github.com
   ```

2. A personal access token (classic) with the `read:packages` scope in the user-level `~/.npmrc`,
   never in the repository. GitHub's npm registry requires a token even for public packages:

   ```ini
   //npm.pkg.github.com/:_authToken=YOUR_TOKEN
   ```

3. `npm install @titusefferian/experiment-cdktn-package` (or `@next` for a prerelease).

## Installing without the registry

`cdktn`, `constructs` and `@cdktn/provider-aws` are peer dependencies: the consumer's own copies
are used. That only works when the package is really installed (copied) into the consumer's
`node_modules`. Installing from the registry does that; so do the two options below, which need
no published version and no token.

Option 1, a tarball:

```sh
cd experiment-cdktn-package
npm ci
npm pack                      # runs the build, writes titusefferian-experiment-cdktn-package-0.1.0.tgz

cd ../experiment/infrastructure
npm install ../../experiment-cdktn-package/titusefferian-experiment-cdktn-package-0.1.0.tgz
```

Option 2, a git URL (npm clones the repository, installs its devDependencies and runs `prepare`,
which builds it):

```sh
npm install github:TitusEfferian/experiment-cdktn-package#main
```

Use a branch name, tag or commit SHA after `#`.

Do **not** use `npm link` or a `file:` dependency on the folder. Both create a symlink, and Node
then resolves `cdktn` from this repository's own `node_modules`: two copies of `cdktn` get loaded
and constructs from one are not recognised by the other.

## Development

Requires Node.js >= 26. `cdktn-cli` is a devDependency; always use it through `npx cdktn` or the
npm scripts.

```sh
npm ci           # also builds, through the prepare script
npm run build    # tsc -p tsconfig.build.json: src/ -> lib/
npm test         # compile to dist-test/, run the unit tests, enforce coverage
npm run get      # regenerate src/gen from cdktf.json (only after changing a module version)
npm pack --dry-run
```

| Path                            | What it is                                                                                         |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `src/index.ts`                  | Public exports                                                                                     |
| `src/ec2-app-host.ts`           | The construct                                                                                      |
| `src/user-data.ts`              | Script builder, placeholder renderer, escaping, size guard                                         |
| `src/gen/`                      | Module bindings generated by `cdktn get`; committed, never edited by hand                          |
| `cdktf.json`                    | Only drives `cdktn get`: the two pinned modules and `codeMakerOutput`                              |
| `tsconfig.json`                 | Type-checks the sources (`noEmit`); used by editors                                                |
| `tsconfig.build.json`           | Emits `src/` to `lib/` without inline source maps                                                  |
| `tsconfig.test.json`            | Emits `src/` and `test/` to `dist-test/` with source maps, for `npm test`                          |
| `test/*.test.ts`                | Unit tests, one file per source file; `test/fixtures.ts` holds the shared inputs                   |
| `dist-test/`                    | Test build output; ignored by git, recreated by every `npm test`                                   |
| `lib/`                          | Build output; ignored by git, the only folder shipped in the npm package                           |
| `.github/workflows/ci.yml`      | `npm ci` and build on pull requests and pushes to `main`, Node 26                                  |
| `.github/workflows/publish.yml` | Manually triggered publish to GitHub Packages, then tag and release; see [Publishing](#publishing) |

### Tests

`npm test` uses only what ships with Node.js: the `node:test` runner, `node:assert` and the
built-in coverage report. There is no test framework, coverage tool or TypeScript loader among the
dependencies.

- **Compile, then test.** Node's type stripping cannot load `src/*.ts` directly: the package is
  CommonJS (`"type": "commonjs"`) while the sources use `import`/`export` and extensionless
  relative imports. The `pretest` script therefore deletes `dist-test/` and compiles `src/` and
  `test/` into it with `tsc -p tsconfig.test.json`; `test` then runs
  `dist-test/test/**/*.test.js`. Source maps make failures and the coverage report point at the
  `.ts` files.
- **Coverage threshold.** The run fails when line, branch or function coverage drops below 80 %
  (`--test-coverage-lines`, `--test-coverage-branches`, `--test-coverage-functions`). The
  threshold applies to the total over the hand-written files: `src/index.ts`,
  `src/ec2-app-host.ts` and `src/user-data.ts`.
- **`src/gen` is excluded.** The generated bindings are `cdktn get` output and are left out of
  the report and of the threshold.
- **Why the globs come in pairs.** Node filters coverage twice, once on the compiled path
  (`dist-test/src/...js`) and once on the source-mapped path (`src/...ts`). A file is reported
  only if an include pattern matches both, hence the two `--test-coverage-include` and two
  `--test-coverage-exclude` flags. With a single include pattern the report is empty and the
  thresholds pass vacuously.
- `--test-coverage-include-all` is not used: with this layout it lists the compiled
  `dist-test/src/*.js` files a second time at 0 %. A source file shows up in the report once
  something loads it; `test/index.test.ts` loads all three through `src/index.ts`.
- `src/index.ts` reports line 18 as uncovered although every export is exercised. The line is the
  closing `} from "./user-data";` of a re-export and holds no executable code.
- The construct is synthesised with `Testing.app` and `Testing.synth` from `cdktn`; the tests
  assert on the parsed JSON. Nothing needs the `terraform` binary, AWS credentials or network
  access. Modules are found by their `source`, because their keys carry a hash.
- Tests live outside `src/`, so `tsconfig.build.json` never compiles them into `lib/` and they
  are not published.
- The tests run locally only for now; the CI workflow does not call `npm test` yet.

Notes:

- `cdktn get` deletes the whole `codeMakerOutput` folder before regenerating, which is why the
  bindings live in the dedicated `src/gen` and not directly in `src`.
- `cdktf.json` has an `app` entry that does nothing (`node -e ""`). This package has no app, but
  the CLI refuses to run `get` without the key.
- To bump a module: change its version in `cdktf.json`, run `npm run get`, and commit
  `src/gen`.
- `tsconfig.json` lists `types: ["node"]` explicitly: TypeScript 6 no longer includes `@types`
  packages automatically, and the sources use the global `Buffer`.
- `.gitattributes` forces LF for `*.sh` and `*.ts`. The script builder does not depend on it: it
  normalises line endings itself.
- Following the consumers' convention, code files carry no explanatory comments apart from short
  doc comments on the public API; explanations live here.

## License

MPL-2.0, the same as the two consumer projects.
