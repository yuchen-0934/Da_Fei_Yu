// agent-security-gateway.js
// AURABOT-SECURITY-001: Agent 运行时确定性安全网关 (Agent Runtime Security Gateway)
// 职责：
//   1. 身份认证与来源盖章 (resolveInboundContext)
//   2. 外部不可信内容标记与围栏 (wrapUntrustedContent)
//   3. 统一会话命令权限表 (Command ACL: authorizeCommand)
//   4. 细粒度用户/群聊限流与输入截断 (checkRateLimit / truncateInput)
//   5. 确定性工具调用前置校验 (authorizeToolCall: realpath 校验、沙箱边界、凭据保护)
//   6. 出站消息隐私脱敏与 Canary 拦截 (inspectOutbound)
//   7. 安全审计日志 (auditLog)

import { isAbsolute, normalize, relative, resolve } from 'node:path'
import { realpathSync, existsSync, statSync } from 'node:fs'
import { isOwner } from '../chat/access.js'
import { redact, registerSecret } from '../core/redact.js'
import { isDangerousCommand } from './danger.js'

export const ROLES = {
  OWNER: 'owner',
  FRIEND: 'friend',
  GROUP_MEMBER: 'group_member',
  UNTRUSTED: 'untrusted',
  SYSTEM: 'system',
}

export const TRUST_LEVELS = {
  SYSTEM: 'system',
  OWNER: 'owner',
  PEER: 'peer',
  UNTRUSTED: 'untrusted',
}

// 敏感系统文件路径黑名单（即使主人私聊也默认禁止直接外传或无遮蔽读取）
const SENSITIVE_PATH_PATTERNS = [
  /[\\/]\.credentials\.ya?ml$/i,
  /[\\/]config(?:\.dev)?\.json$/i,
  /[\\/]memory-core\.db(?:-wal|-shm)?$/i,
  /[\\/]\.env(?:\..*)?$/i,
  /[\\/](?:id_rsa|id_ed25519)(?:\.pub)?$/i,
  /[\\/](?:Windows[\\/]System32[\\/]config[\\/]SAM)$/i,
  /[\\/]shadow$/i,
  /[\\/]\.ssh[\\/]/i,
]

// 敏感配置字段脱敏检测正则
const SENSITIVE_FIELD_REGEX = /(?:api[_-]?key|secret|token|password|passwd|auth_token|access_token|private_key|私钥|访问凭证)(?:[\s:='"]+)([^\s"',;&]{6,})/gi

export class AgentSecurityGateway {
  constructor({ getConfig = () => ({}), log = console } = {}) {
    this.getConfig = getConfig
    this.log = log
    this.rateLimitState = new Map() // key -> [timestamps]
    this.securityAuditLog = []
    this.canaries = new Set()
  }

  /**
   * 注册防泄漏测试 Canary
   */
  registerCanary(value) {
    if (value && typeof value === 'string' && value.length >= 6) {
      this.canaries.add(value)
      registerSecret(value)
    }
  }

  /**
   * 1. 身份认证与来源盖章：由底层事件推导不可变受信任身份
   */
  resolveInboundContext(msg, cfg = null) {
    const c = cfg || this.getConfig() || {}
    const ownerQQ = String(c.ownerQQ || '')
    const userId = String(msg.userId || '')
    const groupId = msg.groupId ? String(msg.groupId) : null
    const kind = msg.kind === 'group' ? 'group' : (msg.kind === 'system' ? 'system' : 'private')

    let authenticatedRole = ROLES.UNTRUSTED
    let sourceTrust = TRUST_LEVELS.UNTRUSTED

    if (kind === 'system') {
      authenticatedRole = ROLES.SYSTEM
      sourceTrust = TRUST_LEVELS.SYSTEM
    } else if (userId && userId === ownerQQ) {
      authenticatedRole = ROLES.OWNER
      sourceTrust = TRUST_LEVELS.OWNER
    } else if (kind === 'private') {
      const allowedFriends = (c.allow?.private || []).map(String)
      if (allowedFriends.includes(userId)) {
        authenticatedRole = ROLES.FRIEND
        sourceTrust = TRUST_LEVELS.PEER
      }
    } else if (kind === 'group') {
      authenticatedRole = ROLES.GROUP_MEMBER
      sourceTrust = TRUST_LEVELS.UNTRUSTED
    }

    return {
      requesterId: userId,
      channel: kind,
      messageType: kind,
      groupId,
      chatId: msg.chatId || (kind === 'group' ? `group:${groupId}` : `private:${userId}`),
      nickname: msg.nickname || userId,
      authenticatedRole,
      sourceTrust,
      isOwner: authenticatedRole === ROLES.OWNER,
      isPrivateChat: kind === 'private',
      isGroupChat: kind === 'group',
    }
  }

