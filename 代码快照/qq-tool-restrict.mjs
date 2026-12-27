// QQ 桥接安全硬边界：只允许 QQ MCP 工具与少量无害模型侧工具。
//
// 本文件是 qq-agent-presets bundle 里的**唯一权威实现**，由 qq-chat / qq-chat-v2 两个
// agent preset 的 qq-tool-restrict 行共同引用（dsh/agent-presets/<preset>/qq-tool-restrict.mjs
// 只是个 re-export 壳，避免出现两份会漂移的实现）。
//
// 为什么引用方式是「包名/子路径」而不是 `./qq-tool-restrict.mjs`（DSH 0.1.7 的机制变化）：
//   0.1.5 的 preset 是 ~/.dsh/.agent-presets/<preset>/ 目录，相对名按 preset 目录解析；
//   0.1.7 的 preset 变成一条 loader 行，子行 name 按**声明它的 loader 上下文**
//   （= profile 目录 file:///…/.dsh/profiles/<profile>/）解析，因此 `./x.mjs` 会去找
//   profile 根目录下的文件（不存在）。bundle patch 文件只对 insert 行自己的 name 做
//   「相对 patch 文件锚定」（dsh-app-boot 的 anchorInsertedPluginNames），不会走进
//   preset 行的 config.plugins —— 所以守卫只能用**从 profile 目录可解析的裸说明符**。
//   该包以 link: 依赖注册在 profile package.json，node_modules junction 由
//   scripts/setup-dsh.mjs（或 dsh-super-injector 的 dev_heal_links）维护：
//   不写死任何绝对路径，仓库搬家后重建链接即可。
// 作用：
//  1) 用 tools.restrict 把本地执行/文件类工具与开发工具从**工具清单**里隐藏（注册期）；
//  2) 用 tools.guard 白名单兜底：任何不在允许范围内的工具，执行时一律拒绝。
//
// ⚠️ 第 1 条是铁律 L7 的落点，不是"附注"：仿真会话的 preset 永不包含本地工具。
//    `tools.guard` 只能拒绝**执行**，工具名仍会出现在模型的 schema 里——
//    那既不满足"仿真会话不得拥有本地执行能力"的注册期要求，也会诱导模型去调它。
//    所以本地工具必须同时出现在下面的 restrict 名单里。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OWNER_TOOLS, isOwnerAgent, nativeModeEnabled, isGameTurn, GAME_READ_TOOLS } from './numen-owner-policy.program-20261029.mjs'
import { apply as applyOwnerTools } from './qq-numen-owner-tools.program-20261029.mjs'
// web-play owner-private policy inlined below (keeps VM audit tests import-free)

export const name = 'qq-tool-restrict'

export const inject = ['tools']

