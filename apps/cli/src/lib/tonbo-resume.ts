import { readFileSync, watch } from 'node:fs';

const MARKER = '/run/tonbo/resumed';
const NOTIFICATION = 'tonbo-resume.notify';

function readWakeGeneration(): number | undefined {
  try {
    const marker: unknown = JSON.parse(readFileSync(MARKER, 'utf8'));
    if (marker && typeof marker === 'object' && 'wake_gen' in marker) {
      const generation = marker.wake_gen;
      if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0)
        return generation;
    }
  } catch {
    // A fresh boot has no marker. A failed read must not discard our watermark.
  }
  return undefined;
}

function watchNotification(dataDir: string, notify: () => void): () => void {
  const watcher = watch(dataDir, { persistent: false }, (_event, filename) => {
    if (filename === NOTIFICATION || filename === null) notify();
  });
  watcher.on('error', () => watcher.close());
  return () => watcher.close();
}

export function watchTonboResume(
  dataDir: string,
  onResume: () => void,
  source: Partial<{
    readWakeGeneration: typeof readWakeGeneration;
    watchNotification: typeof watchNotification;
  }> = {}
): () => void {
  // On a fresh daemon process, an existing marker describes a past activation.
  const read = source.readWakeGeneration ?? readWakeGeneration;
  let handled = read() ?? -1;
  let closed = false;
  const onNotify = () => {
    if (closed) return;
    const generation = read();
    if (generation === undefined || generation <= handled) return;
    handled = generation;
    onResume();
  };

  let unwatch: () => void;
  try {
    unwatch = (source.watchNotification ?? watchNotification)(dataDir, onNotify);
  } catch {
    return () => {};
  }
  // Cover a resume between reading the baseline and arming the watcher.
  onNotify();
  return () => {
    closed = true;
    unwatch();
  };
}
