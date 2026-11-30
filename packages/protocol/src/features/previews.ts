export type ArtifactHtmlEvent = {
  type: "artifact.html"
  sessionId: string
  artifactId: string
  title: string
  height?: number
  kind?: "chart" | "mockup" | "page"
  version: number
}

export type ArtifactVideoEvent = {
  type: "artifact.video"
  sessionId: string
  artifactId: string
  title: string
  format: "mp4" | "frames"
  frameCount: number
  durationMs: number
  frameTimesMs?: number[]
  version: 1
}

export type PreviewsEvent = ArtifactHtmlEvent | ArtifactVideoEvent