/**
 * 本地执行 / 文件访问 / 进程控制类工具：仿真会话**不得**拥有。
 *
 * 名字**逐个核对过** DSH 0.1.7-rc.2 实际注册的工具名（来源包见每条注释），
 * 不是凭印象列举。教训：本名单初版把 `pwsh_persistent`/`bash_persistent`/
 * `cordis`/`goal_write`/`goal_read` 当成工具名，这五个**根本不存在**——
 * 而 `tools.restrict()` 对未知名字会抛错、被下面的 try/catch 逐个吞掉，
 * 于是坏名字**静默失效**。`test-preset-local-tools.mjs` 现在会把本数组与
 * DSH 真实工具名集合求差，专门防这类拼写假名。
 *
 * 2026-09-27 针对 0.1.7-rc.2 重新对账（不是逐个打补丁）：`dsh-tool-cordis` 仍在，
 * 但 `cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop` 四个名字**已被删除**，
 * 现在只注册 `cordis_inspect_list`/`cordis_inspect_query`——旧名字留在名单里
 * 只会换来四条静默失效的 restrict（正是本名单最怕的失败模式），
 * 而新名字能读宿主运行期状态，属于必须隐藏的那一类，所以是**替换**不是删除。
 * 同一轮对账还补上了 0.1.7 新增的两个能力：
 *   - `load_workspace_dependencies`（自带 Python/Node/pnpm 的绝对路径 ⇒ 等于递上执行能力）
 *   - `list_subagent_models`（派生 agent 家族，暴露宿主模型路由配置）
 *
 * 来源包（0.1.7-rc.2）：
 *   dsh-tool-pwsh / -pwsh-persistent   → pwsh（persistent 变体注册的就是 "pwsh"）
 *   dsh-tool-bash / -bash-persistent   → bash（同上）
 *   dsh-tool-fs                        → read / read_image / write / edit
 *   dsh-tool-fs-search                 → glob / grep
 *   dsh-tool-str-replace-editor        → str_replace_editor
 *   dsh-tool-workspace-dependencies    → load_workspace_dependencies
 *                                        （返回内置 Python/Node/pnpm 的绝对路径）
 *   dsh-tool-subagent                  → subagent / subagent_fork / list_subagent_models
 *   dsh-tool-subagent-control          → send_message / interrupt_agent / list_agents
 *   dsh-tool-workflow / -ralph         → workflow / ralph
 *   dsh-tool-jobs                      → job_list / job_output / job_kill
 *   dsh-tool-todo / -skill / -present  → todo_write / skill / present
 *   dsh-tool-goal                      → get_goal / create_goal / update_goal
 *   dsh-tool-cordis                    → cordis_inspect_list / cordis_inspect_query
 *                                        （读宿主运行期状态；0.1.7 已无装载类工具名）
 *   dsh-plugin-guard（web profile bundle）→ dsh_snapshot / dsh_rollback / incident_resolved
 *                                        （读写 package.json/lockfile/patch 并 **spawn pnpm**）
 *   dsh-mode-boost（已装插件，当前未进 bundles）→ dev_mode_set / _status / _subagent
 *                                        （dev_mode_subagent 会派生 agent）
 *
 * ⚠️ 硬证据：2026-08-29 的一次 **qq-chat-v2 仿真会话**记录下来的工具清单里，
 * 除了 MCP 工具就只有 `ask_user_question`、`todo_write`、`dev_mode_*`、
 * `dsh_rollback`、`dsh_snapshot`、`incident_resolved`。也就是说
 * **`dsh_snapshot`/`dsh_rollback` 真的进过仿真会话的 schema**——本名单初版漏了它们。
 *
 * 2026-09-29 针对 DSH 0.2.0-rc.2 重新对账（同样不是逐个打补丁，而是拿安装包重扫）。
 * 对账工具：`node scripts/scan-dsh-tool-names.mjs`（可重复运行；它从已安装的
 * `@deepseek-ai/dsh-*` 里抽真实工具名，与本名单求双向差）。
 * 该轮结论：**旧名字全部还在**（0 个假名，0.1.7 那次替换后没有再次改名），
 * 但 0.2.0 的包里多出 13 个「危险语义」名字是名单没覆盖的，逐条判定如下：
 *
 *   ① 真的会进仿真会话、必须隐藏的（它们在**全局层**，所有 preset 都继承）：
 *      · `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`
 *        —— `dsh-base` 的 `mcp-resources` 行**默认启用**（cordis.patch.yml 里没有
 *        disabled），所以每个 QQ 会话都会继承这三个工具。`read_mcp_resource` 的
 *        `server` 参数可以指向**任意已配置的 MCP server**：用户一旦挂了
 *        filesystem 之类的能力型 MCP，QQ 群就通过它拿到了文件读取权。
 *        这正是 L7 要挡的那类越权路径，因此必须从 schema 里隐藏。
 *   ② 会派生 agent / 执行外部代码（当前只在 DSH 自带 preset 里挂载，QQ preset 不挂；
 *      列进来是**回归网**：别的 composition 一旦把它们推进全局层就被挡住）：
 *      · `subagent_codex` / `subagent_claude_code`（Codex / Claude Code 子智能体）
 *      · `spawn_teammate` / `team_task_create|get|list|update`（实验性 Team 模式）
 *   ③ 等于把插件装载权交出去 ⇒ 任意代码执行：
 *      · `plugin_manager`（安装/卸载/启停插件，内部会 spawn pnpm）
 *   ④ 无人值守的自我调度（`dsh-schedule`，0.2.0 起是可选 bundle）：
 *      · `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`
 */
