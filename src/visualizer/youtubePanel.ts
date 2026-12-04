/**
 * Floating YouTube player (official embed). The iframe is created `credentialless` so it
 * can load inside this cross-origin-isolated page (COEP), which the lock-free
 * SharedArrayBuffer audio path requires. Audio reaches the analyzer through tab capture,
 * started separately by the capture engine.
 */
import { youTubeEmbedUrl, type YouTubeRef } from '../audio_capture/youtube';

export class YouTubePanel {
  private readonly root: HTMLElement;
  private readonly frameHost: HTMLElement;
  private iframe: HTMLIFrameElement | null = null;
  current: YouTubeRef | null = null;
  onClose: (() => void) | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = `
      <div class="yt-bar">
        <span class="yt-title">YouTube</span>
        <button data-yt="min" title="Minimise">–</button>
        <button data-yt="close" title="Close">×</button>
      </div>
      <div class="yt-frame"></div>`;
    this.frameHost = root.querySelector('.yt-frame')!;
    root.querySelector('[data-yt="min"]')!.addEventListener('click', () => root.classList.toggle('minimised'));
    root.querySelector('[data-yt="close"]')!.addEventListener('click', () => {
      this.close();
      this.onClose?.();
    });
  }

  get isOpen(): boolean {
    return this.iframe !== null;
  }

  open(ref: YouTubeRef): void {
    this.close();
    const iframe = document.createElement('iframe');
    // Must be set before src: lets a non-COEP third-party document load under COEP.
    (iframe as HTMLIFrameElement & { credentialless?: boolean }).credentialless = true;
    iframe.setAttribute('credentialless', '');
    iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.title = 'YouTube player';
    iframe.src = youTubeEmbedUrl(ref);
    this.frameHost.appendChild(iframe);
    this.iframe = iframe;
    this.current = ref;
    this.root.classList.remove('hidden', 'minimised');
  }

  close(): void {
    this.iframe?.remove();
    this.iframe = null;
    this.current = null;
    this.root.classList.add('hidden');
  }

  setVisible(v: boolean): void {
    this.root.style.visibility = v ? '' : 'hidden';
  }
}