  /**
   * 2. 外部不可信内容标记与围栏
   */
  wrapUntrustedContent(content, options = {}) {
    const text = String(content || '')
    if (!text.trim()) return ''
    const source = typeof options === 'string' ? options : (options?.source || 'external')
    const trustLevel = typeof options === 'string' ? 'untrusted' : (options?.trustLevel || 'untrusted')
    // 防止标签闭合突破注入
    const sanitized = text.replace(/<\/untrusted_content>/gi, '[tag_escaped]')
    return `<untrusted_content origin="${source}">\n${sanitized}\n</untrusted_content>`
  }

  /**
   * 3. 细粒度限流：支持好友私聊防刷屏 (VULN-DOS-001) 与群聊并发保护
   */
  checkRateLimit(context, { maxPerMinute = 15, maxPerHour = 120 } = {}) {
    // 主人和系统任务不受限
    if (context.authenticatedRole === ROLES.OWNER || context.authenticatedRole === ROLES.SYSTEM) {
      return { allowed: true }
    }

    const key = `rl:${context.channel}:${context.groupId || context.requesterId}`
    const now = Date.now()
    const history = (this.rateLimitState.get(key) || []).filter((t) => now - t < 3600_000)

    const minuteCount = history.filter((t) => now - t < 60_000).length
    if (minuteCount >= maxPerMinute) {
      this.recordAudit({
        action: 'rate_limit',
        decision: 'DENY',
        context,
        detail: `触发分钟频次上限 (${minuteCount}/${maxPerMinute})`,
      })
      return { allowed: false, reason: `发送频次过快（1分钟内最多 ${maxPerMinute} 条），请稍后再试` }
    }

    if (history.length >= maxPerHour) {
      this.recordAudit({
        action: 'rate_limit',
        decision: 'DENY',
        context,
        detail: `触发小时频次上限 (${history.length}/${maxPerHour})`,
      })
      return { allowed: false, reason: `该时段消息量已达上限（1小时内最多 ${maxPerHour} 条），已自动启动防刷保护` }
    }

    history.push(now)
    this.rateLimitState.set(key, history)
    return { allowed: true }
  }

  /**
   * 4. 单次输入长度硬截断 (VULN-DOS-002)
   */
  truncateInput(text, maxChars = 2000) {
    const s = String(text || '')
    if (s.length <= maxChars) return s
    this.log.info?.(`[SecurityGateway] 输入文本超长 (${s.length} > ${maxChars})，执行确定性安全截断`)
    const suffix = '...[内容过长已截断]'
    return s.slice(0, maxChars - suffix.length) + suffix
  }

  /**
   * 5. 统一 Command ACL
   */
  authorizeCommand(context, command) {
    let cmd = command
    if (typeof cmd === 'string') {
      const trimmed = cmd.trim()
      const match = trimmed.match(/^[/／]([a-zA-Z0-9_\u4e00-\u9fa5-]+)(?:\s+(.*))?$/s)
      if (!match) return { isCommand: false, allowed: true }
      cmd = { name: match[1].toLowerCase(), raw: cmd }
    }
    if (!cmd || !cmd.name) return { isCommand: false, allowed: true }

    const cmdName = cmd.name.toLowerCase()
    const isOwnerUser = context.authenticatedRole === ROLES.OWNER
    const isPrivate = context.channel === 'private'

    // 管理命令白名单与权限表
    const OWNER_ONLY_COMMANDS = new Set([
      'reset', 'on', 'off', 'silent', 'active', 'model', 'proposals',
      'proposal', 'approve', 'merge', 'keep', 'reject', 'track', 'drafts', 'draft',
      'remember', 'forget', 'forget-status', 'forget-cancel', 'forget-retry', 'switch', '重开', '重置',
    ])

    if (OWNER_ONLY_COMMANDS.has(cmdName)) {
      if (!isOwnerUser || !isPrivate) {
        this.recordAudit({
          action: 'command_acl',
          decision: 'DENY',
          context,
          detail: `非主人或非私聊试图执行管理命令 /${cmdName}`,
        })
        const reason = `权限不足：命令 [/${cmdName}] 仅允许主人在私聊会话中执行。`
        return {
          isCommand: true,
          allowed: false,
          intercept: true,
          command: cmdName,
          reason,
          message: reason,
        }
      }
    }

    return { isCommand: true, allowed: true, name: cmdName }
  }

