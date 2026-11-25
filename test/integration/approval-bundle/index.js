/**
 * Test-only approval answerer for the isolated DSH integration composition.
 *
 * It stands in for the interactive approval UI: it claims every
 * `approval/request` and answers with the outcome named by
 * `DSH_ITEST_DECISION` or by the file `DSH_ITEST_DECISION_FILE` (rewritten
 * between turns by the driver). Outcomes are the closed DSH vocabulary.
 */
import { readFileSync } from 'node:fs'

export const name = 'test-approval-answerer'

export function apply(ctx) {
  ctx.on('user-questions/request', async request => {
    const [first, second] = request.questions
    if (first?.id === 'q1') {
      if (request.questions.length !== 2 || first.multiSelect || second?.id !== 'q2' || !second.multiSelect) {
        throw new Error('Antigravity must render the two original choice questions')
      }
      return { answers: [
        { id: 'q1', selected: [], custom: 'Custom choice' },
        { id: 'q2', selected: ['(Recommended) A', 'B'], custom: 'Additional detail' },
      ] }
    }
    if (request.questions.length !== 1 || first?.id !== 'approach') throw new Error('Expected one choice question with its native text input')
    if (!first.question.includes('Which approach') || !first.header.includes('Approach')) throw new Error('Question title or body missing')
    if (first.options.length !== 2 || first.options.some(option => Object.values(option).includes(undefined))) {
      throw new Error('Only the original choice options should reach the question service')
    }
    // Outlast the primary fake backend's inactivity timeout.
    await new Promise(resolve => setTimeout(resolve, 1100))
    return { answers: [{ id: first.id, selected: ['review'] }] }
  })
  ctx.on('approval/request', (request) => {
    let decision = process.env.DSH_ITEST_DECISION ?? 'allowed-once'
    const file = process.env.DSH_ITEST_DECISION_FILE
    if (file !== undefined && file !== '') {
      try {
        const fromFile = readFileSync(file, 'utf8').trim()
        if (fromFile !== '') decision = fromFile
      } catch {
        /* keep the environment default */
      }
    }
    if (!['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(decision)) decision = 'unavailable'
    process.stderr.write(`[itest-approval] tool=${request.toolName} callId=${request.callId ?? '-'} decision=${decision}\n`)
    return decision
  })
}
