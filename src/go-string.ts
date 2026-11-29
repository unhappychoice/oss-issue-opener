import { isUtf8 } from 'node:buffer';

export const decodeGoString = (value: string): string | undefined => {
  const tokens = value.match(/[^\\]+|\\(?:[0-7]{3}|x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)?/g) ?? [];
  const chunks = tokens.map(decodeToken);
  if (chunks.some((chunk) => chunk === undefined)) return undefined;
  const bytes = Buffer.concat(chunks.filter((chunk) => chunk !== undefined));
  return isUtf8(bytes) ? bytes.toString('utf8') : undefined;
};

const simpleEscapes = new Map(Object.entries({
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"',
}));

const decodeToken = (token: string): Buffer | undefined => {
  if (!token.startsWith('\\')) return Buffer.from(token);
  const escape = token.slice(1);
  const simple = simpleEscapes.get(escape);
  if (simple !== undefined) return Buffer.from(simple);
  if (escape.length === 3 && escape.startsWith('x')) return Buffer.from(escape.slice(1), 'hex');
  if (/^[0-3][0-7]{2}$/.test(escape)) return Buffer.from([Number.parseInt(escape, 8)]);
  if (escape.length !== 5 && escape.length !== 9) return undefined;
  const point = Number.parseInt(escape.slice(1), 16);
  if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return undefined;
  return Buffer.from(String.fromCodePoint(point));
};
