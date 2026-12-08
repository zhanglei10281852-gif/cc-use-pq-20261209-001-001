import { createHash } from 'node:crypto';
import { check } from '../contracts.js';
import { ProcessEpisodes } from '../runtime/address-space.js';
import { readTrace, TRACE_LIMIT } from './stream.js';

/**
 * 将按全局顺序排好的标记事件编码为带封存的规范化 NDJSON。
 * 事件对象需要携带从 1 连续的 seq；编码后会立即重读并回放进程状态，
 * 任何跨记录的生命周期或序号问题都会在这里暴露。
 */
export function encodeTraceBytes(run, events) {
  const lines = [{
    kind: 'header', version: 1, run, machine: 'x86_64', clock: 'monotonic-ns', pageSize: 4096,
  }, ...events];
  const hasher = createHash('sha256');
  const binary = [];
  let size = 0;
  for (const event of lines) {
    const line = Buffer.from(JSON.stringify(event) + '\n');
    size += line.length;
    check(size <= TRACE_LIMIT, '规范化采集超限');
    hasher.update(line);
    binary.push(line);
  }
  binary.push(Buffer.from(JSON.stringify({
    kind: 'seal', events: events.length, sha256: hasher.digest('hex'),
  }) + '\n'));
  const bytes = Buffer.concat(binary);
  const trace = readTrace(bytes);
  const processes = new ProcessEpisodes();
  for (const event of trace.events) {
    processes.observe(event);
  }
  return bytes;
}
