import { BN, BorshCoder } from "@anchor-lang/core";
import type { Idl } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import type { Buffer } from "buffer";
import { idl } from "./generated-idl.ts";
import { I64_MAX, I64_MIN, U64_MAX, inRange, uint } from "./integers.ts";

export type SorsIdl = typeof idl;
export const SORS_PROGRAM_ID = new PublicKey(idl.address);

export function getSorsIdl(): Idl {
  // Anchor's coder declares mutable IDL arrays; give it a fresh copy.
  return structuredClone(idl) as unknown as Idl;
}

export const coder = new BorshCoder(getSorsIdl());

type Instruction = SorsIdl["instructions"][number];
export type InstructionName = Instruction["name"];
export type InstructionOf<Name extends InstructionName> = Extract<Instruction, { name: Name }>;

type WideInt = "u64" | "i64" | "u128" | "i128";
type SmallInt = "u8" | "u16" | "u32";
type TypeDef = SorsIdl["types"][number];
type Field = { readonly name: string; readonly type: unknown };

type EnumName<Name> = Extract<TypeDef, { name: Name }>["type"] extends {
  variants: readonly { name: infer Variant }[];
} ? Variant : never;

type Value<Type> =
  Type extends WideInt ? bigint :
  Type extends SmallInt ? number :
  Type extends "string" ? string :
  Type extends "bool" ? boolean :
  Type extends "pubkey" ? PublicKey :
  Type extends { array: readonly ["u8", 32] } ? Uint8Array :
  Type extends { array: readonly [infer Item, number] } ? readonly Value<Item>[] :
  Type extends { vec: infer Item } ? readonly Value<Item>[] :
  Type extends { option: infer Item } ? Value<Item> | null :
  Type extends { defined: { name: infer Name } } ? EnumName<Name> : never;

type Fields<F extends Field> = { readonly [P in F as P["name"]]: Value<P["type"]> };

export type InstructionArgs<Name extends InstructionName> = Fields<InstructionOf<Name>["args"][number]>;

export type AccountName = SorsIdl["accounts"][number]["name"];
type StructFields<Type> = Type extends { type: { fields: readonly (infer F extends Field)[] } } ? Fields<F> : never;

export type AccountFields<Name extends AccountName> = StructFields<Extract<TypeDef, { name: Name }>>;

function encodeValue(type: unknown, value: unknown, field: string): unknown {
  if (type === "u64" || type === "i64") {
    if (typeof value !== "bigint" ||
        !inRange(value, type === "u64" ? 0n : I64_MIN, type === "u64" ? U64_MAX : I64_MAX)) {
      throw new RangeError(field);
    }
    return new BN(value.toString());
  }
  if (type === "u8" || type === "u16" || type === "u32") {
    if (typeof value !== "number") throw new RangeError(field);
    return uint(value, type === "u8" ? 255 : type === "u16" ? 65535 : 0xffffffff, field);
  }
  if (type === "string" && typeof value === "string") return value;
  if (typeof type === "object" && type !== null) {
    if ("array" in type && Array.isArray(type.array)) {
      const [item, length] = type.array;
      if (!(value instanceof Uint8Array) || value.length !== length) throw new RangeError(field);
      return Array.from(value, byte => encodeValue(item, byte, field));
    }
    if ("vec" in type && Array.isArray(value)) {
      return Array.from(value, item => encodeValue(type.vec, item, field));
    }
  }
  throw new TypeError(field);
}

export function encodeArgs<Name extends InstructionName>(
  spec: InstructionOf<Name>, args: InstructionArgs<Name>,
): Record<string, unknown> {
  const fields: Readonly<Record<string, unknown>> = args;
  return Object.fromEntries(spec.args.map(({ name, type }) => [name, encodeValue(type, fields[name], name)]));
}

function decodeValue(type: unknown, value: unknown): unknown {
  if (type === "u64" || type === "i64") {
    if (!BN.isBN(value)) throw new TypeError("Invalid wide integer");
    return BigInt((value as { toString(): string }).toString());
  }
  if (typeof type === "object" && type !== null) {
    if ("option" in type) return value === null ? null : decodeValue(type.option, value);
    if ("array" in type && Array.isArray(type.array) && Array.isArray(value)) {
      const [item, length] = type.array;
      if (item === "u8" && length === 32) return Uint8Array.from(value);
      return value.map(v => decodeValue(item, v));
    }
    if ("defined" in type && typeof value === "object" && value !== null) {
      const variants = Object.keys(value);
      if (variants.length === 1) return variants[0];
    }
    throw new TypeError("Invalid account field");
  }
  return value;
}

export function decodeFields<Name extends AccountName>(name: Name, data: Buffer): AccountFields<Name> {
  const spec = idl.types.find(t => t.name === name);
  if (spec?.type.kind !== "struct") throw new TypeError("Invalid account type");
  const fields: Record<string, unknown> = coder.accounts.decode(name, data);
  return Object.fromEntries(spec.type.fields.map(f => [f.name, decodeValue(f.type, fields[f.name])])) as AccountFields<Name>;
}
