import { app } from 'electron'
import { spawn, ChildProcess } from 'child_process'
import fs from 'fs'
import path from 'path'

export interface RustVolumeLabel {
  driveLetter: string
  label: string
}

export interface RustDirSummary {
  fileCount: number
  dirCount: number
  totalBytes: number
}

interface PendingCall {
  resolve: (val: any) => void
  timer: NodeJS.Timeout
}

let workerProc: ChildProcess | null = null
let stdoutBuf = ''
let nextId = 1
let disposed = false
const pending = new Map<string, PendingCall>()
let cachedExePath: string | null | undefined = undefined

function resolveRustBinaryPath(): string | null {
  if (cachedExePath !== undefined) return cachedExePath
  if (process.platform !== 'win32') {
    cachedExePath = null
    return null
  }

  const candidates = [
    path.join(process.resourcesPath || '', 'native', 'onetap-native.exe'),
    path.join(app.getAppPath(), 'resources', 'native', 'onetap-native.exe'),
    path.join(__dirname, '../../resources/native/onetap-native.exe')
  ]

  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      cachedExePath = p
      return p
    }
  }

  cachedExePath = null
  return null
}

function ensureWorker(): ChildProcess | null {
  if (disposed) return null
  if (workerProc && !workerProc.killed && workerProc.exitCode === null) {
    return workerProc
  }

  const exe = resolveRustBinaryPath()
  if (!exe) return null

  try {
    const proc = spawn(exe, ['--worker'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    if (!proc.pid) return null

    workerProc = proc
    stdoutBuf = ''

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf-8')
      let nl: number
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (!line) continue
        const tabIdx = line.indexOf('\t')
        if (tabIdx === -1) continue
        const id = line.slice(0, tabIdx)
        const jsonStr = line.slice(tabIdx + 1)
        const entry = pending.get(id)
        if (entry) {
          clearTimeout(entry.timer)
          pending.delete(id)
          try {
            entry.resolve(JSON.parse(jsonStr))
          } catch {
            entry.resolve(null)
          }
        }
      }
    })

    const cleanup = () => {
      if (workerProc === proc) {
        workerProc = null
        stdoutBuf = ''
      }
      for (const [id, entry] of pending.entries()) {
        clearTimeout(entry.timer)
        pending.delete(id)
        entry.resolve(null)
      }
    }

    proc.on('close', cleanup)
    proc.on('error', cleanup)
    return proc
  } catch {
    return null
  }
}

app.once('will-quit', () => {
  disposed = true
  if (workerProc && !workerProc.killed) {
    try {
      workerProc.stdin?.end()
      workerProc.kill()
    } catch {}
  }
  workerProc = null
  for (const [, entry] of pending.entries()) {
    clearTimeout(entry.timer)
    entry.resolve(null)
  }
  pending.clear()
})

function callRustWorker<T>(cmd: string, arg = '', timeoutMs = 10000): Promise<T | null> {
  const proc = ensureWorker()
  if (!proc || !proc.stdin || proc.stdin.destroyed) {
    return Promise.resolve(null)
  }

  const id = String(nextId++)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(null)
    }, timeoutMs)

    pending.set(id, { resolve, timer })
    try {
      const safeArg = arg.replace(/[\r\n\t]/g, ' ')
      proc.stdin!.write(`${id}\t${cmd}\t${safeArg}\n`, 'utf-8', (err) => {
        if (err) {
          clearTimeout(timer)
          pending.delete(id)
          resolve(null)
        }
      })
    } catch {
      clearTimeout(timer)
      pending.delete(id)
      resolve(null)
    }
  })
}

export function getVolumeLabelsRust(): Promise<RustVolumeLabel[] | null> {
  return callRustWorker<RustVolumeLabel[]>('volume-labels')
}

export async function getMp4DurationRust(filePath: string): Promise<number | null> {
  const res = await callRustWorker<{ duration?: number }>('mp4-duration', filePath)
  return typeof res?.duration === 'number' ? res.duration : null
}

export function getDirSummaryRust(dirPath: string): Promise<RustDirSummary | null> {
  return callRustWorker<RustDirSummary>('dir-summary', dirPath, 30000)
}
