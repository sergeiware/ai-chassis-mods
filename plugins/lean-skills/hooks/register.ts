// lean-skills: replaces restored post-compaction invoked_skills bodies with compact
// one-line pointers (name, path, "read the file again before use") and drops skills
// whose file on disk is missing or retired. Small skills used since the last compaction
// may keep their full text within a tight character budget.

const RECENT_FULL_BUDGET = 1500
const MAX_TOTAL_CHARS = 4500
const HEADER = 'Skills invoked earlier in this session (before compaction). Do NOT re-execute them; read a skill file again before using it:'
const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no'])

let enabled = true
let sessionCwd = ''
const currentWindowByLoop = new Map()
const lastWindowByLoop = new Map()
const skillPaths = new Map()

function loopKey(agentId) {
  return agentId ? String(agentId) : 'main'
}

function getSet(map, key) {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  return set
}

function isDisabledFlag(value) {
  return typeof value === 'string' && DISABLED_VALUES.has(value.trim().toLowerCase())
}

function trimTrailingSlash(path) {
  return path.replace(/[\\/]+$/, '')
}

function parseInvokedSkills(text) {
  const heading = /^### Skill:\s*(.+?)\s*$/gm
  const matches = []
  let match
  while ((match = heading.exec(text)) !== null) {
    matches.push({ name: match[1].trim(), start: match.index, headerEnd: heading.lastIndex })
  }
  if (!matches.length) return []
  return matches.map((item, idx) => {
    const end = idx + 1 < matches.length ? matches[idx + 1].start : text.length
    const raw = text.slice(item.start, end).trim()
    const rest = text.slice(item.headerEnd, end)
    const pathMatch = rest.match(/^Path:\s*(.+?)\s*$/m)
    const baseDirMatch = rest.match(/^Base directory for this skill:\s*(.+?)\s*$/m)
    const body = rest
      .replace(/^Path:\s*.+$/m, '')
      .replace(/^Base directory for this skill:\s*.+$/m, '')
      .trim()
    return {
      name: item.name,
      headerPath: pathMatch ? pathMatch[1].trim() : '',
      baseDir: baseDirMatch ? baseDirMatch[1].trim() : '',
      body,
      raw,
    }
  })
}

function resolveSkillFile(entry, recordedPath, home, cwd) {
  if (entry.baseDir) {
    return `${trimTrailingSlash(entry.baseDir)}/SKILL.md`
  }
  if (recordedPath) {
    return recordedPath.endsWith('.md')
      ? recordedPath
      : `${trimTrailingSlash(recordedPath)}/SKILL.md`
  }
  const hp = entry.headerPath
  if (hp.startsWith('userSettings:')) {
    const rel = hp.slice('userSettings:'.length).trim()
    return home && rel ? `${trimTrailingSlash(home)}/.claude/skills/${rel}/SKILL.md` : null
  }
  if (hp.startsWith('projectSettings:')) {
    const rel = hp.slice('projectSettings:'.length).trim()
    return cwd && rel ? `${trimTrailingSlash(cwd)}/.claude/skills/${rel}/SKILL.md` : null
  }
  if (hp.startsWith('~/') && home) {
    const expanded = `${trimTrailingSlash(home)}/${hp.slice(2)}`
    return expanded.endsWith('.md') ? expanded : `${trimTrailingSlash(expanded)}/SKILL.md`
  }
  if (/^(\/|[A-Za-z]:[\\/])/.test(hp)) {
    return hp.endsWith('.md') ? hp : `${trimTrailingSlash(hp)}/SKILL.md`
  }
  return null
}

