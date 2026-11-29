// The owner's own Telegram node, deployed to their own cloud account: the
// image and the two one-click templates are checked as written (nothing is
// built or deployed in tests).

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");

describe("the own node's image", () => {
  const dockerfile = read("deploy/node/Dockerfile");

  it("builds the connector from this repository and runs it as your Telegram node, as an unprivileged user", () => {
    expect(dockerfile).toMatch(/npm ci --workspace sigil-connector --workspace @sigil\/core/);
    expect(dockerfile).toMatch(/npm run build -w sigil-connector/);
    expect(dockerfile).toMatch(/^USER sigil$/m);
    expect(dockerfile).not.toMatch(/^USER root$/m);
    expect(dockerfile).toMatch(/^CMD \["node", "connector\/dist\/index\.js", "--telegram", "--self"\]$/m);
    expect(dockerfile).toMatch(/SIGIL_MODEL_DIR=\/home\/sigil\/\.cache\/sigil/);
    for (const [, major, minor] of dockerfile.matchAll(/^FROM node:(\d+)\.(\d+)/gm)) expect(Number(major) > 22 || (Number(major) === 22 && Number(minor) >= 13)).toBe(true);
    // The key and the site are given when it starts, never baked in.
    expect(dockerfile).not.toMatch(/^(ENV|ARG) .*SIGIL_APP_KEY/m);
    expect(dockerfile).not.toMatch(/sigil_app\.[A-Za-z0-9_-]+\./);
  });

  it("keeps the connector in the build context the image is built from", () => {
    expect(read(".dockerignore").split("\n")).not.toContain("connector");
    expect(read("deploy/node/Dockerfile.dockerignore").split("\n")).not.toContain("connector");
  });
});

describe("the one-click templates", () => {
  const render = read("render.yaml");
  const ocean = read(".do/deploy.template.yaml");

  it("Render: one worker from the node's Dockerfile, asking for the app key at deploy", () => {
    expect(render).toMatch(/- type: worker\n/);
    expect(render).toMatch(/runtime: docker/);
    expect(render).toMatch(/dockerfilePath: \.\/deploy\/node\/Dockerfile/);
    expect(render).toMatch(/- key: SIGIL_APP_KEY\n\s+sync: false/);
    expect(render).toMatch(/- key: SIGIL_URL\n\s+value: https:\/\/[a-z0-9.-]+\n/);
  });

  it("DigitalOcean: one worker from the node's Dockerfile, the app key a secret asked for at deploy", () => {
    expect(ocean).toMatch(/workers:\n\s+- name: sigil-node/);
    expect(ocean).toMatch(/dockerfile_path: deploy\/node\/Dockerfile/);
    expect(ocean).toMatch(/- key: SIGIL_APP_KEY\n\s+scope: RUN_TIME\n\s+type: SECRET/);
    expect(ocean).toMatch(/- key: SIGIL_URL\n\s+scope: RUN_TIME\n\s+value: https:\/\//);
  });

  it("hold no secret value", () => {
    for (const t of [render, ocean]) {
      expect(t).not.toMatch(/SIGIL_APP_KEY\n\s+value:/);
      expect(t).not.toMatch(/sigil_app\./);
      expect(t).not.toMatch(/TELEGRAM_BOT_TOKEN|sk-ant-|sk-/);
    }
  });
});
