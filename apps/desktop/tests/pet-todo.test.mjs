import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { createPetTodoPanel } from '../src/client/pet-todo.ts'

test('新增、编辑、完成与删除通过宿主持久化并刷新', async () => {
  const dom = new JSDOM('<!doctype html><body></body>')
  globalThis.document = dom.window.document
  let rows = []
  const panel = createPetTodoPanel({
    list: async () => rows,
    add: async (data) => { rows = [{ id: '1', done: false, updatedAt: 1, ...data }] },
    update: async (id, patch) => { rows = rows.map(row => row.id === id ? { ...row, ...patch } : row) },
    remove: async (id) => { rows = rows.filter(row => row.id !== id) },
  })
  document.body.append(panel.el)
  await panel.refresh()
  const input = panel.el.querySelector('[name=text]')
  input.value = '学习'
  panel.el.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(rows[0].text, '学习')
  panel.el.querySelector('[type=checkbox]').click()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(rows[0].done, true)
  panel.el.querySelector('[data-action=edit]').click()
  input.value = '练习'
  panel.el.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(rows[0].text, '练习')
  panel.el.querySelector('[data-action=delete]').click()
  assert.equal(rows.length, 1)
  panel.el.querySelector('[data-action=confirm-delete]').click()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(rows.length, 0)
  panel.dispose()
})

test('截止时间和失败提示保留输入，不允许重复提交', async () => {
  const dom = new JSDOM('<!doctype html><body></body>')
  globalThis.document = dom.window.document
  let rejectAdd
  let added
  const panel = createPetTodoPanel({
    list: async () => [],
    add: draft => { added = draft; return new Promise((_, reject) => { rejectAdd = reject }) },
    update: async () => {}, remove: async () => {},
  })
  document.body.append(panel.el)
  await panel.refresh()
  const input = panel.el.querySelector('[name=text]')
  const due = panel.el.querySelector('[name=due]')
  input.value = '测试'
  due.value = '2030-01-02T12:30'
  const form = panel.el.querySelector('form')
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
  assert.equal(added.dueAt, new Date('2030-01-02T12:30').getTime())
  assert.equal(panel.el.querySelector('[type=submit]').disabled, true)
  rejectAdd(new Error('存储不可用'))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(input.value, '测试')
  assert.equal(panel.el.querySelector('[role=alert]').textContent, '存储不可用')
  panel.dispose()
})

test('版本冲突保留草稿，并在用户刷新版本后允许重试', async () => {
  const dom = new JSDOM('<!doctype html><body></body>'); globalThis.document = dom.window.document
  let row = { id: 'x', text: '初始', dueAt: null, done: false, updatedAt: 1 }
  const calls = []
  const panel = createPetTodoPanel({ list: async () => [{ ...row }], add: async () => {}, remove: async () => {},
    update: async (id, patch, expected) => { calls.push(expected); if (expected !== row.updatedAt) throw new Error('待办已变化，请刷新后重试'); row = { ...row, ...patch, updatedAt: row.updatedAt + 1 } } })
  document.body.append(panel.el); await panel.refresh()
  panel.el.querySelector('[data-action=edit]').click()
  const input = panel.el.querySelector('[name=text]'); input.value = '我的草稿'
  row = { ...row, text: '另一窗口修改', updatedAt: 2 }
  const submit = () => panel.el.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
  submit(); await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(input.value, '我的草稿'); assert.match(panel.el.querySelector('[role=alert]').textContent, /刷新/)
  panel.el.querySelector('[data-action=rebase]').click(); await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(input.value, '我的草稿'); submit(); await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(calls, [1, 2]); assert.equal(row.text, '我的草稿')
  panel.dispose()
})

test('首次加载完成前输入不会卡死在加载中，且取消删除保留条目', async () => {
  const dom = new JSDOM('<!doctype html><body></body>')
  globalThis.document = dom.window.document
  let resolveList
  const panel = createPetTodoPanel({
    list: () => new Promise((resolve) => { resolveList = resolve }),
    add: async () => {},
    update: async () => {},
    remove: async () => {},
  })
  try {
    document.body.append(panel.el)
    const pendingRefresh = panel.refresh()
    const input = panel.el.querySelector('[name=text]')
    input.value = '提前输入'
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    resolveList([
      { id: '1', text: '已有待办', done: false, dueAt: null, updatedAt: 1 },
      { id: '2', text: '第二条待办', done: false, dueAt: null, updatedAt: 2 },
    ])
    await pendingRefresh
    assert.equal(panel.el.querySelector('.empty').hidden, true)
    assert.match(panel.el.textContent, /已有待办/)
    panel.el.querySelector('[data-action=delete]').click()
    assert.ok(panel.el.querySelector('[data-action=confirm-delete]'))
    // 第一条进入删除确认态时会隐藏自身的「编辑」按钮，此时唯一可见的编辑按钮属于第二条
    panel.el.querySelector('[data-action=edit]').click()
    assert.equal(panel.el.querySelector('[data-action=confirm-delete]'), null)
    panel.el.querySelector('[data-action=delete]').click()
    panel.el.querySelector('[data-action=cancel-delete]').click()
    assert.match(panel.el.textContent, /已有待办/)
  } finally {
    panel.dispose()
  }
})