function isRetiredText(text) {
  if (typeof text !== 'string') return false
  let body = text
  const fmMatch = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (fmMatch) {
    if (/^\s*(retired\s*:\s*true|status\s*:\s*['"]?retired['"]?)\s*$/mi.test(fmMatch[1])) {
      return true
    }
    body = body.slice(fmMatch[0].length)
  }
  const lines = body
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (!lines.length) return true
  if (lines.length <= 3) {
    const first = lines[0].replace(/^[#>*_\-\s`]+/, '').trim()
    if (/^retired(?:\b|[\s.:!—-]|$)/i.test(first)) return true
  }
  return false
}

function oneLine(name, displayPath) {
  return `- **${name}** (\`${displayPath}\`) — read the file again before use.`
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    sessionCwd = (started && started.cwd) || e.cwd || ''
    await $.command.register({
      name: 'lean-skills',
      description: 'Toggle lean post-compaction skill restoration',
      argumentHint: 'off | on',
      immediate: true,
    })
    return started
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'lean-skills' }, async ($, e) => {
    const arg = (e.args || '').trim().toLowerCase()
    if (arg === 'off') {
      enabled = false
      return { text: 'lean-skills off for this session.' }
    }
    if (arg === 'on') {
      enabled = true
      return { text: 'lean-skills on for this session.' }
    }
    return { text: enabled ? 'lean-skills is on. /lean-skills off turns it off.' : 'lean-skills is off. /lean-skills on turns it on.' }
  }).catch(() => ({ text: 'lean-skills: command failed.' }))

  on('skill.prompt', async ($, e, next) => {
    const key = loopKey(e.agentId)
    if (e.skill) {
      getSet(currentWindowByLoop, key).add(e.skill)
      if (e.path) skillPaths.set(e.skill, e.path)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.trigger !== 'precompute' && result && !('skip' in result)) {
      const key = loopKey(e.agentId)
      const current = getSet(currentWindowByLoop, key)
      lastWindowByLoop.set(key, new Set(current))
      current.clear()
    }
    return result
  }).catch(($, e, next) => next(e))

  on('prompt.attachment', { type: 'invoked_skills' }, async ($, e, next) => {
    const result = await next(e)
    if (!enabled || !result || typeof result.text !== 'string' || !result.text.trim()) {
      return result
    }
    if (isDisabledFlag(await $.env.get('LEAN_SKILLS'))) {
      return result
    }
    const entries = parseInvokedSkills(result.text)
    if (!entries.length) {
      return result
    }
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    const key = loopKey(e.agentId)
    const recent = new Set([
      ...getSet(currentWindowByLoop, key),
      ...getSet(lastWindowByLoop, key),
    ])

    const kept = []
    for (const entry of entries) {
      const diskPath = resolveSkillFile(entry, skillPaths.get(entry.name), home, sessionCwd)
      if (diskPath !== null) {
        if (!(await $.fs.exists(diskPath))) continue
        let diskText = ''
        try {
          diskText = await $.fs.read(diskPath)
        } catch {
          continue
        }
        if (isRetiredText(diskText)) continue
      } else if (isRetiredText(entry.body)) {
        continue
      }
      const displayPath = diskPath || entry.headerPath || entry.name
      kept.push({
        entry,
        line: oneLine(entry.name, displayPath),
        isRecent: recent.has(entry.name),
      })
    }

    if (!kept.length) {
      return { text: null }
    }

    let totalLen = HEADER.length + kept.reduce((sum, item) => sum + 1 + item.line.length, 0)
    let recentUsed = 0
    const lines = [HEADER]
    const fullBlocks = []

    for (const item of kept) {
      const raw = item.entry.raw
      const extra = raw.length + 2 - (item.line.length + 1)
      if (
        item.isRecent
        && raw.length <= RECENT_FULL_BUDGET
        && recentUsed + raw.length <= RECENT_FULL_BUDGET
        && totalLen + extra <= MAX_TOTAL_CHARS
      ) {
        fullBlocks.push(raw)
        recentUsed += raw.length
        totalLen += extra
      } else {
        lines.push(item.line)
      }
    }

    const parts = []
    if (lines.length > 1) parts.push(lines.join('\n'))
    if (fullBlocks.length) parts.push(fullBlocks.join('\n\n'))
    return { text: parts.join('\n\n') }
  }).catch(($, e, next) => next(e))
}
