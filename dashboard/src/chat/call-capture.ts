// Camera & Screen Share capture controller with low-overhead 1 fps JPEG keyframe sampling
// and actionable secure-context / permission diagnostics.

import { MAX_VIDEO_FRAME_BYTES } from './call-wire';
import { acquireMedia } from './call-media';

export interface MediaDeviceOption {
  deviceId: string;
  label: string;
}

export interface CapturedFrame {
  width: number;
  height: number;
  jpeg: Uint8Array;
}

export interface CaptureDiagnostic {
  kind: 'insecure_context' | 'unsupported' | 'permission_denied' | 'device_not_found' | 'cancelled' | 'error';
  message: string;
}

export interface CallCaptureController {
  readonly cameraStream: MediaStream | null;
  readonly screenStream: MediaStream | null;
  readonly activeStream: MediaStream | null;
  readonly pipStream: MediaStream | null;
  readonly facingMode: 'user' | 'environment' | null;
  readonly cameraDeviceId: string | null;
  listDevices(): Promise<{ cameras: MediaDeviceOption[]; mics: MediaDeviceOption[] }>;
  startCamera(opts?: { deviceId?: string; facingMode?: 'user' | 'environment' }): Promise<MediaStream>;
  stopCamera(): void;
  flipCamera(): Promise<MediaStream | null>;
  startScreen(): Promise<MediaStream>;
  stopScreen(): void;
  startSampling(onFrame: (frame: CapturedFrame) => void, intervalMs?: number): void;
  stopSampling(): void;
  disableVideo?(): void;
  captureNow(): Promise<CapturedFrame | null>;
  dispose(): void;
}

/** Check whether browser media APIs are available and produce an actionable diagnostic if not. */
export function checkMediaSupport(needScreen = false): CaptureDiagnostic | null {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return {
      kind: 'insecure_context',
      message: 'Camera and microphone require HTTPS or localhost. You can still type messages and hear voice replies.',
    };
  }
  if (typeof navigator === 'undefined' || !navigator.mediaDevices) {
    return {
      kind: 'unsupported',
      message: 'This browser does not expose camera or microphone capture here. Text input and voice replies still work.',
    };
  }
  if (needScreen && typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    return {
      kind: 'unsupported',
      message: 'Screen sharing is not supported in this browser.',
    };
  }
  return null;
}

/** Translate DOMException / getUserMedia errors into concise, user-actionable diagnostics. */
export function diagnoseMediaError(err: unknown, what: 'camera' | 'microphone' | 'screen'): CaptureDiagnostic {
  const e = err as { name?: string; message?: string } | null;
  const name = e?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    if (what === 'screen') {
      return { kind: 'cancelled', message: 'Screen sharing was cancelled.' };
    }
    return {
      kind: 'permission_denied',
      message: `${what === 'camera' ? 'Camera' : 'Microphone'} permission was denied. Allow access in your browser site settings, or continue with text input.`,
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      kind: 'device_not_found',
      message: `No ${what} device was found on this machine.`,
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      kind: 'error',
      message: `The ${what} is busy in another application.`,
    };
  }
  if (name === 'AbortError') {
    return { kind: 'cancelled', message: `${what === 'screen' ? 'Screen share' : what} request was cancelled.` };
  }
  if (name === 'OverconstrainedError' || /invalid constraint/i.test(e?.message ?? '')) {
    return { kind: 'error', message: `Could not match the selected ${what} settings. Retry or choose another device.` };
  }
  const msg = e?.message?.trim();
  return { kind: 'error', message: msg ? `${what}: ${msg}` : `Could not start ${what}.` };
}

/** Fit source dimensions inside a max bounding box while keeping aspect ratio and even pixels. */
export function fitDimensions(srcW: number, srcH: number, maxW = 640, maxH = 360): { width: number; height: number } {
  const w = Math.max(1, srcW);
  const h = Math.max(1, srcH);
  if (h > w && maxW > maxH) [maxW, maxH] = [maxH, maxW];
  const scale = Math.min(1, maxW / w, maxH / h);
  const outW = Math.max(2, Math.round(w * scale) & ~1);
  const outH = Math.max(2, Math.round(h * scale) & ~1);
  return { width: outW, height: outH };
}

export class CallMediaCapture implements CallCaptureController {
  private acquisitionGen = 0;
  private cameraGen = 0;
  private pendingCamera: Promise<MediaStream> | null = null;
  private screenGen = 0;
  private captureGen = 0;
  private disposed = false;
  private _cameraStream: MediaStream | null = null;
  private _screenStream: MediaStream | null = null;
  private _facingMode: CallCaptureController['facingMode'] = null;
  private preferredFacing: 'user' | 'environment' = 'user';
  private _cameraDeviceId: string | null = null;

  private samplerVideo: HTMLVideoElement | null = null;
  private samplerCanvas: HTMLCanvasElement | null = null;
  private samplerStream: MediaStream | null = null;
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private sampleInFlight = false;
  private onFrameCb: ((frame: CapturedFrame) => void) | null = null;
  private onChangeCb?: () => void;

  constructor(opts: { onChange?: () => void } = {}) {
    this.onChangeCb = opts.onChange;
  }

