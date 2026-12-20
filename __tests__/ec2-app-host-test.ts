import "cdktn/lib/testing/adapters/jest";
import { Construct } from "constructs";
import { TerraformOutput, TerraformStack, Testing } from "cdktn";
import { AwsProvider } from "@cdktn/provider-aws/lib/provider";
import {
  Ec2AppHost,
  Ec2AppHostProps,
  MAX_USER_DATA_BYTES,
  buildUserDataScript,
} from "../src";
import {
  APP_PORT,
  GO_NAME,
  NODE_NAME,
  goUserData,
  nodeUserData,
} from "./fixtures";

class TestStack extends TerraformStack {
  public readonly host: Ec2AppHost;

  constructor(scope: Construct, id: string, props: Ec2AppHostProps) {
    super(scope, id);
    new AwsProvider(this, "aws", { region: "ap-northeast-1" });
    this.host = new Ec2AppHost(this, "host", props);
  }
}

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

const synth = (props: Ec2AppHostProps = nodeProps) =>
  JSON.parse(Testing.synth(new TestStack(Testing.app(), "test", props)));

const single = (group: Record<string, any>, kind: string) => {
  const entries = Object.entries(group).filter(([, value]) =>
    String(value.source).endsWith(`/${kind}/aws`),
  );
  expect(entries).toHaveLength(1);
  return { key: entries[0][0], config: entries[0][1] };
};

const modules = (props?: Ec2AppHostProps) => {
  const tf = synth(props);
  const vpc = single(tf.module, "vpc");
  const instance = single(tf.module, "ec2-instance");
  return { tf, vpcKey: vpc.key, vpc: vpc.config, instance: instance.config };
};

