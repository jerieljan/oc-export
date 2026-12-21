import os from "node:os";
import path from "node:path";
import { Redactor } from "@redactpii/node";

function getRuntimePaths(): { cwd: string; home: string } {
  return { cwd: process.cwd(), home: os.homedir() };
}

const redactor = new Redactor({
  rules: {
    CREDIT_CARD: true,
    EMAIL: true,
    NAME: true,
    PHONE: true,
    SSN: true,
  },
  globalReplaceWith: "[REDACTED]",
});

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPunctuationAfterPath(char: string): boolean {
  return ".,;:!?)]}'\"`".includes(char);
}

export function sanitizePathForDisplay(rawPath: string): string {
  const { cwd, home } = getRuntimePaths();
  return relativizePath(rawPath, cwd, home);
}

export function sanitizeText(text: string): string {
  if (!text) return text;
  text = sanitizePaths(text);
  text = redactor.redact(text);
  return text;
}

function sanitizePaths(text: string): string {
  const { cwd, home } = getRuntimePaths();

  // Protect http://, https://, s3:// etc. so we do not strip their path
  // segments. We intentionally leave file:// unprotected so local file paths
  // inside it are still sanitized.
  const urlRegex = /[a-z][a-z0-9+.-]*:\/\/[^\s/$.?#][^\s]*/gi;
  const urls: string[] = [];
  let protectedText = text.replace(urlRegex, (url) => {
    urls.push(url);
    return `\u0000URL_${urls.length - 1}\u0000`;
  });

  // Replace known prefixes (cwd and home) before protecting inline code spans
  // so local machine paths inside backticks (e.g. `/Users/alice/repo/src/a.ts`)
  // are still sanitized. Cwd runs first so it wins over home when nested.
  protectedText = replaceKnownPrefix(protectedText, cwd, true, cwd, home);
  protectedText = replaceKnownPrefix(protectedText, home, false, cwd, home);

  // Protect inline code spans so slash commands such as `/model` or API routes
  // such as `/api/v1/users` are not mistaken for local absolute paths.
  const codeSpanRegex = /`[^`]*`/g;
  const codeSpans: string[] = [];
  protectedText = protectedText.replace(codeSpanRegex, (span) => {
    codeSpans.push(span);
    return `\u0000CODE_${codeSpans.length - 1}\u0000`;
  });

  // Remaining absolute paths (no spaces in segments).  The negative
  // lookbehind stops us from matching "/foo" inside "./foo", "~/foo", or
  // "file:///foo".
  const absolutePathRegex =
    /([A-Za-z]:\\(?:[^\\/?*"<>|\r\n]+(?:\\[^\\/?*"<>|\r\n]+)*))|(?<![A-Za-z0-9_.~])(?!\/\/)(\/(?:[^/\s"<>|]+(?:\/[^/\s"<>|]+)*))/g;
  protectedText = protectedText.replace(
    absolutePathRegex,
    (
      match,
      winPath: string | undefined,
      unixPath: string | undefined,
      offset: number,
      string: string,
    ) => {
      const candidate = winPath ?? unixPath;
      if (!candidate || candidate.length <= 1) return match;
      const rel = relativizePath(candidate, cwd, home);
      if (rel === "." && isPunctuationAfterPath(string[offset + match.length] ?? "")) {
        return path.basename(cwd);
      }
      return rel;
    },
  );

  // Restore protected code spans and URLs.
  return protectedText
    .replace(/\u0000CODE_(\d+)\u0000/g, (_, index: string) => codeSpans[parseInt(index, 10)]!)
    .replace(/\u0000URL_(\d+)\u0000/g, (_, index: string) => urls[parseInt(index, 10)]!);
}

function replaceKnownPrefix(
  text: string,
  prefix: string,
  allowCwd: boolean,
  cwd: string,
  home: string,
): string {
  if (!prefix || prefix === path.sep) return text;
  const escaped = escapeRegex(prefix);
  const re = new RegExp(`${escaped}((?:[/\\\\][^\\n]*?)?)(?=[\\s"<>(){}\\[\\],;:!?.'\`]|$)`, "g");
  return text.replace(re, (match, pathPart: string, offset: number) => {
    const tail = text.slice(offset + match.length);
    const fullPath = prefix + pathPart;
    const normalized = path.normalize(fullPath.replace(/\\/g, "/"));
    if (!allowCwd && isUnderCwd(normalized, cwd)) return match;
    const rel = relativizePath(normalized, cwd, home);
    if (rel === "." && tail.length > 0 && isPunctuationAfterPath(tail[0]!)) {
      return path.basename(cwd);
    }
    return rel;
  });
}

function isUnderCwd(normalized: string, cwd: string): boolean {
  return normalized === cwd || normalized.startsWith(cwd + path.sep);
}

function isWithinBase(relativePath: string): boolean {
  return (
    relativePath !== ".." &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  );
}

function relativizePath(rawPath: string, cwd: string, home: string): string {
  try {
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(rawPath);
    const normalized = path.normalize(rawPath.replace(/\\/g, "/"));
    if (!path.isAbsolute(normalized) && !isWinAbs) return rawPath;

    if (isWinAbs && process.platform !== "win32") {
      return "[ABSOLUTE_PATH]";
    }

    const relToCwd = path.relative(cwd, normalized);
    if (isWithinBase(relToCwd)) {
      const rel = relToCwd.replace(/\\/g, "/");
      if (rel === "") return ".";
      return rel.startsWith(".") ? rel : `./${rel}`;
    }
    const relToHome = path.relative(home, normalized);
    if (isWithinBase(relToHome)) {
      return `~/${relToHome.replace(/\\/g, "/")}`;
    }

    // If trailing punctuation made the path look like it is not under cwd or
    // home (e.g., "/Users/.../cwd."), try again without that punctuation.
    const punctuation = /[.,;:!?)\]}`'"]+$/;
    const punctMatch = punctuation.exec(rawPath);
    if (punctMatch) {
      const trimmed = rawPath.slice(0, punctMatch.index);
      const trimmedRel = relativizePath(trimmed, cwd, home);
      if (trimmedRel !== "[ABSOLUTE_PATH]") {
        return trimmedRel === "." ? path.basename(cwd) + punctMatch[0] : trimmedRel + punctMatch[0];
      }
    }

    return "[ABSOLUTE_PATH]";
  } catch {
    return rawPath;
  }
}
