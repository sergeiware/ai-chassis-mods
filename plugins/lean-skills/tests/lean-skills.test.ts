import { expect, test } from 'claude-code/testing'

const HOME = '/var/u'
const CWD = '/var/u/work/repo'

function posix(path) {
  return path.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
}

function skillBlock(name, body, opts = {}) {
  const path = opts.path || `userSettings:${name}`
  const baseDir = opts.baseDir === null ? '' : `\nBase directory for this skill: ${opts.baseDir || `${HOME}/.claude/skills/${name}`}\n`
  return `### Skill: ${name}\nPath: ${path}\n${baseDir}\n${body}`
}

function invokedAttachment(blocks) {
  return [
    'The following skills were invoked EARLIER in this session (before the conversation was compacted), not on the current turn.',
    '',
    'IMPORTANT: Do NOT re-execute these skills.',
    '',
    ...blocks,
  ].join('\n\n')
}

function world(on, options = {}) {
  const files = new Map(Object.entries(options.files || {}))
  const env = { HOME, ...(options.env || {}) }
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('command.register', () => ({ value: { command: 'lean-skills' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('session.compact', (_, e) => (options.compactSkip ? { skip: options.compactSkip } : { messages: e.messages }))
  on('prompt.attachment', (_, e) => ({ text: e.text }))
  on('fs.exists', (_, e) => ({ value: files.has(posix(e.path)) }))
  on('fs.read', (_, e) => (files.has(posix(e.path)) ? { value: files.get(posix(e.path)) } : { deny: 'missing' }))
  return { files, env }
}

const COMPACT_MESSAGES = [{ role: 'user', text: 'compaction summary', toolUses: [], toolResults: [] }]

test('replaces 12 invoked skills with one-line pointers well under 5000 chars', async ($, on) => {
  const files = {}
  const blocks = []
  const bigBody = 'Instruction line for this workflow.\n'.repeat(120)
  for (let i = 1; i <= 12; i += 1) {
    const name = `skill-${i}`
    files[`${HOME}/.claude/skills/${name}/SKILL.md`] = `# ${name}\n\n${bigBody}`
    blocks.push(skillBlock(name, bigBody))
  }
  world(on, { files })
  const input = invokedAttachment(blocks)
  expect(input.length).toBeGreaterThan(50000)

  const res = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(res.text).not.toBeNull()
  expect(res.text.length).toBeLessThan(5000)
  for (let i = 1; i <= 12; i += 1) {
    expect(res.text).toContain(`**skill-${i}**`)
    expect(res.text).toContain(`${HOME}/.claude/skills/skill-${i}/SKILL.md`)
    expect(res.text).toContain('read the file again before use')
  }
  expect(res.text).not.toContain('Instruction line for this workflow.')
})

test('drops skills whose file is deleted or retired', async ($, on) => {
  const files = {
    [`${HOME}/.claude/skills/active/SKILL.md`]: '# Active\n\nDo the real work.',
    [`${HOME}/.claude/skills/retired-plain/SKILL.md`]: 'Retired\n',
    [`${HOME}/.claude/skills/retired-fm/SKILL.md`]: '---\nname: retired-fm\nretired: true\n---\n\nOld text.',
    [`${HOME}/.claude/skills/retired-note/SKILL.md`]: 'Retired — replaced by active.\n',
  }
  world(on, { files })
  const input = invokedAttachment([
    skillBlock('active', 'Do the real work.'),
    skillBlock('deleted-skill', 'Ghost instructions.'),
    skillBlock('retired-plain', 'Old cached body before retirement.'),
    skillBlock('retired-fm', 'Old cached body.'),
    skillBlock('retired-note', 'Old cached body.'),
  ])

  const res = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(res.text).toContain('**active**')
  expect(res.text).not.toContain('deleted-skill')
  expect(res.text).not.toContain('retired-plain')
  expect(res.text).not.toContain('retired-fm')
  expect(res.text).not.toContain('retired-note')
})

test('returns null when every invoked skill was deleted or retired', async ($, on) => {
  world(on, {
    files: {
      [`${HOME}/.claude/skills/old/SKILL.md`]: 'Retired.',
    },
  })
  const input = invokedAttachment([
    skillBlock('gone', 'Stale body.'),
    skillBlock('old', 'Stale body.'),
  ])
  const res = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(res.text).toBeNull()
})

test('keeps full text of a small skill used since the last compaction, but slims large recent ones', async ($, on) => {
  const smallBody = 'Run `npm test` before committing.'
  const hugeBody = 'Long step.\n'.repeat(300)
  const files = {
    [`${HOME}/.claude/skills/older/SKILL.md`]: '# Older\n\nOlder instructions.',
    [`${HOME}/.claude/skills/recent-small/SKILL.md`]: `# Recent Small\n\n${smallBody}`,
    [`${HOME}/.claude/skills/recent-huge/SKILL.md`]: `# Recent Huge\n\n${hugeBody}`,
  }
  world(on, { files })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await $.skill.prompt({
    skill: 'recent-small',
    text: smallBody,
    path: `${HOME}/.claude/skills/recent-small/SKILL.md`,
    source: 'userSettings',
    frontmatter: {},
  })
  await $.skill.prompt({
    skill: 'recent-huge',
    text: hugeBody,
    path: `${HOME}/.claude/skills/recent-huge/SKILL.md`,
    source: 'userSettings',
    frontmatter: {},
  })
  await $.session.compact({ trigger: 'auto', messages: COMPACT_MESSAGES })

  const input = invokedAttachment([
    skillBlock('older', 'Older instructions.'),
    skillBlock('recent-small', smallBody),
    skillBlock('recent-huge', hugeBody),
  ])
  const res = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(res.text).toContain('**older**')
  expect(res.text).toContain('Run `npm test` before committing.')
  expect(res.text).toContain('**recent-huge**')
  expect(res.text).not.toContain('Long step.')
  expect(res.text.length).toBeLessThan(5000)

  await $.session.compact({ trigger: 'auto', messages: COMPACT_MESSAGES })
  const resAfterSecondCompact = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(resAfterSecondCompact.text).toContain('**recent-small**')
  expect(resAfterSecondCompact.text).not.toContain('Run `npm test` before committing.')
})

test('LEAN_SKILLS=0 passes invoked_skills through untouched', async ($, on) => {
  world(on, {
    files: { [`${HOME}/.claude/skills/a/SKILL.md`]: '# A\n\nBody.' },
    env: { LEAN_SKILLS: '0' },
  })
  const input = invokedAttachment([skillBlock('a', 'Full body text.')])
  const res = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(res.text).toBe(input)
})

test('/lean-skills off disables slimming for the session and /lean-skills on re-enables it', async ($, on) => {
  world(on, {
    files: { [`${HOME}/.claude/skills/a/SKILL.md`]: '# A\n\nBody.' },
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const off = await $.command.run({ command: 'lean-skills', args: 'off' })
  expect(off.text).toContain('off')

  const input = invokedAttachment([skillBlock('a', 'Full body text.')])
  const resOff = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(resOff.text).toBe(input)

  await $.command.run({ command: 'lean-skills', args: 'on' })
  const resOn = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(resOn.text).toContain('read the file again before use')
  expect(resOn.text).not.toContain('Full body text.')
})

test('leaves non-invoked_skills attachments untouched', async ($, on) => {
  world(on)
  const text = 'Remember to check tests.'
  const res = await $.prompt.attachment({ type: 'todo_reminder', text, origin: { kind: 'engine' } })
  expect(res.text).toBe(text)
})

test('resolves projectSettings skills using session cwd', async ($, on) => {
  world(on, {
    files: { [`${CWD}/.claude/skills/proj-skill/SKILL.md`]: '# Proj\n\nReal body.' },
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const input = invokedAttachment([
    skillBlock('proj-skill', 'Full project skill body.', { path: 'projectSettings:proj-skill', baseDir: null }),
  ])
  const res = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(res.text).toContain(`${CWD}/.claude/skills/proj-skill/SKILL.md`)
  expect(res.text).toContain('read the file again before use')
})

test('keeps non-filesystem skills as one-liners instead of dropping them', async ($, on) => {
  world(on)
  const input = invokedAttachment([
    skillBlock('inline-tool', 'Built-in skill body.', { path: 'built-in:inline-tool', baseDir: null }),
  ])
  const res = await $.prompt.attachment({ type: 'invoked_skills', text: input, origin: { kind: 'engine' } })
  expect(res.text).toContain('**inline-tool**')
  expect(res.text).toContain('built-in:inline-tool')
  expect(res.text).toContain('read the file again before use')
  expect(res.text).not.toContain('Built-in skill body.')
})
