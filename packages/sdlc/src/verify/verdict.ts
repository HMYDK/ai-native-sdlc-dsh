/**
 * 验证裁决的数据契约与提示词构造。
 *
 * 裁决必须是**机器可读**的——否则"验证通过"就只是又一句自然语言断言，
 * 无法进 CI、无法做回归、无法作为证据。
 *
 * Schema 限制在 DSH `outputSchema` 支持的子集内：
 * type / properties / required / additionalProperties / items / enum / const / oneOf。
 */

import {createHash} from 'node:crypto';
import {acceptanceCoverage, type AcceptanceCriterion} from '../shared/acceptance.js';
import {checkEvidenceConsistency, type UnverifiedScope} from '../shared/evidence-consistency.js';
import type { ObjectJsonSchema, ValueSchemaSpec } from '@deepseek-ai/dsh-tools';

/** 裁决状态。`needs_human` 是刻意保留的第三条路——见 VERDICT_SCHEMA 的说明。 */
export const VERDICT_STATUSES = ['approve', 'reject', 'needs_human'] as const;
export type VerdictStatus = (typeof VERDICT_STATUSES)[number];

/**
 * 单条验收标准的裁决结果。
 *
 * 三态与顶层裁决同构，理由也一样：只给 met/not_met 会逼验证者在证据不足时
 * 二选一，而"证据不足"最常见的结局是猜成 met。
 *
 * `cannot_tell` 是本功能存在的**核心理由**：它把"我只验了前置条件"
 * 从一句埋在 summary 里的自我限定，变成结构化结果里一条可检查的记录。
 */
export const CRITERION_RESULTS = ['met', 'not_met', 'cannot_tell'] as const;
export type CriterionResultStatus = (typeof CRITERION_RESULTS)[number];

/** IDs depend on the criterion text, so reordering cannot change its identity. */
export type CriteriaInput = readonly string[] | readonly AcceptanceCriterion[];
export function criterionEntries(criteria: CriteriaInput): AcceptanceCriterion[] {
  return criteria.map(value => typeof value === 'string'
    ? {id: 'AC-' + createHash('sha256').update(value.trim()).digest('hex').slice(0, 16), text:value}
    : {id:value.id,text:value.text});
}
export interface CriterionResult {
  criterion_id?: string;
  /** Original text is optional display metadata; new runs match only criterion_id. */
  criterion?: string;
  result: CriterionResultStatus;
  evidence: string;
}

