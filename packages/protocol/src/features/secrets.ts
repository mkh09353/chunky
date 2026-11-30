export interface SecretField {
  name: string
  label: string
  secret?: boolean
  placeholder?: string
}

export interface SecretMetadata {
  id: string
  name: string
  label: string
  createdAt: number
}

export interface SecretRequestEvent {
  type: "app.request_secret"
  sessionId: string
  requestId: string
  label: string
  reason: string
  fields: SecretField[]
  url?: string
  expiresAt: number
}

export interface UsageHold {
  sessionId: string
  provider: string
  resumeAt: number
  reason: string
  attempts: number
}

export type SecretsEvent =
  | SecretRequestEvent
  | { type: "app.secret_request_closed"; sessionId: string; requestId: string }
  | ({ type: "usage.hold" } & UsageHold)
  | { type: "usage.resumed"; sessionId: string }
  | { type: "usage.hold_cancelled"; sessionId: string }
