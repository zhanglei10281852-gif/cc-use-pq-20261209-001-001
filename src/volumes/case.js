import { dirname, resolve } from 'node:path';
import { AuditPolicy } from '../audit/policy.js';
import { check, fields, identifier, list, parseJson, readBounded } from '../contracts.js';
import { imageSpec, inspectImages } from '../capture/assemble.js';

const CASE_LIMIT = 512 * 1024;

/**
 * 分卷办理案例：与 assemble 的执行标记清单共用执行件与规则语义，
 * 但不绑定单个 markers 文件——卷由接收端逐卷送达。
 */
export async function loadVolumeCase(casePath) {
  const path = resolve(casePath);
  const raw = await readBounded(path, CASE_LIMIT);
  const value = parseJson(raw.toString('utf8'), '分卷案例清单');
  // 允许直接复用 assemble 的执行标记清单（多出的 markers 字段在分卷流程中不读取）。
  fields(value, ['schema', 'run', 'images', 'policy'], ['markers']);
  check(value.schema === 1, '不支持的分卷案例清单版本');
  const run = identifier(value.run, '演练编号');
  const policy = new AuditPolicy(value.policy);
  const root = dirname(path);
  const specs = list(value.images, '执行件清单', imageSpec, 64);
  const images = await inspectImages(root, specs);
  const aliases = new Map(images.map(({ alias, record }) => [alias, record.identity]));
  return { path, root, run, policy: value.policy, auditPolicy: policy, images, aliases };
}