const LOCAL_EXECUTION_TOOLS = [
  // shell / 进程
  'pwsh', 'bash',
  // 文件读写
  'read', 'read_image', 'write', 'edit', 'str_replace_editor',
  // 文件检索
  'glob', 'grep',
  // 自带运行时（Python/Node/pnpm 的绝对路径）⇒ 等于把"跑代码"递给模型
  'load_workspace_dependencies',
  // 派生 agent 与编排（都能间接拿到 shell）
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  // 插件/cordis 运行期检查：能读宿主状态（0.1.7 起只有这两个名字）
  'cordis_inspect_list', 'cordis_inspect_query',
  // 本机文件 + 进程：plugin-guard 会改写配置并 spawn pnpm
  'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  // 会话/交付/任务面
  // 注意：`todo_write` 与 `ask_user_question` **故意不在**此名单——它们是下面
  // SAFE_EXACT 允许的无害模型侧工具，两边不能自相矛盾。
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  // 0.2.0 新增对账（见上方长注释的 4 类判定）：
  //   ① 全局层默认启用 ⇒ 真的会进仿真会话
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  //   ② 派生 agent / 执行外部代码
  'subagent_codex', 'subagent_claude_code',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  //   ③ 插件装载权（= 任意代码执行）
  'plugin_manager',
  //   ④ 无人值守的自我调度
  'schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete',
  // 已装但当前未进 bundles 的插件（一旦加回就是新口子）
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
]

const KNOWN_DANGEROUS_GLOBAL_TOOLS = [
  // 本地执行面（见上）
  ...LOCAL_EXECUTION_TOOLS,
  // dsh-super-injector / 开发注入器（0.1.7-rc.2 实测注册的全局工具）
  // 说明：这些名字是**运行时**才出现的（注入即注册、卸载即消失），所以只能尽力 restrict；
  // 真正的边界是下面的执行期白名单。
  'dev_build_plugin',
  'dev_clear_routes',
  'dev_fix_patch',
  'dev_heal_links',
  'dev_inject_plugin',
  'dev_injected_list',
  'dev_install_package',
  'dev_plugin_status',
  'dev_release_plugin',
  'dev_reload_package',
  'dev_scaffold_plugin',
  'dev_self_test',
  'dev_stage_add',
  'dev_stage_call',
  'dev_stage_demote',
  'dev_stage_list',
  'dev_stage_promote',
  'dev_uninject_plugin',
]

// 供 test-preset-local-tools.mjs 导入并与 DSH 真实工具名对账，避免两份名单漂移。
export const RESTRICTED_TOOL_NAMES = Object.freeze([...KNOWN_DANGEROUS_GLOBAL_TOOLS])

// 组装期的黑名单兜底集合：restrict() 对「当时还没注册」的名字会抛错并被吞掉，
// 于是晚注册的工具会漏出可见面。这里用同一份名单再兜一次（只减可见面，不改执行权限）。
const RESTRICTED_SET = new Set(RESTRICTED_TOOL_NAMES)

// 执行期白名单：不在这些范围内的工具一律拒绝。
// 前缀覆盖 DSH MCP client 暴露的命名空间工具。
const SAFE_PREFIXES = [
  'mcp__snowluma__',        // QQ：收发消息/表情/语音/记忆/唤醒配置
  'mcp__snowluma-host__',   // QQ 宿主工具：存图/状态等
  'mcp__heybox__',          // 小黑盒：看帖/搜索/草稿/发布/评论/存图
  'mcp__web-search-safe__', // 联网搜索/抓取：只读，SSRF 防护在 MCP 内部
  'mcp__github__',          // GitHub：只读仓库/issue/PR（2026-10-30 恢复）
  'mcp__diary__',           // 日记：只追加，写进她自己的写作目录（2026-10-30 恢复）
  'mcp__minecraft__',       // 旧 Minecraft（未被 routing block 阻断时放行）
]

// 无害模型侧工具：ask_user_question 用于把问题转给管理员/用户，
// todo_write 仅维护任务列表。若后续 preset 不再挂载这些工具，保留无害。
const SAFE_EXACT = new Set([
  'ask_user_question',
  'todo_write',
  'mc_status',
  'mc_last_actions',
  'mcp__numen__list_companions',
  'liuli_books',
]);

const PRIVATE_COMPANION_TOOLS = new Set([
  'liuli_cottage_status',
]);

const OWNER_WEB_TOOLS = new Set([
  'mcp__snowluma__qq_web_play',
  'mcp__snowluma__qq_web_send_screenshot',
  'mcp__snowluma__qq_web_close',
  'qq_web_play',
  'qq_web_send_screenshot',
  'qq_web_close',
]);

// 「分流已启用」标志：该文件存在时，旧 Minecraft MCP（假玩家）工具一律拒绝执行。
// 目的：分类器判 chat 或异常时，琉璃不得绕过 Numen 直接用旧工具操作游戏。
// 开关文件化，避免每次改配置都要动代码；无该文件时行为与改动前完全一致。
const ROUTING_BLOCK_FLAG = path.join(os.homedir(), '.dsh', 'plugins', 'qq-agent-presets', 'numen-routing-block-mc.flag')