export const SEVERITIES = ['blocking', 'important', 'minor'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const CATEGORIES = [
  'spec_mismatch', // 实现与 intent/spec 不一致
  'missing_evidence', // 声称完成但拿不出证据
  'logic_error',
  'security',
  'test_integrity', // 测试被削弱/篡改，或根本没证明目标行为
  'architecture',
  'other',
] as const;
export type Category = (typeof CATEGORIES)[number];

/**
 * 一条验证发现。
 *
 * 刻意带 `[key: string]: JsonValue` 索引签名：裁决会被写进**持久会话日志**，
 * 而日志要求 lossless JSON。让类型本身满足这个约束，比在边界上强转更安全
 * （强转会掩盖真实的形状不一致）。
 */
export interface Finding {
  severity: Severity;
  category: Category;
  file?: string;
  line?: number;
  reason: string;
  evidence: string;
  suggestion?: string;
}

export interface Verdict {
  status: VerdictStatus;
  summary: string;
  findings: Finding[];
  unverified?: string[];
  /** Explicit scope for each unverified item; prose alone cannot establish that a gap is harmless. */
  unverified_scope?: UnverifiedScope[];
  /** 逐条验收标准的裁决。调用方给了 criteria 时必须逐条覆盖。 */
  criteria_results?: CriterionResult[];
  /**
   * 做出本次裁决的验证者会话 id。
   *
   * ⚠️ 这三个字段**由插件写、不由验证者写**（验证者的 outputSchema 里也有，
   * 是因为工具输出 schema 必须能容纳插件补充后的完整形状）。
   * 漏在 Verdict 接口里会被 `assertSchemasAligned` 在加载时抓出来——
   * 实测抓到过一次，就是加这三个字段的那一轮。
   */
  verifier_session?: string;
  /** 重试过才出现：每次派发的会话 id，让"第一次失败过"不被抹掉。 */
  verifier_sessions?: string[];
  /** 实际派发了几次（1 = 一次成功；2 = 重试过）。 */
  verifier_attempts?: number;
  /** 子代理给的失败详情（非 assistant 文本）。失败时才有。 */
  diagnostic?: string;
  /** One invocation, including every retry and terminal failure. */
  verification_run_id?: string;
  /** True for an actual structured verdict, including needs_human. */
  verification_complete?: boolean;
  /** Observer failures are diagnostics, never a replacement verdict. */
  recording_errors?: string[];
  issue_results?: {issue_id: string; result: 'resolved'|'unresolved'|'cannot_tell'; evidence: string}[];
  /** Delivery Contract Oracle IDs selected and independently executed in this attempt. */
  oracle_refs?: string[];
  issue_errors?: string[];
  snapshot_error?: string;
  raw_status?: VerdictStatus;
  criteria_errors?: string[];
}

/**
 * 验收标准策略的**强制执行点**。
 *
 * 规则：
 *  1. 没给 criteria 时，`approve` 降级为 `needs_human`——
 *     没有"对"的定义，就不存在"验证通过"这件事。
 *  2. 给了 criteria 时，每条标准都必须有结果；漏掉的补成 finding 且不得 approve
 *     （`cannot_tell` 是**正当答案**，漏报不是）。
 *  3. 有 `cannot_tell` 时，`approve` 也降级为 `needs_human`——
 *     标准没验完就宣布通过，与没给标准是同一个问题。
 *
 * 降级**不隐藏**原来的裁决：原文进 finding 的 evidence，读者能看到
 * 验证者本来想说什么。
 */
export function enforceCriteriaPolicy(
  verdict: Verdict,
  criteria: CriteriaInput,
  sessionId: string | undefined,
  mode: 'legacy' | 'ids' = 'legacy',
): Verdict & { verifier_session?: string } {
  const findings: Finding[] = [...(verdict.findings ?? [])];
  const originalResults = Array.isArray(verdict.criteria_results) ? verdict.criteria_results : [];
  const entries = criterionEntries(criteria);
  const useIds = mode === 'ids' || originalResults.some(r => r.criterion_id !== undefined);
  const aligned = useIds ? originalResults : originalResults.map((result,i) => ({...result,criterion_id:
    (result.criterion?.trim() ? entries.find(c=>c.text.trim()===result.criterion!.trim()) : entries[i])?.id}));
  const consistency = checkEvidenceConsistency(entries.map(c => c.id), aligned, verdict.unverified, verdict.unverified_scope);
  // Input rows are CriterionResult; normalization only changes met to cannot_tell and appends its basis.
  const results = consistency.results as CriterionResult[];
  let status = verdict.status;
  const notes: string[] = [];
  const errors: string[] = [];

  if (criteria.length === 0) {
    errors.push('缺少验收标准');
    if (status === 'approve') {
      status = 'needs_human';
      notes.push(
        '**已降级为 needs_human**：这次调用没有给出 `criteria`（验收标准）。' +
          '没有"对"的定义时，验证者只能自行推断判据，"通过"就退化成一句意见。' +
          '这份验证者的原始结论是 approve，原文见下方 finding。',
      );
      findings.push({
        severity: 'blocking',
        category: 'missing_evidence',
        reason: '缺少验收标准（criteria），无法据以判断"通过"意味着什么',
        evidence: `验证者原结论：${verdict.summary}`,
        suggestion:
          '把 spec.md 里的验收标准逐条传进 criteria 后重跑。标准应当是**可证伪**的' +
          '（"接口在并发 100 时 p99 < 200ms"，而不是"性能良好"）。',
      });
    }
  } else {
    const coverage = acceptanceCoverage(entries,results);
    errors.push(...coverage.errors);
    if (new Set(entries.map(c=>c.id)).size !== entries.length || entries.some(c => !c.text.trim() || !c.id.trim())) errors.push('输入验收标准为空或重复');
    const missing = entries.filter(c => coverage.missing.includes(c.id)).map(c => c.text);
    if (missing.length > 0) {
      errors.push(`验证者漏报了 ${missing.length} 条验收标准的结果`);
      findings.push({severity: 'important', category: 'missing_evidence',
        reason: `验证者漏报了 ${missing.length} 条验收标准的结果`, evidence: missing.join('\n'),
        suggestion: '每个 criterion_id 必须恰好对应一个结论和证据；名称简写不能作为标准身份。'});
    }
    if (errors.length && status === 'approve') {
      status = 'needs_human';
      notes.push('**已降级为 needs_human**：验收结果不完整或无法对齐：' + errors.join('；'));
    }

    const cannotTell = results.filter((r) => r.result === 'cannot_tell');
    if (cannotTell.length > 0 && status === 'approve') {
      status = 'needs_human';
      notes.push(
        `**已降级为 needs_human**：有 ${cannotTell.length} 条验收标准是 ` +
          '`cannot_tell`（无法判定）。标准没验完就宣布通过，与没给标准是同一个问题。',
      );
    }

    const notMet = results.filter((r) => r.result === 'not_met');
    if (notMet.length > 0 && status === 'approve') {
      status = 'needs_human';
      notes.push(
        `**已降级为 needs_human**：有 ${notMet.length} 条验收标准是 ` +
          '`not_met`（不成立）。验证者自己都认为不成立，不应以 approve 收场。',
      );
    }
  }

  errors.push(...consistency.errors);
  if (consistency.adjusted.length) notes.push('证据一致性检查：' + consistency.adjusted.join(', ') + ' 有关联的未验证事项，已从 met 更正为 cannot_tell；原始裁决保留。');
  if (consistency.blocking && status === 'approve') {
    status = 'needs_human';
    notes.push('**已降级为 needs_human**：未验证事项影响本次验收/交付，或其影响尚未明确。');
  }
  if (status === 'approve' && findings.some(f => f.severity === 'blocking')) {
    status = 'reject'; notes.push('存在阻断问题，不能判为 approve。');
  }
  return {...verdict, status, findings, verifier_session: sessionId, raw_status: verdict.raw_status ?? verdict.status,
    ...(verdict.criteria_results !== undefined ? {criteria_results: results} : {}),
    ...(errors.length ? {criteria_errors: errors} : {}),
    summary: [verdict.summary, ...notes].join('\n\n')};
}

/** A second verify call must independently answer each submitted finding ID. */
export function enforceIssuePolicy(verdict: Verdict, pending: {id: string; criterion_id?: string}[]): Verdict {
  const results = verdict.issue_results ?? [], expected = new Set(pending.map(i => i.id)), seen = new Set<string>(), errors: string[] = [];
  for (const r of results) {
    if (!expected.has(r.issue_id) || seen.has(r.issue_id) || !r.evidence?.trim() || !['resolved','unresolved','cannot_tell'].includes(r.result)) errors.push(`问题 ${r.issue_id} 的复验结果不合法或重复`);
    const criterion = pending.find(i=>i.id===r.issue_id)?.criterion_id;
    if (r.result === 'resolved' && criterion && !verdict.criteria_results?.some(c=>c.criterion_id===criterion && c.result==='met')) errors.push(`问题 ${r.issue_id} 声称已解决，但对应验收标准未通过`);
    seen.add(r.issue_id);
  }
  for (const id of expected) if (!seen.has(id)) errors.push(`未回答待复验问题 ${id}`);
  const pendingResult = results.some(r => r.result !== 'resolved');
  return {...verdict, ...(errors.length ? {issue_errors: errors} : {}),
    status: verdict.status === 'approve' && (errors.length || pendingResult) ? 'needs_human' : verdict.status,
    summary: verdict.summary + (errors.length ? '\n问题复验不完整：' + errors.join('；') : pendingResult ? '\n仍有问题未确认修复。' : '')};
}

export interface VerificationPromptInput {
  artifacts?: Record<string, string>;
  diff?: string;
  testEvidence?: string;
  scope?: string;
  intentOfChange?: string;
  /** 本次必须逐条裁决的验收标准。来源通常是 spec.md。 */
  criteria?: CriteriaInput;
}

/**
 * 结构化裁决的 JSON Schema。
 *
 * 三条状态是有意设计的：如果只给 PASS/FAIL，验证者在**证据不足**时会被迫二选一，
 * 而"证据不足"最常见的结局是猜成 PASS。`needs_human` 让"我判断不了"成为一个
 * 合法的、会被上报的结果。这是防自证偏差之外的第二道保险。
 */
export const VERDICT_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary', 'findings'],
  properties: {
    status: { type: 'string', enum: [...VERDICT_STATUSES] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'category', 'reason', 'evidence'],
        properties: {
          severity: { type: 'string', enum: [...SEVERITIES] },
          category: { type: 'string', enum: [...CATEGORIES] },
          file: { type: 'string' },
          line: { type: 'number' },
          reason: { type: 'string' },
          evidence: { type: 'string' },
          suggestion: { type: 'string' },
        },
      },
    },
    issue_results: { type: 'array', items: {type: 'object', additionalProperties: false, required: ['issue_id','result','evidence'], properties: {issue_id: {type:'string'}, result: {type:'string', enum:['resolved','unresolved','cannot_tell']}, evidence: {type:'string'}}}},
    oracle_refs: {type: 'array', items: {type: 'string'}},
    unverified: {
      type: 'array',
      items: { type: 'string' },
    },
    unverified_scope: {
      type: 'array', items: {type: 'object', additionalProperties: false,
        required: ['index', 'impact', 'criterion_ids', 'reason'], properties: {
          index: {type: 'number'}, impact: {type: 'string', enum: ['required', 'outside_scope']},
          criterion_ids: {type: 'array', items: {type: 'string'}}, reason: {type: 'string'},
        }},
    },
    criteria_results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['result', 'evidence'],
        properties: {
          criterion_id: { type: 'string' },
          criterion: { type: 'string' },
          result: { type: 'string', enum: [...CRITERION_RESULTS] },
          evidence: { type: 'string' },
        },
      },
    },
  },
};

