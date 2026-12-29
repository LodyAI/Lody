type DirectoryEntry = {
  name: string;
  path: string;
  isDirectory: boolean;
};

type FsListResponse =
  | {
      ok: true;
      currentPath: string;
      parentPath: string | null;
      homeDir: string;
      entries: DirectoryEntry[];
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Lightweight browser modal replacing Electron's native `dialog.showOpenDialog`
 * directory picker. Lists host directories through `GET /api/fs/list`.
 */
export function openLocalDirectoryPicker(initialPath?: string): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Select Local Directory');
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483640',
      background: 'rgba(0, 0, 0, 0.55)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '16px',
      fontFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
    });

    const card = document.createElement('div');
    Object.assign(card.style, {
      width: 'min(640px, 100%)',
      maxHeight: '80vh',
      display: 'flex',
      flexDirection: 'column',
      background: 'var(--bg-primary, #181a20)',
      color: 'var(--text-primary, #f1f5f9)',
      border: '1px solid var(--border-primary, #2e3440)',
      borderRadius: '12px',
      boxShadow: '0 24px 64px rgba(0, 0, 0, 0.45)',
      overflow: 'hidden',
    });

    const header = document.createElement('div');
    Object.assign(header.style, {
      padding: '14px 16px',
      borderBottom: '1px solid var(--border-primary, #2e3440)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '8px',
    });
    const title = document.createElement('strong');
    title.textContent = 'Select Local Folder';
    title.style.fontSize = '15px';
    header.appendChild(title);

    const pathBar = document.createElement('form');
    Object.assign(pathBar.style, {
      display: 'flex',
      gap: '8px',
      padding: '10px 16px',
      borderBottom: '1px solid var(--border-primary, #2e3440)',
    });

    const upButton = document.createElement('button');
    upButton.type = 'button';
    upButton.textContent = '..';
    upButton.title = 'Parent folder';
    Object.assign(upButton.style, {
      padding: '6px 10px',
      borderRadius: '6px',
      border: '1px solid var(--border-primary, #2e3440)',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
    });

    const pathInput = document.createElement('input');
    pathInput.type = 'text';
    pathInput.placeholder = '/path/to/project';
    Object.assign(pathInput.style, {
      flex: '1',
      padding: '6px 10px',
      borderRadius: '6px',
      border: '1px solid var(--border-primary, #2e3440)',
      background: 'var(--bg-secondary, #111318)',
      color: 'inherit',
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: '13px',
    });

    const goButton = document.createElement('button');
    goButton.type = 'submit';
    goButton.textContent = 'Go';
    Object.assign(goButton.style, {
      padding: '6px 12px',
      borderRadius: '6px',
      border: '1px solid var(--border-primary, #2e3440)',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
    });

    pathBar.append(upButton, pathInput, goButton);

    const statusLine = document.createElement('div');
    Object.assign(statusLine.style, {
      padding: '6px 16px',
      fontSize: '12px',
      color: '#f87171',
      display: 'none',
    });

    const list = document.createElement('div');
    Object.assign(list.style, {
      flex: '1',
      overflowY: 'auto',
      padding: '6px 8px',
      minHeight: '220px',
    });

    const footer = document.createElement('div');
    Object.assign(footer.style, {
      padding: '12px 16px',
      borderTop: '1px solid var(--border-primary, #2e3440)',
      display: 'flex',
      justifyContent: 'flex-end',
      gap: '8px',
    });

    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.textContent = 'Cancel';
    Object.assign(cancelButton.style, {
      padding: '7px 14px',
      borderRadius: '6px',
      border: '1px solid var(--border-primary, #2e3440)',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
    });

    const selectButton = document.createElement('button');
    selectButton.type = 'button';
    selectButton.textContent = 'Select This Folder';
    Object.assign(selectButton.style, {
      padding: '7px 14px',
      borderRadius: '6px',
      border: 'none',
      background: '#2563eb',
      color: '#ffffff',
      fontWeight: '600',
      cursor: 'pointer',
    });

    footer.append(cancelButton, selectButton);
    card.append(header, pathBar, statusLine, list, footer);
    overlay.appendChild(card);

    let currentPath = initialPath ?? '';
    let parentPath: string | null = null;

    const close = (result: string | null) => {
      window.removeEventListener('keydown', onKeyDown);
      overlay.remove();
      resolve(result);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(null);
      }
    };

    const loadDirectory = async (targetPath?: string) => {
      statusLine.style.display = 'none';
      list.textContent = 'Loading...';
      try {
        const query = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
        const response = await fetch(`/api/fs/list${query}`, { credentials: 'same-origin' });
        const payload = (await response.json()) as FsListResponse;
        if (!payload.ok) {
          throw new Error(payload.error || 'Failed to read directory');
        }
        currentPath = payload.currentPath;
        parentPath = payload.parentPath;
        pathInput.value = currentPath;
        upButton.disabled = !parentPath;
        list.textContent = '';

        if (payload.entries.length === 0) {
          const empty = document.createElement('div');
          empty.textContent = 'No subfolders in this directory.';
          Object.assign(empty.style, {
            padding: '16px',
            fontSize: '13px',
            opacity: '0.7',
          });
          list.appendChild(empty);
          return;
        }

        for (const entry of payload.entries) {
          const row = document.createElement('button');
          row.type = 'button';
          row.textContent = `📁  ${entry.name}`;
          Object.assign(row.style, {
            display: 'block',
            width: '100%',
            textAlign: 'left',
            padding: '8px 10px',
            border: 'none',
            borderRadius: '6px',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            fontSize: '13px',
          });
          row.addEventListener('mouseenter', () => {
            row.style.background = 'rgba(255, 255, 255, 0.08)';
          });
          row.addEventListener('mouseleave', () => {
            row.style.background = 'transparent';
          });
          row.addEventListener('click', () => {
            void loadDirectory(entry.path);
          });
          list.appendChild(row);
        }
      } catch (error) {
        statusLine.textContent = error instanceof Error ? error.message : String(error);
        statusLine.style.display = 'block';
        list.textContent = '';
      }
    };

    pathBar.addEventListener('submit', (event) => {
      event.preventDefault();
      void loadDirectory(pathInput.value);
    });
    upButton.addEventListener('click', () => {
      if (parentPath) void loadDirectory(parentPath);
    });
    cancelButton.addEventListener('click', () => close(null));
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) close(null);
    });
    selectButton.addEventListener('click', () => {
      const chosen = pathInput.value.trim() || currentPath;
      close(chosen || null);
    });

    window.addEventListener('keydown', onKeyDown);
    document.body.appendChild(overlay);
    void loadDirectory(initialPath);
  });
}
