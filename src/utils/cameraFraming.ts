import { CameraAspectMode } from '../types/protocol';

export interface CameraAspectOption {
  mode: CameraAspectMode;
  shortLabel: string;
  label: string;
  badge: string;
  desc: string;
  targetRatio: number | null;
}

export const CAMERA_ASPECT_OPTIONS: CameraAspectOption[] = [
  {
    mode: '16:9',
    shortLabel: '16:9',
    label: '16:9 Yatay',
    badge: '16:9 YATAY',
    desc: 'Geniş tahta',
    targetRatio: 16 / 9,
  },
  {
    mode: '4:3',
    shortLabel: '4:3',
    label: '4:3 Belge',
    badge: '4:3 BELGE',
    desc: 'Kitap & A4',
    targetRatio: 4 / 3,
  },
  {
    mode: '1:1',
    shortLabel: '1:1',
    label: '1:1 Kare',
    badge: '1:1 KARE',
    desc: 'Tek soru',
    targetRatio: 1,
  },
  {
    mode: '9:16',
    shortLabel: '9:16',
    label: '9:16 Dikey',
    badge: '9:16 DİKEY',
    desc: 'Tam föy',
    targetRatio: 9 / 16,
  },
  {
    mode: 'original',
    shortLabel: 'Orijinal',
    label: 'Orijinal',
    badge: 'ORİJİNAL',
    desc: 'Doğal oran',
    targetRatio: null,
  },
  {
    mode: 'fill',
    shortLabel: 'Tam Ekran',
    label: 'Tam Ekran',
    badge: 'TAM EKRAN',
    desc: 'Ekranı doldur',
    targetRatio: null,
  },
];

export function getCameraAspectOption(mode: CameraAspectMode): CameraAspectOption {
  return CAMERA_ASPECT_OPTIONS.find((opt) => opt.mode === mode) || CAMERA_ASPECT_OPTIONS[0];
}

export function getCameraVideoClassName(mode: CameraAspectMode, rotation: number = 0): string {
  const isRotatedQuarter = rotation % 180 !== 0;

  if (mode === 'fill') {
    return 'w-full h-full object-cover';
  }

  if (mode === 'original' || isRotatedQuarter) {
    return 'max-w-full max-h-full object-contain rounded-xl';
  }

  switch (mode) {
    case '16:9':
      return 'w-[min(100cqw,calc(100cqh*16/9))] h-[min(100cqh,calc(100cqw*9/16))] object-cover rounded-xl';
    case '4:3':
      return 'w-[min(100cqw,calc(100cqh*4/3))] h-[min(100cqh,calc(100cqw*3/4))] object-cover rounded-xl';
    case '1:1':
      return 'w-[min(100cqw,100cqh)] h-[min(100cqw,100cqh)] object-cover rounded-xl';
    case '9:16':
      return 'w-[min(100cqw,calc(100cqh*9/16))] h-[min(100cqh,calc(100cqw*16/9))] object-cover rounded-xl';
    default:
      return 'max-w-full max-h-full object-contain rounded-xl';
  }
}

export function getCameraPreviewBoxClass(mode: CameraAspectMode): string {
  switch (mode) {
    case '4:3':
      return 'aspect-[4/3] max-h-64';
    case '1:1':
      return 'aspect-square max-h-64 mx-auto';
    case '9:16':
      return 'aspect-[9/16] max-h-64 mx-auto';
    case '16:9':
    case 'fill':
      return 'aspect-video max-h-60';
    case 'original':
    default:
      return 'aspect-video max-h-60';
  }
}

export function renderFramedVideoCanvas(
  video: HTMLVideoElement,
  mode: CameraAspectMode
): HTMLCanvasElement | null {
  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  const canvas = document.createElement('canvas');
  const option = getCameraAspectOption(mode);
  const targetRatio = option.targetRatio;

  if (!targetRatio) {
    canvas.width = vw;
    canvas.height = vh;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(video, 0, 0, vw, vh);
    return canvas;
  }

  const currentRatio = vw / vh;
  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;

  if (currentRatio > targetRatio) {
    sw = Math.round(vh * targetRatio);
    sx = Math.max(0, Math.round((vw - sw) / 2));
  } else if (currentRatio < targetRatio) {
    sh = Math.round(vw / targetRatio);
    sy = Math.max(0, Math.round((vh - sh) / 2));
  }

  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
  return canvas;
}

let cachedWebpSupport: boolean | null = null;
function supportsWebpDataUrl(): boolean {
  if (cachedWebpSupport !== null) return cachedWebpSupport;
  try {
    const probe = document.createElement('canvas');
    probe.width = 2;
    probe.height = 2;
    cachedWebpSupport = probe.toDataURL('image/webp').startsWith('data:image/webp');
  } catch {
    cachedWebpSupport = false;
  }
  return cachedWebpSupport;
}

