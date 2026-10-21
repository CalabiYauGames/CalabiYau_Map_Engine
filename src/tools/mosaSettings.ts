import { MOSA_ATTRIBUTES, MOSA_CARDS } from "./mosaMetadata";

// 中文：MOSA 参数编解码——按游戏原生容器顺序互转 float32 字与数值。

// 中文：一张卡牌的等级配置：所需经验与生命/攻击加成。
export interface MosaLevelConfig {
  expRequired: number;
  bonusMaxHealth: number;
  bonusAttack: number;
}

// 中文：角色系数：按角色 ID 区分生命与攻击倍率。
export interface MosaRoleMultiplier {
  roleId: number;
  health: number;
  attack: number;
}

export interface MosaAttributeValue {
  attributeId: number;
  value: number;
}

export interface MosaCardPrice {
  cardId: number;
  price: number;
}

/** The four native setting containers, followed by any newer unknown slots. */
// 中文：四段原生设置（等级/角色/属性/价格）及尾部未知槽位。
export interface MosaSettings {
  levels: MosaLevelConfig[];
  roleMultipliers: MosaRoleMultiplier[];
  attributes: MosaAttributeValue[];
  prices: MosaCardPrice[];
  /** Unknown float32 slots kept as their exact uint32 words. */
  trailing: number[];
}

// 中文：参数不合法时抛出的错误类型。
export class MosaSettingsError extends Error {
  constructor(message: string) {
    super(`Invalid MOSA settings: ${message}`);
    this.name = "MosaSettingsError";
  }
}

const BIT_BUFFER = new ArrayBuffer(4);
const BIT_VIEW = new DataView(BIT_BUFFER);
const INT32_MIN = -0x8000_0000;
export const MOSA_INT32_MAX = 0x7fff_ffff;
export const MOSA_FLOAT32_MAX = 3.4028234663852886e38;
const UINT32_MAX = 0xffff_ffff;

/** Reinterpret an int32 as the uint32 word occupying the same four bytes. */
// 中文：int32 与 uint32 位模式互转，保留完全相同的四个字节。
export function int32ToWord(value: number): number {
  assertInt32(value, "integer bit value");
  BIT_VIEW.setInt32(0, value, true);
  return BIT_VIEW.getUint32(0, true);
}

/** Reinterpret a uint32 word's four bytes as an int32. */
export function wordToInt32(value: number): number {
  assertWord(value, "integer slot");
  BIT_VIEW.setUint32(0, value, true);
  return BIT_VIEW.getInt32(0, true);
}

/** Encode one finite number as its exact float32 uint32 word. */
// 中文：把有限数值编码为精确的 float32 位字（uint32）。
export function float32ToWord(value: number): number {
  BIT_VIEW.setFloat32(0, asFloat32(value, "float value"), true);
  return BIT_VIEW.getUint32(0, true);
}

/** Reinterpret a uint32 word as a float32 value. */
export function wordToFloat32(value: number): number {
  assertWord(value, "float slot");
  BIT_VIEW.setUint32(0, value, true);
  return BIT_VIEW.getFloat32(0, true);
}

function assertInt32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < INT32_MIN || value > MOSA_INT32_MAX) {
    throw new MosaSettingsError(`${label} must be an int32`);
  }
}

function assertWord(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new MosaSettingsError(`${label} must be a uint32 word`);
  }
}

function asFloat32(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new MosaSettingsError(`${label} must be finite`);
  }
  const encoded = Math.fround(value);
  if (!Number.isFinite(encoded)) throw new MosaSettingsError(`${label} is outside the float32 range`);
  return encoded;
}

class ParamReader {
  private offset = 0;

  constructor(private readonly params: ArrayLike<number>) {}

  count(label: string, entryWidth: number): number {
    const count = this.integer(`${label} count`);
    if (count < 0) throw new MosaSettingsError(`${label} count cannot be negative`);
    const available = this.params.length - this.offset;
    if (count > Math.floor(available / entryWidth)) {
      throw new MosaSettingsError(
        `truncated ${label}: count ${count} needs ${count * entryWidth} slots, only ${available} remain`,
      );
    }
    return count;
  }

  integer(label: string): number {
    return wordToInt32(this.take(label));
  }

  float(label: string): number {
    const value = wordToFloat32(this.take(label));
    if (!Number.isFinite(value)) throw new MosaSettingsError(`${label} must be finite`);
    return value;
  }

  rest(): number[] {
    const trailing = Array.from({ length: this.params.length - this.offset }, (_, index) => {
      const value = this.params[this.offset + index];
      assertWord(value, `trailing slot ${index}`);
      return value;
    });
    this.offset = this.params.length;
    return trailing;
  }

  private take(label: string): number {
    if (this.offset >= this.params.length) throw new MosaSettingsError(`truncated ${label}`);
    const value = this.params[this.offset++];
    assertWord(value, label);
    return value;
  }
}

