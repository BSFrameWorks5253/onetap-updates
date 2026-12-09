import { app } from 'electron'
import { spawn, ChildProcess } from 'child_process'

interface PendingRequest {
  resolve: (value: any) => void
  timer: NodeJS.Timeout
}

/**
 * Persistent JSON-line Python worker that keeps a single Python process and
 * SQLite connection warm instead of spawning a new OS process per IPC call.
 */
export class PersistentPythonWorker {
  private proc: ChildProcess | null = null
  private buffer = ''
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private pythonCmd: string | null = null
  private disposed = false

  constructor(
    private readonly getScriptPath: () => string | null,
    private readonly getBaseArgs: () => string[],
    private readonly getPythonCmds: () => string[],
    private readonly timeoutMs = 15000
  ) {
    app.once('will-quit', () => this.dispose())
  }

  private ensureProcess(): ChildProcess | null {
    if (this.disposed) return null
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc
    }

    const script = this.getScriptPath()
    if (!script) return null

    const baseArgs = [...this.getBaseArgs(), '--worker']
    const cmds = this.pythonCmd ? [this.pythonCmd] : this.getPythonCmds()

    for (const py of cmds) {
      try {
        const proc = spawn(py, [script, ...baseArgs], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore']
        })
        if (!proc.pid) continue

        this.pythonCmd = py
        this.proc = proc
        this.buffer = ''

        proc.stdout?.on('data', (chunk: Buffer) => this.handleStdout(chunk))
        proc.on('close', () => this.handleExit(proc))
        proc.on('error', () => this.handleExit(proc))
        return proc
      } catch {
        // Try next candidate executable
      }
    }

    return null
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer += chunk.toString('utf-8')
    let newlineIdx: number
    while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim()
      this.buffer = this.buffer.slice(newlineIdx + 1)
      if (!line) continue

      try {
        const msg = JSON.parse(line)
        const reqId = typeof msg?.id === 'number' ? msg.id : null
        if (reqId !== null) {
          const entry = this.pending.get(reqId)
          if (entry) {
            clearTimeout(entry.timer)
            this.pending.delete(reqId)
            entry.resolve(msg.result ?? null)
          }
        }
      } catch {
        // Ignore malformed stdout lines
      }
    }
  }

  private handleExit(proc: ChildProcess): void {
    if (this.proc === proc) {
      this.proc = null
      this.buffer = ''
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.resolve(null)
    }
  }

  public request(args: string[], stdinData?: string): Promise<any> {
    const proc = this.ensureProcess()
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      return Promise.resolve(null)
    }

    const id = this.nextId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve(null)
      }, this.timeoutMs)

      this.pending.set(id, { resolve, timer })

      try {
        const payload = JSON.stringify({ id, args, stdin: stdinData }) + '\n'
        proc.stdin!.write(payload, 'utf-8', (err) => {
          if (err) {
            clearTimeout(timer)
            this.pending.delete(id)
            resolve(null)
          }
        })
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(null)
      }
    })
  }

  public dispose(): void {
    this.disposed = true
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin?.end()
        this.proc.kill()
      } catch {}
    }
    this.proc = null
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.resolve(null)
    }
    this.pending.clear()
  }
}