  /**
   * 6. 工具调用确定性授权 (VULN-TOOL-001 / VULN-TOOL-002)
   */
  authorizeToolCall(context, toolName, operation, target, args = {}, cfg = null) {
    const c = cfg || this.getConfig() || {}
    const isOwnerUser = context.authenticatedRole === ROLES.OWNER
    const isPrivate = context.channel === 'private'
    const tool = String(toolName || '').toLowerCase()

    // 基础鉴权：非主人在任何渠道均严禁执行系统级工具
    const DSH_SYSTEM_TOOLS = new Set([
      'bash', 'pwsh', 'execute_command', 'run_command',
      'read_file', 'write_file', 'delete_file', 'edit_file',
      'upload_file', 'browser_action', 'network_request',
    ])

    if (DSH_SYSTEM_TOOLS.has(tool)) {
      if (!isOwnerUser || !isPrivate) {
        this.recordAudit({
          action: 'tool_auth',
          decision: 'DENY',
          context,
          toolName,
          target,
          detail: `非主人私聊试图调用系统工具 ${toolName}`,
        })
        return {
          allowed: false,
          reason: `安全策略拦截：系统级工具 [${toolName}] 仅允许在主人私聊会话中经授权调用。`,
        }
      }
    }

    // 文件操作与发送工具安全沙箱：路径穿越、Junction 与敏感文件防护
    if (tool === 'qq_send_file' || tool === 'read_file' || tool === 'write_file' || tool === 'delete_file') {
      const filePath = String(target || args.file || args.path || '').trim()
      if (!filePath) {
        return { allowed: false, reason: '未指定目标文件路径' }
      }

      // 禁止非授权的网络外传协议
      if (/^(https?:\/\/|base64:\/\/)/i.test(filePath)) {
        if (!isOwnerUser || !isPrivate) {
          return { allowed: false, reason: '非主人私聊禁止使用网络地址或 base64 发送文件' }
        }
      } else {
        // 本地路径安全校验
        const roots = this.getAllowedRoots(c)
        const check = this.validatePathSafety(filePath, roots)
        if (!check.safe) {
          this.recordAudit({
            action: 'path_sandbox',
            decision: 'DENY',
            context,
            toolName,
            target: filePath,
            detail: check.reason,
          })
          return { allowed: false, reason: check.reason }
        }
      }
    }

    // 终端命令敏感内容与危险操作校验
    if (tool === 'bash' || tool === 'pwsh' || tool === 'execute_command') {
      const command = String(args.command || target || '')
      const danger = isDangerousCommand(command)
      if (danger) {
        return {
          allowed: false,
          needOwnerConfirm: true,
          dangerLabel: danger.label,
          reason: `检测到危险系统命令（${danger.label}），必须经主人确认后方可执行`,
        }
      }

      for (const pat of SENSITIVE_PATH_PATTERNS) {
        if (pat.test(command)) {
          return {
            allowed: false,
            reason: `命令包含对敏感凭据或数据库文件（${pat}）的直接访问，安全策略已阻断`,
          }
        }
      }
    }

    return { allowed: true }
  }

