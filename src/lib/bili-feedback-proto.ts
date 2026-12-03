import type { VideoFeedbackRecord } from '../shared/video-feedback';

/** 只解析播放器弹幕包需要的 Protobuf 字段，64 位 ID 始终保留为字符串。 */
class ProtoReader {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}

  integer(): bigint {
    let value = 0n;
    for (let byte = 0; byte < 10; byte++) {
      if (this.offset >= this.bytes.length) throw new Error('弹幕数据不完整');
      const next = this.bytes[this.offset++];
      if (byte === 9 && next > 1) throw new Error('弹幕数值超出协议范围');
      value |= BigInt(next & 127) << BigInt(byte * 7);
      if (next < 128) return value;
    }
    throw new Error('弹幕数值无法解析');
  }

  chunk(): Uint8Array {
    const size = Number(this.integer());
    if (!Number.isSafeInteger(size) || size < 0 || this.offset + size > this.bytes.length) {
      throw new Error('弹幕字段长度异常');
    }
    const chunk = this.bytes.subarray(this.offset, this.offset + size);
    this.offset += size;
    return chunk;
  }

  skip(wire: number): void {
    if (wire === 0) this.integer();
    else if (wire === 2) this.chunk();
    else if (wire === 1 || wire === 5) {
      this.offset += wire === 1 ? 8 : 4;
      if (this.offset > this.bytes.length) throw new Error('弹幕字段不完整');
    } else throw new Error('弹幕数据格式不支持');
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeElement(bytes: Uint8Array): VideoFeedbackRecord | null {
  const reader = new ProtoReader(bytes);
  const record: VideoFeedbackRecord = { id: '', text: '', position: 0 };
  while (reader.offset < bytes.length) {
    const tag = Number(reader.integer());
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0 && [1, 2, 3, 4, 5, 8].includes(field)) {
      const value = reader.integer();
      if (field === 1) record.id = value.toString();
      else {
        const numeric = Number(value);
        if (!Number.isSafeInteger(numeric)) throw new Error('弹幕时间或样式数值异常');
        if (field === 2) record.position = numeric / 1000;
        else if (field === 3) record.mode = numeric;
        else if (field === 4) record.fontSize = numeric;
        else if (field === 5) record.color = numeric;
        else record.sentAt = numeric;
      }
    } else if (wire === 2 && (field === 7 || field === 12)) {
      const text = utf8.decode(reader.chunk());
      if (field === 7) record.text = text;
      else record.id = text;
    } else reader.skip(wire);
  }
  return record.id && record.text ? record : null;
}

export function decodeDanmaku(bytes: Uint8Array): VideoFeedbackRecord[] {
  const reader = new ProtoReader(bytes);
  const records: VideoFeedbackRecord[] = [];
  while (reader.offset < bytes.length) {
    const tag = Number(reader.integer());
    if (tag === 10) {
      const record = decodeElement(reader.chunk());
      if (record) records.push(record);
      if (records.length > 100000) throw new Error('单段弹幕数量超出读取上限');
    } else reader.skip(tag & 7);
  }
  return records;
}
