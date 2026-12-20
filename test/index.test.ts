import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as api from "../src";
import * as host from "../src/ec2-app-host";
import * as userData from "../src/user-data";

const expectedTypes: Record<string, string> = {
  APP_DIR: "string",
  DEFAULT_AMI_SSM_PARAMETER: "string",
  DEFAULT_INGRESS_CIDRS: "object",
  DEFAULT_INGRESS_DESCRIPTION: "string",
  DEFAULT_INSTANCE_TYPE: "string",
  DEFAULT_SERVICE_NAME: "string",
  Ec2AppHost: "function",
  MAX_NAME_LENGTH: "number",
  MAX_USER_DATA_BYTES: "number",
  assertUserDataSize: "function",
  buildUserDataScript: "function",
  escapeTerraformTemplate: "function",
  renderTemplate: "function",
};

describe("index", () => {
  it("exports exactly the public API", () => {
    assert.deepEqual(Object.keys(api).sort(), Object.keys(expectedTypes).sort());
  });

  it("exports every name with the expected type", () => {
    const exported: Record<string, unknown> = api;
    for (const [name, type] of Object.entries(expectedTypes)) {
      assert.equal(typeof exported[name], type, name);
    }
    assert.ok(Array.isArray(api.DEFAULT_INGRESS_CIDRS));
  });

  it("re-exports the implementations unchanged", () => {
    const exported: Record<string, unknown> = api;
    const sources: Record<string, unknown> = { ...userData, ...host };
    for (const name of Object.keys(expectedTypes)) {
      assert.equal(exported[name], sources[name], name);
    }
  });

  it("keeps the internal helpers out of the public API", () => {
    assert.equal("toLf" in api, false);
    assert.equal("assertPort" in api, false);
  });

  it("exposes the documented constant values", () => {
    assert.equal(api.APP_DIR, "/opt/app");
    assert.equal(api.DEFAULT_SERVICE_NAME, "hello-world");
    assert.equal(api.MAX_USER_DATA_BYTES, 16384);
    assert.equal(api.MAX_NAME_LENGTH, 38);
    assert.equal(api.DEFAULT_INSTANCE_TYPE, "t4g.micro");
    assert.equal(
      api.DEFAULT_AMI_SSM_PARAMETER,
      "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64",
    );
    assert.deepEqual(api.DEFAULT_INGRESS_CIDRS, ["0.0.0.0/0"]);
    assert.equal(api.DEFAULT_INGRESS_DESCRIPTION, "Hello World API from anywhere");
  });
});
