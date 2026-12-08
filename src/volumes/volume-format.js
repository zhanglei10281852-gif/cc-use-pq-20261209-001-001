import { TextDecoder } from 'node:util';
import {
  address, check, identifier, InputError, integer, sha256,
} from '../contracts.js';
import { decodeMarkerRow, markerNumber, MARKER_HEADER, MARKER_LIMIT } from '../capture/markers.js';

export const VOLUME_CONTROL = 'CIPHER-VOLUME';
export const VOLUME_END = 'CIPHER-VOLUME-END';
export const VOLUME_FORMAT_VERSION = 1;
export const VOLUME_ORDINAL_MAX = 10000;
export const VOLUME_OVERLAP_MAX = 256;
const LINE_LIMIT = 60 * 1024;
const EVENT_LIMIT = 75000;
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function ordinalNumber(value, name = '卷号') {
  const text = String(value);
  check(/^[1-9][0-9]{0,4}$/.test(text), name + ' 需要正整数');
  return integer(Number(text), name, 1, VOLUME_ORDINAL_MAX);
}

/**
 * 解析一卷分卷标记。分卷仍是 UTF-8 制表符标记文本：
 * 首行沿用 CIPHER-MARKERS 头；第二行是 CIPHER-VOLUME 控制行
 * （版本、演练编号、卷序号、是否末卷、开头重复的交接记录数）；
 * 中间是与单文件标记完全相同的事件行；末行 CIPHER-VOLUME-END
 * 声明卷号与本文件物理事件行数（包含开头重复的交接记录）。
 */
export function parseVolume(bytes, images, sourceName = '分卷') {
  check(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MARKER_LIMIT,
    sourceName + ' 超限或为空');
  check(bytes.at(-1) === 10, sourceName + ' 末行不完整');
  let data;
  try {
    data = DECODER.decode(bytes);
  } catch (cause) {
    throw new InputError(sourceName + ' 编码无效', { cause });
  }
  const rows = data.slice(0, -1).split('\n');
  check(rows.length >= 3 && rows[0] === MARKER_HEADER, sourceName + ' 缺少标记头或分卷控制行');

  const control = rows[1].split('\t');
  check(control[0] === VOLUME_CONTROL, sourceName + ' 缺少 CIPHER-VOLUME 控制行');
  check(control[1] === String(VOLUME_FORMAT_VERSION), sourceName + ' 分卷版本不支持');
  const run = identifier(control[2], '分卷演练编号');
  const seq = ordinalNumber(control[3], '分卷序号');
  check(control[4] === '0' || control[4] === '1', sourceName + ' 末卷标记无效');
  const finalFlag = control[4] === '1';
  const declaredOverlap = control[5] === undefined || control[5] === '0'
    ? 0
    : markerNumber(control[5], '交接重复条数', VOLUME_OVERLAP_MAX);

  const endFields = rows[rows.length - 1].split('\t');
  check(endFields[0] === VOLUME_END, sourceName + ' 缺少 CIPHER-VOLUME-END 结束行');
  check(endFields[1] === String(seq), sourceName + ' 结束行卷号与控制行不符');
  const declaredRows = markerNumber(endFields[2], '分卷事件计数', EVENT_LIMIT);
  check(endFields.length === 3, sourceName + ' 结束行列数无效');

  const events = [];
  let previousNs = 0n;
  for (let index = 2; index < rows.length - 1; index += 1) {
    const row = rows[index];
    try {
      check(row.length > 0 && row.length <= LINE_LIMIT, sourceName + ' 第 ' + (index + 1) + ' 行长度无效');
      const [op, nsText, pidText, ...args] = row.split('\t');
      check(op !== VOLUME_CONTROL && op !== VOLUME_END, sourceName + ' 控制行位置无效');
      const ns = address(nsText, '单调时钟');
      check(ns >= previousNs, sourceName + ' 第 ' + (index + 1) + ' 行时钟回退');
      previousNs = ns;
      const pid = markerNumber(pidText, '进程号', 0x7fffffff);
      events.push({
        ...decodeMarkerRow(op, args, images),
        seq: events.length + 1,
        ns: nsText,
        pid,
      });
      check(events.length <= EVENT_LIMIT, '分卷事件数量超限');
    } catch (cause) {
      throw new InputError(sourceName + ' 第 ' + (index + 1) + ' 行：' + cause.message, { cause });
    }
  }
  check(events.length === declaredRows, sourceName + ' 事件计数不匹配：声明 ' + declaredRows + '，实际 ' + events.length);
  check(declaredOverlap <= events.length, sourceName + ' 交接重复条数超过本卷记录数');
  return {
    run,
    ordinal: seq,
    final: finalFlag,
    declaredOverlap,
    events,
    sha256: sha256(bytes),
    bytes,
  };
}

/** 供测试与供应侧工具使用的分卷字节编码（事件行须为标准标记行）。 */
export function encodeVolume({ run, ordinal, final = false, overlap = 0, eventRows }) {
  identifier(run, '分卷演练编号');
  ordinalNumber(ordinal);
  integer(overlap, '交接重复条数', 0, VOLUME_OVERLAP_MAX);
  check(Array.isArray(eventRows) && eventRows.length > 0 && eventRows.length <= EVENT_LIMIT, '分卷事件行无效');
  const lines = [
    MARKER_HEADER,
    [VOLUME_CONTROL, VOLUME_FORMAT_VERSION, run, ordinal, final ? '1' : '0', overlap].join('\t'),
    ...eventRows,
    [VOLUME_END, ordinal, eventRows.length].join('\t'),
  ];
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}