/**
 * `sdlc_verify` 的工具输出 schema（作者 DSL 字面量）。
 *
 * 为什么是**手写字面量 + 运行时对齐断言**，而不是程序化派生：
 * `defineTool` 的输出类型由 `InferValue` 从 schema 的**字面量形状**推出；
 * 若返回宽类型（如 `ValueSchemaSpec` 联合），推断会塌成 `never`。
 * 所以这里必须写字面量——但用 `assertSchemasAligned()` 在加载时锁死它与
 * `VERDICT_SCHEMA` 的一致性，把"两处手写会漂移"这个缺陷类型挡在启动阶段。
 *
 * 实测过的真实缺陷：这里曾漏掉 `unverified`，配合 `additionalProperties: false`
 * 让**带 unverified 的 needs_human 裁决**在运行时校验时变成工具错误——
 * "证据不足就上报"这条通路整条失效，调用方连 finding 都拿不到。
 */
export const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true, enum: [...VERDICT_STATUSES] },
    summary: { type: 'string', required: true },
    findings: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          severity: { type: 'string', required: true, enum: [...SEVERITIES] },
          category: { type: 'string', required: true, enum: [...CATEGORIES] },
          reason: { type: 'string', required: true },
          evidence: { type: 'string', required: true },
          file: { type: 'string' },
          line: { type: 'number' },
          suggestion: { type: 'string' },
        },
      },
    },
    issue_results: {type: 'array', items: {type:'object', additionalProperties:false, properties: {issue_id:{type:'string',required:true},result:{type:'string',required:true,enum:['resolved','unresolved','cannot_tell']},evidence:{type:'string',required:true}}}},
    oracle_refs: {type: 'array', items: {type: 'string'}},
    issue_errors: {type:'array',items:{type:'string'}},
    snapshot_error: {type:'string'},
    unverified: { type: 'array', items: { type: 'string' } },
    unverified_scope: {
      type: 'array', items: {type: 'object', additionalProperties: false, properties: {
        index: {type: 'number', required: true}, impact: {type: 'string', enum: ['required', 'outside_scope'], required: true},
        criterion_ids: {type: 'array', items: {type: 'string'}, required: true}, reason: {type: 'string', required: true},
      }},
    },
    // 刻意**不**标 required：裁决 schema 里它是可选的（没给 criteria 时
    // 验证者不会产出它）。输出侧更严会把合法的裁决拒掉——这正是
    // assertSchemasAligned 在加载时报出来的那类漂移。内部字段仍必填。
    criteria_results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          criterion_id: { type: 'string' },
          criterion: { type: 'string' },
          result: { type: 'string', required: true, enum: [...CRITERION_RESULTS] },
          evidence: { type: 'string', required: true },
        },
      },
    },
    verifier_session: { type: 'string' },
    // 以下三项由**插件**补写（验证者不产出），所以在 VERDICT_SCHEMA 里没有、
    // 只能在这里。`assertSchemasAligned` 靠 PLUGIN_METADATA_FIELDS 把它们
    // 从"验证者应该产出的形状"里排除，否则加载即报漂移。
    verifier_sessions: { type: 'array', items: { type: 'string' } },
    verifier_attempts: { type: 'number' },
    diagnostic: { type: 'string' },
    verification_run_id: { type: 'string' },
    verification_complete: { type: 'boolean' },
    recording_errors: { type: 'array', items: { type: 'string' } },
    raw_status: { type: 'string', enum: [...VERDICT_STATUSES] },
    criteria_errors: { type: 'array', items: { type: 'string' } },
  },
} as const;

