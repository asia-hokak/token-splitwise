export const PROVIDER_ID = 'token-splitwise'
// Models shared with the user get their own provider, so /models shows them under their own heading.
export const BORROWED_PROVIDER_ID = 'token-splitwise-borrowed'
export const PROVIDER_IDS: readonly string[] = [
  PROVIDER_ID,
  BORROWED_PROVIDER_ID,
]
export const MODELS_REFRESH_MS = 30_000
export const MAX_PROMPT_LENGTH = 1000
export const RESPONSES_PACKAGE =
  '@opencode/ai/providers/openai-compatible-responses'

export interface ReloadResult {
  readonly status:
    'ready' | 'no_key' | 'not_configured' | 'reload_failed' | 'refresh_failed'
  readonly models: number
  readonly reason?: string
}

// OpenCode 2.4.1 checks a declared error's data against its schema, and undefined fails every
// JSON schema, so a refusal carries null.
const REFUSED_ERROR = { type: 'null' } as const

// The TUI half calls reload after saving settings. The desktop app's window (src/gui.cjs) calls
// theme, reads toasts, asks for the dashboard URL and steps through the commands' dialogs
// (gui-flows.ts), so that only this process holds the session token.
export const SETTINGS_RPC = {
  id: PROVIDER_ID,
  methods: {
    reload: {
      input: { type: 'object', additionalProperties: false },
      output: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [
              'ready',
              'no_key',
              'not_configured',
              'reload_failed',
              'refresh_failed',
            ],
          },
          models: { type: 'integer', minimum: 0 },
          reason: { type: 'string' },
        },
        required: ['status', 'models'],
        additionalProperties: false,
      },
    },
    theme: {
      input: { type: 'object' },
      output: { type: 'object', additionalProperties: false },
    },
    toasts: {
      input: {
        type: 'object',
        properties: { after: { type: 'integer', minimum: 0 } },
        additionalProperties: false,
      },
      output: { type: 'object' },
    },
    dashboard: {
      input: { type: 'object', additionalProperties: false },
      output: {
        type: 'object',
        properties: { url: { type: 'string' } },
        additionalProperties: false,
      },
    },
    flowStart: {
      input: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            enum: ['borrow', 'lend', 'splitwise', 'friends'],
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      output: { type: 'object' },
      errors: { refused: REFUSED_ERROR },
    },
    flowAnswer: {
      input: {
        type: 'object',
        properties: {
          flow: { type: 'string', minLength: 1, maxLength: 36 },
          seq: { type: 'integer', minimum: 1 },
          answer: {
            anyOf: [
              { type: 'integer', minimum: 0 },
              { type: 'boolean' },
              { type: 'string', maxLength: MAX_PROMPT_LENGTH },
              { type: 'null' },
            ],
          },
        },
        required: ['flow', 'seq', 'answer'],
        additionalProperties: false,
      },
      output: { type: 'object' },
      errors: { refused: REFUSED_ERROR },
    },
    flowCancel: {
      input: {
        type: 'object',
        properties: { flow: { type: 'string', minLength: 1, maxLength: 36 } },
        required: ['flow'],
        additionalProperties: false,
      },
      output: { type: 'object', additionalProperties: false },
    },
  },
  events: { toast: { schema: { type: 'object' } } },
} as const
