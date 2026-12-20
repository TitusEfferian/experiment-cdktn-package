import { Construct } from "constructs";
import { Fn, TerraformOutput, Token } from "cdktn";
import { DataAwsAvailabilityZones } from "@cdktn/provider-aws/lib/data-aws-availability-zones";
import { Vpc } from "./gen/modules/terraform-aws-modules/aws/vpc";
import { Ec2Instance } from "./gen/modules/terraform-aws-modules/aws/ec2-instance";
import {
  assertPort,
  assertUserDataSize,
  escapeTerraformTemplate,
  toLf,
} from "./user-data";

export const DEFAULT_INSTANCE_TYPE = "t4g.micro";

export const DEFAULT_AMI_SSM_PARAMETER =
  "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64";

export const DEFAULT_INGRESS_CIDRS: readonly string[] = ["0.0.0.0/0"];

export const DEFAULT_INGRESS_DESCRIPTION = "Hello World API from anywhere";

/** The instance module appends a 26-character suffix to the IAM role name prefix (limit 64). */
export const MAX_NAME_LENGTH = 38;

export type CpuCredits = "standard" | "unlimited";

export interface Ec2AppHostProps {
  /**
   * Name of the VPC, instance, security group and IAM role prefix.
   * At most 38 characters from `[A-Za-z0-9+=,.@_-]`.
   */
  readonly name: string;
  /** TCP port opened in the security group and used in the `url` output. */
  readonly appPort: number;
  /**
   * Rendered first-boot script, unescaped. The construct forces LF endings
   * and escapes Terraform template sequences. Changing it replaces the instance.
   */
  readonly userData: string;
  /** Credit mode of the burstable instance. Default `standard`. */
  readonly cpuCredits?: CpuCredits;
  /** Default `t4g.micro`. */
  readonly instanceType?: string;
  /** SSM parameter holding the AMI id. Default: latest Amazon Linux 2023 arm64. */
  readonly amiSsmParameter?: string;
  /** Sources allowed to reach `appPort`, one rule per CIDR (IPv4 or IPv6). Default `["0.0.0.0/0"]`. */
  readonly ingressCidrs?: string[];
  /** Description of the ingress rules. Default `Hello World API from anywhere`. */
  readonly ingressDescription?: string;
  /**
   * Passed to the instance module (module default: false). Without it, a new
   * Amazon Linux AMI behind the SSM parameter replaces the instance on the
   * next apply. Toggling it on an existing deployment also replaces the instance.
   */
  readonly ignoreAmiChanges?: boolean;
  /** Sets `encrypted` on the root volume. Left unset by default (account default applies). */
  readonly rootVolumeEncrypted?: boolean;
  /**
   * Create the `instance_id`, `public_ip`, `public_dns` and `url` stack
   * outputs. Default true; turn off when a stack holds more than one host.
   */
  readonly createOutputs?: boolean;
}

/**
 * One small public EC2 instance in its own VPC that runs an app from user
 * data: one public subnet, a security group open on the app port only, and
 * SSM Session Manager instead of SSH. Add it to a stack that already has an
 * AWS provider.
 */
export class Ec2AppHost extends Construct {
  public readonly vpc: Vpc;
  public readonly instance: Ec2Instance;
  public readonly instanceId: string;
  public readonly publicIp: string;
  public readonly publicDns: string;
  public readonly url: string;

  constructor(scope: Construct, id: string, props: Ec2AppHostProps) {
    super(scope, id);

    validateName(props.name);
    assertPort(props.appPort);

    const userData = toLf(props.userData);
    if (!Token.isUnresolved(userData)) {
      assertUserDataSize(userData);
    }

    const azs = new DataAwsAvailabilityZones(this, "azs", {
      state: "available",
      filter: [{ name: "opt-in-status", values: ["opt-in-not-required"] }],
    });

    this.vpc = new Vpc(this, "vpc", {
      name: props.name,
      cidr: "10.0.0.0/16",
      azs: [Fn.element(azs.names, 0)],
      publicSubnets: ["10.0.1.0/24"],
      mapPublicIpOnLaunch: true,
      enableDnsHostnames: true,
      enableDnsSupport: true,
    });

    this.instance = new Ec2Instance(this, "instance", {
      name: props.name,
      instanceType: props.instanceType ?? DEFAULT_INSTANCE_TYPE,
      amiSsmParameter: props.amiSsmParameter ?? DEFAULT_AMI_SSM_PARAMETER,
      ignoreAmiChanges: props.ignoreAmiChanges,
      subnetId: Fn.element(Token.asList(this.vpc.publicSubnetsOutput), 0),
      associatePublicIpAddress: true,
      cpuCredits: props.cpuCredits ?? "standard",
      rootBlockDevice:
        props.rootVolumeEncrypted === undefined
          ? undefined
          : { encrypted: props.rootVolumeEncrypted },

      userData: escapeTerraformTemplate(userData),
      userDataReplaceOnChange: true,

      securityGroupVpcId: this.vpc.vpcIdOutput,
      securityGroupIngressRules: ingressRules(
        props.ingressCidrs ?? DEFAULT_INGRESS_CIDRS,
        props.ingressDescription ?? DEFAULT_INGRESS_DESCRIPTION,
        props.appPort,
      ),

      createIamInstanceProfile: true,
      iamRolePolicies: {
        SSM: "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
      },

      dependsOn: [this.vpc],
    });

    this.instanceId = this.instance.idOutput;
    this.publicIp = this.instance.publicIpOutput;
    this.publicDns = this.instance.publicDnsOutput;
    this.url = `http://${this.publicIp}:${props.appPort}/`;

    if (props.createOutputs ?? true) {
      this.output(
        "instance_id",
        this.instanceId,
        "EC2 instance ID (use it with `aws ssm start-session`)",
      );
      this.output(
        "public_ip",
        this.publicIp,
        "Public IPv4 address (changes when the instance is stopped and started)",
      );
      this.output("public_dns", this.publicDns, "Public DNS name of the instance");
      this.output("url", this.url, "URL of the hello-world API");
    }
  }

  private output(name: string, value: string, description: string): void {
    new TerraformOutput(this, name, { value, description }).overrideLogicalId(name);
  }
}

function validateName(name: string): void {
  if (Token.isUnresolved(name)) {
    return;
  }
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
    throw new Error(
      `Invalid name "${name}" (${name.length} characters): it must be 1 to ${MAX_NAME_LENGTH} characters, ` +
        "because the instance module uses it as an IAM role name prefix and adds a 26-character suffix (IAM limit: 64).",
    );
  }
  if (!/^[A-Za-z0-9+=,.@_-]+$/.test(name)) {
    throw new Error(
      `Invalid name "${name}": only the IAM role name characters A-Z a-z 0-9 + = , . @ _ - are allowed.`,
    );
  }
}

function ingressRules(
  cidrs: readonly string[],
  description: string,
  port: number,
): Record<string, Record<string, string | number>> {
  const rules: Record<string, Record<string, string | number>> = {};
  cidrs.forEach((cidr, index) => {
    rules[index === 0 ? "api" : `api_${index + 1}`] = {
      description,
      ip_protocol: "tcp",
      from_port: port,
      to_port: port,
      [cidr.includes(":") ? "cidr_ipv6" : "cidr_ipv4"]: cidr,
    };
  });
  return rules;
}