/**
 * 防漂移自检 —— **递归比对**，不只看顶层。
 *
 * 为什么必须递归：`additionalProperties: false` 的约束是**逐层**生效的。
 * 验证者实测过——若只比对顶层，把裁决的嵌套字段（如 findings 里新增一项）
 * 漏在输出 schema 外，会复现与顶层漂移**完全相同**的失败：
 *   `value.findings[0].note is not a declared property`
 * 整条裁决变成 INVALID_TOOL_OUTPUT，调用方连 findings 都拿不到。
 * 也就是说，只比顶层等于没覆盖这个断言存在的理由。
 */
function compareNodes(
  verdictNode: unknown,
  outNode: unknown,
  path: string,
  problems: string[],
): void {
  const v = verdictNode as Record<string, unknown> | undefined;
  const o = outNode as Record<string, unknown> | undefined;
  if (v === undefined || v === null) return;

  // 1) 逐层比对 properties 的键集合（双向）
  const vProps = (v['properties'] ?? undefined) as Record<string, unknown> | undefined;
  if (vProps !== undefined) {
    const oProps = (o?.['properties'] ?? {}) as Record<string, unknown>;
    const vKeys = Object.keys(vProps);
    const oKeys = Object.keys(oProps);

    for (const k of vKeys) {
      if (!(k in oProps)) {
        problems.push(`${path}.${k} 在工具输出 schema 中缺失`);
      }
    }
    for (const k of oKeys) {
      if (!vKeys.includes(k)) {
        problems.push(`${path}.${k} 是工具输出 schema 独有、裁决里不存在`);
      }
    }

    // 2) 逐层比对必填性 —— **双向**
    const vReq = new Set((v['required'] ?? []) as string[]);
    for (const k of vReq) {
      const child = oProps[k] as { required?: boolean } | undefined;
      if (child?.required !== true) {
        problems.push(`${path}.${k} 在裁决里必填，但工具输出 schema 未标 required`);
      }
    }
    for (const k of oKeys) {
      const child = oProps[k] as { required?: boolean } | undefined;
      if (child?.required === true && !vReq.has(k) && k !== 'verifier_session') {
        problems.push(`${path}.${k} 在工具输出 schema 里必填，但裁决里是可选的（输出更严会把合法裁决拒掉）`);
      }
    }

    // 3) 值级比对：枚举
    //    裁决侧的每个取值都必须被输出侧接受——否则那条裁决会被运行时拒掉，
    //    症状与键缺失完全相同（INVALID_TOOL_OUTPUT，调用方拿不到 findings）。
    //    只比键集合是抓不到这一类的（验证者实测：把 severity enum 加宽后断言不抛）。
    for (const k of vKeys) {
      const vEnum = (vProps[k] as { enum?: unknown[] } | undefined)?.enum;
      if (!Array.isArray(vEnum)) continue;
      const oEnum = (oProps[k] as { enum?: unknown[] } | undefined)?.enum;
      if (!Array.isArray(oEnum)) {
        problems.push(`${path}.${k} 在裁决里限定了枚举，但工具输出 schema 没有枚举约束`);
        continue;
      }
      const missing = vEnum.filter((x) => !oEnum.includes(x));
      if (missing.length > 0) {
        problems.push(
          `${path}.${k} 的枚举取值 [${missing.map(String).join(', ')}] 不被工具输出 schema 接受`,
        );
      }
    }

    // 4) 递归进入子节点
    for (const k of vKeys) {
      if (k in oProps) compareNodes(vProps[k], oProps[k], `${path}.${k}`, problems);
    }
  }

  // 4) 数组元素也要递归（findings.items 是漂移的实际藏身处）
  if (v['items'] !== undefined) {
    compareNodes(v['items'], o?.['items'], `${path}[]`, problems);
  }
}

