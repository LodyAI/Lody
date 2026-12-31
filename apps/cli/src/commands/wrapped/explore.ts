import { emitKeypressEvents, type Key } from 'node:readline';
import { move, type Selection } from './calendar';
import type { Report } from './report';
import { renderDetails, renderExplorer, type SummaryMeta } from './tui';

/** One alternate-screen session. Never put a redirected input stream into raw mode. */
export async function explore(
  report: Report,
  meta: SummaryMeta,
  openLody: () => void
): Promise<boolean> {
  const { stdin, stderr } = process;
  const raw = stdin.isRaw;
  let selection: Selection = {
    date: report.busiest?.date ?? `${report.year}-01-01`,
    metric: 'prompts',
  };
  let details = false;
  let offset = 0;
  let resolve: (value: boolean) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<boolean>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  function draw() {
    try {
      const layout = { ...meta, columns: stderr.columns };
      let screen: string;
      if (details) {
        const page = renderDetails(report, layout, stderr.rows, offset);
        screen = page.screen;
        offset = page.offset;
      } else screen = renderExplorer(report, layout, stderr.rows, selection);
      // Clear before writing. Erasing after a full-width row can erase its final cell.
      const rows = screen.split('\r\n');
      stderr.write(
        '\x1b[H' +
          (rows.length < stderr.rows ? '\x1b[J' : '') +
          rows.map((row) => '\x1b[2K' + row).join('\r\n')
      );
    } catch (error) {
      reject(error);
    }
  }
  function interrupt() {
    resolve(false);
  }
  function keypress(text: string, key: Key) {
    if (key.ctrl && key.name === 'c') return interrupt();
    if (key.name === 'escape' || key.name === 'q') return resolve(true);
    if (text === 'l' || text === 'L') return openLody();
    const command = key.name ?? text;
    if (command === 'i') {
      details = !details;
      draw();
    } else if (details) {
      if (command !== 'up' && command !== 'down') return;
      offset += command === 'up' ? -1 : 1;
      draw();
    } else if (['up', 'down', 'left', 'right', 'tab', '[', ']'].includes(command)) {
      selection = move(selection, command);
      draw();
    }
  }
  try {
    stderr.write('\x1b[?1049h\x1b[?25l\x1b[2J');
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.on('keypress', keypress);
    stdin.once('end', interrupt);
    stderr.on('resize', draw);
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    process.once('SIGHUP', interrupt);
    stdin.resume();
    draw();
    return await promise;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    process.off('SIGHUP', interrupt);
    stderr.off('resize', draw);
    stdin.off('keypress', keypress);
    stdin.off('end', interrupt);
    stdin.pause();
    stdin.setRawMode(raw);
    stderr.write('\x1b[?25h\x1b[?1049l');
  }
}
