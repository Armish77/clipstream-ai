export interface WordTimestamp {
  word: string;
  start: number; // in seconds
  end: number;   // in seconds
  highlight?: boolean;
}

export interface DetectedMoment {
  id: string;
  title: string;
  startTime: number; // timestamp in seconds from stream start
  endTime: number;
  duration: number;
  viralScore: number; // 0 - 100
  reason: string;
  hookType: 'PUNCHLINE' | 'HYPE_SPIKE' | 'STORY_HOOK' | 'REACTION' | 'CONTROVERSY';
  peakDb?: number;
  transcript: string;
  words: WordTimestamp[];
  autoEmojis: string[];
  thumbnailUrl?: string;
  detectedAt: string; // ISO string
}

export interface LiveStreamState {
  streamUrl: string;
  streamTitle: string;
  creatorName: string;
  platform: 'youtube' | 'twitch' | 'kick' | 'webrtc' | 'hls' | 'custom';
  isLive: boolean;
  viewers: number;
  durationSeconds: number;
  currentPeakLevel: number; // 0 - 100% audio/hype level
  dvrBufferSeconds: number; // rolling buffer window
  status: 'connecting' | 'streaming' | 'offline' | 'error';
}

export type SubtitleStylePreset = 'hormozi' | 'mrbeast' | 'neon' | 'minimal' | 'karaoke_glow';

export type ReframerLayout = 'face_tracking_single' | 'split_screen_dual' | 'blur_padding';

export interface ClipEditorState {
  clip: DetectedMoment;
  videoSrc: string;
  currentTime: number;
  layout: ReframerLayout;
  subtitlePreset: SubtitleStylePreset;
  fontSize: number;
  uppercase: boolean;
  autoEmojis: boolean;
  hookHeadline: string;
  showProgressBar: boolean;
  aspectRatio: '9:16' | '1:1' | '16:9';
  faceTrackingOffset: number; // -1 to 1 horizontal panning
}
