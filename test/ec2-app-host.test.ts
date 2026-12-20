import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  TerraformOutput,
  TerraformStack,
  TerraformVariable,
  Testing,
  Token,
  testingMatchers,
} from "cdktn";
import {
  DEFAULT_AMI_SSM_PARAMETER,
  DEFAULT_INGRESS_CIDRS,
  DEFAULT_INGRESS_DESCRIPTION,
  DEFAULT_INSTANCE_TYPE,
  Ec2AppHost,
  Ec2AppHostProps,
  MAX_NAME_LENGTH,
  MAX_USER_DATA_BYTES,
  buildUserDataScript,
} from "../src";
import { Ec2Instance } from "../src/gen/modules/terraform-aws-modules/aws/ec2-instance";
import { Vpc } from "../src/gen/modules/terraform-aws-modules/aws/vpc";
import { APP_PORT, GO_NAME, NODE_NAME, goUserData, nodeUserData } from "./fixtures";

type Json = Record<string, any>;

const outdir = mkdtempSync(join(tmpdir(), "ec2-app-host-test-"));

after(() => {
  rmSync(outdir, { recursive: true, force: true });
});

const nodeProps: Ec2AppHostProps = {
  name: NODE_NAME,
  appPort: APP_PORT,
  userData: buildUserDataScript(nodeUserData),
};

const goProps: Ec2AppHostProps = {
  name: GO_NAME,
  appPort: APP_PORT,
  userData: buildUserDataScript(goUserData),
  cpuCredits: "unlimited",
};

const newStack = (): TerraformStack => new TerraformStack(Testing.app({ outdir }), "test");

const build = (
  props: Ec2AppHostProps = nodeProps,
): { stack: TerraformStack; host: Ec2AppHost } => {
  const stack = newStack();
  return { stack, host: new Ec2AppHost(stack, "host", props) };
};

const synthText = (props?: Ec2AppHostProps): string => Testing.synth(build(props).stack);

const synth = (props?: Ec2AppHostProps): Json => JSON.parse(synthText(props));

const single = (group: Json, kind: string): { key: string; config: Json } => {
  const entries = Object.entries(group).filter(([, value]) =>
    String(value.source).endsWith(`/${kind}/aws`),
  );
  assert.equal(entries.length, 1, `expected one ${kind} module`);
  return { key: entries[0][0], config: entries[0][1] };
};

const modules = (
  props?: Ec2AppHostProps,
): { tf: Json; vpcKey: string; instanceKey: string; vpc: Json; instance: Json } => {
  const tf = synth(props);
  const vpc = single(tf.module, "vpc");
  const instance = single(tf.module, "ec2-instance");
  return {
    tf,
    vpcKey: vpc.key,
    instanceKey: instance.key,
    vpc: vpc.config,
    instance: instance.config,
  };
};

