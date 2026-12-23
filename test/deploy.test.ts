import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative, resolve } from "node:path";

const root = join(import.meta.dirname, "..");

type Locked = { dev?: boolean; optional?: boolean; devOptional?: boolean; dependencies?: Record<string, string> };

test("the runtime image installs what the desk runs and leaves the TypeScript compiler out", () => {
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  const build = dockerfile.slice(dockerfile.indexOf(" AS build"), dockerfile.lastIndexOf("FROM "));
  const install = /npm ci ([^&;]*)/.exec(build)?.[1] ?? "";
  const omit = new Set([...install.matchAll(/--omit=(\w+)/g)].map((m) => m[1]));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as { packages: Record<string, Locked> };
  // npm leaves out dev and optional packages when told to, and a devOptional one only when both are left out.
  const kept = (p: Locked) => !(p.dev && omit.has("dev")) && !(p.optional && omit.has("optional")) && !(p.devOptional && omit.has("dev") && omit.has("optional"));
  const installed = new Set(Object.entries(lock.packages).filter(([path, p]) => path && kept(p)).map(([path]) => path));
  assert.ok(![...installed].some((path) => path === "node_modules/typescript" || path.startsWith("node_modules/@typescript/")), `the build stage runs npm ci ${install}`);

  const resolves = (from: string, name: string) => {
    for (let dir = from; ; dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/node_modules/")))) {
      if (installed.has(`${dir ? `${dir}/` : ""}node_modules/${name}`)) return true;
      if (!dir) return false;
    }
  };
  const missing = [["", lock.packages[""]!] as const, ...Object.entries(lock.packages).filter(([path]) => installed.has(path))].flatMap(([path, p]) => Object.keys(p.dependencies ?? {}).filter((name) => !resolves(path, name)).map((name) => `${path || "the desk"} needs ${name}`));
  assert.deepEqual(missing, []);
});

test("every npm ci in the image build is tried up to three times, so a registry that drops a connection does not fail the build", () => {
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  const runs = dockerfile.split("\n").filter((line) => line.startsWith("RUN ") && line.includes("npm ci "));
  assert.equal(runs.length, 2, "the web stage and the build stage");
  for (const line of runs) assert.match(line, /^RUN for try in 1 2 3; do npm ci [^;]* && break; \[ "\$try" = 3 \] && exit 1; sleep 30; done( && npm cache clean --force)?$/, line);
});

test("every file the desk imports from outside src is in its image", () => {
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  const build = dockerfile.slice(dockerfile.indexOf(" AS build"), dockerfile.lastIndexOf("FROM "));
  const copied = [...build.matchAll(/^COPY (\S+) \.\/(\S+)$/gm)].filter((m) => m[1] === m[2]).map((m) => m[1]!);
  const kept = readFileSync(join(root, ".dockerignore"), "utf8").split("\n").filter((line) => line.startsWith("!")).map((line) => line.slice(1));
  const seen = new Set<string>();
  const queue = ["src/bin/desk.ts"];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(join(root, file), "utf8");
    for (const m of text.matchAll(/(?:from |import\()"(\.{1,2}\/[^"]+\.ts)"/g)) queue.push(relative(root, resolve(root, dirname(file), m[1]!)));
  }
  const outside = [...seen].filter((file) => !file.startsWith("src/"));
  assert.ok(outside.length > 0, "the desk imports the workroom's scrubber");
  const missing = outside.filter((file) => !copied.some((path) => file === path || file.startsWith(`${path}/`)) || !kept.some((path) => file === path || file.startsWith(`${path}/`)));
  assert.deepEqual(missing, [], "imported by the desk, and not in its image");
});

test("every path the build context lets in is in the repository", () => {
  const kept = readFileSync(join(root, ".dockerignore"), "utf8").split("\n").filter((line) => line.startsWith("!")).map((line) => line.slice(1));
  assert.deepEqual(kept.filter((path) => !existsSync(join(root, path))), []);
});

test("the registry deploy asks for confirmation on every chain that is not an anvil node", async () => {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const calls = [JSON.parse(body)].flat() as { id: number; method: string }[];
      const answers = calls.map(({ id, method }) => {
        methods.push(method);
        if (method === "eth_chainId") return { jsonrpc: "2.0", id, result: "0x2105" };
        if (method === "web3_clientVersion") return { jsonrpc: "2.0", id, result: "Geth/v1.14.0" };
        return { jsonrpc: "2.0", id, error: { code: -32601, message: "not here" } };
      });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(JSON.parse(body)) ? answers : answers[0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const run = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "ops/deploy-registry.ts"], {
      cwd: root,
      env: { PATH: process.env.PATH, DEPLOY_RPC_URL: rpc, DEPLOYER_KEY: `0x${"11".repeat(32)}` },
    });
    let stderr = "";
    run.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise<number | null>((resolve) => run.on("close", resolve));
    assert.notEqual(code, 0);
    assert.match(stderr, /Chain 8453 is not an anvil node, so the deploy spends real gas from 0x[0-9a-fA-F]{40}\. Set SHIPPED_MAINNET_GO=yes/);
    assert.deepEqual([...new Set(methods)].sort(), ["eth_chainId", "web3_clientVersion"], "nothing past the chain id and the client is asked");
  } finally {
    server.close();
  }
});
