/**
 * AppleScript 執行器：一支常駐的 osascript，所有查詢都從 stdin 丟給它跑。
 *
 * ## 為什麼不再每次開一支 osascript
 *
 * 2026-12-01 03:41 WindowServer 被系統終止（exit reason namespace 30 = PORT_SPACE，
 * Mach port 用光），整個登入 session 被強制登出。WindowServer 那時已經連續跑了 9.8 天。
 * 每支 osascript 啟動時都會向 WindowServer／loginwindow 報到成一個 app，輪詢一多
 * （播放中每 250ms、開著文件每 1.5 秒），WindowServer 的 port 就會慢慢漏光。
 * 對照實驗：agent 開著 2 分鐘 WindowServer port +16；暫停 agent 2 分鐘只 +2。
 *
 * 改成一支常駐 osascript（JXA），用 runScript 執行每段 AppleScript 原文，
 * 整個 agent 生命週期只報到一次。
 *
 * ## 協定
 *
 * 一行一筆，欄位用 tab 分隔，內容一律 base64（講稿裡有換行與 \x1e/\x1f 分隔字元）：
 *   送出：`<id>\t<base64(AppleScript 原文)>\n`
 *   回應：`<id>\tok\t<base64(結果)>\n` 或 `<id>\terr\t<base64(錯誤訊息)>\n`
 *
 * 錯誤訊息刻意做成 `execution error: … (錯誤碼)`，跟舊版 osascript 的 stderr 同格式，
 * index.ts 的 errMsg() 照樣抓得到那一行。
 *
 * worker 是單執行緒，所以這裡排隊、一次只送一筆。逾時（例如卡在自動化授權對話框）
 * 就砍掉 worker，下一筆自動重開一支新的。
 *
 * 退回舊做法：環境變數 SLIDECUE_OSA_WORKER=0。
 */

import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'

const runOnce = promisify(execFile)

const WORKER_JS = String.raw`
ObjC.import('Foundation')
const app = Application.currentApplication()
app.includeStandardAdditions = true
const inH = $.NSFileHandle.fileHandleWithStandardInput
const outH = $.NSFileHandle.fileHandleWithStandardOutput
const enc = $.NSUTF8StringEncoding
function write(s) { outH.writeData($(s + '\n').dataUsingEncoding(enc)) }
function dec(s) { return $.NSString.alloc.initWithDataEncoding($.NSData.alloc.initWithBase64EncodedStringOptions($(s), 0), enc).js }
function b64(s) { return $(s).dataUsingEncoding(enc).base64EncodedStringWithOptions(0).js }
let buf = ''
while (true) {
  const data = inH.availableData
  if (data.length == 0) break
  buf += $.NSString.alloc.initWithDataEncoding(data, enc).js
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    const t = line.indexOf('\t')
    const id = line.slice(0, t)
    try {
      const r = app.runScript(dec(line.slice(t + 1)), { in: 'AppleScript' })
      write(id + '\tok\t' + b64(r === undefined || r === null ? '' : String(r)))
    } catch (e) {
      write(id + '\terr\t' + b64('execution error: ' + e.message + ' (' + e.errorNumber + ')'))
    }
  }
}
`

interface Job {
  id: number
  script: string
  timeoutMs: number
  resolve: (v: string) => void
  reject: (e: Error) => void
}

const USE_WORKER = process.env.SLIDECUE_OSA_WORKER !== '0'

let child: ChildProcess | null = null
let outBuf = ''
let nextId = 1
const queue: Job[] = []
let current: Job | null = null
let timer: NodeJS.Timeout | null = null
/** worker 啟動次數，給診斷用：正常應該一直是 1，持續增加代表 worker 一直掛 */
let spawnCount = 0

export function osaWorkerStats(): { spawns: number; alive: boolean; queued: number } {
  return { spawns: spawnCount, alive: child !== null, queued: queue.length + (current ? 1 : 0) }
}

function finish(): Job | null {
  const job = current
  current = null
  if (timer) { clearTimeout(timer); timer = null }
  return job
}

function onLine(line: string): void {
  const [idStr, status, payload = ''] = line.split('\t')
  if (!current || Number(idStr) !== current.id) return   // 已逾時被放棄的舊回應
  const job = finish()!
  const text = Buffer.from(payload, 'base64').toString('utf8')
  if (status === 'ok') job.resolve(text)
  else job.reject(new Error(text))
  pump()
}

function ensureWorker(): ChildProcess {
  if (child) return child
  const proc = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', WORKER_JS], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  spawnCount++
  child = proc
  // 不讓 worker 單獨撐住 node 行程（例如 keynote.ts 直接跑完就該結束）；
  // 有查詢在等時逾時計時器會讓行程活著。
  proc.unref()
  for (const s of [proc.stdin, proc.stdout, proc.stderr]) (s as unknown as { unref?: () => void })?.unref?.()
  outBuf = ''
  let stderrTail = ''
  proc.stdout!.setEncoding('utf8')
  proc.stdout!.on('data', (chunk: string) => {
    if (proc !== child) return
    outBuf += chunk
    let i
    while ((i = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, i)
      outBuf = outBuf.slice(i + 1)
      onLine(line)
    }
  })
  proc.stderr!.setEncoding('utf8')
  proc.stderr!.on('data', (c: string) => { stderrTail = (stderrTail + c).slice(-500) })
  proc.stdin!.on('error', () => { /* worker 已死，交給 exit 處理 */ })
  const onGone = (why: string) => {
    if (proc !== child) return   // 已被逾時砍掉並換新的
    child = null
    const job = finish()
    if (job) job.reject(new Error(`osascript worker 結束（${why}）${stderrTail.trim()}`))
    pump()
  }
  proc.on('exit', (code, sig) => onGone(`code=${code} signal=${sig}`))
  proc.on('error', err => onGone(err.message))
  return proc
}

function pump(): void {
  if (current || queue.length === 0) return
  const job = queue.shift()!
  current = job
  const proc = ensureWorker()
  timer = setTimeout(() => {
    if (current !== job) return
    finish()
    // 卡住的 worker 直接砍掉，下一筆會重開
    if (child === proc) child = null
    proc.kill('SIGKILL')
    job.reject(Object.assign(new Error(`osascript 逾時 ${job.timeoutMs}ms`), { killed: true }))
    pump()
  }, job.timeoutMs)
  proc.stdin!.write(`${job.id}\t${Buffer.from(job.script, 'utf8').toString('base64')}\n`)
}

/**
 * 執行一段 AppleScript，回傳結果文字。失敗時丟出含 `execution error: … (錯誤碼)` 的錯誤。
 */
export async function runAppleScript(script: string, timeoutMs = 8000): Promise<string> {
  if (!USE_WORKER) {
    const { stdout } = await runOnce('osascript', ['-e', script], {
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
      timeout: timeoutMs,
    })
    return stdout.replace(/\n$/, '')
  }
  return new Promise<string>((resolve, reject) => {
    queue.push({ id: nextId++, script, timeoutMs, resolve, reject })
    pump()
  })
}
