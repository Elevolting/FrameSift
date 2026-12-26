export type Protocol = 'openai' | 'gemini';
export type Page = 'workbench' | 'extract' | 'review' | 'gallery' | 'files' | 'settings';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface AIConfig {
  baseUrl: string;
  key: string;
  model: string;
  uploadSide: number;
  extraPrompt: string;
}

export interface Role {
  id: string;
  name: string;
  description: string;
  trigger: string;
  color: string;
  enabled: boolean;
  references: Blob[];
  padding?: number;
}

export interface Size { width: number; height: number }
export interface Point { x: number; y: number }
export interface Rect extends Size, Point {}
export type Box = readonly [ymin: number, xmin: number, ymax: number, xmax: number];
export type Ratio = 'free' | '1:1' | '4:3' | '3:4' | '16:9' | '9:16' | '3:2' | '2:3' | '2:1';

export type CropPath = 'canvas' | 'direct' | 'remux' | 'transcode';

export interface CropProvenance {
  sourcePath?: string;
  pts?: number;
  originalBox?: Box;
  finalBox?: Box;
  cropPath?: CropPath;
  edited?: boolean;
  uncertain?: boolean;
  originalCaption?: string;
  rotation?: number;
}

export interface Match {
  role: Role | null;
  label: string;
  bbox: Box;
  confidence: number | null;
  caption: string;
}

export interface VisionResult {
  matches: Match[];
  summaryReason: string;
}

export interface Source extends Size {
  kind?: 'image';
  id: string;
  name: string;
  duration: number;
}

export interface GalleryItem extends Size {
  id: string;
  source: Source;
  time: number;
  roleId: string | null;
  label: string;
  color: string;
  trigger: string;
  caption: string;
  png: Blob;
  createdAt: number;
  provenance?: CropProvenance;
}

export type ReviewStatus = 'pending' | 'accepted' | 'rejected' | 'missed' | 'error';
export interface ReviewRow {
  id: string;
  time: number;
  status: ReviewStatus;
  item: GalleryItem | null;
  confidence: number | null;
  detail: string;
}

export interface FilterFunnelStats {
  plannedSamples: number;
  sceneSegments: number;
  sharpnessSelected: number;
  dedupRemoved: number;
  afterLocalFilter: number;
  gridUsed: boolean;
  gridPassed: number;
  visionRequests: number;
  matchedFrames: number;
  matchedInstances: number;
}

export interface ReviewSession {
  id: string;
  sourceName: string;
  sourceDuration: number;
  sourceWidth: number;
  sourceHeight: number;
  sourcePath: string | null;
  mode: 'roles' | 'text';
  targetText: string;
  createdAt: number;
  updatedAt: number;
  rows: ReviewRow[];
  funnel: FilterFunnelStats | null;
}

export interface ExportManifestEntry {
  file_name: string;
  caption_file: string;
  role: string;
  role_id: string | null;
  source_name: string;
  source_path: string | null;
  time: number;
  pts: number | null;
  width: number;
  height: number;
  original_box: Box | null;
  final_box: Box | null;
  crop_path: CropPath | null;
  edited: boolean;
  uncertain: boolean;
  caption: string;
  created_at: number;
}

export type Action = 'play' | 'previousFrame' | 'nextFrame' | 'save' | 'previousReview' | 'nextReview' | 'accept' | 'reject' | 'export';
export type Shortcuts = Record<Action, string>;

export interface Directory extends FileSystemDirectoryHandle {
  queryPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(options: { mode: 'readwrite' }): Promise<PermissionState>;
}
export interface PickerWindow extends Window {
  showDirectoryPicker?(options: { id: string; mode: 'readwrite' }): Promise<Directory>;
}

export interface AppState {
  roles: Role[];
  gallery: GalleryItem[];
  directory: Directory | string | null;
  shortcuts: Shortcuts;
  protocol: Protocol;
  configs: Record<Protocol, AIConfig>;
}
