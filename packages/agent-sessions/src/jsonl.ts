import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { z } from "zod";

export type NumberedLine = Readonly<{ lineNumber: number; text: string }>;
export type JsonLine = Readonly<{ lineNumber: number; data: Record<string, unknown> }>;

const SENSITIVE_KEYS = new Set([
  "token",
  "authorization",
  "password",
  "secret",
  "accesstoken",
  "refreshtoken",
  "apikey",
  "clientsecret",
]);

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The last piece has no newline after it yet: the agent may still be writing it.
export const completeLines = (content: string): readonly NumberedLine[] =>
  content
    .split("\n")
    .slice(0, -1)
    .map((text, index) => ({ lineNumber: index + 1, text }));

// The complete lines a file gained past `offset`, numbered on from `linesBefore`, and the offset
// just past the last of them. Only the new bytes are read, so a long log costs what it grew by.
export const appendedLines = async (
  path: string,
  offset: number,
  size: number,
  linesBefore: number,
): Promise<Readonly<{ lines: readonly NumberedLine[]; offset: number }>> => {
  if (size <= offset) return { lines: [], offset };
  const handle = await open(path, "r");
  try {
    const bytes = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
    const read = bytes.subarray(0, bytesRead);
    const end = read.lastIndexOf(0x0a) + 1;
    const lines = completeLines(read.subarray(0, end).toString("utf8")).map((line) => ({
      ...line,
      lineNumber: line.lineNumber + linesBefore,
    }));
    return { lines, offset: offset + end };
  } finally {
    await handle.close();
  }
};

// A line that does not parse as a JSON object is skipped, never fatal: one bad line must not stop
// every later read.
export const parseLine = (text: string): Record<string, unknown> | undefined =>
  text.trim() === "" ? undefined : parseObject(text);

const parseObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const data: unknown = JSON.parse(text);
    return isObject(data) ? data : undefined;
  } catch {
    return undefined;
  }
};

export const parseJsonLines = (lines: readonly NumberedLine[]): readonly JsonLine[] =>
  lines.flatMap(({ lineNumber, text }) => {
    const data = text.trim() === "" ? undefined : parseObject(text);
    return data === undefined ? [] : [{ lineNumber, data }];
  });

// A cursor this version cannot read is no cursor: the log is read again from its first line.
export const parsedCursor = <T>(
  schema: z.ZodType<T>,
  cursor: string | undefined,
): T | undefined => {
  if (cursor === undefined) return undefined;
  const parsed = schema.safeParse(parseObject(cursor));
  return parsed.success ? parsed.data : undefined;
};

const normalizedKey = (key: string): string => key.toLowerCase().replaceAll(/[_-]/g, "");

// Goes by key name only: a secret inside plain text, such as a key a command printed, stays.
export const redactJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(redactJson);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_KEYS.has(normalizedKey(key)) ? "[Redacted]" : redactJson(item),
    ]),
  );
};

const uuidBytes = (uuid: string): Buffer => Buffer.from(uuid.replaceAll("-", ""), "hex");
const formatUuid = (bytes: Buffer): string => {
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const uuidV5 = (namespace: string, name: string): string => {
  const digest = createHash("sha1")
    .update(Buffer.concat([uuidBytes(namespace), Buffer.from(name, "utf8")]))
    .digest()
    .subarray(0, 16);
  const bytes = Buffer.from(digest);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return formatUuid(bytes);
};
