import { CreateStartUpPageContainer, StartUpPageCreateResult, TextContainerProperty, TextContainerUpgrade, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import type { DisplaySurface } from '../even/display-controller'

export type G2DisplayPhase = 'idle' | 'listening' | 'thinking' | 'checking' | 'paused' | 'interrupted'
export interface G2DisplayFrame {
  header?: string
  body: string
  footer?: string
  phase?: boolean | G2DisplayPhase
  immediate?: boolean
}
export interface AgentsDisplaySurface extends DisplaySurface {
  show(content: string, immediate?: boolean, phase?: boolean | G2DisplayPhase): void
  showFrame?(frame: G2DisplayFrame): void
  requestExit(): Promise<boolean>
}

interface PendingDisplayFrame {
  header: string
  body: string
  footer: string
  phase: G2DisplayPhase | null
}

function normalizeSlot(text: string | undefined, max: number): string {
  const clean = (text ?? '').slice(0, max)
  return clean.length > 0 ? clean : ' '
}

// 4-container flicker-free HUD within Even Hub SDK 0.0.16 limits:
//   1 = body (sole gesture owner, isEventCapture: 1)
//   2 = status (upper-right still clock + optional short phase word)
//   3 = header (upper-left compact screen title / counter / PR badge)
//   4 = footer (bottom 1-line context action rail)
export class AgentsDisplayController implements AgentsDisplaySurface {
  private initialized = false
  private pending: PendingDisplayFrame = { header: ' ', body: '', footer: ' ', phase: null }
  private lastHeader = ' '
  private lastContent = ''
  private lastFooter = ' '
  private lastIndicator = ' '
  private timer: ReturnType<typeof setTimeout> | null = null
  private rendering = false

  constructor(private readonly bridge: EvenAppBridge, private readonly debounceMs = 160, private readonly now = () => new Date()) {}

  requestExit(): Promise<boolean> {
    // Mode 1 asks Even to show its native exit confirmation, not an immediate exit.
    return this.bridge.shutDownPageContainer(1)
  }

  async initialize(content: string): Promise<void> {
    const result = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer({
      containerTotalNum: 4,
      textObject: [
        new TextContainerProperty({ xPosition: 0, yPosition: 38, width: 576, height: 212,
          borderWidth: 0, borderColor: 5, paddingLength: 4, containerID: 1,
          containerName: 'buildbetter', content, isEventCapture: 1 }),
        new TextContainerProperty({ xPosition: 344, yPosition: 4, width: 232, height: 32,
          borderWidth: 0, borderColor: 5, paddingLength: 0, containerID: 2,
          containerName: 'status', content: ' ', isEventCapture: 0 }),
        new TextContainerProperty({ xPosition: 0, yPosition: 4, width: 340, height: 32,
          borderWidth: 0, borderColor: 5, paddingLength: 4, containerID: 3,
          containerName: 'header', content: ' ', isEventCapture: 0 }),
        new TextContainerProperty({ xPosition: 0, yPosition: 252, width: 576, height: 34,
          borderWidth: 0, borderColor: 5, paddingLength: 4, containerID: 4,
          containerName: 'footer', content: ' ', isEventCapture: 0 }),
      ],
    }))
    if (result !== StartUpPageCreateResult.success) throw new Error(`Could not create G2 display (${result})`)
    this.initialized = true
    this.lastHeader = ' '
    this.lastContent = content
    this.lastFooter = ' '
    this.pending = { header: ' ', body: content, footer: ' ', phase: null }
  }

  show(content: string, immediate = false, phase: boolean | G2DisplayPhase = false): void {
    this.showFrame({ header: ' ', body: content, footer: ' ', phase, immediate })
  }

  showFrame(frame: G2DisplayFrame): void {
    const phase = frame.phase === true ? 'listening' : frame.phase || (frame.body.trim() || frame.header?.trim() || frame.footer?.trim() ? 'idle' : null)
    this.pending = {
      header: normalizeSlot(frame.header, 48),
      body: normalizeSlot(frame.body, 500),
      footer: normalizeSlot(frame.footer, 96),
      phase,
    }
    if (!this.initialized) return
    if (frame.immediate) {
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = null
      void this.render()
    } else if (this.timer === null && !this.rendering) {
      this.timer = setTimeout(() => { this.timer = null; void this.render() }, this.debounceMs)
    }
  }

  // The host ticks while the glasses app is foregrounded, including quiet
  // answers and in-flight cue checks where the body has no new content.
  refreshStatus(): void {
    if (this.initialized && this.pending.phase) void this.render()
  }

  private async update(id: number, name: string, content: string): Promise<boolean> {
    return Boolean(await this.bridge.textContainerUpgrade(new TextContainerUpgrade({
      containerID: id, containerName: name, content,
    })))
  }

  private async render(): Promise<void> {
    if (this.rendering) return
    this.rendering = true
    try {
      for (;;) {
        const target = this.pending
        if (!target.phase && this.lastIndicator !== ' ') {
          if (!await this.update(2, 'status', ' ')) return
          this.lastIndicator = ' '
        }
        if (target !== this.pending) continue
        if (target.header !== this.lastHeader) {
          if (!await this.update(3, 'header', target.header)) return
          this.lastHeader = target.header
        }
        if (target !== this.pending) continue
        if (target.body !== this.lastContent) {
          if (!await this.update(1, 'buildbetter', target.body)) return
          this.lastContent = target.body
        }
        if (target !== this.pending) continue
        if (target.footer !== this.lastFooter) {
          if (!await this.update(4, 'footer', target.footer)) return
          this.lastFooter = target.footer
        }
        if (target !== this.pending) continue
        if (target.phase) {
          // A still clock. Active capture adds nothing; only real work or an
          // interrupted microphone gets one short word. Nothing animates.
          const time = this.now().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
          const label = { idle: '', listening: '', thinking: 'Checking…', checking: 'Checking…', paused: 'Paused', interrupted: 'Mic off' }[target.phase]
          const indicator = `${time}${label ? `  ${label}` : ''}`
          if (indicator !== this.lastIndicator) {
            if (!await this.update(2, 'status', indicator)) return
            this.lastIndicator = indicator
          }
        }
        if (target === this.pending) return
      }
    } catch {
      // Leave the last successful state intact; a later render can retry.
      console.warn('G2 display update failed')
    } finally { this.rendering = false }
  }
}
