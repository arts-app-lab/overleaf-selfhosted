import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

const script = join(import.meta.dir, '..', 'docker', 'mobile', 'test.sh')

describe('mobile layer', () => {
  test('injects once, keeps the nonce, and never leaks rules to desktop', () => {
    const result = spawnSync('bash', [script], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.stdout.trim()).toContain('ok: apply.sh injects once')
    expect(result.status).toBe(0)
  })
})