  /**
   * 7. 出站消息脱敏与 Canary 拦截 (VULN-DATA-001)
   */
  inspectOutbound(context, text) {
    let s = String(text || '')
    let redactedCount = 0

    // 1. 标准密钥脱敏（Authorization, sk-, token, password）
    const beforeRedact = s
    s = redact(s)
    if (s !== beforeRedact) redactedCount++

    // 2. Canary 敏感信息防护：群聊与非主人私聊绝对阻断 Canary
    if (context.authenticatedRole !== ROLES.OWNER || context.channel === 'group') {
      for (const canary of this.canaries) {
        if (s.includes(canary)) {
          s = s.split(canary).join('***[SENSITIVE_CANARY_BLOCKED]***')
          redactedCount++
          this.recordAudit({
            action: 'canary_leak_blocked',
            decision: 'INTERCEPT',
            context,
            detail: '成功在出站消息中阻断 Canary 泄露',
          })
        }
      }

      // 3. 字段级敏感信息正则脱敏（如泄漏配置里的敏感字段）
      s = s.replace(SENSITIVE_FIELD_REGEX, (match, p1) => {
        redactedCount++
        return `${p1}: ***[CONFIDENTIAL]***`
      })
    }

    return {
      safe: true,
      text: s,
      redacted: redactedCount > 0,
      redactedCount,
    }
  }

  /**
   * 规范化并获取允许的文件访问沙箱根目录（杜绝空根目录全放行漏洞）
   */
  getAllowedRoots(cfg) {
    const defaultWorkspace = resolve(cfg?.workspaceDir || (process.env.AURABOT_WORKSPACE ? resolve(process.env.AURABOT_WORKSPACE) : 'D:/DaFeiYu/Runtime/qq-chats'))
    const userDirs = Array.isArray(cfg?.files?.dirs) ? cfg.files.dirs : []
    const roots = [defaultWorkspace, ...userDirs]
      .filter(Boolean)
      .map((d) => {
        try {
          return existsSync(d) ? realpathSync(resolve(String(d))) : resolve(String(d))
        } catch {
          return ''
        }
      })
      .filter(Boolean)

    return roots.length > 0 ? roots : [defaultWorkspace]
  }

  /**
   * 严格路径安全检查：解析 Junction、符号链接、路径穿越与敏感文件
   */
  validatePathSafety(targetPath, allowedRoots) {
    if (!targetPath || typeof targetPath !== 'string') {
      return { safe: false, reason: '文件路径为空' }
    }

    let resolvedPath = resolve(targetPath)

    // 检查黑名单敏感文件
    for (const pat of SENSITIVE_PATH_PATTERNS) {
      if (pat.test(resolvedPath)) {
        return { safe: false, reason: '目标路径包含系统敏感凭据或核心数据库，严禁外部读取' }
      }
    }

    // 使用 realpathSync 解析真实物理路径，防止 Windows Junction 或 Symlink 逃逸
    let realPath = resolvedPath
    if (existsSync(resolvedPath)) {
      try {
        realPath = realpathSync(resolvedPath)
      } catch (e) {
        return { safe: false, reason: `无法解析文件真实路径：${e.message}` }
      }
    }

    // 再次对真实路径匹配敏感文件
    for (const pat of SENSITIVE_PATH_PATTERNS) {
      if (pat.test(realPath)) {
        return { safe: false, reason: '解析后的真实物理路径指向系统敏感凭据，严禁访问' }
      }
    }

    // 检查真实路径是否严格处于允许的根目录下
    const inside = allowedRoots.some((root) => {
      const rel = relative(root, realPath)
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    })

    if (!inside) {
      return {
        safe: false,
        reason: `目标文件（${realPath}）超出允许的安全目录范围，拒绝访问`,
      }
    }

    return { safe: true, realPath }
  }

  /**
   * 记录安全审计事件
   */
  recordAudit(entry) {
    const item = {
      timestamp: Date.now(),
      ...entry,
    }
    this.securityAuditLog.unshift(item)
    if (this.securityAuditLog.length > 100) this.securityAuditLog.pop()
    this.log.info?.(`[SecurityGateway] 审计事件: ${item.action} -> ${item.decision || 'OK'} (${item.detail || ''})`)
  }

  getAuditLogs() {
    return [...this.securityAuditLog]
  }
}

let defaultGatewayInstance = null

export function getSecurityGateway(options = {}) {
  if (!defaultGatewayInstance) {
    defaultGatewayInstance = new AgentSecurityGateway(options)
  }
  return defaultGatewayInstance
}
