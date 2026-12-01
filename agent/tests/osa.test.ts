// 常駐 osascript worker 的行為測試（不碰 Keynote）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runAppleScript, osaWorkerStats } from '../src/osa.ts'

test('基本回傳、數字、空值', async () => {
  assert.equal(await runAppleScript('return "hi"'), 'hi')
  assert.equal(await runAppleScript('return 3 + 4'), '7')
  assert.equal(await runAppleScript('set x to 1'), '1')
  assert.equal(await runAppleScript('return'), '')
})

test('中文、換行、\\x1e/\\x1f 分隔字元原樣保留', async () => {
  const r = await runAppleScript('return "第一張" & (ASCII character 30) & "第二" & linefeed & "行" & (ASCII character 31) & "尾"')
  assert.equal(r, '第一張\x1e第二\n行\x1f尾')
})

test('錯誤帶 execution error 與錯誤碼（errMsg 靠這行）', async () => {
  await assert.rejects(runAppleScript('error "沒有視窗" number -1708'), /execution error: 沒有視窗 \(-1708\)/)
})

test('併發呼叫依序排隊、各自拿到自己的結果', async () => {
  const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => runAppleScript(`return ${i} * 2`)))
  assert.deepEqual(rs, Array.from({ length: 30 }, (_, i) => String(i * 2)))
})

test('大量輸出（約 1.5MB）', async () => {
  const r = await runAppleScript('set s to "講稿abc"\nrepeat 18 times\nset s to s & s\nend repeat\nreturn s')
  assert.equal(r.length, 5 * 2 ** 18)
})

test('逾時砍掉 worker，下一筆自動重開且正常', async () => {
  const before = osaWorkerStats().spawns
  await assert.rejects(runAppleScript('delay 5\nreturn "late"', 800), /逾時/)
  assert.equal(await runAppleScript('return "after"'), 'after')
  assert.equal(osaWorkerStats().spawns, before + 1)
})

test('200 次查詢只用一支 worker', async () => {
  const before = osaWorkerStats().spawns
  for (let i = 0; i < 200; i++) await runAppleScript('return 1')
  assert.equal(osaWorkerStats().spawns, before)
})