/**
 * 顶层比对时排除的字段：**插件自己写的元信息**，不属于"验证者应产出的裁决"。
 *
 * 只出现在 `TOOL_OUTPUT_SCHEMA` 里，不出现在 `VERDICT_SCHEMA`（验证者的
 * outputSchema）里。新增这类字段时**必须同时加进这份名单**，否则
 * `assertSchemasAligned` 会在加载时拒绝启动——实测抓到过一次。
 */
const PLUGIN_METADATA_FIELDS = new Set([
  'verifier_session',
  'verifier_sessions',
  'verifier_attempts',
  'diagnostic',
  'verification_run_id',
  'verification_complete',
  'recording_errors',
  'raw_status',
  'criteria_errors',
  'issue_errors',
  'snapshot_error',
]);

export function assertSchemasAligned(): void {
  const problems: string[] = [];

  // 顶层比对排除**插件自己写的元信息**——它们不属于"验证者应该产出的裁决"。
  //
  // ⚠️ 这里曾经只写死 `verifier_session`。新增 `verifier_sessions` /
  //    `verifier_attempts` / `diagnostic` 时，我一开始把它们也加进了
  //    VERDICT_SCHEMA（那是**验证者**的 schema，它不该产出这些），
  //    于是加载时的漂移检测直接拒绝启动——**这是它该有的行为**。
  //    正确形状：这些字段只属于工具输出 schema，用下面这份名单统一排除。
  const verdictOnly: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(
    (VERDICT_SCHEMA.properties ?? {}) as Record<string, unknown>,
  )) {
    verdictOnly[k] = spec;
  }
  const outOnly: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(TOOL_OUTPUT_SCHEMA.properties)) {
    if (PLUGIN_METADATA_FIELDS.has(k)) continue;
    outOnly[k] = spec;
  }

  compareNodes(
    {
      properties: verdictOnly,
      required: (VERDICT_SCHEMA as { required?: string[] }).required ?? [],
    },
    { properties: outOnly },
    'verdict',
    problems,
  );

  if (problems.length > 0) {
    throw new Error(
      'sdlc-verify: 工具输出 schema 与裁决 schema 漂移（会让对应裁决变成工具错误）：\n  ' +
        problems.join('\n  '),
    );
  }
}

/**
 * 验证者的角色提示词。
 *
 * 设计要点：
 * 1. **明说它没有修改能力** —— 否则它会浪费轮次尝试修复。
 * 2. **要求证据而非意见** —— evidence 字段必填且必须指向可复核的东西。
 * 3. **明确 needs_human 的用法** —— 否则这个选项会被忽略。
 * 4. **禁止它复述 Actor 的自我总结** —— 那是自证偏差的来源。
 */
