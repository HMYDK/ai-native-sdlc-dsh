/**
 * @ai-native-sdlc-plugin/dsh-sdlc/task
 *
 * AI 原生 SDLC 的**任务状态与制品链**。
 *
 * 它只做三件事：
 *   1. 建任务目录，并写下 `state.yaml` + `intent.md` 骨架
 *   2. 报告状态、制品清单、**缺失项**、以及与磁盘的一致性
 *   3. 迁移状态，**先校验准入门槛**，并把迁移追加进 history
 *
 * 它**不做**的事（有意为之）：
 *   · 不持有状态——每次读 `state.yaml`。Git 才是事实来源（手册 §2.2）
 *   · 不代理发布授权——那是 Git/CI 层的事
 *   · 不记录审批人——本仓库不需要审批归属
 *
 * 代价（明确记录）：手改 `state.yaml` 能跳过门槛。客户端控制的上限是
 * "让违规显眼、让误操作变难"，不是"让违规不可能"。
 */

import type { Context } from '@deepseek-ai/cordis';
// 必须显式 import：`ctx.fs` 由 dsh-fs 的 declaration merging 提供，
// 不 import 它的类型就看不到这个属性（tsc 会报 Property 'fs' does not exist）。
import type { FsTarget } from '@deepseek-ai/dsh-fs';
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox';
// 显式 import 只为触发 declaration merging —— `ctx.sandboxPolicy` 由它提供。
// 不 import 就看不到这个属性（tsc: Property 'sandboxPolicy' does not exist）。
import type { SandboxPolicyService as _SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { JSON_SCHEMA, load as parseYaml } from 'js-yaml';
import {prepareStageAcceptance} from './acceptance.js';
import {
  applyAdvance,
  checkAdvance,
  checkConsistency,
    checkPriorResponse,
  isStatus,
  KNOWN_ARTIFACTS,
  normalizeArtifactPath,
  normalizeTaskId,
  parseTaskState,
  REQUIRED_ARTIFACTS,
  requiresSpecReview,
  serializeTaskState,
  STATUSES,
  TASKS_DIR,
  taskDirFor,
    type PriorVerification,
  type TaskState,
  type TaskStatus,
} from './state.js';

export const name = 'sdlc-task';

/**
 * 依赖的 Cordis 服务。
 * `fs` 走 harness 的文件系统（尊重沙箱与观察策略），而不是直接 import node:fs。
 * `sessionProjections` 不在列表里——本插件不读会话状态。
 */
// `sandbox` 必须在列表里：文件写入要按会话的沙箱策略解析（否则会用到
// 沙箱的**默认根**而不是会话 cwd，写入被拒——实测踩到过）。
export const inject = ['tools', 'fs', 'systemPrompt', 'sandboxPolicy'];

export const Config = z.object({
  /** 任务目录所在位置，相对仓库根。默认 `.ai/tasks`。 */
  tasksDir: z.string().default(TASKS_DIR),
});

interface SdlcTaskConfig {
  tasksDir: string;
}

/**
 * 从工具执行上下文取 session 的工作目录，作为**仓库根**。
 *
 * 官方 fs 工具的写法就是 `exec.agent?.session.header.cwd`——`Agent` 本身
 * 只暴露 `id`，cwd 在 session header 上。逐层用可选链，任一环缺失都返回
 * undefined（而不是抛错），由调用方给出可读的错误。
 *
 * 这是刻意的简化：多仓库工作区需要显式传 repo 参数，等真有需求再加。
 */
export interface TaskPaths {
  repoRoot: string;
  taskDir: string;
  stateFile: string;
}

function pathsFor(cfg: SdlcTaskConfig, exec: { agent?: unknown }, taskId: unknown): TaskPaths {
  const repoRoot = requireSessionCwd(exec, 'sdlc-task');
  const id = normalizeTaskId(taskId);
  // 注意：这里用配置的 tasksDir 而不是常量，但 taskDirFor 用常量。
  // 保持简单：配置只允许改目录名，路径拼接交给一个函数。
  const base = `${repoRoot}/${cfg.tasksDir.replace(/\/+$/, '')}`;
  const taskDir = cfg.tasksDir === TASKS_DIR ? taskDirFor(repoRoot, id) : `${base}/${id}`;
  return { repoRoot, taskDir, stateFile: `${taskDir}/state.yaml` };
}

/**
 * 解析选项：**必须把会话 cwd 传进去**。
 *
 * 官方 fs 工具的做法是 `sessionResolveOptions(exec, policy?.workspaceRoot)`——
 * `policy.workspaceRoot` 优先于 `session.header.cwd`。不传的话解析会落到
 * 沙箱的默认根上，于是"写自己仓库里的文件"被判成越界
 * （`file access denied under workspace-write mode`）。实测踩到过。
 */
/**
 * 解析本次调用的沙箱策略（写操作专用）。
 *
 * 服务名是 **`ctx.sandboxPolicy`**（策略），不是 `ctx.sandbox`（执行器）。
 * 策略从 **session** 推导：会话的 cwd 就是它的 workspace-write 边界。
 * 所以必须把 `exec.agent.session` 传进去——否则会落到部署的 fallback 根，
 * 于是"写自己仓库里的文件"被误判成越界（实测踩到过）。
 */
/** 读 + 解析 state.yaml。文件不存在时返回 undefined（而不是抛错）。 */
async function readState(
  ctx: Context,
  paths: TaskPaths,
  taskId: string,
  exec: { agent?: unknown; signal?: AbortSignal },
): Promise<TaskState | undefined> {
  const target = await ctx.fs.resolve(paths.stateFile, resolveOptions(exec));
  const info = await ctx.fs.stat(target, exec.signal);
  if (info === undefined || info.type !== 'file') return undefined;
  const text = await ctx.fs.readText(target, exec.signal);
  let raw: unknown;
  try {
    // 必须用 JSON_SCHEMA：默认 schema 会把 `2026-10-07T10:00:00.000Z` 解析成
    // **Date 对象**，于是"时间戳是字符串"的校验会失败，读任何正常写出的
    // state.yaml 都会报"缺少 created"。这是实测踩到的坑。
    raw = parseYaml(text, { schema: JSON_SCHEMA });
  } catch (e) {
    throw new Error(
      `state.yaml 解析失败（${paths.stateFile}）：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return parseTaskState(taskId, raw);
}

/** 写 state.yaml。 */
async function writeState(
  ctx: Context,
  paths: TaskPaths,
  state: TaskState,
  exec: { agent?: unknown; signal?: AbortSignal },
): Promise<void> {
  const policy = await writePolicy(ctx, exec);
  const target = await ctx.fs.resolve(paths.stateFile, resolveOptions(exec, policy?.workspaceRoot));
  await ctx.fs.writeText(target, serializeTaskState(state), {kind:'createIfAbsent'}, exec.signal, policy);
}

/**
 * 一次性探完 state.yaml 里登记的制品在磁盘上是否存在，返回**同步可查**的表。
 *
 * 为什么这样做：`checkConsistency` / `checkAdvance` 刻意是同步纯函数
 * （这样能脱离 DSH 单测），而文件探测必然是异步的。在边界上换算一次，
 * 比把纯函数改成异步、或塞进丑陋的同步桩要好。
 */
async function probeArtifacts(
  ctx: Context,
  paths: TaskPaths,
  state: TaskState,
  exec: { agent?: unknown; signal?: AbortSignal },
): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  for (const rel of Object.values(state.artifacts)) {
    try {
      const target = await ctx.fs.resolve(
        `${paths.taskDir}/${rel}`,
        resolveOptions(exec),
      );
      const info = await ctx.fs.stat(target, exec.signal);
      out.set(rel, info !== undefined && info.type === 'file');
    } catch {
      out.set(rel, false);
    }
  }
  return out;
}

/**
 * 把模型传来的 `artifacts` 参数收敛为 `Record<string, string>`。
 *
 * 参数 DSL 的 `json` 节点是"任意 JSON 值"，运行时类型宽于声明。
 * 这里显式收窄：非字符串值静默丢弃，避免把对象塞进制品路径位。
 */
function coerceArtifactMap(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v !== '') out[k] = v;
  }
  return out;
}

import { requireSessionCwd, resolveOptions, sessionCwd, writePolicy } from '../shared/helpers.js';
import {recordTask} from '../shared/task-recording.js';
import {mutateTask} from './io.js';
import {checkSubmission, requireIdle} from './flow.js';
import {checkApproval} from './approval.js';
import {registerIssueTool} from './issues.js';
import {requireCurrentSpecReview} from './spec-review.js';

export function apply(ctx: Context, config: SdlcTaskConfig): void {
  const cfg = config;
  registerIssueTool(ctx, cfg.tasksDir);

  // ────────────────────────────────────────────────────────────── 建任务
  ctx.tools.register(
    defineTool({
      name: 'sdlc_task_create',
      description:
        'Create a task: makes the task directory and writes state.yaml (status=INTENT). The task directory is ' +
        'the durable home for the artifact chain; state.yaml is the source of truth and lives in git, so it is ' +
        'human-readable and hand-editable. ' +
        'NOTE: no intent.md is written — author it with sdlc_artifact_write, then register it via the ' +
        '`artifacts` parameter of sdlc_task_advance. Advancing out of INTENT requires the intent artifact, so ' +
        'an un-authored intent cannot move forward.',
      parameters: {
        task_id: {
          type: 'string',
          required: true,
          description: 'Task identity, e.g. "PROJ-1024". Normalized to uppercase; A-Z 0-9 and hyphens.',
        },
        title: { type: 'string', required: true, description: 'One-line human title for the task.' },
        problem: {
          type: 'string',
          description:
            'Optional: what problem this solves, in the requester\'s own words. Recorded as context only — the ' +
            'intent artifact itself is authored separately with sdlc_artifact_write.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task: { type: 'string', required: true },
            status: { type: 'string', required: true },
            task_dir: { type: 'string', required: true },
            state_file: { type: 'string', required: true },
            created: { type: 'array', required: true, items: { type: 'string' } },
            recording_errors: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_a, v) => {
          const o = v as { task?: unknown; status?: unknown; task_dir?: unknown; recording_errors?: string[] };
          return [
            {
              type: 'text',
              text: `任务 ${String(o.task)} 已创建（${String(o.status)}）\n目录：${String(o.task_dir)}${o.recording_errors?.length ? `\n执行记录不完整：${o.recording_errors.join("；")}` : ""}`,
            },
          ];
        },
      },
      async execute(args, exec) {
        const paths = pathsFor(cfg, exec, args.task_id);
        const id = normalizeTaskId(args.task_id);

        const existing = await readState(ctx, paths, id, exec);
        if (existing !== undefined) {
          throw new Error(
            `任务 ${id} 已存在（状态 ${existing.status}）：${paths.stateFile}。` +
              '用 sdlc_task_status 查看它，不要重复创建。',
          );
        }

        const now = new Date().toISOString();
        const state: TaskState = {
          task: id,
          title: args.title,
          status: 'INTENT',
          created: now,
          updated: now,
          // 刻意**不**登记 intent，也不生成占位文件。
          //
          // 实测发现的「两份真相」：create 原来写一个 intent 骨架，而
          // sdlc-artifact 的 skeletonFor 也生成骨架——两者是**不同的产物**
          // （模板分别住在两个插件里）。后果：
          //   ① 同一件事两份真相，会漂移
          //   ② 写真实意图必须覆盖那个占位文件，于是每个任务的第一步都是
          //      「先碰一次拒绝，再加 overwrite」——训练效果更糟：人会学会
          //      无脑加 overwrite，那道防**静默替换**的防线就失效了
          //
          // 现在：建任务与写意图是两件事，意图由 sdlc-artifact 写。
          // 没写意图就前进会被门槛拦住——对的，意图本就是前进的前提。
          artifacts: {},
          history: [{ at: now, from: '', to: 'INTENT', reason: '任务创建' }],
        };

        await writeState(ctx, paths, state, exec);
        const recordingErrors=await recordTask(ctx,{kind:'created',task_dir:`${cfg.tasksDir.replace(/\/+$/, '')}/${state.task}`,state},exec);

        return {
          task: id,
          status: state.status,
          task_dir: paths.taskDir,
          state_file: paths.stateFile,
          created: ['state.yaml'],
          ...(recordingErrors.length?{recording_errors:recordingErrors}:{}),
        };
      },
    }),
  );

  // ────────────────────────────────────────────────────────────── 查状态
  ctx.tools.register(
    defineTool({
      name: 'sdlc_task_status',
      description:
        'Report a task\'s current status, its artifact index, what is MISSING for that status, and whether ' +
        'state.yaml agrees with the files on disk. Use this to find out what the next required artifact is ' +
        'instead of guessing.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Task identity, e.g. "PROJ-1024".' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task: { type: 'string', required: true },
            title: { type: 'string', required: true },
            status: { type: 'string', required: true },
            consistent: { type: 'boolean', required: true },
            artifacts: { type: 'array', required: true, items: { type: 'string' } },
            missing_for_status: { type: 'array', required: true, items: { type: 'string' } },
            missing_on_disk: { type: 'array', required: true, items: { type: 'string' } },
            next_required: { type: 'array', required: true, items: { type: 'string' } },
            spec_review_id: { type: 'string' },
            spec_review_cycle: {type: 'json'},
            workflow: {type: 'json'},
            history: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
        render: (_a, v) => {
          const o = v as {
            task?: unknown;
            title?: unknown;
            status?: unknown;
            consistent?: unknown;
            artifacts?: unknown;
            missing_for_status?: unknown;
            missing_on_disk?: unknown;
            next_required?: unknown;
            spec_review_id?: string;
            spec_review_cycle?: {status: string; used: number; limit: number};
            workflow?: {issues?: {id:string;status:string;description:string}[]};
          };
          const list = (x: unknown) => (Array.isArray(x) && x.length ? x.join(', ') : '（无）');
          return [
            {
              type: 'text',
              text: [
                `任务 ${String(o.task)} — ${String(o.title)}`,
                `状态：${String(o.status)}    自洽：${o.consistent === true ? '是' : '**否**'}`,
                `已登记制品：${list(o.artifacts)}`,
                `当前状态缺失：${list(o.missing_for_status)}`,
                `磁盘上找不到：${list(o.missing_on_disk)}`,
                `下一状态所需：${list(o.next_required)}`,
                ...(o.spec_review_cycle ? [`SPEC 审查派发：${o.spec_review_cycle.used}/${o.spec_review_cycle.limit} (${o.spec_review_cycle.status})`] : []),
                ...(o.spec_review_id ? [`登记的 SPEC 审查：${o.spec_review_id}`] : []),
                ...(o.workflow?.issues ?? []).filter(i => i.status !== 'resolved').map(i => `${i.id} [${i.status}] ${i.description}`),
              ].join('\n'),
            },
          ];
        },
      },
      async execute(args, exec) {
        const paths = pathsFor(cfg, exec, args.task_id);
        const id = normalizeTaskId(args.task_id);
        const state = await readState(ctx, paths, id, exec);
        if (state === undefined) {
          throw new Error(
            `任务 ${id} 不存在：${paths.stateFile}。先用 sdlc_task_create 创建。`,
          );
        }
        const presence = await probeArtifacts(ctx, paths, state, exec);
        const report = checkConsistency(state, (rel) => presence.get(rel) === true);

        // 下一状态的准入门槛（用于回答"下一步该产出什么"）
        const idx = STATUSES.indexOf(state.status);
        const nextStatus = idx >= 0 && idx + 1 < STATUSES.length ? STATUSES[idx + 1] : undefined;
        const nextRequired = nextStatus === undefined ? [] : [...REQUIRED_ARTIFACTS[nextStatus]];

        return {
          task: state.task,
          title: state.title,
          status: state.status,
          consistent: report.missingForStatus.length === 0 && report.missingOnDisk.length === 0,
          artifacts: Object.entries(state.artifacts).map(([k, v]) => `${k}=${v}`),
          missing_for_status: report.missingForStatus,
          missing_on_disk: report.missingOnDisk,
          next_required: nextRequired,
          ...(state.spec_review_cycle ? {spec_review_cycle: JSON.parse(JSON.stringify(state.spec_review_cycle))} : {}),
          ...(state.spec_review ? {spec_review_id: state.spec_review.id} : {}),
          ...(state.workflow ? {workflow: JSON.parse(JSON.stringify(state.workflow))} : {}),
          history: state.history.map((h) => `${h.at} ${h.from}→${h.to}: ${h.reason}`),
        };
      },
    }),
  );

  // ────────────────────────────────────────────────────────────── 迁移状态
  ctx.tools.register(
    defineTool({
      name: 'sdlc_task_advance',
      description:
        'Move a task to a new status. Refuses unless the target status\'s required artifacts are registered in ' +
        'state.yaml. Moving forward to PLANNED or any later stage requires a current independent SPEC review with all findings closed, including stage skips. Entering PLANNED or later from INTENT/SPEC also registers the full Spec acceptance list and whole-file fingerprint. Later transitions must match that baseline; changed inputs require a recorded return to SPEC. ' +
        'Required artifacts must also be present on disk, and you must supply a reason. Backward moves are allowed on purpose — ' +
        'discovering a better approach and being unable to revise the plan is the real failure mode.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Task identity, e.g. "PROJ-1024".' },
        to: {
          type: 'string',
          required: true,
          description: `Target status. One of: ${STATUSES.join(' / ')}`,
        },
        reason: {
          type: 'string',
          required: true,
          description: 'Why this transition. Recorded in history — an empty reason is a refused transition.',
        },
        artifacts: {
          type: 'json',
          description:
            'Artifacts to register as part of this transition, e.g. {"spec":"spec.md"}. Paths are relative to ' +
            'the task directory. Registering here (rather than hand-editing state.yaml) keeps the move and the ' +
            'registration atomic — without it there is no way to satisfy the gate for the next status.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            task: { type: 'string', required: true },
            from: { type: 'string', required: true },
            to: { type: 'string', required: true },
            direction: { type: 'string', required: true },
            recording_errors: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_a, v) => {
          const o = v as { task?: unknown; from?: unknown; to?: unknown; direction?: unknown; recording_errors?: string[] };
          return [
            {
              type: 'text',
              text: `${String(o.task)}：${String(o.from)} → ${String(o.to)}（${String(o.direction)}）${o.to === "DONE" ? "\n任务已完成。若 RSI 工具可用，接着调用 sdlc_rsi_analyze(task_id) 复盘执行过程；只有有证据支持的问题才提出插件改进。" : ""}${o.recording_errors?.length ? `\n执行记录不完整：${o.recording_errors.join("；")}` : ""}`,
            },
          ];
        },
      },
      async execute(args, exec) {
        const paths = pathsFor(cfg, exec, args.task_id);
        const id = normalizeTaskId(args.task_id);
        if (!isStatus(args.to)) {
          throw new Error(
            `非法目标状态：${JSON.stringify(args.to)}。允许值：${STATUSES.join(' / ')}`,
          );
        }
        const to = args.to;
        const next = await mutateTask(ctx, exec, paths.taskDir, id, async loaded => {
        requireIdle(loaded);
        // 先把本次要登记的制品并进来，再校验门槛——这样"移动 + 登记"是原子的。
        // 没有这一步，调用方只能手改 state.yaml 才能满足下一状态的门槛，
        // 状态机也就守不住自己的规矩了。
        const toRegister = coerceArtifactMap(args.artifacts);
        let state: TaskState =
          Object.keys(toRegister).length === 0
            ? loaded
            : {
                ...loaded,
                artifacts: {
                  ...loaded.artifacts,
                  ...Object.fromEntries(
                    Object.entries(toRegister).map(([k, v]) => [
                      k,
                      normalizeArtifactPath(id, v),
                    ]),
                  ),
                },
              };

        const prepared = await prepareStageAcceptance(ctx,exec,paths.taskDir,state,to);
        state = prepared.state;
        const presence = await probeArtifacts(ctx, paths, state, exec);
        const review = requiresSpecReview(state.status, to)
          ? await requireCurrentSpecReview(ctx, exec, paths.taskDir, state).then(
              () => ({ok:true} as const),
              (error: unknown) => ({ok:false, problem:error instanceof Error ? error.message : String(error)} as const),
            )
          : undefined;
        const verdict = checkAdvance(
          state.status,
          to,
          state,
          (rel) => presence.get(rel) === true,
          args.reason,
          prepared.spec,
          review,
        );
        if (!verdict.ok) {
          throw new Error(
            `不能迁移到 ${args.to}：\n- ${verdict.problems.join('\n- ')}` +
              '\n提示：可以在同一次调用里用 artifacts 参数登记制品，例如 ' +
              `{"to":"${args.to}","artifacts":{"spec":"spec.md"}}`,
          );
        }

        // ── 重新进入验证前：上一轮被 reject 的判据必须被逐条回应
        //
        // 证据见 `state.ts` 里 `checkPriorResponse` 的注释：一次真实任务里
        // 同一条判据（R3）被 reject 了两次，因为作者修的是"相关的地方"
        // 而不是判据说的那个点，代价是两次 21 分钟的换层验证。
        if (to === 'VERIFYING') {
          checkSubmission(state);
          const prior = state.workflow ? undefined : await readPriorVerification(ctx, paths, state, exec);
          const resp = checkPriorResponse(prior, args.reason);
          if (!resp.ok) {
            throw new Error(
              `不能重新进入验证：上一轮有 ${resp.outstanding.length} 条判据没达标，` +
                `而理由里没有逐条点到：\n` +
                resp.unaddressed.map((id) => `- ${id}`).join('\n') +
                '\n\n请针对每一条说明：**改了什么、怎么证明改对了、证据在哪个文件里**。' +
                '\n（修了"相关的地方"不等于修了判据说的那件事 —— 上一轮就是这个原因多花了 20 分钟。）' +
                '\n\n上一轮没达标的判据：\n' +
                resp.outstanding
                  .map((o) => `- ${o.id ?? '(无标识符)'}: ${o.text}`)
                  .join('\n'),
            );
          }
        }

        if ((to === 'REVIEWING' || to === 'DONE') && verdict.direction === 'forward') {
          await checkApproval(ctx, exec, paths.taskDir, state, to === 'DONE');
          // The final approval check snapshots the repo and can outlive a draft edit.
          await requireCurrentSpecReview(ctx, exec, paths.taskDir, state);
        }
        const updated = applyAdvance(state, to, args.reason);
        return {state: updated, value: {updated, from: state.status, direction: verdict.direction}};
        });
        const recordingErrors = await recordTask(ctx, {kind:'advanced',task_dir:`${cfg.tasksDir.replace(/\/+$/, '')}/${id}`,state:next.updated},exec);
        return {task:id,from:next.from,to:next.updated.status,direction:next.direction,
          ...(recordingErrors.length ? {recording_errors:recordingErrors} : {})};
      },
    }),
  );

  // ────────────────────────────────────────────────────────────── 方法论引导
  ctx.systemPrompt.section({
    name: 'sdlc:task-policy',
    order: 690,
    text: [
      '## 任务与制品链（AI 原生 SDLC）',
      '',
      '`.ai/tasks/<TASK-ID>/state.yaml` 是任务状态与制品索引的**事实来源**，它进 git、人可读、也可手改。',
      '',
      '- 开始一项工作时先 `sdlc_task_create`（它只建 `state.yaml`，**不生成 `intent.md`**）；',
      '  意图用 `sdlc_artifact_write` 写，随 `sdlc_task_advance` 的 `artifacts` 参数登记。',
      '- 不确定缺什么就先 `sdlc_task_status`。',
      '- 状态迁移用 `sdlc_task_advance`，它会**拒绝**缺制品或没给原因的迁移。',
      '- PLANNED 的计划同时安排实现和自检：核心需求写清检查动作、通过标准、准备条件、执行时机与证据位置；检查紧跟对应实现步骤，不把关键使用路径留到独立验证才首次尝试。',
      '  环境、账号或测试数据不足时，把查明和准备写进工作顺序；在已获授权范围内解决，需外部权限或需求取舍时才提出具体问题。未执行的检查如实记为未验证。',
      '- IMPLEMENTING 按计划持续自检：先读取当前 Spec、plan 的 Order of work / Proof 和已有执行记录，准备本步所需环境、账号与测试数据；恢复任务时从未完成的检查继续。',
      '  每完成一个可验证的功能就执行对应检查：局部逻辑跑针对性单测，页面保存、写库或后续业务流程执行相应真实路径。自检使用现有运行工具，不为每一步派发 sdlc_verify。',
      '  检查失败先定位并修复，再重跑失败项及受影响的检查；影响后续步骤的失败先解决，不依赖它的工作可以继续。不能通过放宽断言或缩减验收范围把失败改成通过。',
      '  环境等外部条件未满足时记录具体缺口、已尝试动作和下一步；未执行保持未验证。相同失败且没有新信息时停止盲目重跑，确需外部权限或需求取舍再提出具体问题。',
      '  代码、测试、配置或数据变化后，将受影响的旧通过记录标为待重跑；确认构建产物来自当前代码再执行。未受影响的结果可保留并说明依据，不要求每次重跑全套测试。',
      '  沿用计划约定的任务证据文件；没有单独文件就记录在 plan.md 的 Proof。按 AC ID 记实际命令或操作、预期与观察结果、通过/失败/未执行（含待重跑）、执行时间、环境/数据标识和代码版本；未提交改动注明相关 diff 或文件指纹，不能只写 HEAD。',
      '  保存关键输出及日志引用，保留失败与修复后重测的关联，避免记录凭据或无关敏感数据。记录是作者自检结果，不得称为独立验证已确认。',
      '  进入 VERIFYING 前对照完整 AC 清单汇总当前结果和缺口；已有单独证据文件可用 artifacts 登记相对任务目录的路径（如 {"proof":"proof.md"}），再通过 sdlc_verify 的 test_evidence 交接摘要与文件位置。没有单独文件时直接引用已登记的 plan。',
      '- 回退是允许的：发现了更好的方案就退回 `PLANNED` 改计划，**不要**硬着头皮往下走。',
      '- 制品路径写在 `state.yaml` 的 `artifacts` 里，是相对任务目录的路径。',
      '- ⚠️ **一项工作的全过程放同一个任务里，不要拆成两个。**',
      '  典型反例（实测）：先建一个"复现"任务把缺陷查清并写回归测试，',
      '  验收后又建一个"修复"任务。结果是——两个任务都对**同一份测试文件**',
      '  做了独立验证（4 次裁决、共约 25 分钟），而第二个任务的改动只有 **1 行**。',
      '  上游那份 `approve` 对新任务**没有任何效力**，因为任务之间不继承验证结论。',
      '',
      '  所以：**调查 → 界定 → 修复**都在一个任务里走完。',
      '  中途发现"其实要先改别的东西"，用**回退**（`VERIFYING → PLANNED`）表示范围变化，',
      '  不要另开任务——回退是允许的，而且 `history` 会如实留下这次回退。',
      '',
      '  **什么时候才该另开任务**：换了对象（另一个缺陷、另一个模块），',
      '  而不是换了阶段。一个任务里重新验证多次是正常的，',
      '  验证工具逐轮保存裁决。发现问题用 sdlc_task_issue start 同时登记原因和目标阶段，',
      '  修改后 submit 填写证据，再进入 VERIFYING。只有独立复验能关闭问题；普通建议可 defer 说明原因。',
      '  审核发现的问题先 report。不要在 VERIFYING 内直接改产品代码而省略返工；再次验证与任务完成都会检查记录。',
    ].join('\n'),
  });
}

/**
 * 读上一轮的 `verification.json`，取出裁决状态与逐条判据。
 *
 * 读不到（第一次验证、文件缺失、JSON 坏了）就返回 `undefined` ——
 * **门槛只在信息齐全时生效**。一个因为"读不出来"就拦人的门槛，
 * 会让人以为流程坏了，而它其实是好的。
 */
async function readPriorVerification(
  ctx: Context,
  paths: TaskPaths,
  _state: TaskState,
  exec: { agent?: unknown; signal?: AbortSignal },
): Promise<PriorVerification | undefined> {
  try {
    // 与 probeArtifacts 同一套解析方式（`resolveOptions(exec)` 带 cwd），
    // 免得又踩"resolve 不带 cwd → 落到部署 fallback 根"那个坑（pitfalls §11.1）。
    const target = await ctx.fs.resolve(
      `${paths.taskDir}/verification.json`,
      resolveOptions(exec),
    );
    const raw = await ctx.fs.readText(target, exec.signal);
    const doc = JSON.parse(raw) as {
      verdict?: { status?: unknown; criteria_results?: { criterion?: unknown; result?: unknown }[] };
    };
    const v = doc.verdict;
    if (!v || typeof v.status !== 'string') return undefined;
    const criteria = (v.criteria_results ?? [])
      .map((c) => ({
        criterion: typeof c.criterion === 'string' ? c.criterion : '',
        result: typeof c.result === 'string' ? c.result : '',
      }))
      .filter((c) => c.criterion !== '');
    return { status: v.status, criteria };
  } catch {
    return undefined;
  }
}