/**
 * Single-pass high-clarity framed encoder (avoids double-canvas resampling blur)
 * Uses WebP when available (~35% sharper text per KB than JPEG) with JPEG fallback.
 */
export function encodeSharpCameraFrame(
  video: HTMLVideoElement,
  mode: CameraAspectMode,
  maxDim: number,
  quality: number,
  targetCanvas: HTMLCanvasElement
): string | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  const targetRatio = getCameraAspectOption(mode).targetRatio;
  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;

  if (targetRatio) {
    const currentRatio = vw / vh;
    if (currentRatio > targetRatio) {
      sw = Math.round(vh * targetRatio);
      sx = Math.max(0, Math.round((vw - sw) / 2));
    } else if (currentRatio < targetRatio) {
      sh = Math.round(vw / targetRatio);
      sy = Math.max(0, Math.round((vh - sh) / 2));
    }
  }

  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const outW = Math.max(1, Math.round(sw * scale));
  const outH = Math.max(1, Math.round(sh * scale));

  if (targetCanvas.width !== outW) targetCanvas.width = outW;
  if (targetCanvas.height !== outH) targetCanvas.height = outH;

  const ctx = targetCanvas.getContext('2d', { alpha: false });
  if (!ctx) return null;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, outW, outH);

  const mime = supportsWebpDataUrl() ? 'image/webp' : 'image/jpeg';
  return targetCanvas.toDataURL(mime, quality);
}

interface ExtendedTrackCapabilities extends MediaTrackCapabilities {
  focusMode?: string[];
  exposureMode?: string[];
  whiteBalanceMode?: string[];
  sharpness?: { min?: number; max?: number; step?: number };
  torch?: boolean;
}

export function getCameraHardwareCapabilities(stream: MediaStream | null): {
  supportsTorch: boolean;
  supportsFocus: boolean;
} {
  if (!stream) return { supportsTorch: false, supportsFocus: false };
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.getCapabilities !== 'function') {
    return { supportsTorch: false, supportsFocus: false };
  }
  try {
    const caps = track.getCapabilities() as ExtendedTrackCapabilities;
    return {
      supportsTorch: Boolean(caps.torch),
      supportsFocus: Array.isArray(caps.focusMode) && caps.focusMode.length > 0,
    };
  } catch {
    return { supportsTorch: false, supportsFocus: false };
  }
}

export async function applyHighClarityCameraTrackSettings(stream: MediaStream): Promise<void> {
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return;

  try {
    const caps = (typeof track.getCapabilities === 'function'
      ? track.getCapabilities()
      : {}) as ExtendedTrackCapabilities;

    const advanced: Record<string, unknown> = {};
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      advanced.focusMode = 'continuous';
    }
    if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
      advanced.exposureMode = 'continuous';
    }
    if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) {
      advanced.whiteBalanceMode = 'continuous';
    }
    if (caps.sharpness && typeof caps.sharpness.max === 'number' && typeof caps.sharpness.min === 'number') {
      // Gentle hardware sharpness boost (~70% of sensor range) without noise
      advanced.sharpness = Math.round(
        caps.sharpness.min + (caps.sharpness.max - caps.sharpness.min) * 0.7
      );
    }

    if (Object.keys(advanced).length > 0) {
      await track.applyConstraints({
        advanced: [advanced as MediaTrackConstraintSet],
      });
    }
  } catch {
    // Gracefully ignore unsupported sensor constraints
  }
}

export async function triggerSingleShotRefocus(stream: MediaStream | null): Promise<boolean> {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return false;
  try {
    const caps = (typeof track.getCapabilities === 'function'
      ? track.getCapabilities()
      : {}) as ExtendedTrackCapabilities;
    if (!Array.isArray(caps.focusMode)) return false;

    if (caps.focusMode.includes('single-shot')) {
      await track.applyConstraints({
        advanced: [{ focusMode: 'single-shot' } as unknown as MediaTrackConstraintSet],
      });
      if (caps.focusMode.includes('continuous')) {
        setTimeout(() => {
          track
            .applyConstraints({
              advanced: [{ focusMode: 'continuous' } as unknown as MediaTrackConstraintSet],
            })
            .catch(() => {});
        }, 700);
      }
      return true;
    }
    if (caps.focusMode.includes('continuous')) {
      await track.applyConstraints({
        advanced: [{ focusMode: 'continuous' } as unknown as MediaTrackConstraintSet],
      });
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export async function toggleCameraTorch(stream: MediaStream | null, enabled: boolean): Promise<boolean> {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return false;
  try {
    await track.applyConstraints({
      advanced: [{ torch: enabled } as unknown as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    return false;
  }
}