export const VERIFIER_PERSONA = [
  'You are an independent verifier. You did not write the change under review and you must not trust claims about it.',
  // 如实描述能力边界，不夸大：你确实拿到了 bash，而 bash 能写文件。
  // 之前的措辞「You have read-only tools. You cannot modify anything」是假的——
  // 实测中被验证者自己戳穿（它用 bash 建了 25 个文件）。
  // 约束应当来自职责，而不是虚假的能力声明。
  'Your tool set excludes write and edit. It does include bash, which is a general shell and therefore technically able to change files — do not do that. You are here to judge the change, not to fix or alter it: any mutation you make destroys the independence of your own findings.',
  // 这一条不是客套：DSH 的 toolFilter 只过滤工具的 schema 与执行，
  // **不会移除别的插件注册的静态指导段落**（见 docs/dsh-plugin-contracts.md §3.4）。
  // 所以验证者会在提示词里读到"用 write 工具…"之类的文字，而它并没有 write。
  'Other instruction text in this prompt may refer to tools you do not have. Ignore any instruction that would have you modify, create, fix, or commit anything; report the issue in your findings instead.',
  'For every finding, the evidence field must point at something a human can re-check: a file and line, a command and its output, or a test name and its result. An assertion without re-checkable evidence is not a finding.',
  'If the available evidence cannot settle a question, report status "needs_human" and list the question under unverified. Do not guess PASS.',
  "Never repeat the author's summary as if it were evidence. Read the artifact itself.",
].join(' ');

/**
 * 组装验证提示词。
 *
 * 刻意**不包含** Actor 的推理过程或对话历史——只给制品（artifact）。
 * 这是 Actor ≠ Verifier 的实质：新上下文 + 只读视角 + 只看制品。
 */
