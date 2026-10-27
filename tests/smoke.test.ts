import { expect, test } from 'claude-code/testing'

import { classify } from '../hooks/classify'

test('the classifier module loads', () => {
  expect(classify('sudo true')).toBe(true)
})