/** Decode the parameter array stored by `BP_MosaSettingActor`. */
// 中文：逐段读取参数数组，校验长度与类型后组装为设置对象。
export function decodeMosaSettings(params: ArrayLike<number>): MosaSettings {
  if (params == null || !Number.isSafeInteger(params.length) || params.length < 0) {
    throw new MosaSettingsError("parameter input is not array-like");
  }
  const reader = new ParamReader(params);

  const levels = Array.from({ length: reader.count("level", 3) }, (_, index) => ({
    expRequired: reader.integer(`level ${index} experience`),
    bonusMaxHealth: reader.float(`level ${index} health bonus`),
    bonusAttack: reader.float(`level ${index} attack bonus`),
  }));

  const roleMultipliers = Array.from({ length: reader.count("role", 3) }, (_, index) => ({
    roleId: reader.integer(`role ${index} ID`),
    health: reader.float(`role ${index} health multiplier`),
    attack: reader.float(`role ${index} attack multiplier`),
  }));

  const attributes = Array.from({ length: reader.count("attribute", 2) }, (_, index) => ({
    attributeId: reader.integer(`attribute ${index} ID`),
    value: reader.float(`attribute ${index} value`),
  }));

  const prices = Array.from({ length: reader.count("price", 2) }, (_, index) => ({
    cardId: reader.integer(`price ${index} card ID`),
    price: reader.integer(`price ${index} value`),
  }));

  return { levels, roleMultipliers, attributes, prices, trailing: reader.rest() };
}

/** Encode settings in the native container order without sorting their entries. */
// 中文：按原生容器顺序写回参数数组，不重排或排序条目。
export function encodeMosaSettings(settings: Readonly<MosaSettings>): number[] {
  const output: number[] = [];
  const writeCount = (value: number, label: string): void => {
    assertInt32(value, `${label} count`);
    output.push(int32ToWord(value));
  };
  const writeInteger = (value: number, label: string): void => {
    assertInt32(value, label);
    output.push(int32ToWord(value));
  };
  const writeFloat = (value: number, label: string): void => {
    const encoded = asFloat32(value, label);
    BIT_VIEW.setFloat32(0, encoded, true);
    output.push(BIT_VIEW.getUint32(0, true));
  };

  writeCount(settings.levels.length, "level");
  settings.levels.forEach((level, index) => {
    writeInteger(level.expRequired, `level ${index} experience`);
    writeFloat(level.bonusMaxHealth, `level ${index} health bonus`);
    writeFloat(level.bonusAttack, `level ${index} attack bonus`);
  });

  writeCount(settings.roleMultipliers.length, "role");
  settings.roleMultipliers.forEach((role, index) => {
    writeInteger(role.roleId, `role ${index} ID`);
    writeFloat(role.health, `role ${index} health multiplier`);
    writeFloat(role.attack, `role ${index} attack multiplier`);
  });

  writeCount(settings.attributes.length, "attribute");
  settings.attributes.forEach((attribute, index) => {
    writeInteger(attribute.attributeId, `attribute ${index} ID`);
    writeFloat(attribute.value, `attribute ${index} value`);
  });

  writeCount(settings.prices.length, "price");
  settings.prices.forEach((price, index) => {
    writeInteger(price.cardId, `price ${index} card ID`);
    writeInteger(price.price, `price ${index} value`);
  });

  settings.trailing.forEach((value, index) => {
    assertWord(value, `trailing slot ${index}`);
    output.push(value);
  });
  return output;
}

// 中文：生成一套默认设置：属性与卡牌价格取自静态表。
export function createDefaultMosaSettings(): MosaSettings {
  return {
    levels: [],
    roleMultipliers: [],
    attributes: MOSA_ATTRIBUTES.map((attribute) => ({
      attributeId: attribute.id,
      value: attribute.default,
    })),
    prices: MOSA_CARDS.map((card) => ({ cardId: card.cardId, price: card.defaultPrice })),
    trailing: [],
  };
}

// 中文：深拷见设置，避免界面编辑时改动原对象。
export function cloneMosaSettings(settings: Readonly<MosaSettings>): MosaSettings {
  return {
    levels: settings.levels.map((level) => ({ ...level })),
    roleMultipliers: settings.roleMultipliers.map((role) => ({ ...role })),
    attributes: settings.attributes.map((attribute) => ({ ...attribute })),
    prices: settings.prices.map((price) => ({ ...price })),
    trailing: [...settings.trailing],
  };
}

/** Replace an existing attribute in place, or append an unknown/new one. */
// 中文：修改属性值；未知属性则追加到表尾。
export function updateMosaAttribute(
  settings: Readonly<MosaSettings>,
  attributeId: number,
  value: number,
): MosaSettings {
  assertInt32(attributeId, "attribute ID");
  asFloat32(value, "attribute value");
  const updated = cloneMosaSettings(settings);
  const index = updated.attributes.findIndex((attribute) => attribute.attributeId === attributeId);
  const entry = { attributeId, value };
  if (index < 0) updated.attributes.push(entry);
  else updated.attributes[index] = entry;
  return updated;
}

/** Replace an existing card price in place, or append an unknown/new one. */
// 中文：修改卡牌价格；未知卡牌则追加到表尾。
export function updateMosaCardPrice(
  settings: Readonly<MosaSettings>,
  cardId: number,
  price: number,
): MosaSettings {
  assertInt32(cardId, "card ID");
  assertInt32(price, "card price");
  const updated = cloneMosaSettings(settings);
  const index = updated.prices.findIndex((entry) => entry.cardId === cardId);
  const entry = { cardId, price };
  if (index < 0) updated.prices.push(entry);
  else updated.prices[index] = entry;
  return updated;
}
