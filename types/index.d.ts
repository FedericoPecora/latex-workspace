export type BuildStatus = {
  phase: 'idle' | 'building' | 'ok' | 'failed'
  at: number
  detail: string
}

export type Project = {
  main: string
  dir: string
  files: string[]
}

export type OpenFile = {
  path: string
  section: string
  from: number
  to: number
  text: string
  isWhole: boolean
  sections: { label: string; from: number; to: number; level: number }[]
}

export type Preview = {
  isOn: boolean
  page: number
  pages: number
}

declare module 'claude-code' {
  interface PluginState {
    'latex-workspace': {
      status: Shaped<BuildStatus>
      project: Shaped<Project | null>
      open: Shaped<OpenFile | null>
      note: string
      preview: Shaped<Preview>
    }
  }
}