describe("Ec2AppHost", () => {
  it("pins both terraform-aws-modules", () => {
    const { tf, vpc, instance } = modules();

    assert.equal(Object.keys(tf.module).length, 2);
    assert.partialDeepStrictEqual(vpc, {
      source: "terraform-aws-modules/vpc/aws",
      version: "6.9.0",
      name: "hello-world",
      cidr: "10.0.0.0/16",
      public_subnets: ["10.0.1.0/24"],
      map_public_ip_on_launch: true,
      enable_dns_hostnames: true,
      enable_dns_support: true,
    });
    assert.partialDeepStrictEqual(instance, {
      source: "terraform-aws-modules/ec2-instance/aws",
      version: "6.4.1",
      name: "hello-world",
      associate_public_ip_address: true,
      user_data_replace_on_change: true,
      create_iam_instance_profile: true,
      iam_role_policies: {
        SSM: "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
      },
    });
    assert.equal(instance.key_name, undefined);
  });

  it("places the VPC in the first available zone", () => {
    const { tf, vpc } = modules();
    const zoneKeys = Object.keys(tf.data.aws_availability_zones);

    assert.equal(zoneKeys.length, 1);
    assert.deepEqual(vpc.azs, [
      `\${element(data.aws_availability_zones.${zoneKeys[0]}.names, 0)}`,
    ]);
  });

  it("only looks up availability zones that need no opt-in", () => {
    const text = synthText();
    const zones: Json[] = Object.values(JSON.parse(text).data.aws_availability_zones);

    assert.equal(Testing.toHaveDataSource(text, "aws_availability_zones"), true);
    assert.equal(
      testingMatchers.getToHaveDataSourceWithProperties()(
        text,
        { tfResourceType: "aws_availability_zones" },
        { state: "available" },
      ).pass,
      true,
    );
    assert.deepEqual(zones, [
      {
        state: "available",
        filter: [{ name: "opt-in-status", values: ["opt-in-not-required"] }],
      },
    ]);
  });

  it("wires the instance into the VPC's public subnet and security group", () => {
    const { vpcKey, instance } = modules();

    assert.equal(instance.subnet_id, `\${element(module.${vpcKey}.public_subnets, 0)}`);
    assert.equal(instance.security_group_vpc_id, `\${module.${vpcKey}.vpc_id}`);
  });

  it("makes the instance wait for the whole VPC module", () => {
    const { vpcKey, instance } = modules();

    assert.deepEqual(instance.depends_on, [`module.${vpcKey}`]);
  });

  it("applies the defaults for everything optional", () => {
    const { instance } = modules();

    assert.equal(instance.instance_type, DEFAULT_INSTANCE_TYPE);
    assert.equal(instance.ami_ssm_parameter, DEFAULT_AMI_SSM_PARAMETER);
    assert.equal(instance.cpu_credits, "standard");
    assert.equal("ignore_ami_changes" in instance, false);
    assert.equal("root_block_device" in instance, false);
    assert.deepEqual(instance.security_group_ingress_rules, {
      api: {
        description: DEFAULT_INGRESS_DESCRIPTION,
        ip_protocol: "tcp",
        from_port: APP_PORT,
        to_port: APP_PORT,
        cidr_ipv4: DEFAULT_INGRESS_CIDRS[0],
      },
    });
  });

  it("applies overrides", () => {
    const { vpc, instance } = modules({
      ...nodeProps,
      name: "api",
      appPort: 8080,
      cpuCredits: "unlimited",
      instanceType: "t4g.small",
      amiSsmParameter: "/custom/ami",
      ingressCidrs: ["203.0.113.0/24", "198.51.100.7/32", "2001:db8::/32"],
      ingressDescription: "Office only",
      ignoreAmiChanges: true,
      rootVolumeEncrypted: true,
    });
    const rule = {
      description: "Office only",
      ip_protocol: "tcp",
      from_port: 8080,
      to_port: 8080,
    };

    assert.equal(vpc.name, "api");
    assert.partialDeepStrictEqual(instance, {
      name: "api",
      cpu_credits: "unlimited",
      instance_type: "t4g.small",
      ami_ssm_parameter: "/custom/ami",
      ignore_ami_changes: true,
      root_block_device: { encrypted: true },
    });
    assert.deepEqual(instance.security_group_ingress_rules, {
      api: { ...rule, cidr_ipv4: "203.0.113.0/24" },
      api_2: { ...rule, cidr_ipv4: "198.51.100.7/32" },
      api_3: { ...rule, cidr_ipv6: "2001:db8::/32" },
    });
  });

  it("uses an IPv6 rule when the first CIDR is IPv6", () => {
    const { instance } = modules({ ...nodeProps, ingressCidrs: ["::/0"] });

    assert.deepEqual(Object.keys(instance.security_group_ingress_rules), ["api"]);
    assert.equal(instance.security_group_ingress_rules.api.cidr_ipv6, "::/0");
    assert.equal("cidr_ipv4" in instance.security_group_ingress_rules.api, false);
  });

  it("creates no ingress rule for an empty CIDR list", () => {
    const { instance } = modules({ ...nodeProps, ingressCidrs: [] });

    assert.deepEqual(instance.security_group_ingress_rules ?? {}, {});
  });

  it("passes explicit false values through", () => {
    const { instance } = modules({
      ...nodeProps,
      ignoreAmiChanges: false,
      rootVolumeEncrypted: false,
    });

    assert.equal(instance.ignore_ami_changes, false);
    assert.deepEqual(instance.root_block_device, { encrypted: false });
  });

  it("mirrors the Go consumer", () => {
    const { vpc, instance } = modules(goProps);

    assert.equal(vpc.name, "hello-world-go");
    assert.equal(instance.name, "hello-world-go");
    assert.equal(instance.cpu_credits, "unlimited");
    assert.equal(instance.user_data.replace(/\$\$\{/g, "${"), goProps.userData);
  });

  it("exposes the instance id, address and URL as outputs", () => {
    const { tf, instanceKey } = modules();

    assert.deepEqual(tf.output, {
      instance_id: {
        value: `\${module.${instanceKey}.id}`,
        description: "EC2 instance ID (use it with `aws ssm start-session`)",
      },
      public_ip: {
        value: `\${module.${instanceKey}.public_ip}`,
        description:
          "Public IPv4 address (changes when the instance is stopped and started)",
      },
      public_dns: {
        value: `\${module.${instanceKey}.public_dns}`,
        description: "Public DNS name of the instance",
      },
      url: {
        value: `http://\${module.${instanceKey}.public_ip}:${APP_PORT}/`,
        description: "URL of the hello-world API",
      },
    });
  });

  it("creates the outputs when createOutputs is true", () => {
    const tf = synth({ ...nodeProps, createOutputs: true });

    assert.deepEqual(Object.keys(tf.output).sort(), [
      "instance_id",
      "public_dns",
      "public_ip",
      "url",
    ]);
  });

  it("uses the app port in the url output", () => {
    const { tf, instanceKey } = modules({ ...nodeProps, appPort: 8443 });

    assert.equal(tf.output.url.value, `http://\${module.${instanceKey}.public_ip}:8443/`);
  });

  it("can leave the outputs to the consumer", () => {
    assert.equal(synth({ ...nodeProps, createOutputs: false }).output, undefined);

    const { stack, host } = build({ ...nodeProps, createOutputs: false });
    new TerraformOutput(stack, "id", { value: host.instanceId });
    new TerraformOutput(stack, "ip", { value: host.publicIp });
    new TerraformOutput(stack, "dns", { value: host.publicDns });
    new TerraformOutput(stack, "link", { value: host.url });
    const tf: Json = JSON.parse(Testing.synth(stack));
    const key = single(tf.module, "ec2-instance").key;

    assert.deepEqual(tf.output, {
      id: { value: `\${module.${key}.id}` },
      ip: { value: `\${module.${key}.public_ip}` },
      dns: { value: `\${module.${key}.public_dns}` },
      link: { value: `http://\${module.${key}.public_ip}:${APP_PORT}/` },
    });
  });

  it("exposes the modules and their outputs as public fields", () => {
    const { host } = build();

    assert.ok(host.vpc instanceof Vpc);
    assert.ok(host.instance instanceof Ec2Instance);
    for (const value of [host.instanceId, host.publicIp, host.publicDns, host.url]) {
      assert.equal(typeof value, "string");
      assert.equal(Token.isUnresolved(value), true);
    }
    assert.match(host.url, /^http:\/\/.+:3000\/$/);
  });

  it("supports two hosts in one stack without outputs", () => {
    const stack = newStack();
    new Ec2AppHost(stack, "one", { ...nodeProps, name: "one", createOutputs: false });
    new Ec2AppHost(stack, "two", { ...nodeProps, name: "two", createOutputs: false });
    const tf: Json = JSON.parse(Testing.synth(stack));

    assert.equal(Object.keys(tf.module).length, 4);
    assert.equal(Object.keys(tf.data.aws_availability_zones).length, 2);
  });

  it("does not create a provider, a backend or a resource of its own", () => {
    const text = synthText();
    const tf: Json = JSON.parse(text);

    assert.equal(tf.provider, undefined);
    assert.equal(tf.resource, undefined);
    assert.equal(Testing.toHaveProvider(text, "aws"), false);
    assert.deepEqual(Object.keys(tf.data), ["aws_availability_zones"]);
  });

  it("escapes bash ${...} so Terraform does not interpolate the script", () => {
    const userData: string = modules().instance.user_data;

    assert.ok(userData.includes("$${APP_DIR}"));
    assert.doesNotMatch(userData, /(^|[^$])\$\{/);
    assert.ok(!userData.includes("\\n"));
    assert.equal(userData.replace(/\$\$\{/g, "${"), nodeProps.userData);
  });

  it("escapes template directives and forces LF endings in user data", () => {
    const { instance } = modules({
      ...nodeProps,
      userData: '#!/bin/bash\r\necho "${HOME} %{literal}"\r\n',
    });

    assert.equal(instance.user_data, '#!/bin/bash\necho "$${HOME} %%{literal}"\n');
  });

  it("accepts a name at the IAM role prefix limit", () => {
    const name = "a".repeat(MAX_NAME_LENGTH);

    assert.equal(MAX_NAME_LENGTH, 38);
    assert.equal(modules({ ...nodeProps, name }).instance.name, name);
    assert.equal(modules({ ...nodeProps, name: "a" }).instance.name, "a");
  });

  it("accepts every IAM role name character", () => {
    assert.equal(
      modules({ ...nodeProps, name: "Az09+=,.@_-" }).instance.name,
      "Az09+=,.@_-",
    );
  });

  const badNames: [string, string, RegExp][] = [
    ["longer than 38 characters", "a".repeat(39), /\(39 characters\): it must be 1 to 38 characters.*IAM/],
    ["empty", "", /Invalid name "" \(0 characters\): it must be 1 to 38 characters/],
    ["with a space", "hello world", /Invalid name "hello world": only the IAM role name characters/],
    ["with a slash", "hello/world", /only the IAM role name characters/],
    ["with a non-ASCII letter", "héllo", /only the IAM role name characters/],
  ];

  for (const [label, name, message] of badNames) {
    it(`rejects a name ${label}`, () => {
      assert.throws(() => build({ ...nodeProps, name }), message);
    });
  }

  it("skips name validation for a token", () => {
    const stack = newStack();
    const name = new TerraformVariable(stack, "name", { type: "string" }).stringValue;
    new Ec2AppHost(stack, "host", { ...nodeProps, name });
    const tf: Json = JSON.parse(Testing.synth(stack));

    assert.equal(Token.isUnresolved(name), true);
    assert.equal(single(tf.module, "vpc").config.name, "${var.name}");
    assert.equal(single(tf.module, "ec2-instance").config.name, "${var.name}");
  });

  for (const appPort of [0, 65536, 80.5]) {
    it(`rejects the port ${appPort}`, () => {
      assert.throws(() => build({ ...nodeProps, appPort }), /Invalid appPort/);
    });
  }

  it("accepts user data at the EC2 limit", () => {
    const userData = "x".repeat(MAX_USER_DATA_BYTES);

    assert.equal(modules({ ...nodeProps, userData }).instance.user_data, userData);
  });

  it("rejects user data over the EC2 limit", () => {
    assert.throws(
      () => build({ ...nodeProps, userData: "x".repeat(MAX_USER_DATA_BYTES + 1) }),
      /User data is 16385 bytes; EC2 accepts at most 16384 bytes/,
    );
  });

  it("measures user data after converting CRLF to LF", () => {
    const userData = "x\r\n".repeat(MAX_USER_DATA_BYTES / 2);

    assert.doesNotThrow(() => build({ ...nodeProps, userData }));
  });

  it("skips the size check for token user data", () => {
    const stack = newStack();
    const userData = new TerraformVariable(stack, "script", { type: "string" }).stringValue;

    assert.equal(Token.isUnresolved(userData), true);
    assert.doesNotThrow(() => new Ec2AppHost(stack, "host", { ...nodeProps, userData }));
  });
});
