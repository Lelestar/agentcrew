import { spawn, spawnSync } from "node:child_process";

export interface ExecResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

/** Kills a process and its children on every OS. */
function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    /* already gone */
  }
}

/**
 * Runs a shell command (string form, so it works with npm scripts, pipes, .cmd shims on Windows…)
 * and returns combined stdout+stderr.
 */
export function execShell(command: string, opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: opts.cwd,
      shell: true,
      env: { ...process.env, ...opts.env },
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let output = "";
    let timedOut = false;
    const onData = (d: Buffer) => {
      output += d.toString("utf8");
      if (output.length > 2_000_000) output = output.slice(-1_000_000);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, opts.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, output: output + String(err), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

const quoteArg = (a: string) => (/^[\w./:=@+-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);

/**
 * Synchronous helper for quick probes (git, claude --version…). Never throws.
 * On Windows the command goes through the shell so .cmd shims (npm-installed CLIs) resolve.
 */
export function probe(command: string, args: string[], cwd?: string): { ok: boolean; stdout: string; stderr: string } {
  const opts = { cwd, encoding: "utf8" as const, windowsHide: true, timeout: 30_000 };
  const r =
    process.platform === "win32"
      ? spawnSync([command, ...args].map(quoteArg).join(" "), { ...opts, shell: true })
      : spawnSync(command, args, opts);
  return { ok: r.status === 0, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

export function tailLines(text: string, n: number): string {
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  return lines.slice(-n).join("\n");
}
