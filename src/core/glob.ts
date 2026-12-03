/**
 * Minimal glob matcher, gitignore-flavoured:
 *  - `**` any number of path segments, `*` anything but '/', `?` one char but '/'
 *  - `{a,b}` either alternative; brackets are literal, so Next.js folders like `app/[id]` work as written
 *  - a pattern without '/' also matches the basename at any depth (".env*" matches "app/.env.local")
 * Paths are forward-slash, relative to the project root.
 */
export function globToRegExp(pattern: string, flags = ""): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "/" && pattern.slice(i) === "/**") {
      re += "(?:/.*)?"; // "dir/**" also matches "dir" itself
      break;
    }
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        const followedBySlash = pattern[i + 2] === "/";
        re += followedBySlash ? "(?:.*/)?" : ".*";
        i += followedBySlash ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`, flags);
}

/** "src/*.{ts,tsx}" → ["src/*.ts", "src/*.tsx"]. Braces without a comma stay literal. */
export function expandBraces(pattern: string): string[] {
  // The innermost group first, so nested braces expand too.
  const m = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const before = pattern.slice(0, m.index);
  const after = pattern.slice(m.index + m[0].length);
  return [...new Set(m[1]!.split(",").flatMap((alt) => expandBraces(`${before}${alt}${after}`)))];
}

/** `flags` "i" ignores case, like the file systems of Windows and macOS. */
export function matchesGlob(path: string, pattern: string, flags = ""): boolean {
  const alternatives = expandBraces(pattern);
  if (alternatives.length > 1) return alternatives.some((a) => matchesGlob(path, a, flags));
  const p = path.replace(/^\.\//, "");
  if (globToRegExp(pattern, flags).test(p)) return true;
  if (!pattern.includes("/")) {
    const base = p.split("/").pop() ?? p;
    return globToRegExp(pattern, flags).test(base);
  }
  return false;
}

export function matchesAny(path: string, patterns: readonly string[], flags = ""): string | undefined {
  return patterns.find((g) => matchesGlob(path, g, flags));
}

/** The protected path a file matches, whatever its case where the file system ignores it. */
export function protectedBy(path: string, patterns: readonly string[]): string | undefined {
  return matchesAny(path, patterns, process.platform === "linux" ? "" : "i");
}
