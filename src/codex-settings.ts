import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse, type TomlTable } from "smol-toml";
import { errorCode, RoamrError } from "./context.js";

export interface CodexField {
  key: "model" | "cli_auth_credentials_store";
  before: string | null;
  after: string;
}

export interface CodexSettings {
  created: boolean;
  fields: CodexField[];
}

export const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function validCodexSettings(value: unknown): value is CodexSettings {
  if (typeof value !== "object" || !value || !("created" in value) || typeof value.created !== "boolean"
    || !("fields" in value) || !Array.isArray(value.fields) || !value.fields.length || value.fields.length > 2) return false;
  const keys = new Set<string>();
  for (const field of value.fields as unknown[]) {
    if (typeof field !== "object" || !field || Object.keys(field).length !== 3 || !("key" in field) || !("before" in field) || !("after" in field)) return false;
    if (field.key === "model") {
      if (typeof field.after !== "string" || !modelPattern.test(field.after) ||
        !(field.before === null || (typeof field.before === "string" && modelPattern.test(field.before)))) return false;
    } else if (field.key !== "cli_auth_credentials_store" || field.before !== null || field.after !== "file") return false;
    if ((value.created && field.before !== null) || field.before === field.after || keys.has(field.key)) return false;
    keys.add(field.key);
  }
  return true;
}

export function readCodexFile(path: string): { text: string | null; mode: number } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { text: null, mode: 0o600 };
    if (errorCode(error) === "ELOOP") throw new RoamrError(`refusing a linked Codex configuration at ${path}`);
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new RoamrError(`expected an independent regular Codex configuration at ${path}`);
    return { text: readFileSync(fd, "utf8"), mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

export function parseConfig(text: string | null, path: string): TomlTable {
  try {
    return parse(text ?? "", { integersAsBigInt: "asNeeded" });
  } catch {
    throw new RoamrError(`invalid TOML in ${path}; correct the configuration before changing its settings`);
  }
}

function editField(text: string, config: TomlTable, key: CodexField["key"], value: string | null, path: string): string {
  if (!Object.hasOwn(config, key)) {
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    return `${key} = "${value}"${newline}${text}`;
  }
  const expected = { ...config };
  if (value === null) delete expected[key];
  else expected[key] = value;
  // Check candidate edits against the parsed document to distinguish top-level keys from table or multiline-string content.
  const assignment = new RegExp(`^([ \\t]*(?:${key}|"${key}"|'${key}')[ \\t]*=[ \\t]*)(["'])([^"'\\r\\n]*)\\2([ \\t]*(?:#[^\\r\\n]*)?)(\\r?\\n|$)`, "gm");
  for (const match of text.matchAll(assignment)) {
    const [, prefix = "", quote = "", , comment = "", newline = ""] = match;
    const replacement = value === null
      ? (comment.trimStart() ? comment + newline : "")
      : prefix + quote + value + quote + comment + newline;
    const edited = text.slice(0, match.index) + replacement + text.slice(match.index + match[0].length);
    if (isDeepStrictEqual({ ...parseConfig(edited, path) }, expected)) return edited;
  }
  throw new RoamrError(`cannot update the top-level ${key} in ${path} without changing other TOML`);
}

export function editCodexSettings(text: string | null, settings: CodexSettings, path: string, undo = false): string | null {
  if (!validCodexSettings(settings)) throw new RoamrError(`invalid Codex settings change for ${path}`);
  if (!undo && settings.created !== (text === null)) throw new RoamrError(`${path} was created or deleted after preview`);
  if (undo && text === null) {
    if (settings.created) return null;
    throw new RoamrError(`the original Codex configuration ${path} was removed`);
  }
  const bom = text?.startsWith("\uFEFF") ? "\uFEFF" : "";
  let edited = text?.slice(bom.length) ?? "";
  for (const field of settings.fields) {
    const config = parseConfig(edited, path);
    const expected = undo ? field.after : field.before;
    const target = undo ? field.before : field.after;
    const current = Object.hasOwn(config, field.key) ? config[field.key] : null;
    if (undo && current === target) continue;
    if (current !== expected) throw new RoamrError(`top-level ${field.key} in ${path} changed; review the field before retrying`);
    edited = editField(edited, config, field.key, target, path);
  }
  const result = bom + edited;
  return undo && settings.created && result === "" ? null : result;
}
