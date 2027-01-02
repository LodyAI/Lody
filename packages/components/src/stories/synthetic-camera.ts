import QRCode from 'qrcode';

const SIDE = 480;

/**
 * Puts a camera in place that sees one synthetic QR code, nothing yet (`''`), or that the
 * person did not allow (`null`). For a story's `beforeEach`: it returns the way back.
 */
export function syntheticCamera(sees: string | null) {
  const getUserMedia = async () => {
    if (sees === null) throw new DOMException('Permission denied', 'NotAllowedError');
    const code = document.createElement('canvas');
    if (sees) await QRCode.toCanvas(code, sees, { width: SIDE * 0.7, margin: 4 });
    const view = Object.assign(document.createElement('canvas'), { width: SIDE, height: SIDE });
    const stream = view.captureStream();
    const draw = () => {
      const context = view.getContext('2d');
      if (!context || stream.getTracks().every((track) => track.readyState === 'ended')) return;
      context.fillStyle = '#4b4f58';
      context.fillRect(0, 0, SIDE, SIDE);
      if (sees) context.drawImage(code, SIDE * 0.15, SIDE * 0.15);
      // A still canvas sends no more frames, and the scanner waits for them.
      setTimeout(draw, 100);
    };
    draw();
    return stream;
  };
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia, enumerateDevices: async () => [{ kind: 'videoinput' }] },
  });
  return () => {
    Reflect.deleteProperty(navigator, 'mediaDevices');
  };
}
