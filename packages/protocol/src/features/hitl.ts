export interface PendingQuestion {
  id: string
  prompt: string
  options?: string[]
  multiSelect?: boolean
  allowFreeText?: boolean
  required?: boolean
  sensitive?: boolean
}

export type RequestAnswers = Record<string, string[]>

export interface PendingRequest {
  id: string
  sessionId: string
  kind: "question" | "elicitation" | "confirm"
  title?: string
  questions: PendingQuestion[]
  status: "pending" | "answered" | "cancelled" | "expired"
  answers?: RequestAnswers
  answeredBy?: string
  createdAt: number
  answeredAt?: number
}

export type HitlEvent = { type: "request.update"; sessionId: string; request: PendingRequest }