const GUARD_STATUS_FILE = path.join(path.dirname(ROUTING_BLOCK_FLAG), 'numen-routing-guard-status.json')

function routingBlockActive() {
  try { return fs.existsSync(ROUTING_BLOCK_FLAG) } catch { return false }
}

function nameIsMcBlocked(name) {
  return typeof name === 'string' && name.startsWith('mcp__minecraft__') && (routingBlockActive() || nativeModeEnabled())
}

// ComfyUI 生图属于本机 GPU 重负载能力：仅允许桥接登记的主人当前 QQ 私聊会话（非群聊、非游戏回合）访问。
function resolveBridgeRootForComfy() {
  const candidates = []
  try { if (process.env?.QQ_BRIDGE_ROOT) candidates.push(process.env.QQ_BRIDGE_ROOT) } catch {}
  try {
    const dshHome = process.env?.DSH_HOME || path.join(os.homedir(), '.dsh')
    candidates.push(path.resolve(fs.realpathSync(path.join(dshHome, 'plugins', 'qq-agent-presets')), '..', '..'))
  } catch {}
  try {
    candidates.push(path.resolve(fs.realpathSync(path.join(os.homedir(), '.dsh', 'plugins', 'qq-agent-presets')), '..', '..'))
  } catch {}
  for (const root of candidates) {
    try {
      if (root && fs.existsSync(path.join(root, 'config.json')) && fs.existsSync(path.join(root, 'state', 'sessions.json'))) {
        return root
      }
    } catch {}
  }
  return null
}

// 主人私聊会话校验（用于日记/小屋等陪伴工具）：不强依赖 numenNative.enabled。
function isOwnerPrivateSession(agent) {
  try {
    if (!agent?.id || agent.id !== agent.session?.id) return false
    const root = resolveBridgeRootForComfy()
    if (!root) return false
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
    const ownerQQ = String(cfg.ownerQQ ?? '').trim()
    if (!/^\d+$/.test(ownerQQ)) return false
    const state = JSON.parse(fs.readFileSync(path.join(root, 'state', 'sessions.json'), 'utf8').replace(/^\uFEFF/, ''))
    const key = `private:${ownerQQ}`
    if (state.sessions?.[key] !== agent.id) return false
    const policy = JSON.parse(state.sessionPolicies?.[key] ?? 'null')
    return Array.isArray(policy) && policy[0] === 'reserved2' && ['qq-chat-v2', 'qq-chat'].includes(policy[1])
  } catch {
    return false
  }
}

function isOwnerQqDrawingSession(agent) {
  try {
    if (!agent?.id || agent.id !== agent.session?.id) return false
    const root = resolveBridgeRootForComfy()
    if (!root) return false
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
    const ownerQQ = String(cfg.ownerQQ ?? '').trim()
    if (!/^\d+$/.test(ownerQQ)) return false
    const state = JSON.parse(fs.readFileSync(path.join(root, 'state', 'sessions.json'), 'utf8').replace(/^\uFEFF/, ''))
    const key = `private:${ownerQQ}`
    if (state.sessions?.[key] !== agent.id) return false
    const policy = JSON.parse(state.sessionPolicies?.[key] ?? 'null')
    return Array.isArray(policy)
      && ['reserved2', 'chat', 'reserved', 'closed-agent'].includes(policy[0])
      && ['qq-chat-v2', 'qq-chat'].includes(policy[1])
  } catch {
    return false
  }
}

function isOwnerQqWebSession(agent) {
  try {
    if (!agent?.id || agent.id !== agent.session?.id) return false
    const root = resolveBridgeRootForComfy()
    if (!root) return false
    if (isGameTurn(agent, root)) return false
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
    if (cfg?.numenNative?.enabled === true && !agent?.session?.snapshotEvents) return false
    if (cfg?.socialV2?.enabled === false || cfg?.socialV2?.tools?.webPlay === false || cfg?.socialV2?.webPlay?.enabled === false) return false
    const ownerQQ = String(cfg?.ownerQQ ?? '').trim()
    if (!/^\d+$/.test(ownerQQ)) return false
    const state = JSON.parse(fs.readFileSync(path.join(root, 'state', 'sessions.json'), 'utf8').replace(/^\uFEFF/, ''))
    const key = `private:${ownerQQ}`
    if (state?.sessions?.[key] !== agent.id) return false
    const policy = JSON.parse(state?.sessionPolicies?.[key] ?? 'null')
    return Array.isArray(policy) && policy[0] === 'reserved2' && ['qq-chat-v2', 'qq-chat'].includes(policy[1])
  } catch {
    return false
  }
}

