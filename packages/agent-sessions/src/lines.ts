import { createHash } from "node:crypto";

export type NumberedLine = Readonly<{ lineNumber: number; byteOffset: number; text: string }>;
export type JsonLine = Readonly<{
  lineNumber: number;
  byteOffset: number;
  data: Record<string, unknown>;
}>;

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
export const completeLines = (content: string): readonly NumberedLine[] => {
  const lines: NumberedLine[] = [];
  let byteOffset = 0;
  for (const [index, text] of content.split("\n").slice(0, -1).entries()) {
    lines.push({ lineNumber: index + 1, byteOffset, text });
    byteOffset += Buffer.byteLength(text) + 1;
  }
  return lines;
};

const parseObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const data: unknown = JSON.parse(text);
    return isObject(data) ? data : undefined;
  } catch {
    return undefined;
  }
};

export const parseJsonLines = (lines: readonly NumberedLine[]): readonly JsonLine[] =>
  lines.flatMap(({ lineNumber, byteOffset, text }) => {
    const data = text.trim() === "" ? undefined : parseObject(text);
    return data === undefined ? [] : [{ lineNumber, byteOffset, data }];
  });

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