  get cameraStream(): MediaStream | null {
    return this._cameraStream;
  }

  get screenStream(): MediaStream | null {
    return this._screenStream;
  }

  get activeStream(): MediaStream | null {
    return this._screenStream ?? this._cameraStream;
  }

  get pipStream(): MediaStream | null {
    return this._screenStream && this._cameraStream ? this._cameraStream : null;
  }

  get facingMode(): CallCaptureController['facingMode'] {
    return this._facingMode;
  }

  get cameraDeviceId(): string | null {
    return this._cameraDeviceId;
  }

  async listDevices(): Promise<{ cameras: MediaDeviceOption[]; mics: MediaDeviceOption[] }> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return { cameras: [], mics: [] };
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cameras: MediaDeviceOption[] = [];
      const mics: MediaDeviceOption[] = [];
      let camIdx = 1;
      let micIdx = 1;
      for (const d of devices) {
        if (d.kind === 'videoinput') {
          cameras.push({ deviceId: d.deviceId, label: d.label || `Camera ${camIdx++}` });
        } else if (d.kind === 'audioinput') {
          mics.push({ deviceId: d.deviceId, label: d.label || `Microphone ${micIdx++}` });
        }
      }
      return { cameras, mics };
    } catch {
      return { cameras: [], mics: [] };
    }
  }

  async startCamera(opts?: { deviceId?: string; facingMode?: 'user' | 'environment' }): Promise<MediaStream> {
    // Media initialization and a manual camera start can now overlap.
    // Share a pending default request, but never swallow a device switch.
    if (!opts && this.pendingCamera) return this.pendingCamera;
    const request = this.acquireCamera(opts);
    if (!opts) this.pendingCamera = request;
    try {
      return await request;
    } finally {
      if (this.pendingCamera === request) this.pendingCamera = null;
    }
  }

  private async acquireCamera(opts?: { deviceId?: string; facingMode?: 'user' | 'environment' }, flip = false): Promise<MediaStream> {
    const diag = checkMediaSupport(false);
    if (diag) throw Object.assign(new Error(diag.message), { diagnostic: diag });

    this.stopCamera();
    this.disposed = false;
    const gen = ++this.cameraGen;
    const dispGen = this.acquisitionGen;
    const facing = opts?.facingMode ?? this.preferredFacing;
    const resolution = { width: { ideal: 1280 }, height: { ideal: 720 } };
    const preferences: MediaTrackConstraints[] = [];
    if (opts?.deviceId) {
      const deviceId = { exact: opts.deviceId };
      preferences.push({ ...resolution, deviceId }, { deviceId }, { ...resolution, deviceId: { ideal: opts.deviceId } });
    } else {
      if (flip) preferences.push({ ...resolution, facingMode: { exact: facing } });
      const facingMode = { ideal: facing };
      preferences.push({ ...resolution, facingMode }, { facingMode });
    }
    preferences.push(resolution);
    const current = () => gen === this.cameraGen && dispGen === this.acquisitionGen && !this.disposed;
    const stream = await acquireMedia('video', preferences, current, 300);
    if (!current()) {
      for (const t of stream.getTracks()) t.stop();
      return stream;
    }
    this.captureGen += 1;
    this._cameraStream = stream;
    const track = stream.getVideoTracks()[0];
    const settings = track?.getSettings?.();
    const actual = settings?.facingMode;
    // Browsers can ignore a facing preference. Mirror only a confirmed front camera.
    this._facingMode = actual === 'user' || actual === 'environment' ? actual : null;
    this.preferredFacing = this._facingMode ?? facing;
    this._cameraDeviceId = settings?.deviceId || null;
    if (track) {
      track.onended = () => {
        if (this._cameraStream === stream) {
          this.captureGen += 1;
          this._cameraStream = null;
          this.syncSamplerSource();
          this.onChangeCb?.();
        }
      };
    }
    this.syncSamplerSource();
    this.onChangeCb?.();
    return stream;
  }

  stopCamera(): void {
    this.pendingCamera = null;
    this.cameraGen += 1;
    this.captureGen += 1;
    if (!this._cameraStream) return;
    const s = this._cameraStream;
    this._cameraStream = null;
    for (const track of s.getTracks()) {
      track.onended = null;
      track.stop();
    }
    this.syncSamplerSource();
    this.onChangeCb?.();
  }

  async flipCamera(): Promise<MediaStream | null> {
    if (this.disposed) return null;
    // Leave selection among multiple lenses on the same side to the device picker.
    const nextFacing = this.preferredFacing === 'user' ? 'environment' : 'user';
    return this.acquireCamera({ facingMode: nextFacing }, true);
  }

  async startScreen(): Promise<MediaStream> {
    const diag = checkMediaSupport(true);
    if (diag) throw Object.assign(new Error(diag.message), { diagnostic: diag });

    this.stopScreen();
    this.disposed = false;
    const gen = ++this.screenGen;
    const dispGen = this.acquisitionGen;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 5, max: 15 } },
      audio: false,
    });
    if (gen !== this.screenGen || dispGen !== this.acquisitionGen || this.disposed) {
      for (const t of stream.getTracks()) t.stop();
      return stream;
    }
    this.captureGen += 1;
    this._screenStream = stream;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.onended = () => {
        if (this._screenStream === stream) {
          this.captureGen += 1;
          this._screenStream = null;
          this.syncSamplerSource();
          this.onChangeCb?.();
        }
      };
    }
    this.syncSamplerSource();
    this.onChangeCb?.();
    return stream;
  }

  stopScreen(): void {
    this.screenGen += 1;
    this.captureGen += 1;
    if (!this._screenStream) return;
    const s = this._screenStream;
    this._screenStream = null;
    for (const track of s.getTracks()) {
      track.onended = null;
      track.stop();
    }
    this.syncSamplerSource();
    this.onChangeCb?.();
  }

  disableVideo(): void {
    this.captureGen += 1;
    this.stopSampling();
  }

  startSampling(onFrame: (frame: CapturedFrame) => void, intervalMs = 1000): void {
    this.stopSampling();
    this.onFrameCb = onFrame;
    this.syncSamplerSource();
    const period = Math.max(500, intervalMs);
    this.sampleTimer = setInterval(() => {
      if (this.sampleInFlight || !this.activeStream || !this.onFrameCb) return;
      const gen = this.captureGen;
      void this.captureNow().then((frame) => {
        if (frame && this.onFrameCb && gen === this.captureGen && !this.disposed) {
          this.onFrameCb(frame);
        }
      });
    }, period);
  }

  stopSampling(): void {
    this.captureGen += 1;
    if (this.sampleTimer) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
    this.onFrameCb = null;
  }

  private syncSamplerSource(): void {
    if (typeof document === 'undefined') return;
    const target = this.activeStream;
    if (!target) {
      if (this.samplerVideo) this.samplerVideo.srcObject = null;
      this.samplerStream = null;
      return;
    }
    if (this.samplerStream === target && this.samplerVideo) return;
    if (!this.samplerVideo) {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      this.samplerVideo = v;
    }
    this.samplerVideo.srcObject = target;
    this.samplerStream = target;
    void this.samplerVideo.play().catch(() => undefined);
  }

  async captureNow(): Promise<CapturedFrame | null> {
    if (typeof document === 'undefined' || this.disposed) return null;
    const stream = this.activeStream;
    if (!stream) return null;
    this.syncSamplerSource();
    const v = this.samplerVideo;
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
    if (this.sampleInFlight) return null;
    this.sampleInFlight = true;
    const gen = this.captureGen;
    try {
      const isScreen = stream === this._screenStream;
      const { width, height } = isScreen
        ? fitDimensions(v.videoWidth, v.videoHeight, 768, 432)
        : fitDimensions(v.videoWidth, v.videoHeight);
      if (!this.samplerCanvas) this.samplerCanvas = document.createElement('canvas');
      const canvas = this.samplerCanvas;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(v, 0, 0, width, height);

      if (gen !== this.captureGen || this.disposed || this.activeStream !== stream) return null;
      let jpeg = await this.encodeCanvasJpeg(canvas, 0.72, gen, stream);
      if (!jpeg || !jpeg.byteLength || gen !== this.captureGen || this.disposed || this.activeStream !== stream) {
        return null;
      }
      if (jpeg.byteLength > MAX_VIDEO_FRAME_BYTES) {
        jpeg = await this.encodeCanvasJpeg(canvas, 0.5, gen, stream);
        if (
          !jpeg ||
          !jpeg.byteLength ||
          jpeg.byteLength > MAX_VIDEO_FRAME_BYTES ||
          gen !== this.captureGen ||
          this.disposed ||
          this.activeStream !== stream
        ) {
          return null;
        }
      }
      return { width, height, jpeg };
    } finally {
      this.sampleInFlight = false;
    }
  }

  private encodeCanvasJpeg(
    canvas: HTMLCanvasElement,
    quality: number,
    gen: number,
    stream: MediaStream,
  ): Promise<Uint8Array | null> {
    return new Promise((resolve) => {
      if (gen !== this.captureGen || this.disposed || this.activeStream !== stream) {
        resolve(null);
        return;
      }
      canvas.toBlob(
        (blob) => {
          if (!blob || gen !== this.captureGen || this.disposed || this.activeStream !== stream) {
            resolve(null);
            return;
          }
          void blob
            .arrayBuffer()
            .then((buf) => {
              if (gen !== this.captureGen || this.disposed || this.activeStream !== stream) {
                resolve(null);
                return;
              }
              resolve(new Uint8Array(buf));
            })
            .catch(() => resolve(null));
        },
        'image/jpeg',
        quality,
      );
    });
  }

  dispose(): void {
    this.disposed = true;
    this.acquisitionGen += 1;
    this.cameraGen += 1;
    this.screenGen += 1;
    this.captureGen += 1;
    this.stopSampling();
    this.stopScreen();
    this.stopCamera();
    if (this.samplerVideo) {
      this.samplerVideo.srcObject = null;
      this.samplerVideo = null;
    }
    this.samplerCanvas = null;
    this.samplerStream = null;
  }
}