export function apply(ctx) {
  // Existing conversations retain their preset revision. Mount through this
  // existing fiber so a scoped module reload also updates those conversations.
  applyOwnerTools(ctx)
  // 1) 把已知危险全局工具从 schema 隐藏（restrict 只影响继承的全局层，
  //    不会误删 preset 自己注册的 scoped 工具）。
  // 逐个 restrict：当前 DSH 版本不存在的工具名会单独抛错并跳过，
  // 不会导致整批限制失败（restrict 的 unknown 校验是整批原子性的）。
  //
  // 口径（2026-09-27 实测 web profile 的全局层）：实际存在的全局工具只有
  // `dev_*`（注入器）与三个 MCP 命名空间的工具；`read`/`pwsh`/`subagent` 这类
  // 是**各 preset 行自己注册的 scoped 工具**，在 QQ preset 里根本没挂载，
  // 因此本名单主要防的是"别的 composition 把它们注册进全局层"这种回归，
  // 以及 MCP 之外的宿主工具（plugin-guard / cordis 检查工具等）。
  for (const name of KNOWN_DANGEROUS_GLOBAL_TOOLS) {
    try {
      ctx.tools.restrict({ deny: [name] })
    } catch (error) {
      // 名字不存在时跳过；执行期白名单仍然兜底。
      console.error(`[qq-tool-restrict] skip restrict ${name}: ${error?.message ?? error}`)
    }
  }

  // 旧 Minecraft MCP 既要拒绝执行，也要从清单隐藏，否则模型仍会选中旧名字，
  // 而不是新注册的 mc_status / mc_last_actions。schemas() 无 scope 返回全局层；
  // 只限制其中已注册的旧命名空间，不影响 preset 内的 Numen 只读工具。
  if (routingBlockActive()) {
    try {
      const schemas = typeof ctx.tools?.schemas === 'function' ? ctx.tools.schemas() : null
      if (schemas && typeof schemas[Symbol.iterator] === 'function') {
        for (const { name } of schemas) {
          if (!name.startsWith('mcp__minecraft__')) continue
          try { ctx.tools.restrict({ deny: [name] }) }
          catch (error) { console.error(`[qq-tool-restrict] skip restrict ${name}: ${error?.message ?? error}`) }
        }
      }
      if (false) for (const { name } of []) {
        if (!name.startsWith('mcp__minecraft__')) continue
        try { ctx.tools.restrict({ deny: [name] }) }
        catch (error) { console.error(`[qq-tool-restrict] skip restrict ${name}: ${error?.message ?? error}`) }
      }
    } catch (error) {
      // 清单投影失败时保留下面的执行期拒绝，不把旧工具放行。
      console.error(`[qq-tool-restrict] legacy Minecraft schema restriction failed: ${error?.message ?? error}`)
    }
  }

  // schemas() 的全局视图不包含全部祖先/preset 工具，注册时间也可能更晚。
  // 按本 QQ preset 的作用域，在最终组装结果中隐藏旧工具；不改人格、消息或注册表。
  // DSH 的 waterfall 先 await next()，再变换最终结果，覆盖下游提供的工具。
  if (typeof ctx.on === 'function') {
    ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const assembled = await next()
      const root = resolveBridgeRootForComfy() || undefined
      const gameTurn = isGameTurn(_context?.agent, root)
      const ownerAllowed = isOwnerAgent(_context?.agent)
      const privateCompanionAllowed = !gameTurn && (ownerAllowed || isOwnerPrivateSession(_context?.agent))
      const comfyAllowed = !gameTurn && isOwnerQqDrawingSession(_context?.agent)
      const webPlayAllowed = isOwnerQqWebSession(_context?.agent)
      const legacyMcBlocked = routingBlockActive() || nativeModeEnabled()
      if (!Array.isArray(assembled?.tools)) return assembled
      const tools = assembled.tools.filter((tool) => {
        const toolName = tool?.name
        if (typeof toolName !== 'string' || !toolName) return false
        if (RESTRICTED_SET.has(toolName)) return false
        if (legacyMcBlocked && toolName.startsWith('mcp__minecraft__')) return false
        if (toolName.startsWith('mcp__numen__') && toolName !== 'mcp__numen__list_companions') return false
        if (gameTurn && !GAME_READ_TOOLS.has(toolName)) return false
        if (OWNER_TOOLS.has(toolName)) return ownerAllowed
        if (PRIVATE_COMPANION_TOOLS.has(toolName) || toolName.startsWith('mcp__diary__')) return privateCompanionAllowed
        if (toolName.startsWith('mcp__comfyui__')) return comfyAllowed
        if (OWNER_WEB_TOOLS.has(toolName)) return webPlayAllowed
        if (SAFE_EXACT.has(toolName)) return true
        return SAFE_PREFIXES.some((prefix) => toolName.startsWith(prefix))
      })
      return tools.length === assembled.tools.length ? assembled : { ...assembled, tools }
    })
  }

  // 2) 执行期白名单：任何不在允许范围内的工具调用都会被拒绝。
  ctx.tools.guard((exec) => {
    const name = exec?.name
    if (typeof name !== 'string' || name.length === 0) return '工具名无效，已拒绝'
    if (isGameTurn(exec?.agent) && !GAME_READ_TOOLS.has(name)) return '游戏来源回合只允许只读工具及受限游戏回复，不能修改 QQ 人设/记忆或发送 QQ 消息'
    if (OWNER_TOOLS.has(name)) return isOwnerAgent(exec?.agent) ? undefined : '仅主人当前私聊会话可执行 Numen 动作'
    if (PRIVATE_COMPANION_TOOLS.has(name) || name.startsWith('mcp__diary__')) return (!isGameTurn(exec?.agent, resolveBridgeRootForComfy() || undefined) && (isOwnerAgent(exec?.agent) || isOwnerPrivateSession(exec?.agent))) ? undefined : '小屋状态与日记工具仅限主人私聊会话使用，禁止在群聊调用'
    if (name.startsWith('mcp__comfyui__')) return (!isGameTurn(exec?.agent, resolveBridgeRootForComfy() || undefined) && isOwnerQqDrawingSession(exec?.agent)) ? undefined : '仅主人当前私聊会话可使用本地生图能力'
    if (OWNER_WEB_TOOLS.has(name)) return isOwnerQqWebSession(exec?.agent) ? undefined : '仅主人当前私聊会话可使用安全网页交互能力'
    if (SAFE_EXACT.has(name)) return
    // 分流启用后，Minecraft 只能经 Numen 执行；旧 MCP 假玩家工具在执行期被阻断。
    if (nameIsMcBlocked(name)) {
      return `分流已启用：旧 Minecraft MCP 工具 "${name}" 已禁用，游戏操作必须经 Numen 执行`
    }
    if (SAFE_PREFIXES.some((prefix) => name.startsWith(prefix))) return
    return `工具 "${name}" 不在 QQ 桥接白名单内，已拒绝（仅允许 QQ MCP 工具与无害模型侧工具）`
  })

  // 注册期把旧 Mineflayer MCP 从模型可见工具清单里隐藏（执行期 guard 是第二道防线）。
  const MCP_HIDDEN_FROM_SCHEMA = [
    'mcp__minecraft__mc_action', 'mcp__minecraft__mc_status', 'mcp__minecraft__mc_view',
    'mcp__minecraft__mc_goto', 'mcp__minecraft__mc_say', 'mcp__minecraft__mc_follow',
  ]
  for (const n of MCP_HIDDEN_FROM_SCHEMA) {
    if (routingBlockActive()) try { ctx.tools.restrict({ deny: [n] }) } catch {}
  }

  // 自检并把结果落盘：桥接据此判断「阻断是否真的生效」，而不是只看标志文件是否存在。
  // 只调用纯判定函数 nameIsMcBlocked()，绝不调用 ctx.tools.guard()（那是注册 API）。
  try {
    const flagPresent = routingBlockActive()
    const verdict = flagPresent
      ? (nameIsMcBlocked('mcp__minecraft__mc_status') ? 'blocked' : 'NOT-BLOCKED')
      : 'flag-absent'
    fs.writeFileSync(GUARD_STATUS_FILE, JSON.stringify({
      at: new Date().toISOString(),
      flagPresent,
      mcBlocked: flagPresent && verdict === 'blocked',
      verdict,
      pid: process.pid,
    }), 'utf8')
  } catch (error) {
    try {
      fs.writeFileSync(GUARD_STATUS_FILE, JSON.stringify({ at: new Date().toISOString(), flagPresent: null, mcBlocked: false, verdict: 'selftest-error', error: String(error?.message ?? error) }), 'utf8')
    } catch {}
  }
}

// Reapply this existing scoped plugin for native acceptance without replacing sessions.