describe("Ec2AppHost", () => {
  it("pins both terraform-aws-modules", () => {
    const { tf, vpc, instance } = modules();

    expect(Object.keys(tf.module)).toHaveLength(2);
    expect(vpc).toMatchObject({
      source: "terraform-aws-modules/vpc/aws",
      version: "6.9.0",
      name: "hello-world",
      cidr: "10.0.0.0/16",
      public_subnets: ["10.0.1.0/24"],
      map_public_ip_on_launch: true,
      enable_dns_hostnames: true,
      enable_dns_support: true,
    });
    expect(vpc.azs).toHaveLength(1);
    expect(vpc.azs[0]).toMatch(/^\$\{element\(data\.aws_availability_zones\..+\.names, 0\)\}$/);
    expect(instance).toMatchObject({
      source: "terraform-aws-modules/ec2-instance/aws",
      version: "6.4.1",
      name: "hello-world",
      instance_type: "t4g.micro",
      associate_public_ip_address: true,
      user_data_replace_on_change: true,
      create_iam_instance_profile: true,
      iam_role_policies: {
        SSM: "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
      },
    });
    expect(instance.key_name).toBeUndefined();
  });

  it("wires the instance into the VPC's public subnet and security group", () => {
    const { vpcKey, instance } = modules();

    expect(instance.subnet_id).toBe(
      `\${element(module.${vpcKey}.public_subnets, 0)}`,
    );
    expect(instance.security_group_vpc_id).toBe(`\${module.${vpcKey}.vpc_id}`);
  });

  it("uses an arm64 AMI for the Graviton instance type", () => {
    expect(modules().instance.ami_ssm_parameter).toBe(
      "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64",
    );
  });

  it("opens only the API port to the internet", () => {
    expect(modules().instance.security_group_ingress_rules).toEqual({
      api: {
        description: "Hello World API from anywhere",
        ip_protocol: "tcp",
        from_port: APP_PORT,
        to_port: APP_PORT,
        cidr_ipv4: "0.0.0.0/0",
      },
    });
  });

  it("keeps the originals' behaviour for everything optional", () => {
    const { instance } = modules();

    expect(instance.cpu_credits).toBe("standard");
    expect(instance).not.toHaveProperty("ignore_ami_changes");
    expect(instance).not.toHaveProperty("root_block_device");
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

    expect(vpc.name).toBe("api");
    expect(instance).toMatchObject({
      name: "api",
      cpu_credits: "unlimited",
      instance_type: "t4g.small",
      ami_ssm_parameter: "/custom/ami",
      ignore_ami_changes: true,
      root_block_device: { encrypted: true },
    });
    expect(instance.security_group_ingress_rules).toEqual({
      api: { ...rule, cidr_ipv4: "203.0.113.0/24" },
      api_2: { ...rule, cidr_ipv4: "198.51.100.7/32" },
      api_3: { ...rule, cidr_ipv6: "2001:db8::/32" },
    });
  });

  it("mirrors the Go consumer", () => {
    const { vpc, instance } = modules(goProps);

    expect(vpc.name).toBe("hello-world-go");
    expect(instance.name).toBe("hello-world-go");
    expect(instance.cpu_credits).toBe("unlimited");
    expect(instance.user_data.replace(/\$\$\{/g, "${")).toBe(goProps.userData);
  });

  it("makes the instance wait for the whole VPC module", () => {
    const { vpcKey, instance } = modules();

    expect(instance.depends_on).toEqual([`module.${vpcKey}`]);
  });

  it("only looks up availability zones that need no opt-in", () => {
    const zones = Object.values<any>(synth().data.aws_availability_zones);

    expect(zones).toHaveLength(1);
    expect(zones[0]).toMatchObject({
      state: "available",
      filter: [{ name: "opt-in-status", values: ["opt-in-not-required"] }],
    });
  });

  it("exposes the instance id, address and URL as outputs", () => {
    const { tf, instance } = modules();
    const key = single(tf.module, "ec2-instance").key;

    expect(instance).toBeDefined();
    expect(Object.keys(tf.output).sort()).toEqual([
      "instance_id",
      "public_dns",
      "public_ip",
      "url",
    ]);
    expect(tf.output).toMatchObject({
      instance_id: {
        value: `\${module.${key}.id}`,
        description: "EC2 instance ID (use it with `aws ssm start-session`)",
      },
      public_ip: {
        value: `\${module.${key}.public_ip}`,
        description:
          "Public IPv4 address (changes when the instance is stopped and started)",
      },
      public_dns: {
        value: `\${module.${key}.public_dns}`,
        description: "Public DNS name of the instance",
      },
      url: {
        value: `http://\${module.${key}.public_ip}:${APP_PORT}/`,
        description: "URL of the hello-world API",
      },
    });
  });

  it("can leave the outputs to the consumer", () => {
    const withoutOutputs = synth({ ...nodeProps, createOutputs: false });

    expect(withoutOutputs.output).toBeUndefined();

    const stack = new TestStack(Testing.app(), "test", {
      ...nodeProps,
      createOutputs: false,
    });
    new TerraformOutput(stack, "id", { value: stack.host.instanceId });
    new TerraformOutput(stack, "ip", { value: stack.host.publicIp });
    new TerraformOutput(stack, "dns", { value: stack.host.publicDns });
    new TerraformOutput(stack, "link", { value: stack.host.url });
    const tf = JSON.parse(Testing.synth(stack));
    const key = single(tf.module, "ec2-instance").key;

    expect(tf.output).toEqual({
      id: { value: `\${module.${key}.id}` },
      ip: { value: `\${module.${key}.public_ip}` },
      dns: { value: `\${module.${key}.public_dns}` },
      link: { value: `http://\${module.${key}.public_ip}:${APP_PORT}/` },
    });
  });

  it("does not create a provider or a backend of its own", () => {
    const scope = JSON.parse(
      Testing.synthScope((stack) => {
        new Ec2AppHost(stack, "host", nodeProps);
      }),
    );

    expect(scope.provider).toBeUndefined();
    expect(scope.terraform?.backend).toBeUndefined();
    expect(scope.resource).toBeUndefined();
  });

  it("escapes bash ${...} so Terraform does not interpolate the script", () => {
    const userData: string = modules().instance.user_data;

    expect(userData).toContain("$${APP_DIR}");
    expect(userData).not.toMatch(/(^|[^$])\$\{/);
    expect(userData).not.toContain("\\n");
    expect(userData).not.toContain('\\"');
    expect(userData.replace(/\$\$\{/g, "${")).toBe(nodeProps.userData);
  });

  it("escapes template directives and forces LF endings in user data", () => {
    const { instance } = modules({
      ...nodeProps,
      userData: '#!/bin/bash\r\necho "${HOME} %{literal}"\r\n',
    });

    expect(instance.user_data).toBe('#!/bin/bash\necho "$${HOME} %%{literal}"\n');
  });

  it("accepts a name at the IAM role prefix limit", () => {
    const name = "a".repeat(38);

    expect(modules({ ...nodeProps, name }).instance.name).toBe(name);
    expect(
      modules({ ...nodeProps, name: "Az09+=,.@_-" }).instance.name,
    ).toBe("Az09+=,.@_-");
  });

  it.each([
    ["longer than 38 characters", "a".repeat(39), /39 characters.*1 to 38 characters.*IAM/],
    ["empty", "", /1 to 38 characters/],
    ["with a space", "hello world", /only the IAM role name characters/],
    ["with a slash", "hello/world", /only the IAM role name characters/],
    ["with a non-ASCII letter", "héllo", /only the IAM role name characters/],
  ])("rejects a name %s", (_, name, message) => {
    expect(
      () => new TestStack(Testing.app(), "test", { ...nodeProps, name }),
    ).toThrow(message);
  });

  it("rejects an invalid port", () => {
    expect(
      () => new TestStack(Testing.app(), "test", { ...nodeProps, appPort: 0 }),
    ).toThrow(/Invalid appPort/);
  });

  it("rejects user data over the EC2 limit", () => {
    expect(
      () =>
        new TestStack(Testing.app(), "test", {
          ...nodeProps,
          userData: "x".repeat(MAX_USER_DATA_BYTES + 1),
        }),
    ).toThrow(/EC2 accepts at most 16384 bytes/);
  });
});