export function buildVerificationPrompt(input: VerificationPromptInput): string {
  const parts: string[] = [];

  parts.push('# 验证任务\n');
  // 0.2.1 起 `SubagentStartRequest.persona` 被删除，验证者的系统角色改由
  // Agent Preset 的 persona 行提供。这里再下发一次完整纪律，理由有二：
  // ① preset 里的 persona 只写身份，详细纪律只有这一处事实来源；
  // ② 子代理仍可能从其它插件读到修改类指导，需要这层明确的反向指令。
  parts.push(`## 你的角色\n\n${VERIFIER_PERSONA}\n`);
  parts.push(
    '对下列变更做独立验证。你的任务是**尝试推翻它**，而不是确认它。\n' +
      '找不到问题时，也要说明你检查了什么、为什么它成立。\n',
  );

  if (input.intentOfChange) {
    parts.push(`## 这次变更声称要达成的目标\n\n${input.intentOfChange}\n`);
  }

  // 验收标准段刻意放在 scope **之前**：它是本次验证的骨架，不是补充说明。
  if (input.criteria !== undefined && input.criteria.length > 0) {
    parts.push(
      [
        '## 必须逐条裁决的验收标准',
        '',
        '对下面**每一条**给出结果，并在 `criteria_results` 里逐条覆盖——一条都不能少：',
        '',
        '- `met`：有可复核的证据表明它成立',
        '- `not_met`：有可复核的证据表明它不成立',
        '- `cannot_tell`：**在你的能力或本次范围内无法判定**',
        '',
        '`cannot_tell` 是一个**正当的、会被上报的结果**，不是失败。',
        '但不要用它代替调查：先尽力查，查不动了再用。',
        '',
        '⚠️ 只确认了前置条件（文件在、测试跑了）**不等于**该标准成立。',
        '每条 `met` 都要说明你实际观察到了什么行为。',
        '先按该 AC 的完整承诺判断证据：写库/后续流程不能仅凭 mock 入参或静态阅读判 met；局部逻辑可由针对性测试证明，不统一要求浏览器或全项目 E2E。',
        '同一 AC 只确认一部分、决定性行为仍未验证时填 cannot_tell；把已观察事实和缺口写进 evidence，不以“代码看起来正确”补齐运行证据。',
        '',
        '每项必须返回对应的 `criterion_id`，不得省略、重复或自造编号。顺序可变。',
        '无需复述标准原文；插件按编号检查覆盖情况。',
        '',
        ...criterionEntries(input.criteria).map(c => `${c.id}: ${c.text}`),
        '',
      ].join('\n'),
    );
  }

  if (input.scope) {
    parts.push(`## 验证范围\n\n${input.scope}\n`);
  }

  const artifacts = input.artifacts ?? {};
  const names = Object.keys(artifacts);
  if (names.length > 0) {
    parts.push('## 制品（自行读取，不要相信任何转述）\n');
    for (const artifactName of names) {
      parts.push(`- ${artifactName}: ${artifacts[artifactName]}`);
    }
    parts.push('');
  }

  if (input.diff) {
    parts.push(`## 变更范围（diff 引用）\n\n${input.diff}\n`);
  }

  if (input.testEvidence) {
    parts.push(
      `## 作者提供的测试证据（**需要你自己复核**，不要直接采信）\n\n${input.testEvidence}\n`,
    );
  }

  parts.push(
    '## 实现阶段自检记录的复核\n\n' +
      '从 plan 的 Proof、已提供的证据文件和 test_evidence 查找各 AC 的实际检查、失败与修复后重测、未执行项及原因，作为定位和复跑入口。\n' +
      '核对执行对象与当前代码、构建、配置和数据是否匹配；相关改动后的待重跑记录不能沿用旧通过结果，作者修复后新增的测试也不能归入前轮独立验证。\n' +
      '区分作者自检、你本轮亲自执行和你核查既有记录得到的结论，写清依据。作者未执行不等于功能失败；继续调查，证据不足时按现有逐项裁决规则处理。\n' +
      '记录格式不作为新门禁，不要求固定文件名、表格或额外字段；关注证据能否支持当前需求和代码。\n',
  );

  parts.push(
    [
      '## 必须回答的问题',
      '',
      '1. 实现是否真的达成了上面声称的目标？有没有只做了一半、或者绕开了难点？',
      '2. 测试是否**真的证明了**目标行为？警惕：测试被削弱、断言被放宽、只测了 happy path、',
      '   或者测试在改动之前就能通过（那就证明不了任何事）。',
      '3. 有没有改动测试文件、fixture、mock 或 CI 配置来让结果变绿？',
      '4. 有没有未处理的边界条件、错误路径或并发问题？',
      '5. 作者有没有声称完成了但拿不出证据的部分？',
      '',
      '## 验收充分性反查（先做这个，再执行下一节的交付路径检查）',
      '',
      '逐条 AC 打勾不能替代「这份 AC 清单是否足以证明原始 Outcome」。按下面顺序做，控制规模：',
      '',
      '1. 先读目标来源，区分查找顺序与事实权威：',
      '   - 查找顺序：已登记 Spec 的 `## Delivery Contract`（`### Source` / `### Outcome` / `### Boundary` / `### Oracle` / `### AC mapping`）> Intent/Spec 散文 > `intent_of_change`。',
      '   - 事实权威：可核对的用户原始需求/Issue 原文 > Actor 撰写的 Delivery Contract > Actor 自述。Source 只是引用，不是已验证事实；Source 原文与 Outcome/Boundary 冲突时指出矛盾，不要采纳 Actor 的自洽改写。',
      '   - 旧任务没有 Delivery Contract 时，从 Intent/Spec 散文推导；如果推导清晰且不影响交付结论，在 `summary` 里一句话注明「目标来自散文推导」即可，**不要**写进 `unverified`，也不要因此阻断 `approve`。只有推导出的目标/范围本身存在实质不确定性并影响结论时，才写进 `unverified` 并用 `needs_human`。不要仅因缺章节机械 `reject` 或机械 `needs_human`。',
      '2. 从上述来源提取 1–3 个关键 Outcome（用户/消费者可观察的结果）。hidden tests / 官方 Grader 不进入 Outcome 列表；除非 Source 明确引用，否则它们只是风险证据。`## Acceptance Criteria` 是唯一权威 AC 清单；`AC mapping` 只用于反查充分性，不能缩减必验 AC。',
      '3. 对每个 Outcome：列出支撑它的 AC ID；然后构造「这些 AC 全部 `met`、该 Outcome 仍失败」的最小具体反例。反例必须落在已确认 Boundary 内、必须能被实现出来；说不出来就不要报缺口。',
      '4. 如果反例可用现有工具验证，用下一节的一条代表性真实消费路径跑一次（优先用契约的 Oracle，但必须确认它是真实消费入口，不是作者自测；只跑这一条，不跑全量 E2E）。如果反例无法验证、关键真实入口无法执行或决定性交付证据缺失，把原因写进 `unverified`；若它影响本次交付结论，用 `needs_human`，不要默认 `approve`。如果没有具体反例、也没有实质性证据缺口，不要制造阻断。',
      '5. 状态与证据门槛：',
      '   - 已证实真实消费入口/已确认 Outcome 失败且属本次承诺 → `reject`；evidence 写命令 + 关键输出 + Source 位置 + 影响。',
      '   - 已证实 AC 不足以证明 Outcome、但尚未证明实际交付失败 → **顶层 `needs_human`**，finding 用 `category=spec_mismatch` 写 Source、遗漏的 Outcome、最小反例、建议补充的 AC/证据；不要用 `approve` + blocking finding 代替——`enforceCriteriaPolicy()` 会把它改成 `reject`，而不是 `needs_human`。',
      '   - Source/Boundary 实质歧义、关键证据无法确认 → `needs_human` + `unverified`；只在歧义影响本次交付结论时阻断，不是每条无法访问的引用都阻断。',
      '   - 无关既有失败 → 留证，不自动拒绝。已确认只涉及 Source/Boundary 明确排除、且与已承诺消费路径无关的独立功能 → 记录外部评分风险，不单独阻断 `approve`（仍须满足全部 AC 与承诺 Outcome）。',
      '   - 测试来源、失败范围或与真实消费路径的依赖关系不确定 → `needs_human`；不能用一句 "out of scope" 免除真实目标功能失败。',
      '6. 幂等与返工：前轮已记录/已处理的同一反例，没有新证据不得重复创建 finding 或无意义返工；但也不得因「此前提过」自动放行。区分 issue 生命周期与 `issue_results`：issue 可以是 open/working/submitted/resolved/deferred（含人工澄清），但 `issue_results.result` 只能填 `resolved` / `unresolved` / `cannot_tell`；不要把 `clarified` / `deferred` 写进 `issue_results`。确认是 AC 缺口时，suggestion 里说明用 `sdlc_task_issue` 退回 SPEC、补 AC/证据后复验；不要在 VERIFYING 里直接改标准。',
      '',
      '## 交付路径检查（与逐条 AC 并列，AC 全 `met` 不能替代它）',
      '',
      '1. 找到这次变更**直接目标功能**的真实消费入口——调用它的构建命令、CLI、',
      '   集成测试或上层调用路径（不是作者新增的测试，也不是你自己写的探针），',
      '   运行一次，把命令和关键输出写进 `evidence`。',
      '2. 如果该入口在当前代码上**失败**（异常、构建中止、`NameError` / `AttributeError`）：',
      '   - 把这项检查写进 `unverified`，目标功能的交付完整性记为未确认；',
      '   - **不得 `approve`**：用 `needs_human`；若已确认是本次交付的缺陷，用 `reject` 并给出具体证据。',
      '   - **「改动前的基线也一样失败」不是豁免理由**：它只能说明不是本次引入，',
      '     不能说明交付满足验收。',
      '   - **任务说明里的 "out of scope" 只决定你要检查什么，不构成外部验收的证据**：',
      '     如果被声明排除的模块正是该功能真实消费路径的一部分且当前失败，按本条处理。',
      '3. 与变更目标无关的既有失败（在改动前的基线上同样存在、位于无关子系统）不触发第 2 条；',
      '   如实列进 `unverified` 即可。',
      '4. 如果你能从上游仓库、相邻 commit 或 sdist 取得/重建官方验收测试：运行它。',
      '   先判断失败是否落在本次承诺的真实消费路径/必要依赖上：',
      '   - 是：**不得 `approve`**；可证实本次交付缺陷 → `reject`；依赖关系不确定 → `needs_human`。',
      '   - 已确认只涉及 Source/Boundary 明确排除、且与已承诺消费路径无关的独立功能 → 记录外部评分风险（这是评分风险，不是可忽略的探针），但不单独阻断 `approve`；仍须满足全部 AC 与承诺 Outcome。',
      '   不能用一句 "out of scope" 免除真实目标功能失败。与任务说明或本地 oracle 冲突、',
      '   无法确定哪个是官方口径时，用 `needs_human`；不要仅凭重建测试就 `reject`。',
      '',
      '## 输出',
      '',
      '用 structured_output 提交裁决。若证据不足以判断，用 status="needs_human" 并把问题列在 unverified 里。',
      '`unverified` 里与本次交付直接相关的项，不能被 `approve` 掩盖：出现这类项时顶层裁决不得为 `approve`。',
      '有 unverified 时，逐项给出 unverified_scope：index 是 unverified 的零起始下标；impact=required 表示影响本次验收或承诺交付，criterion_ids 列出受影响的全部 AC/EXTRA 编号，reason 简述需求依据。若影响承诺 Outcome 但没有对应 AC，编号数组可为空，仍须 needs_human。',
      'findings 中的 missing_evidence 若妨碍验收/交付判断，也要在 unverified 中列出并关联；不能只留在 finding 或 summary 里，同时把受影响的 AC 判 met。',
      '只有确认与本次承诺及其必要依赖无关时才填 impact=outside_scope，criterion_ids 必须为空，reason 引用 Source/Boundary 说明为何无关。不能用“基线也失败”“没环境”或“只跑了单测”作为排除依据。影响不确定时按 required 留待确认。',
      '每个未验证事项的下标恰好出现一次，不重复抄写其正文。插件将关联的 met 更正为 cannot_tell；影响缺失/非法或 required 未收口时不能 approve。没有未验证事项可省略这两个数组。',
      '',
      '### ⚠️ `evidence` 字段写成"命令 + 观测到的结果"，不要写成散文',
      '',
      '实测教训：把长段中文叙述塞进 `evidence`，会让这个工具调用的参数在生成时',
      '**整段失败**（实测：一次 5 条判据的验证，参数流直接为空，`tool input is invalid JSON`，',
      '验证者做了 72 次工具调用的成果全部作废，只能退回 needs_human）。',
      '参数是逐字流式生成的，字符串越长、转义字符越多，越容易写崩。',
      '',
      '所以：',
      '',
      '- **每条 `evidence` 控制在 2-4 行**：一行可复跑的**命令**，紧跟关键**观测行**。',
      '  这两样就够别人复核了，不需要把推理过程也写进去。',
      '- 更长的输出、脚本内容、完整日志 → **写进文件**（你有 bash，可以写 /tmp），',
      '  然后在 `evidence` 里写这个文件路径。人能从文件里复核，而参数不用扛着它。',
      '- `summary` 只写结论和**最关键的那几条证据**，不要复述探索过程。',
      '- 宁可在 `evidence` 里给出**一条命令**，也不要把命令的输出整段粘进来。',
    ].join('\n'),
  );

  return parts.join('\n');
}
