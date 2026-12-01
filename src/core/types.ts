export type Protocol = 'openai' | 'gemini';
export type Page = 'workbench' | 'extract' | 'gallery' | 'files' | 'settings';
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
}

export interface Size { width: number; height: number }
export interface Point { x: number; y: number }
export interface Rect extends Size, Point {}
export type Box = readonly [ymin: number, xmin: number, ymax: number, xmax: number];
export type Ratio = 'free' | '1:1' | '4:3' | '3:4' | '16:9' | '9:16' | '3:2' | '2:3' | '2:1';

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
