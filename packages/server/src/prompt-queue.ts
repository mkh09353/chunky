import { randomUUID } from "node:crypto"
import type { QueueEntry } from "@chunky/protocol"
import type { AttachmentRef } from "./attachments.ts"

export interface PendingPrompt {
  id: string; version: number; prompt: string; shown: string
  images?: AttachmentRef[]
  kind: QueueEntry["kind"]; createdAt: number
  from?: string
  render?: (text: string) => string
  beforeStart?: () => void
  done?: () => void
}

export class PromptQueue {
  private entries: PendingPrompt[] = []
  private readonly promoting = new Set<string>()
  // Distinguishes a removed/unknown id from one the synchronous drainer has
  // already claimed. Bounded: queue entry IDs are UUIDs.
  private readonly drainedIds: string[] = []
  constructor(private readonly cap = 20) {}
  enqueue(input: Omit<PendingPrompt, "id" | "version" | "createdAt"> & Partial<Pick<PendingPrompt, "id" | "version" | "createdAt">>): PendingPrompt {
    if (this.entries.length + this.promoting.size >= this.cap) throw new Error(`prompt queue is full (${this.cap})`)
    const entry = { id: input.id ?? randomUUID(), version: input.version ?? 1, createdAt: input.createdAt ?? Date.now(), ...input } as PendingPrompt
    this.entries.push(entry); return entry
  }
  shift(): PendingPrompt | undefined {
    const entry = this.entries.shift()
    if (entry) this.rememberDrained(entry.id)
    return entry
  }
  /** Remove a still-queued entry. */
  remove(id: string): PendingPrompt | undefined {
    const index = this.entries.findIndex((entry) => entry.id === id)
    return index < 0 ? undefined : this.entries.splice(index, 1)[0]
  }
  edit(id: string, text: string, version?: number): boolean {
    const entry = this.entries.find((item) => item.id === id)
    if (!entry || (version !== undefined && entry.version !== version)) return false
    entry.shown = text
    entry.prompt = entry.render?.(text) ?? text
    entry.version++
    return true
  }
  reorder(id: string, beforeId?: string, version?: number): boolean {
    const entry = this.entries.find((item) => item.id === id)
    if (!entry || (version !== undefined && entry.version !== version)) return false
    if (beforeId === id) return true
    if (beforeId !== undefined && !this.entries.some((item) => item.id === beforeId)) return false
    this.remove(id)
    const index = beforeId === undefined ? this.entries.length : this.entries.findIndex((item) => item.id === beforeId)
    this.entries.splice(index, 0, entry)
    entry.version++
    return true
  }
  /** Atomically claim an entry for promotion, distinguishing a prior drain. */
  take(id: string): { outcome: "removed"; entry: PendingPrompt } | { outcome: "drained" | "not-found" } {
    const entry = this.remove(id)
    if (entry) {
      this.promoting.add(id)
      return { outcome: "removed", entry }
    }
    return { outcome: this.promoting.has(id) || this.drainedIds.includes(id) ? "drained" : "not-found" }
  }
  restoreAtFront(entry: PendingPrompt): void {
    this.promoting.delete(entry.id)
    this.entries.unshift(entry)
  }
  completePromotion(id: string): void {
    this.promoting.delete(id)
    this.rememberDrained(id)
  }
  private rememberDrained(id: string): void {
    this.drainedIds.push(id)
    if (this.drainedIds.length > 1_000) this.drainedIds.shift()
  }
  get length(): number { return this.entries.length }
  snapshot(): QueueEntry[] { return this.entries.map((e, position) => ({ id: e.id, version: e.version, text: e.prompt, shown: e.shown, kind: e.kind, position, createdAt: e.createdAt })) }
}

export interface PendingInterjection { id: string; text: string; prompt?: string; from?: string; images?: AttachmentRef[] }
export class InterjectionBuffer {
  private entries: PendingInterjection[] = []
  constructor(private readonly cap = 10) {}
  push(entry: PendingInterjection): void { if (this.entries.length >= this.cap) this.entries.shift(); this.entries.push(entry) }
  drainAll(): PendingInterjection[] { const out = this.entries; this.entries = []; return out }
  shift(): PendingInterjection | undefined { return this.entries.shift() }
  clear(): void { this.entries = [] }
  get length(): number { return this.entries.length }
}
export function formatInterjection(text: string): string {
  return `The user sent a message while you were working:\n<user_query>\n${text}\n</user_query>`
}
