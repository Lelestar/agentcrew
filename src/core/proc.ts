import { type ChildProcess, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns, spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";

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
 * Calls `done` once when the child is finished. "close" waits for every program that holds the output open, so one
 * left in the background (a dev server) would block until it ends: those are stopped shortly after the child exits.
 */
function onFinished(child: ChildProcess, done: (code: number | null) => void): void {
  let finished = false;
  const finish = (code: number | null) => {
    if (finished) return;
    finished = true;
    clearTimeout(grace);
    done(code);
  };
  let grace: NodeJS.Timeout | undefined;
  child.on("close", finish);
  child.on("exit", (code) => {
    grace = setTimeout(() => {
      if (child.pid) killTree(child.pid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(code);
    }, 2000);
  });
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
    onFinished(child, (code) => {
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

/** Like probe, for a command line written for a shell (quotes included), as harnesses run hook commands. */
export function probeShell(commandLine: string, cwd?: string): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync(commandLine, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000, shell: true });
  return { ok: r.status === 0, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
}

export function tailLines(text: string, n: number): string {
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  return lines.slice(-n).join("\n");
}

/**
 * Finds a command on PATH like the shell would (PATHEXT on Windows). A value containing a path separator
 * is used as is (with PATHEXT tried on Windows when it has no extension). Returns undefined when not found.
 */
export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const win = process.platform === "win32";
  const exts = win ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const candidates = (base: string) => (win && !extname(base) ? exts.map((e) => base + e.toLowerCase()) : [base]);
  const isFile = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (command.includes("/") || command.includes("\\")) return candidates(command).find(isFile);
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const dir of pathVar.split(delimiter).filter(Boolean)) {
    const hit = candidates(join(dir, command)).find(isFile);
    if (hit) return hit;
  }
  return undefined;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process could not start. */
  spawnError?: string;
}

/** Quoting for cmd.exe: Windows .cmd/.bat shims, and the sandbox fallback below. */
function cmdQuote(a: string): string {
  if (/^[\w./:=@+,\\-]+$/.test(a)) return a;
  if (/["%^&|<>!]/.test(a)) throw new Error(`argument not safe to pass through cmd.exe: ${a}`);
  return `"${a}"`;
}

const cmdLine = (exe: string, args: readonly string[]) => [exe, ...args].map(cmdQuote).join(" ");

/**
 * Some Windows sandboxes (Codex's, for commands and hooks) refuse to let a process start another executable
 * directly (EPERM) but allow it through cmd.exe. Only that case falls back to the shell.
 */
const blockedOnWindows = (err: unknown) => process.platform === "win32" && ["EPERM", "EACCES"].includes((err as NodeJS.ErrnoException | undefined)?.code ?? "");

/** spawnSync without a shell, retried through cmd.exe when a Windows sandbox blocks the direct start. */
export function spawnSyncSafe(command: string, args: readonly string[], opts: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string> {
  const r = spawnSync(command, args, opts);
  return blockedOnWindows(r.error) ? spawnSync(cmdLine(command, args), { ...opts, shell: true }) : r;
}

/**
 * Runs a CLI with an argument array and text on stdin, without a shell where possible
 * (a Windows .cmd/.bat shim, or a sandbox that blocks direct starts, needs cmd.exe: arguments are then quoted and checked).
 */
export function runCli(
  executable: string,
  args: readonly string[],
  opts: { cwd: string; input: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<CliResult> {
  const start = (viaCmd: boolean): Promise<CliResult & { blocked?: boolean }> =>
    new Promise((resolve) => {
      let child: ChildProcess;
      try {
        const common = { cwd: opts.cwd, env: { ...process.env, ...opts.env }, windowsHide: true, detached: process.platform !== "win32" };
        child = viaCmd ? spawn(cmdLine(executable, args), { ...common, shell: true }) : spawn(executable, [...args], common);
      } catch (e) {
        resolve({ code: null, stdout: "", stderr: "", timedOut: false, spawnError: (e as Error).message, blocked: blockedOnWindows(e) });
        return;
      }
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
        if (stderr.length > 1_000_000) stderr = stderr.slice(-500_000);
      });
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killTree(child.pid);
      }, opts.timeoutMs);
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr, timedOut, spawnError: err.message, blocked: blockedOnWindows(err) });
      });
      onFinished(child, (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
      child.stdin?.on("error", () => {
        /* the CLI may exit before reading all of stdin */
      });
      child.stdin?.end(opts.input, "utf8");
    });

  const viaCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
  return start(viaCmd).then(({ blocked, ...r }) => (blocked && !viaCmd ? start(true).then(({ blocked: _, ...again }) => again) : r));
}

