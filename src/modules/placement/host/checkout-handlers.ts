import type { ExperimentalHostRpcHandlers } from "@get-bb/plugin-sdk";
import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { repoFromRemote } from "../../activity/index";
import { hostContract } from "../../../contracts/host";

const exec = promisify(execFile);

export const checkoutHandlers: Pick<
  ExperimentalHostRpcHandlers<typeof hostContract>,
  "inspect" | "scan"
> = {
  inspect: async ({ path: target, repo }, ctx) => {
    try {
      const canonical = await realpath(target);
      if (!(await stat(canonical)).isDirectory()) throw Error();
      const opts = { timeout: 5000, maxBuffer: 8192, signal: ctx.signal };
      const top = await exec(
        "git",
        ["-C", canonical, "rev-parse", "--show-toplevel"],
        opts,
      );
      if ((await realpath(top.stdout.trim())) !== canonical) throw Error();
      const origin = await exec(
        "git",
        ["-C", canonical, "config", "--get", "remote.origin.url"],
        opts,
      );
      if (repoFromRemote(origin.stdout)?.toLowerCase() !== repo.toLowerCase())
        throw Error();
      return { path: canonical };
    } catch {
      throw Error("checkoutInvalid");
    }
  },
  scan: async ({ root }, ctx) => {
    const canonical = await realpath(root);
    const map: Record<string, string> = {};
    const entries = await readdir(canonical, { withFileTypes: true });
    if (entries.length > 1000) throw Error("Scan root too large");
    for (const entry of entries) {
      ctx.signal.throwIfAborted();
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const directory = path.join(canonical, entry.name);
      try {
        const { stdout } = await exec(
          "git",
          ["-C", directory, "config", "--get", "remote.origin.url"],
          { timeout: 5000, maxBuffer: 8192, signal: ctx.signal },
        );
        const repo = repoFromRemote(stdout);
        if (repo && (!map[repo] || entry.name === repo.split("/")[1]))
          map[repo] = directory;
      } catch {}
    }
    return map;
  },
};
