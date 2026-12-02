/**
 * Minimal glob matcher, gitignore-flavoured:
 *  - `**` any number of path segments, `*` anything but '/', `?` one char but '/'
 *  - a pattern without '/' also matches the basename at any depth (".env*" matches "app/.env.local")
 * Paths are forward-slash, relative to the project root.
 */
export function globToRegExp(pattern: string): RegExp {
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
  return new RegExp(`^${re}$`);
}

export function matchesGlob(path: string, pattern: string): boolean {
  const p = path.replace(/^\.\//, "");
  if (globToRegExp(pattern).test(p)) return true;
  if (!pattern.includes("/")) {
    const base = p.split("/").pop() ?? p;
    return globToRegExp(pattern).test(base);
  }
  return false;
}

export function matchesAny(path: string, patterns: readonly string[]): string | undefined {
  return patterns.find((g) => matchesGlob(path, g));
}
