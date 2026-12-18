export const ENGINE_URL = (import.meta.env.VITE_ENGINE_URL || 'http://127.0.0.1:8788').replace(/\/$/, '')

export type RightsStatus =
  | 'ORIGINAL' | 'LICENSED' | 'AUTHORIZED' | 'PUBLIC_DOMAIN' | 'CREATIVE_COMMONS'
  | 'FAIR_USE_REVIEW' | 'FAIR_DEALING_REVIEW' | 'UNKNOWN' | 'RESTRICTED'

export type MediaMetadata = {
  duration: number
  width: number
  height: number
  videoCodec: string
  audioCodec: string | null
  hasAudio: boolean
  audioStreams: number
  sampleRate: number | null
  channels: number | null
  container: string | null
  frameRate: number | null
  variableFrameRate: boolean
  bitrate: number | null
  sizeBytes: number
}

export type PoseLandmark = { name: string; x: number; y: number; score: number }
export type TrackingPoint = { time: number; x: number; y: number; width: number; height: number; confidence: number; visibility?: string; landmarks?: PoseLandmark[] | null }
export type VisionSubject = {
  id: string
  label: string
  firstSeen: number
  lastSeen: number
  frames: number
  meanConfidence: number
  meanBox: { x: number; y: number; width: number; height: number }
}
export type VisionFramePerson = {
  subjectId: string
  state: string
  ambiguous: boolean
  box: { x: number; y: number; width: number; height: number }
  confidence: number
  visibility: string
  poseCoverage: number
  poseLandmarks: PoseLandmark[] | null
  trackingSource: string
}
export type VisionFrame = { time: number; people: VisionFramePerson[] }
export type VisionData = {
  status: string
  subjects: VisionSubject[]
  frames: VisionFrame[]
  model: Record<string, unknown>
  sampleFps: number
  inputWidth: number
  inputHeight: number
  warnings: string[]
  detectedAt: string
}
export type CropPlan = {
  aspect: string
  cropWidth: number
  cropHeight: number
  keyframes: Array<{ time: number; x: number; y: number; width: number; height: number; confidence: number }>
  warnings: string[]
}

export type Candidate = {
  id: string
  sourceId: string
  start: number
  end: number
  duration: number
  profile: string
  score: number
  scoreBreakdown: Record<string, number>
  signals: string[]
  detectionSignals: Record<string, number>
  reviewStatus: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVISION'
  rightsStatus: RightsStatus
  notes: string
  aspect?: string
  trackingConfidence: number | null
  track?: { method: string; keyframes: TrackingPoint[]; meanConfidence: number; warnings: string[] }
  cropPlan?: CropPlan
  cropWarnings?: string[]
}

export type Source = {
  id: string
  originalFilename: string
  sizeBytes: number
  state: string
  metadata: MediaMetadata
  importedAt: string
  description: string
  rightsStatus: RightsStatus
  analysis: null | { status: string; signals: Array<{ time: number; motion: number; audio: number; sceneChange: boolean }>; scenes: number[]; warnings: string[]; sampledFrames: number; audioSamples: number }
  candidates: Candidate[]
  vision?: VisionData | null
  mediaUrl: string
  posterUrl: string | null
}

export type ExportAsset = {
  id: string
  fileName: string
  kind?: undefined
  status: string
  aspect: string
  width: number
  height: number
  duration: number
  sizeBytes: number
  hasAudio: boolean
  validatedAt: string
  rightsStatus: RightsStatus
  fileUrl: string
}

export type AudioLoudnessPoint = { integratedLufs: number; truePeakDbtp: number; lra: number }

export type AudioMasterExport = {
  id: string
  jobId: string
  sourceId: string
  projectId: string
  kind: 'AUDIO_MASTER'
  fileName: string
  distributionFileName: string
  status: string
  profile: string
  targetLufs: number
  truePeakCeiling: number
  loudnessRange: number
  duration: number
  sizeBytes: number
  distributionSizeBytes: number
  channels: number | null
  sampleRate: number
  bitDepth: number
  loudness: { input: AudioLoudnessPoint; master: AudioLoudnessPoint; distribution: AudioLoudnessPoint }
  validatedAt: string
  createdAt: string
  rightsStatus: RightsStatus
  masterUrl: string
  distributionUrl: string
  fileUrl: string
}

export type ProjectExport = ExportAsset | AudioMasterExport

export function isAudioExport(asset: ProjectExport): asset is AudioMasterExport {
  return asset.kind === 'AUDIO_MASTER'
}

export type Project = {
  id: string
  name: string
  profile: string
  createdAt: string
  updatedAt: string
  rights: {
    status: RightsStatus
    sourceTitle: string
    sourceUrl: string
    rightsHolder: string
    licence: string
    territory: string
    acquiredAt: string | null
    operator: string
    usageNotes: string
    supportingEvidence: string
  }
  sources: Source[]
  exports: ProjectExport[]
}

export type ProcessingJob = {
  id: string
  projectId?: string
  sourceId?: string
  candidateId?: string
  kind: string
  status: string
  progress: number
  message: string
  createdAt?: string
  updatedAt?: string
  error?: string
  result?: Record<string, unknown>
}

export class EngineRequestError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

export async function engineRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${ENGINE_URL}${path}`, { ...init, cache: 'no-store' })
  } catch {
    throw new EngineRequestError(`Cannot reach the local clipping engine at ${ENGINE_URL}. Start it with “moon run engine:dev”.`)
  }
  const type = response.headers.get('content-type') || ''
  const payload = type.includes('application/json') ? await response.json() : null
  if (!response.ok) throw new EngineRequestError(payload?.error || `Local engine request failed (${response.status})`, response.status)
  return payload as T
}

export function engineFileUrl(path: string) {
  return path.startsWith('http') ? path : `${ENGINE_URL}${path}`
}

export function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const wholeSeconds = Math.floor(seconds % 60)
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}`
    : `${minutes}:${String(wholeSeconds).padStart(2, '0')}`
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export const PROFILE_OPTIONS = [
  ['wildlife', 'Wildlife documentary'], ['comedy', 'Sitcom & comedy'], ['animation', 'Cartoons & animation'],
  ['action', 'Action & blockbusters'], ['anime', 'Anime'], ['boxing', 'Boxing & combat sports'],
  ['biography', 'Biography & docuseries'], ['horror_tv', 'Horror television'], ['horror_film', 'Horror films'], ['football', 'Football & sports'],
] as const

export const RIGHTS_OPTIONS: Array<[RightsStatus, string]> = [
  ['UNKNOWN', 'Unknown — hold for rights review'], ['ORIGINAL', 'Original'], ['LICENSED', 'Licensed'],
  ['AUTHORIZED', 'Authorized'], ['PUBLIC_DOMAIN', 'Public domain'], ['CREATIVE_COMMONS', 'Creative Commons'],
  ['FAIR_USE_REVIEW', 'Fair use — legal review required'], ['FAIR_DEALING_REVIEW', 'Fair dealing — legal review required'], ['RESTRICTED', 'Restricted — do not publish'],
]
