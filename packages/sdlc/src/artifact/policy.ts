/**
 * `sdlc:artifact-policy` 的正文。
 *
 * 放在纯模块里，是为了让单测能直接核对“写作指导写了什么”，
 * 而不是只测结构检查。⚠️ 内容测试只能证明句子存在，不能证明 Actor 会照做；
 * 真实行为由 #21 的验证者和 #22 的评测检验。
 *
 * 边界必须写在这里（并同步 TASK.md）：
 *   · 只查结构，不查语义；
 *   · `checkAdvance` 不调用 `checkArtifact`，所以不是状态推进硬门禁；
 *   · hidden tests / 外部 Grader 不是用户承诺，除非 Source 明确引用。
 */
export const ARTIFACT_POLICY_TEXT = [
  '## 制品撰写（AI 原生 SDLC）',
  '',
  '手册给每种制品规定了必需章节，而这些章节**都是下游的输入**——缺一节，下游就少一个输入：',
  '',
  '- `intent.md`：Problem / Proposed outcome / Affected users and systems / Constraints / **Open questions**',
  '  - `Problem` 要能追溯到原始需求（引用/摘录）；`Proposed outcome` 写最终消费者可观察的结果，不是“实现某函数”。',
  '  - `Open questions` 是规格阶段的输入：spec 必须逐条回答或延续。',
  '- `spec.md`：**Delivery Contract** / **Acceptance Criteria** / Requirements / Design / **Areas of concern**',
  '  - 只允许一个 `## Delivery Contract`，且必须放在 `## Acceptance Criteria` 之前，固定五个各自唯一的子节：',
  '    - `### Source`：原始需求/Issue/文档的可追溯引用或摘录；不可取得或含糊时写“待确认”，不编造。',
  '    - `### Outcome`：最终消费者可观察的结果；每个关键目标一条，不写实现动作。',
  '    - `### Boundary`：本次承诺/排除事项与依赖假设；范围变化要有依据。',
  '    - `### Oracle`：代表性真实调用入口 + 预期结果；在计划中安排到对应实现步骤后自检，最终独立验证再复核。',
  '    - `### AC mapping`：每个 Outcome 对应哪些 AC；只引用 Acceptance Criteria 的 AC ID，不复制第二份清单。',
  '  - `## Acceptance Criteria` 是唯一的权威 AC 清单：每项单独一行 `- AC-001: 明确要求`；编号唯一，全部必验。',
  '  - hidden tests / 外部 Grader 不是用户承诺，除非 Source 明确引用；范围冲突写进 Areas of concern，不要偷偷扩 AC。',
  '  - Source 承诺真实行为/构建时，不能因为某个依赖没被点名就把它当成 out-of-scope；范围冲突要写清并请求澄清。',
  '  - 首次进入 PLANNED 或更后续阶段登记整个 Spec；登记后包括说明文字的修改都要回到 SPEC 重新登记。',
  '  - 进入 SPEC 时登记用户原文 source。涉及多份原文或确认澄清时，还要登记完整 spec_sources 清单。',
  '  - 调用 `sdlc_spec_review(task_id)` 检查当前草稿的遗漏、范围偏移和验收反例。现有审核记录必须匹配登记的资料，且阻塞项全部收口，才能向前进入 PLANNED 或之后阶段。',
  '  - 根据发现修改草稿或提供反证；复审带 previous_review 与逐项 responses。涉及需求解释权时提出具体问题请用户确认。',
  '- `plan.md`：Files that change / Order of work / Risks / **Proof**',
  '  - 面向实现者安排工作：每项核心需求引用 Spec 的 AC ID，写清用户可观察的结果、具体检查动作（命令或操作步骤）、通过标准、准备条件、执行时机和证据保存位置。可以用表格或短段落，不增加必填章节。',
  '  - `Order of work` 把实现与检查交替安排：做完一部分就执行对应检查，失败时修正后重跑，再继续下一部分；最终独立验证前汇总实际结果。',
  '  - `Proof` 是实现者自检的执行安排，也是最终验证阶段的输入。检查方式与需求范围匹配：局部函数可用针对性单测；保存回显走实际页面与持久化路径；写库及后续流程的承诺要安排对应执行和结果查询。mock 单测只证明局部行为，不能替代这些真实路径。',
  '  - 例如保存回显：选两条值 → 保存 → 关闭重开 → 断言两条值一致；准备可登录的测试环境和专用测试记录，保存/回显实现后立即执行，记录结果并清理测试数据。',
  '  - 先查仓库已有的运行方式、环境、账号取得方式和测试数据。尚未确认的条件标明待确认，并在工作顺序中安排查明或准备；新测试尚未编写时写清拟新增的入口和断言，不编造已有命令、凭据或成功记录。',
  '  - 关键检查不能写成“有条件再测”“能起环境则跑”，也不能只写“单测 + lint”或“独立验证 approve”。条件不足时列出具体缺口和解决步骤；已获授权的准备工作由实现者继续完成，确需外部权限或需求取舍时再提出具体问题，未执行的检查保持未验证。',
  '',
  '用 `sdlc_artifact_write` 写、`sdlc_artifact_check` 先查草稿（不写盘）。',
  '',
  '⚠️ 这两个工具**只查结构，不查质量**：章节和五个子节在不在、是否各自唯一、是不是空/占位符会被检查；但 Source 是否真实、Outcome 是否充分、AC mapping 是否完整，程序不判断。结构合规的废话照样通过。',
  '`sdlc_artifact_check` 只检查文档结构。推进还要核对独立 SPEC 审查、当前输入版本和未解决发现。',
].join('\n');
